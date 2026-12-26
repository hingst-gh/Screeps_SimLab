// sim/referee/fuzzer.ts — Differential fuzzer comparing Fast Engine vs @screeps/engine@4.4.4.
// Multi-tick (1..20 ticks per case), 2 connected rooms (W1N1 <-> W0N1), covering
// Must rules C1..C4, M1..M7, L3, plus logistics, work, sites, roads, swamps, swaps, rings, spawning.
// Usage: npm run sim:fuzz -- --cases 5000 --seed 1

import { fileURLToPath } from "node:url";
import { createPrng } from "../engine/prng.ts";
import { createFactionState, createWorldState, ensureRoom, spawnCreepRecord } from "../engine/worldState.ts";
import { resolveTick } from "../engine/tickResolver.ts";
import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import { posRange } from "../engine/coords.ts";
import {
  applyInterRoomMoves,
  applyRefereeObjectsToWorld,
  diffRoomStates,
  runRefereeTickForRoom,
  type InterRoomMove,
  type RuleDiff,
} from "./converter.ts";
import { formatExclusionsNotice } from "./exclusions.ts";

export interface FuzzOptions {
  cases: number;
  seed: number;
  quiet?: boolean;
}

export interface FuzzResult {
  passed: boolean;
  casesRun: number;
  elapsedSec: number;
  failure?: {
    seed: number;
    caseIndex: number;
    caseSeed: number;
    tick: number;
    diffs: RuleDiff[];
    creeps: any[];
    intents: any[];
  };
}

function parseArgs(argv: string[]) {
  let cases = 5000;
  let seed = 1;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--cases" && argv[i + 1]) cases = Number(argv[++i]);
    if (argv[i] === "--seed" && argv[i + 1]) seed = Number(argv[++i]);
  }
  return { cases, seed };
}

function cloneWorldState(w: ReturnType<typeof createWorldState>) {
  const c = createWorldState(w.seed, w.config);
  c.time = w.time;
  c.factions = JSON.parse(JSON.stringify(w.factions));
  for (const f of Object.values(c.factions)) f.observedRoomsNextTick = new Set();
  for (const [k, r] of Object.entries(w.rooms)) {
    c.rooms[k] = { ...r, terrain: new Uint8Array(r.terrain), eventLog: [], visuals: {} };
  }
  c.creeps = JSON.parse(JSON.stringify(w.creeps));
  c.structures = JSON.parse(JSON.stringify(w.structures));
  c.sources = JSON.parse(JSON.stringify(w.sources));
  c.minerals = JSON.parse(JSON.stringify(w.minerals));
  c.constructionSites = JSON.parse(JSON.stringify(w.constructionSites));
  c.resources = JSON.parse(JSON.stringify(w.resources));
  c.tombstones = JSON.parse(JSON.stringify(w.tombstones));
  c.ruins = JSON.parse(JSON.stringify(w.ruins));
  c.intents = JSON.parse(JSON.stringify(w.intents));
  c.intentSeq = w.intentSeq;
  return c;
}

const BODIES = [
  ["attack", "move"],
  ["tough", "attack", "move"],
  ["ranged_attack", "move"],
  ["heal", "move"],
  ["work", "carry", "move"],
  ["work", "work", "carry", "move", "move"],
  ["attack", "ranged_attack", "heal", "move"],
  ["move", "move"],
  ["tough", "tough", "move"],
  [...Array(15).fill("work"), "carry", ...Array(4).fill("move")], // large 20-part upgrader (L3)
  [...Array(20).fill("tough"), ...Array(10).fill("attack"), ...Array(20).fill("move")], // 50-part max body
];

function generateRandomIntentsForTick(
  world: ReturnType<typeof createWorldState>,
  rng: () => number,
): void {
  const push = (factionId: string, kind: string, actorId: string, args: Record<string, any>) => {
    world.intents.push({ factionId, kind, actorId, args, seq: world.intentSeq++ });
  };

  const creeps = Object.values(world.creeps).filter((c) => !c.spawning);
  const sources = Object.values(world.sources);
  const ctrls = Object.values(world.structures).filter((s) => s.structureType === "controller");
  const sites = Object.values(world.constructionSites);
  const drops = Object.values(world.resources);
  const stores = Object.values(world.structures).filter((s) =>
    s.structureType === "spawn" || s.structureType === "extension" || s.structureType === "container" || s.structureType === "storage",
  );
  const damageableStructs = Object.values(world.structures).filter(
    (s) => s.hitsMax > 0 && s.structureType !== "controller",
  );

  for (const cr of creeps) {
    // Let fast emitNpcIntents and @screeps/engine pretick AI control NPCs head-to-head (N1, N2, N4)
    if (cr.ownerId === "Source Keeper" || cr.ownerId === "Invader") continue;
    if (rng() < 0.65) {
      push(cr.ownerId, "move", cr.id, { direction: 1 + Math.floor(rng() * 8) });
    }
    const actRoll = rng();
    const hasPart = (p: string) => cr.body.some((bp) => bp.type === p && bp.hits > 0);
    const sameRoom = (o: { pos: { roomName: string } }) => o.pos.roomName === cr.pos.roomName;

    if (hasPart("attack") && actRoll < 0.35) {
      const adj = creeps.filter((t) => t.id !== cr.id && t.ownerId !== cr.ownerId && sameRoom(t) && posRange(t.pos.x, t.pos.y, cr.pos.x, cr.pos.y) <= 1);
      if (adj.length > 0) push(cr.ownerId, "attack", cr.id, { targetId: adj[Math.floor(rng() * adj.length)].id });
    } else if (hasPart("ranged_attack") && actRoll < 0.45) {
      const near = creeps.filter((t) => t.id !== cr.id && t.ownerId !== cr.ownerId && sameRoom(t) && posRange(t.pos.x, t.pos.y, cr.pos.x, cr.pos.y) <= 3);
      if (near.length > 0) {
        if (rng() < 0.3) push(cr.ownerId, "ranged_mass_attack", cr.id, {});
        else push(cr.ownerId, "ranged_attack", cr.id, { targetId: near[Math.floor(rng() * near.length)].id });
      }
    } else if (hasPart("heal") && actRoll < 0.5) {
      const allies = creeps.filter((t) => t.ownerId === cr.ownerId && sameRoom(t) && posRange(t.pos.x, t.pos.y, cr.pos.x, cr.pos.y) <= 3);
      if (allies.length > 0) {
        const t = allies[Math.floor(rng() * allies.length)];
        if (posRange(t.pos.x, t.pos.y, cr.pos.x, cr.pos.y) <= 1) push(cr.ownerId, "heal", cr.id, { targetId: t.id });
        else push(cr.ownerId, "ranged_heal", cr.id, { targetId: t.id });
      }
    } else if (hasPart("work") && actRoll < 0.85) {
      const nearSrc = sources.find((s) => sameRoom(s) && posRange(s.pos.x, s.pos.y, cr.pos.x, cr.pos.y) <= 1);
      const nearCtrl = ctrls.find((c) => c.ownerId === cr.ownerId && sameRoom(c) && posRange(c.pos.x, c.pos.y, cr.pos.x, cr.pos.y) <= 3);
      const nearSite = sites.find((s) => s.ownerId === cr.ownerId && sameRoom(s) && posRange(s.pos.x, s.pos.y, cr.pos.x, cr.pos.y) <= 3);
      const nearRep = damageableStructs.find((s) => sameRoom(s) && s.hits < s.hitsMax && posRange(s.pos.x, s.pos.y, cr.pos.x, cr.pos.y) <= 3);
      const nearDis = damageableStructs.find((s) => s.ownerId !== cr.ownerId && sameRoom(s) && posRange(s.pos.x, s.pos.y, cr.pos.x, cr.pos.y) <= 1);
      if (nearCtrl && (cr.store.energy ?? 0) > 0 && rng() < 0.55) {
        push(cr.ownerId, "upgrade_controller", cr.id, { targetId: nearCtrl.id });
      } else if (nearSrc && rng() < 0.45) {
        push(cr.ownerId, "harvest", cr.id, { targetId: nearSrc.id });
      } else if (nearSite && (cr.store.energy ?? 0) > 0 && rng() < 0.35) {
        push(cr.ownerId, "build", cr.id, { targetId: nearSite.id });
      } else if (nearRep && (cr.store.energy ?? 0) > 0 && rng() < 0.25) {
        push(cr.ownerId, "repair", cr.id, { targetId: nearRep.id });
      } else if (nearDis && rng() < 0.25) {
        push(cr.ownerId, "dismantle", cr.id, { targetId: nearDis.id });
      }
    }

    // Logistics intents (transfer/withdraw/pickup/drop)
    if (hasPart("carry") && rng() < 0.25) {
      const logiRoll = rng();
      if (logiRoll < 0.3) {
        const drop = drops.find((d) => sameRoom(d) && posRange(d.pos.x, d.pos.y, cr.pos.x, cr.pos.y) <= 1);
        if (drop) push(cr.ownerId, "pickup", cr.id, { targetId: drop.id });
      } else if (logiRoll < 0.5 && (cr.store.energy ?? 0) > 0) {
        push(cr.ownerId, "drop", cr.id, { resourceType: "energy", amount: Math.min(cr.store.energy, 10) });
      } else if (logiRoll < 0.75 && (cr.store.energy ?? 0) > 0) {
        const st = stores.find((s) => sameRoom(s) && posRange(s.pos.x, s.pos.y, cr.pos.x, cr.pos.y) <= 1 && (s.store.energy ?? 0) < s.storeCapacity);
        if (st) push(cr.ownerId, "transfer", cr.id, { targetId: st.id, resourceType: "energy", amount: Math.min(cr.store.energy, 20) });
      } else {
        const st = stores.find((s) => sameRoom(s) && posRange(s.pos.x, s.pos.y, cr.pos.x, cr.pos.y) <= 1 && (s.store.energy ?? 0) > 0);
        if (st) push(cr.ownerId, "withdraw", cr.id, { targetId: st.id, resourceType: "energy", amount: Math.min(st.store.energy, 20) });
      }
    }
  }

  for (const s of Object.values(world.structures)) {
    if (s.structureType === "tower" && (s.store.energy ?? 0) >= 10 && rng() < 0.65) {
      const enemies = creeps.filter((c) => c.ownerId !== s.ownerId && c.pos.roomName === s.pos.roomName);
      if (enemies.length > 0) push(s.ownerId!, "tower_attack", s.id, { targetId: enemies[Math.floor(rng() * enemies.length)].id });
    } else if (s.structureType === "spawn" && !s.spawning && (s.store.energy ?? 0) >= 200 && rng() < 0.15) {
      push(s.ownerId!, "spawn_creep", s.id, { name: `fc_${world.time}_${s.id.slice(-3)}`, body: ["move", "carry", "work"] });
    }
  }
}

export async function runFuzzSuite(opts: FuzzOptions): Promise<FuzzResult> {
  const { cases, seed, quiet = false } = opts;
  const masterRng = createPrng(seed);
  if (!quiet) {
    console.log(`[sim:fuzz] Running ${cases} multi-tick 2-room cases (seed=${seed})`);
    console.log(`[sim:fuzz] ${formatExclusionsNotice()}`);
  }

  const startMs = performance.now();
  for (let ci = 0; ci < cases; ci++) {
    const caseSeed = Math.floor(masterRng() * 0xffffffff);
    const rng = createPrng(caseSeed);
    const ticks = 1 + Math.floor(rng() * 20); // multi-tick cases (1..20 ticks each)
    const fastWorld = createWorldState(caseSeed, { enableInvaders: false, enableKeepers: false, enableDecay: true });
    fastWorld.factions["blue"] = createFactionState("blue", "blue");
    fastWorld.factions["red"] = createFactionState("red", "red");

    const t1 = new Uint8Array(2500);
    const t2 = new Uint8Array(2500);
    for (let i = 0; i < 6; i++) {
      const wx = 8 + Math.floor(rng() * 10);
      const wy = 8 + Math.floor(rng() * 10);
      t1[wy * 50 + wx] = rng() < 0.5 ? 1 : 2;
    }
    ensureRoom(fastWorld, "W1N1", t1);
    ensureRoom(fastWorld, "W0N1", t2);

    const occupied = new Set<string>();
    const pickFree = (rn: string, terrain: Uint8Array, minX = 10, maxX = 15, minY = 10, maxY = 15) => {
      for (let a = 0; a < 80; a++) {
        const x = minX + Math.floor(rng() * (maxX - minX + 1));
        const y = minY + Math.floor(rng() * (maxY - minY + 1));
        const k = `${rn}:${x},${y}`;
        if ((terrain[y * 50 + x] & 1) === 0 && !occupied.has(k)) {
          occupied.add(k);
          return { x, y, roomName: rn };
        }
      }
      return { x: minX, y: minY, roomName: rn };
    };

    const archetype = rng();
    const ctrlLevel = rng() < 0.35 ? 8 : 2;
    const ctrlPos = pickFree("W1N1", t1, 10, 13, 10, 13);
    fastWorld.structures["ctrl1"] = {
      id: "ctrl1", structureType: "controller", ownerId: "blue", pos: ctrlPos,
      hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
      level: ctrlLevel, progress: 0, progressTotal: C.CONTROLLER_LEVELS[ctrlLevel] ?? 0, ticksToDowngrade: 15000,
    };
    const srcPos = pickFree("W1N1", t1, 10, 14, 10, 14);
    fastWorld.sources["src1"] = {
      id: "src1", pos: srcPos, energy: 3000, energyCapacity: 3000, ticksToRegeneration: 300, effects: [],
    };

    // Road + rampart + construction site (walkable road & non-walkable extension)
    const roadPos = pickFree("W1N1", t1, 10, 15, 10, 15);
    fastWorld.structures["road0"] = {
      id: "road0", structureType: "road", pos: roadPos, hits: 5000, hitsMax: 5000,
      store: {}, storeCapacity: 0, ticksToDecay: 1000, effects: [], notifyWhenAttacked: true,
    };
    occupied.delete(`W1N1:${roadPos.x},${roadPos.y}`);

    if (rng() < 0.5) {
      const sitePos = pickFree("W1N1", t1, 10, 15, 10, 15);
      fastWorld.constructionSites["cs0"] = {
        id: "cs0", ownerId: rng() < 0.5 ? "blue" : "red", pos: sitePos,
        structureType: rng() < 0.5 ? "extension" : "road", progress: 0, progressTotal: 3000,
      };
      occupied.delete(`W1N1:${sitePos.x},${sitePos.y}`);
    }
    if (rng() < 0.4) {
      const dp = pickFree("W1N1", t1, 10, 15, 10, 15);
      fastWorld.resources["drop0"] = { id: "drop0", pos: dp, resourceType: "energy", amount: 50 };
      occupied.delete(`W1N1:${dp.x},${dp.y}`);
    }
    if (rng() < 0.35) {
      const tp = pickFree("W1N1", t1, 10, 14, 10, 14);
      fastWorld.structures["tw1"] = {
        id: "tw1", structureType: "tower", ownerId: "blue", pos: tp,
        hits: 3000, hitsMax: 3000, store: { energy: 500 }, storeCapacity: 1000, effects: [], notifyWhenAttacked: true,
      };
    }
    if (rng() < 0.25) {
      const spPos = pickFree("W1N1", t1, 10, 14, 10, 14);
      fastWorld.structures["sp1"] = {
        id: "sp1", structureType: "spawn", ownerId: "blue", name: "Spawn1", pos: spPos,
        hits: 5000, hitsMax: 5000, store: { energy: 300 }, storeCapacity: 300, effects: [], notifyWhenAttacked: true,
      };
    }

    const rampCoords = new Set<string>();
    const rc = Math.floor(rng() * 2);
    for (let r = 0; r < rc; r++) {
      let rp = pickFree("W1N1", t1, 10, 15, 10, 15);
      if (rampCoords.has(`${rp.x},${rp.y}`)) continue;
      rampCoords.add(`${rp.x},${rp.y}`);
      const rpOwner = rng() < 0.7 ? "blue" : "red";
      fastWorld.structures[`ramp_${r}`] = {
        id: `ramp_${r}`, structureType: "rampart", ownerId: rpOwner, pos: rp,
        hits: 500 + Math.floor(rng() * 1000), hitsMax: rpOwner === "blue" ? (C.RAMPART_HITS_MAX[ctrlLevel] ?? 0) : 0, store: {}, storeCapacity: 0,
        isPublic: rng() < 0.5, ticksToDecay: 100, effects: [], notifyWhenAttacked: true,
      };
      occupied.delete(`W1N1:${rp.x},${rp.y}`);
    }

    let swapIds: { a: string; b: string; c: string } | null = null;
    if (archetype < 0.25) {
      // Border crossing archetype (M1, M2, M3): creeps on/beside W1N1:48/49 & W0N1:0/1
      spawnCreepRecord(fastWorld, {
        name: "b_exit", ownerId: "blue", pos: { x: 48, y: 25, roomName: "W1N1" },
        body: ["work", "work", "move"],
      });
      spawnCreepRecord(fastWorld, {
        name: "r_exit", ownerId: "red", pos: { x: 1, y: 25, roomName: "W0N1" },
        body: ["move"],
      });
    } else if (archetype < 0.45 && ctrlLevel === 8) {
      // L3 archetype: 3x 15-WORK upgraders beside RCL 8 controller
      for (let u = 0; u < 3; u++) {
        const up = pickFree("W1N1", t1, Math.max(0, ctrlPos.x - 2), Math.min(49, ctrlPos.x + 2), Math.max(0, ctrlPos.y - 2), Math.min(49, ctrlPos.y + 2));
        const cr = spawnCreepRecord(fastWorld, {
          name: `upg_${u}`, ownerId: "blue", pos: up,
          body: [...Array(15).fill("work"), "carry", "move"],
        });
        cr.store.energy = 50;
      }
    } else if (archetype >= 0.45 && archetype < 0.55) {
      // Swap priority archetype (M5): slow A & B swap while faster C contests B's tile
      t1[30 * 50 + 30] = 0;
      t1[30 * 50 + 31] = 0;
      t1[31 * 50 + 31] = 0;
      const swA = spawnCreepRecord(fastWorld, { name: "swA", ownerId: "blue", pos: { x: 30, y: 30, roomName: "W1N1" }, body: ["work", "work", "move"] });
      const swB = spawnCreepRecord(fastWorld, { name: "swB", ownerId: "blue", pos: { x: 31, y: 30, roomName: "W1N1" }, body: ["move"] });
      const swC = spawnCreepRecord(fastWorld, { name: "swC", ownerId: "blue", pos: { x: 31, y: 31, roomName: "W1N1" }, body: ["move", "move"] });
      swapIds = { a: swA.id, b: swB.id, c: swC.id };
    } else if (archetype >= 0.55 && archetype < 0.72) {
      // Group 1 squad fight archetype (C5, C6, C7, M8, L6): boosted 50-part squads, towers on both sides, ramparts
      if (!fastWorld.structures["tw1"]) {
        fastWorld.structures["tw1"] = {
          id: "tw1", structureType: "tower", ownerId: "blue", pos: { x: 20, y: 20, roomName: "W1N1" },
          hits: 3000, hitsMax: 3000, store: { energy: 1000 }, storeCapacity: 1000, effects: [], notifyWhenAttacked: true,
        };
      }
      fastWorld.structures["tw_red"] = {
        id: "tw_red", structureType: "tower", ownerId: "red", pos: { x: 26, y: 20, roomName: "W1N1" },
        hits: 3000, hitsMax: 3000, store: { energy: 1000 }, storeCapacity: 1000, effects: [], notifyWhenAttacked: true,
      };
      fastWorld.structures["sq_ramp_b"] = {
        id: "sq_ramp_b", structureType: "rampart", ownerId: "blue", pos: { x: 22, y: 20, roomName: "W1N1" },
        hits: 2000, hitsMax: C.RAMPART_HITS_MAX[ctrlLevel] ?? 0, store: {}, storeCapacity: 0, isPublic: rng() < 0.5, ticksToDecay: 100, effects: [], notifyWhenAttacked: true,
      };
      fastWorld.structures["sq_ramp_r"] = {
        id: "sq_ramp_r", structureType: "rampart", ownerId: "red", pos: { x: 24, y: 20, roomName: "W1N1" },
        hits: 2000, hitsMax: 0, store: {}, storeCapacity: 0, isPublic: rng() < 0.5, ticksToDecay: 100, effects: [], notifyWhenAttacked: true,
      };
      spawnCreepRecord(fastWorld, {
        name: "sq_b", ownerId: "blue", pos: { x: 22, y: 20, roomName: "W1N1" },
        body: [...Array(10).fill("tough"), ...Array(20).fill("attack"), ...Array(10).fill("heal"), ...Array(10).fill("move")],
        boosts: { tough: "XGHO2", attack: "XUH2O", heal: "XLHO2", move: "XZHO2" },
      });
      spawnCreepRecord(fastWorld, {
        name: "sq_r", ownerId: "red", pos: { x: 23, y: 20, roomName: "W1N1" },
        body: [...Array(10).fill("tough"), ...Array(20).fill("ranged_attack"), ...Array(10).fill("heal"), ...Array(10).fill("move")],
        boosts: { tough: "XGHO2", ranged_attack: "XKHO2", heal: "XLHO2", move: "XZHO2" },
      });
      const bExt = spawnCreepRecord(fastWorld, {
        name: "sq_bp", ownerId: "blue", pos: { x: 21, y: 20, roomName: "W1N1" },
        body: ["work", "work", "work", "work", "carry"],
        boosts: { work: "XLH2O", carry: "XKH2O" },
      });
      bExt.store.energy = 100;
      if (rng() < 0.15) {
        fastWorld.structures["ctrl1"].safeMode = 50;
      }
    } else if (archetype >= 0.72 && archetype < 0.84) {
      // Group 2 Keeper Lair + Source Keeper archetype (N1, N2)
      fastWorld.config.enableKeepers = true;
      fastWorld.structures["lair1"] = {
        id: "lair1", structureType: "keeperLair", ownerId: "Source Keeper",
        pos: { x: 14, y: 14, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
      };
      const k = spawnCreepRecord(fastWorld, {
        name: "Keeperlair1", ownerId: "Source Keeper", pos: { x: 14, y: 14, roomName: "W1N1" },
        body: [...Array(17).fill("tough"), ...Array(13).fill("move"), ...Array(10).fill("attack"), ...Array(10).fill("ranged_attack")],
        lairId: "lair1",
      });
      if (rng() < 0.5) k.hits = 4900;
      spawnCreepRecord(fastWorld, {
        name: "victim_b", ownerId: "blue", pos: { x: 15, y: 14, roomName: "W1N1" },
        body: ["tough", "tough", "move", "attack"],
      });
      if (rng() < 0.6) {
        spawnCreepRecord(fastWorld, {
          name: "victim_b2", ownerId: "blue", pos: { x: 14, y: 15, roomName: "W1N1" },
          body: ["tough", "move"],
        });
      }
    } else if (archetype >= 0.84 && archetype < 0.90) {
      // Group 2 Level 0 Invader Core archetype (N4)
      fastWorld.config.enableInvaders = true;
      delete fastWorld.structures["sp1"];
      delete fastWorld.structures["ctrl1"].ownerId;
      fastWorld.structures["ctrl1"].level = 0;
      fastWorld.structures["ctrl1"].progress = 0;
      fastWorld.structures["core0"] = {
        id: "core0", structureType: "invaderCore", ownerId: "Invader", level: 0,
        pos: { x: 14, y: 14, roomName: "W1N1" }, hits: 100000, hitsMax: 100000, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
      };
      spawnCreepRecord(fastWorld, { name: "b_obs", ownerId: "blue", pos: { x: 20, y: 20, roomName: "W1N1" }, body: ["move"] });
    } else {
      const creepCount = 2 + Math.floor(rng() * 6);
      for (let k = 0; k < creepCount; k++) {
        const pos = pickFree("W1N1", t1, 10, 15, 10, 15);
        const ownerId = k % 2 === 0 ? "blue" : "red";
        const body = BODIES[Math.floor(rng() * BODIES.length)];
        const cr = spawnCreepRecord(fastWorld, { name: `c_${k}`, ownerId, pos, body });
        if (body.includes("carry")) cr.store.energy = Math.floor(rng() * 50);
      }
    }

    const refWorld = cloneWorldState(fastWorld);

    for (let t = 0; t < ticks; t++) {
      if (t === 0 && swapIds) {
        fastWorld.intents.push({ factionId: "blue", kind: "move", actorId: swapIds.a, args: { direction: C.RIGHT }, seq: fastWorld.intentSeq++ });
        fastWorld.intents.push({ factionId: "blue", kind: "move", actorId: swapIds.b, args: { direction: C.LEFT }, seq: fastWorld.intentSeq++ });
        fastWorld.intents.push({ factionId: "blue", kind: "move", actorId: swapIds.c, args: { direction: C.TOP }, seq: fastWorld.intentSeq++ });
      } else {
        generateRandomIntentsForTick(fastWorld, rng);
      }
      const intentsCopy = JSON.parse(JSON.stringify(fastWorld.intents));

      const activeRooms = new Set<string>();
      for (const c of Object.values(refWorld.creeps)) activeRooms.add(c.pos.roomName);
      for (const s of Object.values(refWorld.structures)) if (s.ownerId) activeRooms.add(s.pos.roomName);
      for (const cs of Object.values(refWorld.constructionSites)) activeRooms.add(cs.pos.roomName);

      const refResults: Array<{ rn: string; refObjects: Record<string, any> }> = [];
      for (const rn of activeRooms) {
        const refObjects = await runRefereeTickForRoom(refWorld, rn, intentsCopy);
        refResults.push({ rn, refObjects });
      }
      refWorld.time += 1;
      const moves: InterRoomMove[] = [];
      for (const { rn, refObjects } of refResults) {
        moves.push(...applyRefereeObjectsToWorld(refWorld, rn, refObjects, intentsCopy));
      }
      if (moves.length > 0) applyInterRoomMoves(refWorld, moves);

      resolveTick(fastWorld);

      // Compare all active rooms between fastWorld and refWorld (via synthetic refObjects)
      const diffs: RuleDiff[] = [];
      let exitedOutOfWorld = false;
      for (const rn of activeRooms) {
        const r = refResults.find((x) => x.rn === rn);
        if (!r) continue;
        // Build pre-move creep id list not needed because we compare against refResults AFTER interRoom
        const d = diffRoomStates(fastWorld, r.refObjects, rn, refWorld.time - 1, undefined, intentsCopy);
        // Filter out benign cross-room entries caused by multi-room fast vs single-room snapshot
        for (const item of d) {
          if (item.field === "alive" && item.fastValue === true && item.refValue === false) {
            const fc = fastWorld.creeps[item.objectId];
            if (fc && Object.values(refWorld.creeps).some((rc) => rc.name === fc.name)) continue;
          }
          // Ignore single-room referee exiting north/south/east/west into a room outside this 2-room world
          if (item.field === "pos" && typeof item.refValue === "string") {
            const refRn = item.refValue.split(":")[0];
            if (refRn && !fastWorld.rooms[refRn]) {
              exitedOutOfWorld = true;
              continue;
            }
          }
          diffs.push(item);
        }
      }
      if (exitedOutOfWorld && diffs.length === 0) break;

      if (diffs.length > 0) {
        const failure = {
          seed,
          caseIndex: ci,
          caseSeed,
          tick: refWorld.time - 1,
          diffs,
          creeps: Object.values(fastWorld.creeps).map((c) => ({ id: c.id, owner: c.ownerId, pos: c.pos, bodyLen: c.body.length, fatigue: c.fatigue, energy: c.store.energy })),
          intents: intentsCopy.map((i: any) => ({ f: i.factionId, k: i.kind, a: i.actorId, args: i.args })),
        };
        if (!quiet) console.error(JSON.stringify({ status: "DIFF_FOUND", ...failure }, null, 2));
        return { passed: false, casesRun: ci + 1, elapsedSec: (performance.now() - startMs) / 1000, failure };
      }

      // Keep fastWorld and refWorld synced on auto-generated IDs (creeps, dropped resources, sites, structures)
      // so random intents generated on the next tick target the exact same object on both engines.
      for (const fc of Object.values(fastWorld.creeps)) {
        if (!refWorld.creeps[fc.id]) {
          const match = Object.values(refWorld.creeps).find((rc) => rc.name === fc.name && rc.ownerId === fc.ownerId);
          if (match) {
            delete refWorld.creeps[match.id];
            match.id = fc.id;
            refWorld.creeps[fc.id] = match;
          }
        }
      }
      for (const fr of Object.values(fastWorld.resources)) {
        if (!refWorld.resources[fr.id]) {
          const match = Object.values(refWorld.resources).find(
            (rr) => rr.pos.roomName === fr.pos.roomName && rr.pos.x === fr.pos.x && rr.pos.y === fr.pos.y && rr.resourceType === fr.resourceType,
          );
          if (match) {
            delete refWorld.resources[match.id];
            match.id = fr.id;
            refWorld.resources[fr.id] = match;
          }
        }
      }
      for (const fs of Object.values(fastWorld.constructionSites)) {
        if (!refWorld.constructionSites[fs.id]) {
          const match = Object.values(refWorld.constructionSites).find(
            (rs) => rs.pos.roomName === fs.pos.roomName && rs.pos.x === fs.pos.x && rs.pos.y === fs.pos.y && rs.structureType === fs.structureType,
          );
          if (match) {
            delete refWorld.constructionSites[match.id];
            match.id = fs.id;
            refWorld.constructionSites[fs.id] = match;
          }
        }
      }
      for (const fst of Object.values(fastWorld.structures)) {
        if (!refWorld.structures[fst.id]) {
          const match = Object.values(refWorld.structures).find(
            (rs) => rs.pos.roomName === fst.pos.roomName && rs.pos.x === fst.pos.x && rs.pos.y === fst.pos.y && rs.structureType === fst.structureType,
          );
          if (match) {
            delete refWorld.structures[match.id];
            match.id = fst.id;
            refWorld.structures[fst.id] = match;
          }
        }
      }
    }
  }

  const elapsedSec = Number(((performance.now() - startMs) / 1000).toFixed(2));
  if (!quiet) {
    console.log(`[sim:fuzz] PASS: ${cases} multi-tick 2-room cases matched @screeps/engine@4.4.4 with 0 diffs in ${elapsedSec}s`);
  }
  return { passed: true, casesRun: cases, elapsedSec };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const { cases, seed } = parseArgs(process.argv.slice(2));
  runFuzzSuite({ cases, seed })
    .then((res) => process.exit(res.passed ? 0 : 1))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
