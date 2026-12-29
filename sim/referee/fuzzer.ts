// sim/referee/fuzzer.ts — Differential fuzzer comparing Fast Engine vs @screeps/engine@4.4.4.
// Multi-tick (1..20 ticks per case), 2 connected rooms (W1N1 <-> W0N1), covering
// Must rules C1..C4, M1..M7, L3, plus logistics, work, sites, roads, swamps, swaps, rings, spawning.
// Usage: npm run sim:fuzz -- --cases 5000 --seed 1

import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { createPrng } from "../engine/prng.ts";
import { createFactionState, createWorldState, ensureRoom, spawnCreepRecord, type CreepState } from "../engine/worldState.ts";
import { resolveTick, TEST_MUTATIONS, setTestMutation, type TestMutation } from "../engine/tickResolver.ts";
import { findNearestName } from "../scenarios/validation.ts";
import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import { posRange } from "../engine/coords.ts";
import {
  applyInterRoomMoves,
  applyRefereeObjectsToWorld,
  diffRoomStates,
  runRefereeMarketTick,
  runRefereePowerTick,
  runRefereeTickForRoom,
  type InterRoomMove,
  type RuleDiff,
} from "./converter.ts";
import { formatExclusionsNotice } from "./exclusions.ts";

export interface FuzzOptions {
  cases: number;
  seed: number;
  quiet?: boolean;
  mutation?: TestMutation;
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

const KNOWN_FUZZ_FLAGS = new Set(["cases", "seed", "mutation", "list-mutations", "quiet"]);
const TEST_MUTATION_SET = new Set<string>(TEST_MUTATIONS);

function parseArgs(argv: string[]): {
  cases: number;
  seed: number;
  mutation?: TestMutation;
  listMutations: boolean;
  quiet: boolean;
} {
  let cases = 5000;
  let seed: number | undefined;
  let mutation: TestMutation | undefined;
  let listMutations = false;
  let quiet = false;
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok.startsWith("--")) {
      throw new Error(`Unexpected positional argument '${tok}'. Usage: npm run sim:fuzz -- [--cases N] [--seed N] [--mutation NAME] [--list-mutations] [--quiet]`);
    }
    const eq = tok.indexOf("=");
    const flag = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
    const inlineVal = eq >= 0 ? tok.slice(eq + 1) : undefined;
    if (!KNOWN_FUZZ_FLAGS.has(flag)) {
      const nearest = findNearestName(flag, KNOWN_FUZZ_FLAGS);
      throw new Error(`Unknown flag '--${flag}'.${nearest ? ` Did you mean '--${nearest}'?` : ` Valid flags: --${Array.from(KNOWN_FUZZ_FLAGS).join(", --")}`}`);
    }
    if (flag === "list-mutations") {
      listMutations = true;
      continue;
    }
    if (flag === "quiet") {
      quiet = true;
      continue;
    }
    const val = inlineVal !== undefined ? inlineVal : argv[++i];
    if (val === undefined || val === "") {
      throw new Error(`Flag '--${flag}' requires a value.`);
    }
    if (flag === "cases") {
      const n = Number(val);
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`Invalid --cases '${val}': expected a positive integer.`);
      }
      cases = n;
    } else if (flag === "seed") {
      const n = Number(val);
      if (!Number.isInteger(n) || !Number.isFinite(n)) {
        throw new Error(`Invalid --seed '${val}': expected a finite integer.`);
      }
      seed = n;
    } else if (flag === "mutation") {
      if (!TEST_MUTATION_SET.has(val)) {
        const nearest = findNearestName(val, TEST_MUTATIONS);
        throw new Error(`Unknown --mutation '${val}'.${nearest ? ` Did you mean '${nearest}'?` : " Use --list-mutations to see valid names."}`);
      }
      mutation = val as TestMutation;
    }
  }
  const finalSeed = seed !== undefined ? seed : (randomBytes(4).readUInt32BE(0) || 1);
  return { cases, seed: finalSeed, mutation, listMutations, quiet };
}

function setCreepHitsConsistent(creep: CreepState, hits: number): void {
  const clamped = Math.max(1, Math.min(creep.hitsMax, hits));
  creep.hits = clamped;
  let rem = clamped;
  for (let i = creep.body.length - 1; i >= 0; i--) {
    if (rem > 100) {
      creep.body[i].hits = 100;
      rem -= 100;
    } else {
      creep.body[i].hits = rem;
      rem = 0;
    }
  }
}

function cloneEffects(effs: Array<{ effect: number; level?: number; ticksRemaining: number }>) {
  if (!effs || effs.length === 0) return [];
  const out = new Array(effs.length);
  for (let i = 0; i < effs.length; i++) out[i] = { ...effs[i] };
  return out;
}

function cloneWorldState(w: ReturnType<typeof createWorldState>) {
  const c = createWorldState(w.seed, w.config);
  c.time = w.time;
  c.intentSeq = w.intentSeq;
  for (const k in w.factions) {
    const f = w.factions[k];
    c.factions[k] = {
      ...f,
      allyIds: f.allyIds.slice(),
      gcl: { ...f.gcl },
      gpl: { ...f.gpl },
      segments: { ...f.segments },
      activeSegments: f.activeSegments.slice(),
      publicSegments: f.publicSegments.slice(),
      activeForeignSegmentRequest: f.activeForeignSegmentRequest ? { ...f.activeForeignSegmentRequest } : null,
      foreignSegment: f.foreignSegment ? { ...f.foreignSegment } : null,
      observedRoomsNextTick: new Set(),
      botConsoleLogs: [],
      botConsoleDropped: 0,
      botErrors: [],
      notifyCalls: [],
      ledger: { ...f.ledger },
    };
  }
  for (const k in w.rooms) {
    const r = w.rooms[k];
    c.rooms[k] = { ...r, terrain: new Uint8Array(r.terrain), eventLog: [], visuals: {} };
  }
  for (const k in w.creeps) {
    const cr = w.creeps[k];
    c.creeps[k] = {
      ...cr,
      pos: { ...cr.pos },
      body: cr.body.map((p) => ({ ...p })),
      store: { ...cr.store },
      effects: cloneEffects(cr.effects),
    };
  }
  for (const k in w.powerCreeps) {
    const pc = w.powerCreeps[k];
    const powers: Record<number, { level: number; cooldown: number }> = {};
    for (const pk in pc.powers) powers[Number(pk)] = { ...pc.powers[Number(pk)] };
    c.powerCreeps[k] = {
      ...pc,
      pos: pc.pos ? { ...pc.pos } : null,
      store: { ...pc.store },
      powers,
      effects: cloneEffects(pc.effects),
    };
  }
  for (const k in w.structures) {
    const s = w.structures[k];
    c.structures[k] = {
      ...s,
      pos: { ...s.pos },
      store: { ...s.store },
      effects: cloneEffects(s.effects),
      spawning: s.spawning
        ? { ...s.spawning, body: s.spawning.body.slice(), directions: s.spawning.directions?.slice() }
        : s.spawning,
      reservation: s.reservation ? { ...s.reservation } : s.reservation,
      sign: s.sign ? { ...s.sign } : undefined,
      destination: s.destination ? { ...s.destination } : undefined,
    };
  }
  for (const k in w.sources) {
    const s = w.sources[k];
    c.sources[k] = { ...s, pos: { ...s.pos }, effects: cloneEffects(s.effects) };
  }
  for (const k in w.minerals) {
    const m = w.minerals[k];
    c.minerals[k] = { ...m, pos: { ...m.pos }, effects: cloneEffects(m.effects) };
  }
  for (const k in w.deposits) {
    const d = w.deposits[k];
    c.deposits[k] = { ...d, pos: { ...d.pos } };
  }
  for (const k in w.constructionSites) {
    const cs = w.constructionSites[k];
    c.constructionSites[k] = { ...cs, pos: { ...cs.pos } };
  }
  for (const k in w.resources) {
    const r = w.resources[k];
    c.resources[k] = { ...r, pos: { ...r.pos } };
  }
  for (const k in w.tombstones) {
    const t = w.tombstones[k];
    c.tombstones[k] = { ...t, pos: { ...t.pos }, store: { ...t.store } };
  }
  for (const k in w.ruins) {
    const ru = w.ruins[k];
    c.ruins[k] = { ...ru, pos: { ...ru.pos }, store: { ...ru.store } };
  }
  for (const k in w.nukes) {
    const n = w.nukes[k];
    c.nukes[k] = { ...n, pos: { ...n.pos } };
  }
  c.intents = w.intents.map((it) => ({ ...it, args: { ...it.args } }));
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
  const minerals = Object.values(world.minerals);
  const deposits = Object.values(world.deposits);
  const ctrls = Object.values(world.structures).filter((s) => s.structureType === "controller");
  const sites = Object.values(world.constructionSites);
  const drops = Object.values(world.resources);
  const stores = Object.values(world.structures).filter((s) =>
    s.structureType === "spawn" || s.structureType === "extension" || s.structureType === "container" || s.structureType === "storage",
  );
  const allStructs = Object.values(world.structures);
  const powerCreeps = Object.values(world.powerCreeps).filter((pc) => Boolean(pc.pos));
  const damageableStructs = allStructs.filter(
    (s) => s.hitsMax > 0 && Boolean(C.CONSTRUCTION_COST[s.structureType]),
  );
  const extensions = allStructs.filter((s) => s.structureType === "extension");
  const extractors = allStructs.filter((s) => s.structureType === "extractor");
  const factories = allStructs.filter((s) => s.structureType === "factory");
  const observers = allStructs.filter((s) => s.structureType === "observer");
  const powerSpawns = allStructs.filter((s) => s.structureType === "powerSpawn");
  const powerBanks = allStructs.filter((s) => s.structureType === "powerBank");
  const storages = allStructs.filter((s) => s.structureType === "storage");

  for (const cr of creeps) {
    // Let fast emitNpcIntents and @screeps/engine pretick AI control NPCs head-to-head (N1, N2, N4, N5)
    if (cr.ownerId === "Source Keeper" || cr.ownerId === "Invader") continue;
    if (cr.name === "r_foe" && cr.pos.x === 19 && cr.pos.y === 18 && rng() < 0.7) {
      push(cr.ownerId, "move", cr.id, { direction: 7 });
    } else if (rng() < 0.65) {
      push(cr.ownerId, "move", cr.id, { direction: 1 + Math.floor(rng() * 8) });
    }
    const actRoll = rng();
    const hasPart = (p: string) => cr.body.some((bp) => bp.type === p && bp.hits > 0);
    const sameRoom = (o: { pos: { roomName: string } }) => o.pos.roomName === cr.pos.roomName;
    if (rng() < 0.08) {
      const friend = creeps.find(
        (t) => t.id !== cr.id && t.ownerId === cr.ownerId && sameRoom(t) && posRange(t.pos.x, t.pos.y, cr.pos.x, cr.pos.y) === 1,
      );
      if (friend) {
        push(cr.ownerId, "pull", cr.id, { targetId: friend.id });
        if (rng() < 0.65) {
          push(friend.ownerId, "move_follow", friend.id, { targetId: cr.id });
        }
      }
    }

    if (hasPart("attack") && actRoll < 0.35) {
      const adj = creeps.filter((t) => t.id !== cr.id && t.ownerId !== cr.ownerId && sameRoom(t) && posRange(t.pos.x, t.pos.y, cr.pos.x, cr.pos.y) <= 1);
      const adjStructs = allStructs.filter((s) => s.ownerId !== cr.ownerId && sameRoom(s) && posRange(s.pos.x, s.pos.y, cr.pos.x, cr.pos.y) <= 1);
      if (adj.length > 0 && (adjStructs.length === 0 || rng() < 0.7)) {
        push(cr.ownerId, "attack", cr.id, { targetId: adj[Math.floor(rng() * adj.length)].id });
      } else if (adjStructs.length > 0) {
        push(cr.ownerId, "attack", cr.id, { targetId: adjStructs[Math.floor(rng() * adjStructs.length)].id });
      }
    } else if (hasPart("ranged_attack") && actRoll < 0.45) {
      const nearCreeps = creeps.filter((t) => t.id !== cr.id && t.ownerId !== cr.ownerId && sameRoom(t) && posRange(t.pos.x, t.pos.y, cr.pos.x, cr.pos.y) <= 3);
      const nearPcs = powerCreeps.filter((pc) => pc.pos && pc.ownerId !== cr.ownerId && pc.pos.roomName === cr.pos.roomName && posRange(pc.pos.x, pc.pos.y, cr.pos.x, cr.pos.y) <= 3);
      const nearStructs = allStructs.filter((s) => s.ownerId !== cr.ownerId && sameRoom(s) && posRange(s.pos.x, s.pos.y, cr.pos.x, cr.pos.y) <= 3);
      if (nearCreeps.length > 0 || nearPcs.length > 0 || nearStructs.length > 0) {
        if (rng() < 0.45) {
          push(cr.ownerId, "ranged_mass_attack", cr.id, {});
        } else {
          const targets = [...nearCreeps, ...nearPcs, ...nearStructs];
          push(cr.ownerId, "ranged_attack", cr.id, { targetId: targets[Math.floor(rng() * targets.length)].id });
        }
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
      const nearMin = minerals.find((m) => {
        if (!sameRoom(m) || m.mineralAmount <= 0 || posRange(m.pos.x, m.pos.y, cr.pos.x, cr.pos.y) > 1) return false;
        const ext = extractors.find((e) => e.pos.roomName === m.pos.roomName && e.pos.x === m.pos.x && e.pos.y === m.pos.y);
        return Boolean(ext && (!ext.ownerId || ext.ownerId === cr.ownerId) && (ext.cooldown ?? 0) === 0);
      });
      const nearDep = deposits.find((d) => sameRoom(d) && d.cooldown === 0 && posRange(d.pos.x, d.pos.y, cr.pos.x, cr.pos.y) <= 1);
      const nearCtrl = ctrls.find((c) => c.ownerId === cr.ownerId && sameRoom(c) && posRange(c.pos.x, c.pos.y, cr.pos.x, cr.pos.y) <= 3);
      const nearSite = sites.find((s) => s.ownerId === cr.ownerId && sameRoom(s) && posRange(s.pos.x, s.pos.y, cr.pos.x, cr.pos.y) <= 3);
      const nearRep = damageableStructs.find((s) => sameRoom(s) && s.hits < s.hitsMax && posRange(s.pos.x, s.pos.y, cr.pos.x, cr.pos.y) <= 3);
      const nearDisList = allStructs.filter((s) => s.ownerId !== cr.ownerId && sameRoom(s) && posRange(s.pos.x, s.pos.y, cr.pos.x, cr.pos.y) <= 1);
      if (nearDep && rng() < 0.5) {
        push(cr.ownerId, "harvest", cr.id, { targetId: nearDep.id });
      } else if (nearMin && rng() < 0.45) {
        push(cr.ownerId, "harvest", cr.id, { targetId: nearMin.id });
      } else if (nearCtrl && (cr.store.energy ?? 0) > 0 && rng() < 0.55) {
        push(cr.ownerId, "upgrade_controller", cr.id, { targetId: nearCtrl.id });
      } else if (nearSrc && rng() < 0.45) {
        push(cr.ownerId, "harvest", cr.id, { targetId: nearSrc.id });
      } else if (nearSite && (cr.store.energy ?? 0) > 0 && rng() < 0.35) {
        push(cr.ownerId, "build", cr.id, { targetId: nearSite.id });
      } else if (nearRep && (cr.store.energy ?? 0) > 0 && rng() < 0.25) {
        push(cr.ownerId, "repair", cr.id, { targetId: nearRep.id });
      } else if (nearDisList.length > 0 && rng() < 0.25) {
        push(cr.ownerId, "dismantle", cr.id, { targetId: nearDisList[Math.floor(rng() * nearDisList.length)].id });
      }
    }

    if (hasPart("claim") && rng() < 0.92) {
      const adjCtrl = ctrls.find((c) => sameRoom(c) && posRange(c.pos.x, c.pos.y, cr.pos.x, cr.pos.y) <= 1);
      if (adjCtrl) {
        const crRoll = rng();
        if (adjCtrl.reservation && adjCtrl.reservation.ownerId === cr.ownerId && adjCtrl.reservation.ticksToEnd >= 4990 && crRoll < 0.75) {
          push(cr.ownerId, "reserve_controller", cr.id, { targetId: adjCtrl.id });
        } else if (crRoll < 0.34) push(cr.ownerId, "attack_controller", cr.id, { targetId: adjCtrl.id });
        else if (crRoll < 0.67) push(cr.ownerId, "reserve_controller", cr.id, { targetId: adjCtrl.id });
        else push(cr.ownerId, "claim_controller", cr.id, { targetId: adjCtrl.id });
      }
    }

    if (rng() < 0.04) {
      push(cr.ownerId, "suicide", cr.id, {});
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

  const links = allStructs.filter((s) => s.structureType === "link");
  const towers = allStructs.filter((s) => s.structureType === "tower");
  const spawns = allStructs.filter((s) => s.structureType === "spawn");
  const wallsAndRamparts = allStructs.filter((s) => s.structureType === "rampart" || s.structureType === "constructedWall");

  for (const s of allStructs) {
    if (s.ownerId === "Invader" || s.ownerId === "Source Keeper") continue;
    if (s.structureType === "tower" && (s.store.energy ?? 0) >= 10 && rng() < 0.65) {
      const enemies = creeps.filter((c) => c.ownerId !== s.ownerId && c.pos.roomName === s.pos.roomName);
      const enemyStructs = allStructs.filter((st) => st.id !== s.id && st.ownerId !== s.ownerId && st.pos.roomName === s.pos.roomName);
      if (enemies.length > 0 && (enemyStructs.length === 0 || rng() < 0.7)) {
        push(s.ownerId!, "tower_attack", s.id, { targetId: enemies[Math.floor(rng() * enemies.length)].id });
      } else if (enemyStructs.length > 0) {
        push(s.ownerId!, "tower_attack", s.id, { targetId: enemyStructs[Math.floor(rng() * enemyStructs.length)].id });
      }
    } else if (s.structureType === "spawn" && !s.spawning) {
      const adjOwn = creeps.filter((c) => c.ownerId === s.ownerId && c.pos.roomName === s.pos.roomName && posRange(c.pos.x, c.pos.y, s.pos.x, s.pos.y) <= 1);
      if (adjOwn.length > 0 && rng() < 0.45) {
        push(s.ownerId!, "renew_creep", s.id, { targetId: adjOwn[Math.floor(rng() * adjOwn.length)].id });
      } else if (adjOwn.length > 0 && rng() < 0.12) {
        push(s.ownerId!, "recycle_creep", s.id, { targetId: adjOwn[Math.floor(rng() * adjOwn.length)].id });
      } else if ((s.store.energy ?? 0) >= 200 && rng() < 0.35) {
        const roomExts = extensions.filter((e) => e.ownerId === s.ownerId && e.pos.roomName === s.pos.roomName);
        const energyStructures = roomExts.length > 0 && rng() < 0.6
          ? [...roomExts.slice().reverse().map((e) => e.id), s.id]
          : undefined;
        const totalEnergy = (s.store.energy ?? 0) + roomExts.reduce((sum, e) => sum + (e.store.energy ?? 0), 0);
        const body = totalEnergy >= 650 && rng() < 0.25 ? ["claim", "move"] : ["move", "carry", "work"];
        push(s.ownerId!, "spawn_creep", s.id, {
          name: `fc_${world.time}_${s.id.slice(-3)}`,
          body,
          ...(energyStructures ? { energyStructures } : {}),
        });
      }
    } else if (s.structureType === "rampart" && s.ownerId && rng() < 0.55) {
      push(s.ownerId, "rampart_set_public", s.id, { isPublic: rng() < 0.5 });
    } else if (s.structureType === "link" && s.ownerId && (s.cooldown ?? 0) <= 0 && (s.store.energy ?? 0) > 0 && rng() < 0.75) {
      const otherLinks = links.filter((l) => l.id !== s.id && l.ownerId === s.ownerId && l.pos.roomName === s.pos.roomName);
      if (otherLinks.length > 0) {
        const dst = otherLinks[Math.floor(rng() * otherLinks.length)];
        const amt = rng() < 0.5 ? (s.store.energy ?? 0) : 1 + Math.floor(rng() * (s.store.energy ?? 1));
        push(s.ownerId, "link_transfer", s.id, { targetId: dst.id, amount: amt });
      }
    } else if (s.structureType === "lab" && s.ownerId && rng() < 0.8) {
      const adjCreeps = creeps.filter((c) => c.pos.roomName === s.pos.roomName && posRange(c.pos.x, c.pos.y, s.pos.x, s.pos.y) <= 1);
      if (adjCreeps.length > 0) {
        const cr = adjCreeps[Math.floor(rng() * adjCreeps.length)];
        const hasBoost = cr.body.some((p) => Boolean(p.boost));
        const hasMineral = Object.keys(s.store).some((k) => k !== "energy" && (s.store[k] ?? 0) >= C.LAB_BOOST_MINERAL);
        if (hasBoost && (rng() < 0.5 || !hasMineral)) {
          push(s.ownerId, "lab_unboost", s.id, { creepId: cr.id });
        } else if (hasMineral) {
          const count = rng() < 0.5 ? undefined : 1 + Math.floor(rng() * 3);
          push(s.ownerId, "lab_boost", s.id, { creepId: cr.id, bodyPartsCount: count });
        }
      }
    } else if (s.structureType === "factory" && s.ownerId && (s.cooldown ?? 0) <= 0 && rng() < 0.75) {
      if (s.level === 1) {
        push(s.ownerId, "factory_produce", s.id, { resourceType: "switch" });
      } else if ((s.store.U ?? 0) >= 500 && (s.store.energy ?? 0) >= 200) {
        push(s.ownerId, "factory_produce", s.id, { resourceType: "utrium_bar" });
      }
    } else if (s.structureType === "observer" && s.ownerId && rng() < 0.75) {
      push(s.ownerId, "observe_room", s.id, { roomName: rng() < 0.5 ? "W0N1" : "W15N1" });
    } else if (s.structureType === "powerSpawn" && s.ownerId && (s.store.power ?? 0) >= 1 && (s.store.energy ?? 0) >= 50 && rng() < 0.8) {
      push(s.ownerId, "process_power", s.id, {});
    } else if (s.structureType === "terminal" && s.ownerId && rng() < 0.75) {
      const dstRoom = s.pos.roomName === "W1N1" ? "W0N1" : "W1N1";
      const resKeys = Object.keys(s.store).filter((k) => (s.store[k] ?? 0) > 0);
      if (resKeys.length > 0) {
        const rt = resKeys[Math.floor(rng() * resKeys.length)];
        const maxSend = Math.min(s.store[rt] ?? 0, rt === "energy" ? 2000 : 1000);
        if (maxSend > 0) {
          const amt = 1 + Math.floor(rng() * maxSend);
          push(s.ownerId, "terminal_send", s.id, { resourceType: rt, amount: amt, destination: dstRoom });
        }
      }
    } else if (s.structureType === "nuker" && s.ownerId && (s.cooldown ?? 0) <= 0 && (s.store.energy ?? 0) >= C.NUKER_ENERGY_CAPACITY && (s.store.G ?? 0) >= C.NUKER_GHODIUM_CAPACITY && rng() < 0.75) {
      const targetRoom = rng() < 0.65 ? "W1N1" : "W0N1";
      push(s.ownerId, "launch_nuke", s.id, { pos: { x: 18 + Math.floor(rng() * 5), y: 18 + Math.floor(rng() * 5), roomName: targetRoom } });
    } else if (
      s.structureType === "controller" &&
      s.ownerId &&
      (s.level ?? 0) > 0 &&
      (s.safeModeAvailable ?? 0) > 0 &&
      !(s.safeMode && s.safeMode > 0) &&
      !(s.safeModeCooldown && s.safeModeCooldown > 0) &&
      rng() < 0.75
    ) {
      push(s.ownerId, "activate_safe_mode", s.id, {});
    }
  }

  for (const pc of Object.values(world.powerCreeps)) {
    if (!pc.pos) continue;
    const pcPos = pc.pos;
    const rn = pcPos.roomName;
    const ctrl = ctrls.find((c) => c.pos.roomName === rn);
    if (ctrl && !ctrl.isPowerEnabled && posRange(pcPos.x, pcPos.y, ctrl.pos.x, ctrl.pos.y) <= 1 && rng() < 0.5) {
      push(pc.ownerId, "pc_enable_room", pc.id, { targetId: ctrl.id });
      continue;
    }
    const renewTarget = [...powerSpawns, ...powerBanks].find(
      (t) => t.pos.roomName === rn && posRange(pcPos.x, pcPos.y, t.pos.x, t.pos.y) <= 1,
    );
    if (renewTarget && rng() < 0.25) {
      push(pc.ownerId, "pc_renew", pc.id, { targetId: renewTarget.id });
      continue;
    }
    const candidates: Array<{ power: number; targetId?: string }> = [];
    for (const tw of towers) {
      if (tw.pos.roomName === rn && posRange(pc.pos.x, pc.pos.y, tw.pos.x, tw.pos.y) <= 3) {
        if (pc.powers[C.PWR_OPERATE_TOWER]) candidates.push({ power: C.PWR_OPERATE_TOWER, targetId: tw.id });
        if (pc.powers[C.PWR_DISRUPT_TOWER]) candidates.push({ power: C.PWR_DISRUPT_TOWER, targetId: tw.id });
      }
    }
    for (const sp of spawns) {
      if (sp.pos.roomName === rn && posRange(pc.pos.x, pc.pos.y, sp.pos.x, sp.pos.y) <= 3) {
        if (pc.powers[C.PWR_OPERATE_SPAWN]) candidates.push({ power: C.PWR_OPERATE_SPAWN, targetId: sp.id });
        if (pc.powers[C.PWR_DISRUPT_SPAWN]) candidates.push({ power: C.PWR_DISRUPT_SPAWN, targetId: sp.id });
      }
    }
    for (const fac of factories) {
      if (fac.pos.roomName === rn && posRange(pc.pos.x, pc.pos.y, fac.pos.x, fac.pos.y) <= 3) {
        if (pc.powers[C.PWR_OPERATE_FACTORY]) candidates.push({ power: C.PWR_OPERATE_FACTORY, targetId: fac.id });
      }
    }
    for (const ps of powerSpawns) {
      if (ps.pos.roomName === rn && posRange(pc.pos.x, pc.pos.y, ps.pos.x, ps.pos.y) <= 3) {
        if (pc.powers[C.PWR_OPERATE_POWER]) candidates.push({ power: C.PWR_OPERATE_POWER, targetId: ps.id });
      }
    }
    for (const obs of observers) {
      if (obs.pos.roomName === rn && posRange(pc.pos.x, pc.pos.y, obs.pos.x, obs.pos.y) <= 3) {
        if (pc.powers[C.PWR_OPERATE_OBSERVER]) candidates.push({ power: C.PWR_OPERATE_OBSERVER, targetId: obs.id });
      }
    }
    for (const st of storages) {
      if (st.pos.roomName === rn && posRange(pc.pos.x, pc.pos.y, st.pos.x, st.pos.y) <= 3) {
        if (pc.powers[C.PWR_OPERATE_EXTENSION]) candidates.push({ power: C.PWR_OPERATE_EXTENSION, targetId: st.id });
      }
    }
    for (const src of sources) {
      if (src.pos.roomName === rn && posRange(pc.pos.x, pc.pos.y, src.pos.x, src.pos.y) <= 3) {
        if (pc.powers[C.PWR_DISRUPT_SOURCE]) candidates.push({ power: C.PWR_DISRUPT_SOURCE, targetId: src.id });
        if (pc.powers[C.PWR_REGEN_SOURCE]) candidates.push({ power: C.PWR_REGEN_SOURCE, targetId: src.id });
      }
    }
    for (const mn of minerals) {
      if (mn.pos.roomName === rn && posRange(pc.pos.x, pc.pos.y, mn.pos.x, mn.pos.y) <= 3) {
        if (pc.powers[C.PWR_REGEN_MINERAL]) candidates.push({ power: C.PWR_REGEN_MINERAL, targetId: mn.id });
      }
    }
    for (const w of wallsAndRamparts) {
      if (w.pos.roomName === rn && posRange(pc.pos.x, pc.pos.y, w.pos.x, w.pos.y) <= 3) {
        if (pc.powers[C.PWR_FORTIFY]) candidates.push({ power: C.PWR_FORTIFY, targetId: w.id });
      }
    }
    if (pc.powers[C.PWR_SHIELD]) candidates.push({ power: C.PWR_SHIELD });
    if (candidates.length > 0 && rng() < 0.85) {
      const pick = candidates[Math.floor(rng() * candidates.length)];
      push(pc.ownerId, "pc_use_power", pc.id, pick);
    } else if (rng() < 0.35) {
      push(pc.ownerId, "pc_move", pc.id, { direction: 1 + Math.floor(rng() * 8) });
    }
  }

  if (rng() < 0.25) {
    const rName = rng() < 0.7 ? "W1N1" : "W0N1";
    const fid = rng() < 0.5 ? "blue" : "red";
    const types = ["extension", "road", "rampart", "container", "tower", "spawn"];
    const st = types[Math.floor(rng() * types.length)];
    const x = rng() < 0.15 ? 1 : rng() < 0.15 ? 0 : 5 + Math.floor(rng() * 35);
    const y = rng() < 0.15 ? 25 : 5 + Math.floor(rng() * 35);
    push(fid, "create_site", rName, { x, y, structureType: st, name: `FS_${world.time}` });
  }

  for (const cs of sites) {
    if (rng() < 0.05) {
      const ctrl = ctrls.find((c) => c.pos.roomName === cs.pos.roomName);
      const actorFaction = rng() < 0.7 || !ctrl?.ownerId ? cs.ownerId : ctrl.ownerId;
      push(actorFaction, "remove_site", cs.id, {});
    }
  }
}

export async function runFuzzSuite(opts: FuzzOptions): Promise<FuzzResult> {
  const { cases, seed, quiet = false, mutation } = opts;
  const masterRng = createPrng(seed);
  if (!quiet) {
    console.log(`[sim:fuzz] Running ${cases} multi-tick 2-room cases (seed=${seed})`);
    console.log(`[sim:fuzz] ${formatExclusionsNotice()}`);
    if (mutation && mutation !== "none") {
      console.log(`[sim:fuzz] Active planted mutation: ${mutation}`);
    }
  }
  if (mutation !== undefined) {
    setTestMutation(mutation);
  }
  try {
    return await runFuzzSuiteInner(cases, seed, masterRng, quiet);
  } finally {
    if (mutation !== undefined) {
      setTestMutation("none");
    }
  }
}

async function runFuzzSuiteInner(
  cases: number,
  seed: number,
  masterRng: () => number,
  quiet: boolean,
): Promise<FuzzResult> {

  const startMs = performance.now();
  for (let ci = 0; ci < cases; ci++) {
    const caseSeed = Math.floor(masterRng() * 0xffffffff);
    const rng = createPrng(caseSeed);
    let ticks = 1 + Math.floor(rng() * 20); // multi-tick cases (1..20 ticks each)
    const fastWorld = createWorldState(caseSeed, { enableInvaders: false, enableKeepers: false, enableDecay: true, skipNpcMarket: true });
    fastWorld.factions["blue"] = createFactionState("blue", "blue");
    fastWorld.factions["red"] = createFactionState("red", "red");

    const t1 = new Uint8Array(2500);
    const t2 = new Uint8Array(2500);
    for (let k = 0; k < 50; k++) {
      t1[k] = 1;            // W1N1 y=0 (N -> W1N2 missing)
      t1[49 * 50 + k] = 1;  // W1N1 y=49 (S -> W1N0 missing)
      t1[k * 50] = 1;       // W1N1 x=0 (W -> W2N1 missing)
      t2[k] = 1;            // W0N1 y=0 (N -> W0N2 missing)
      t2[49 * 50 + k] = 1;  // W0N1 y=49 (S -> W0N0 missing)
      t2[k * 50 + 49] = 1;  // W0N1 x=49 (E -> E0N1 missing)
    }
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
    const ctrlLevel = rng() < 0.40 ? 8 : 2;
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

    // Road + optional container (S3: exercise wearout, swamp scaling, container decay/drop)
    const roadPos = pickFree("W1N1", t1, 10, 15, 10, 15);
    const roadTile = t1[roadPos.y * 50 + roadPos.x];
    const roadMax = C.ROAD_HITS * ((roadTile & 2) !== 0 ? C.CONSTRUCTION_COST_ROAD_SWAMP_RATIO : 1);
    const roadHitsChoices = [100, 500, roadMax];
    fastWorld.structures["road0"] = {
      id: "road0", structureType: "road", pos: roadPos,
      hits: roadHitsChoices[Math.floor(rng() * roadHitsChoices.length)],
      hitsMax: roadMax,
      store: {}, storeCapacity: 0,
      ticksToDecay: rng() < 0.5 ? 1 + Math.floor(rng() * 30) : 1000,
      effects: [], notifyWhenAttacked: true,
    };
    occupied.delete(`W1N1:${roadPos.x},${roadPos.y}`);

    if (rng() < 0.35) {
      const ctPos = pickFree("W1N1", t1, 10, 15, 10, 15);
      fastWorld.structures["container0"] = {
        id: "container0", structureType: "container", pos: ctPos,
        hits: rng() < 0.5 ? 5000 : C.CONTAINER_HITS,
        hitsMax: C.CONTAINER_HITS,
        store: { energy: Math.floor(rng() * 2000) },
        storeCapacity: C.CONTAINER_CAPACITY,
        ticksToDecay: rng() < 0.5 ? 1 + Math.floor(rng() * 20) : C.CONTAINER_DECAY_TIME_OWNED,
        effects: [], notifyWhenAttacked: true,
      };
      occupied.delete(`W1N1:${ctPos.x},${ctPos.y}`);
    }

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

    const skBody = [
      ...Array(17).fill("tough"),
      ...Array(13).fill("move"),
      ...Array.from({ length: 10 }, () => ["attack", "ranged_attack"]).flat(),
    ];

    let swapIds: { a: string; b: string; c: string } | null = null;
    let pullTickIntents: Array<Array<{ factionId: string; kind: string; actorId: string; args: Record<string, any> }>> | null = null;

    if (archetype < 0.05) {
      // Border crossing archetype (M1, M2, M3): creeps on/beside W1N1:48/49 & W0N1:0/1
      spawnCreepRecord(fastWorld, {
        name: "b_exit", ownerId: "blue", pos: { x: 48, y: 25, roomName: "W1N1" },
        body: ["work", "work", "move"],
      });
      spawnCreepRecord(fastWorld, {
        name: "r_exit", ownerId: "red", pos: { x: 1, y: 25, roomName: "W0N1" },
        body: ["move"],
      });
    } else if (archetype >= 0.05 && archetype < 0.10) {
      // Review 9 Fault 1 archetype: indestructible & special objects in attack/ranged/mass/dismantle/tower/nuke range
      fastWorld.config.enableKeepers = true;
      for (let y = 13; y <= 18; y++) {
        for (let x = 13; x <= 18; x++) t1[y * 50 + x] = 0;
      }
      for (const [sid, st] of Object.entries(fastWorld.structures)) {
        if (sid === "ctrl1") continue;
        if (st.pos.roomName === "W1N1" && st.pos.x >= 13 && st.pos.x <= 18 && st.pos.y >= 13 && st.pos.y <= 18) {
          delete fastWorld.structures[sid];
        }
      }
      fastWorld.structures["ctrl1"].ownerId = "blue";
      fastWorld.structures["ctrl1"].level = rng() < 0.5 ? 6 : 8;
      fastWorld.structures["ctrl1"].pos = { x: 15, y: 15, roomName: "W1N1" };
      fastWorld.structures["ctrl1"].hits = 0;
      fastWorld.structures["ctrl1"].hitsMax = 0;
      fastWorld.structures["ctrl1"].progressTotal = C.CONTROLLER_LEVELS[fastWorld.structures["ctrl1"].level!] ?? 0;

      fastWorld.sources["src1"] = {
        id: "src1", pos: { x: 13, y: 15, roomName: "W1N1" }, energy: 3000, energyCapacity: 3000, ticksToRegeneration: 300, effects: [],
      };
      fastWorld.minerals["min1"] = {
        id: "min1", pos: { x: 14, y: 14, roomName: "W1N1" }, mineralType: "H", mineralAmount: 50000, density: 2, ticksToRegeneration: 50000, effects: [],
      };
      fastWorld.structures["lair1"] = {
        id: "lair1", structureType: "keeperLair", ownerId: "Source Keeper",
        pos: { x: 16, y: 14, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, ticksToSpawn: 200, effects: [], notifyWhenAttacked: true,
      };
      fastWorld.structures["port1"] = {
        id: "port1", structureType: "portal",
        pos: { x: 14, y: 16, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0,
        destination: { x: 25, y: 25, roomName: "W0N1" }, effects: [], notifyWhenAttacked: true,
      };
      fastWorld.structures["pb1"] = {
        id: "pb1", structureType: "powerBank",
        pos: { x: 17, y: 15, roomName: "W1N1" },
        hits: rng() < 0.25 ? 25 : C.POWER_BANK_HITS, hitsMax: C.POWER_BANK_HITS,
        power: 5000, store: { power: 5000 }, storeCapacity: 0, ticksToDecay: 5000, effects: [], notifyWhenAttacked: true,
      };
      fastWorld.structures["core1"] = {
        id: "core1", structureType: "invaderCore", ownerId: "Invader", level: 0,
        pos: { x: 17, y: 17, roomName: "W1N1" },
        hits: rng() < 0.2 ? 25 : C.INVADER_CORE_HITS, hitsMax: C.INVADER_CORE_HITS,
        store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
      };
      spawnCreepRecord(fastWorld, {
        name: "ma_ranged", ownerId: "red", pos: { x: 15, y: 16, roomName: "W1N1" },
        body: ["ranged_attack", "ranged_attack", "move"],
      });
      spawnCreepRecord(fastWorld, {
        name: "ma_melee", ownerId: "red", pos: { x: 16, y: 15, roomName: "W1N1" },
        body: ["attack", "attack", "work", "move"],
      });
      fastWorld.structures["tw_red"] = {
        id: "tw_red", structureType: "tower", ownerId: "red",
        pos: { x: 18, y: 15, roomName: "W1N1" }, hits: 3000, hitsMax: 3000,
        store: { energy: 1000 }, storeCapacity: 1000, effects: [], notifyWhenAttacked: true,
      };
      if (rng() < 0.5) {
        fastWorld.powerCreeps["pc_m"] = {
          id: "pc_m", name: "PcTarget", ownerId: "blue", className: "operator", level: 1,
          pos: { x: 15, y: 14, roomName: "W1N1" }, hits: 1000, hitsMax: 1000,
          store: {}, storeCapacity: 100, ticksToLive: 1000, spawnCooldownTime: 0,
          powers: {}, effects: [], notifyWhenAttacked: true,
        };
      }
      if (rng() < 0.35) {
        ticks = Math.max(ticks, 2);
        fastWorld.nukes["nuke0"] = {
          id: "nuke0", pos: { x: 15, y: 15, roomName: "W1N1" }, launchRoomName: "W0N1",
          ownerId: "red", timeToLand: 1,
        };
      }
    } else if (archetype >= 0.10 && archetype < 0.13) {
      // L3 archetype: 3x 15-WORK upgraders beside RCL 8 controller
      fastWorld.structures["ctrl1"].level = 8;
      fastWorld.structures["ctrl1"].progressTotal = 0;
      for (let u = 0; u < 3; u++) {
        const up = pickFree("W1N1", t1, Math.max(0, ctrlPos.x - 2), Math.min(49, ctrlPos.x + 2), Math.max(0, ctrlPos.y - 2), Math.min(49, ctrlPos.y + 2));
        const cr = spawnCreepRecord(fastWorld, {
          name: `upg_${u}`, ownerId: "blue", pos: up,
          body: [...Array(15).fill("work"), "carry", "move"],
        });
        cr.store.energy = 50;
      }
    } else if (archetype >= 0.15 && archetype < 0.19) {
      // Swap priority archetype (M5): slow A & B swap while faster C contests B's tile
      t1[30 * 50 + 30] = 0;
      t1[30 * 50 + 31] = 0;
      t1[31 * 50 + 31] = 0;
      const swA = spawnCreepRecord(fastWorld, { name: "swA", ownerId: "blue", pos: { x: 30, y: 30, roomName: "W1N1" }, body: ["work", "work", "move"] });
      const swB = spawnCreepRecord(fastWorld, { name: "swB", ownerId: "blue", pos: { x: 31, y: 30, roomName: "W1N1" }, body: ["move"] });
      const swC = spawnCreepRecord(fastWorld, { name: "swC", ownerId: "blue", pos: { x: 31, y: 31, roomName: "W1N1" }, body: ["move", "move"] });
      swapIds = { a: swA.id, b: swB.id, c: swC.id };
    } else if (archetype >= 0.19 && archetype < 0.26) {
      // Group 1 squad fight archetype (C5, C6, C7, L6): boosted 50-part squads, towers on both sides, ramparts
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
    } else if (archetype >= 0.26 && archetype < 0.33) {
      // Group 2 Keeper Lair + Source Keeper archetype (N1, N2 including active respawn countdown 1..20t)
      fastWorld.config.enableKeepers = true;
      const lairVariant = rng();
      const lair: any = {
        id: "lair1", structureType: "keeperLair", ownerId: "Source Keeper",
        pos: { x: 14, y: 14, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
      };
      if (lairVariant < 0.5) {
        // Variant 1: test < 5000 trigger threshold and exact timer start (299)
        const k = spawnCreepRecord(fastWorld, {
          name: "Keeperlair1", ownerId: "Source Keeper", pos: { x: 14, y: 14, roomName: "W1N1" },
          body: skBody, lairId: "lair1",
        });
        if (rng() < 0.5) setCreepHitsConsistent(k, 4000 + Math.floor(rng() * 1000));
      } else {
        // Variant 2: timer already running (1..20t left) with keeper damaged or dead so respawn itself runs
        const tts = 1 + Math.floor(rng() * 20);
        lair.ticksToSpawn = tts;
        if (rng() < 0.8) ticks = Math.max(ticks, tts + 1);
        if (rng() < 0.5) {
          const k = spawnCreepRecord(fastWorld, {
            name: "Keeperlair1", ownerId: "Source Keeper", pos: { x: 14, y: 14, roomName: "W1N1" },
            body: skBody, lairId: "lair1",
          });
          setCreepHitsConsistent(k, 1000 + Math.floor(rng() * 4000));
        }
      }
      fastWorld.structures["lair1"] = lair;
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
    } else if (archetype >= 0.33 && archetype < 0.36) {
      // Group 2 Level 0 Invader Core archetype (N4)
      fastWorld.config.enableInvaders = true;
      delete fastWorld.structures["sp1"];
      delete fastWorld.structures["ctrl1"].ownerId;
      delete fastWorld.structures["ctrl1"].ticksToDowngrade;
      fastWorld.structures["ctrl1"].level = 0;
      fastWorld.structures["ctrl1"].progress = 0;
      fastWorld.structures["core0"] = {
        id: "core0", structureType: "invaderCore", ownerId: "Invader", level: 0,
        pos: { x: 14, y: 14, roomName: "W1N1" }, hits: 100000, hitsMax: 100000, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
      };
      spawnCreepRecord(fastWorld, { name: "b_obs", ownerId: "blue", pos: { x: 20, y: 20, roomName: "W1N1" }, body: ["move"] });
    } else if (archetype >= 0.36 && archetype < 0.40) {
      // N5 Stronghold L4/L5 deterministic subset: collapse timer, invaderCore.spawning, tower refill (chance=1)
      fastWorld.config.enableInvaders = true;
      ticks = Math.max(ticks, 5);
      for (let y = 22; y <= 28; y++) {
        for (let x = 22; x <= 28; x++) t1[y * 50 + x] = 0;
      }
      for (const [sid, st] of Object.entries(fastWorld.structures)) {
        if (sid === "ctrl1") continue;
        if (st.pos.roomName === "W1N1" && st.pos.x >= 22 && st.pos.x <= 28 && st.pos.y >= 22 && st.pos.y <= 28) {
          delete fastWorld.structures[sid];
        }
      }
      const shLvl = rng() < 0.5 ? 4 : 5;
      const collapseT = Math.floor(rng() * 4);
      const ctrl = fastWorld.structures["ctrl1"];
      ctrl.ownerId = "Invader";
      ctrl.level = 8;
      ctrl.progress = 0;
      ctrl.progressTotal = 0;
      ctrl.ticksToDowngrade = 150000;
      ctrl.effects = [{ effect: C.EFFECT_INVULNERABILITY, ticksRemaining: 100 }];
      const spawningDef = {
        name: "sh_def",
        needTime: 6,
        remainingTime: 5,
        body: ["attack", "move"],
        ownerId: "Invader",
        cost: 0,
      };
      fastWorld.structures["core_sh"] = {
        id: "core_sh",
        structureType: "invaderCore",
        ownerId: "Invader",
        level: shLvl,
        strongholdId: "sh1",
        strongholdBehavior: shLvl === 4 ? "bunker4" : "bunker5",
        pos: { x: 25, y: 25, roomName: "W1N1" },
        hits: 100000,
        hitsMax: 100000,
        store: { energy: 5000 },
        storeCapacity: 0,
        ticksToDecay: 50000,
        spawning: spawningDef,
        effects: [{ effect: C.EFFECT_COLLAPSE_TIMER, ticksRemaining: collapseT }],
        notifyWhenAttacked: true,
      };
      spawnCreepRecord(fastWorld, {
        name: "sh_def",
        ownerId: "Invader",
        pos: { x: 25, y: 25, roomName: "W1N1" },
        body: ["attack", "move"],
        spawning: true,
        strongholdId: "sh1",
      });
      fastWorld.structures["tw_sh"] = {
        id: "tw_sh",
        structureType: "tower",
        ownerId: "Invader",
        strongholdId: "sh1",
        pos: { x: 26, y: 25, roomName: "W1N1" },
        hits: C.TOWER_HITS,
        hitsMax: C.TOWER_HITS,
        store: { energy: 400 },
        storeCapacity: C.TOWER_CAPACITY,
        effects: [{ effect: C.EFFECT_COLLAPSE_TIMER, ticksRemaining: collapseT }],
        notifyWhenAttacked: true,
      };
      fastWorld.structures["r_sh"] = {
        id: "r_sh",
        structureType: "rampart",
        ownerId: "Invader",
        strongholdId: "sh1",
        pos: { x: 25, y: 25, roomName: "W1N1" },
        hits: 100000,
        hitsMax: 100000,
        store: {},
        storeCapacity: 0,
        isPublic: false,
        effects: [{ effect: C.EFFECT_COLLAPSE_TIMER, ticksRemaining: collapseT }],
        notifyWhenAttacked: true,
      };
      spawnCreepRecord(fastWorld, {
        name: "sh_foe",
        ownerId: "blue",
        pos: { x: 23, y: 25, roomName: "W1N1" },
        body: ["move", "attack"],
      });
    } else if (archetype >= 0.40 && archetype < 0.47) {
      // M8 Pull archetype: chain of 2, chain of 3, and border pull across W1N1 <-> W0N1
      const pVar = rng();
      if (pVar < 0.34) {
        // Variant A: chain of 2 on plain/swamp/road (optional 3rd contesting creep)
        t1[35 * 50 + 30] = 0;
        t1[35 * 50 + 31] = rng() < 0.4 ? 2 : 0;
        t1[35 * 50 + 32] = rng() < 0.4 ? 2 : 0;
        t1[34 * 50 + 32] = 0;
        if (rng() < 0.3) {
          fastWorld.structures["p_road"] = {
            id: "p_road", structureType: "road", pos: { x: 31, y: 35, roomName: "W1N1" },
            hits: 5000, hitsMax: 5000, store: {}, storeCapacity: 0, ticksToDecay: 1000, effects: [], notifyWhenAttacked: true,
          };
        }
        const pullerBoost = rng() < 0.4 ? { move: "ZO" } : undefined;
        const pA = spawnCreepRecord(fastWorld, { name: "pA", ownerId: "blue", pos: { x: 31, y: 35, roomName: "W1N1" }, body: ["move", "move"], boosts: pullerBoost });
        const sB = spawnCreepRecord(fastWorld, { name: "sB", ownerId: "blue", pos: { x: 30, y: 35, roomName: "W1N1" }, body: ["work", "work", "carry"] });
        if (rng() < 0.5) sB.store.energy = 25;
        const t0: Array<{ factionId: string; kind: string; actorId: string; args: Record<string, any> }> = [
          { factionId: "blue", kind: "pull", actorId: pA.id, args: { targetId: sB.id } },
          { factionId: "blue", kind: "move", actorId: pA.id, args: { direction: C.RIGHT } },
          { factionId: "blue", kind: "move_follow", actorId: sB.id, args: { targetId: pA.id } },
        ];
        if (rng() < 0.5) {
          const cont = spawnCreepRecord(fastWorld, { name: "pCont", ownerId: "red", pos: { x: 32, y: 34, roomName: "W1N1" }, body: ["move", "move"] });
          t0.push({ factionId: "red", kind: "move", actorId: cont.id, args: { direction: C.BOTTOM } });
        }
        pullTickIntents = [t0];
      } else if (pVar < 0.67) {
        // Variant B: chain of 3 (optionally spawned in reverse order, mid with MOVE + fatigue > 0)
        for (let x = 28; x <= 33; x++) t1[36 * 50 + x] = rng() < 0.35 ? 2 : 0;
        const rev = rng() < 0.5;
        let pA: CreepState, mB: CreepState, sC: CreepState;
        const mBody = rng() < 0.5 ? ["work", "move"] : ["work", "carry"];
        const mkA = () => spawnCreepRecord(fastWorld, { name: "pA3", ownerId: "blue", pos: { x: 31, y: 36, roomName: "W1N1" }, body: ["move", "move", "move"] });
        const mkB = () => spawnCreepRecord(fastWorld, { name: "mB3", ownerId: "blue", pos: { x: 30, y: 36, roomName: "W1N1" }, body: mBody });
        const mkC = () => spawnCreepRecord(fastWorld, { name: "sC3", ownerId: "blue", pos: { x: 29, y: 36, roomName: "W1N1" }, body: ["work", "work"] });
        if (rev) { sC = mkC(); mB = mkB(); pA = mkA(); }
        else { pA = mkA(); mB = mkB(); sC = mkC(); }
        if (rng() < 0.5 && mBody.includes("move")) mB.fatigue = 2 + Math.floor(rng() * 6);
        pullTickIntents = [[
          { factionId: "blue", kind: "pull", actorId: pA.id, args: { targetId: mB.id } },
          { factionId: "blue", kind: "move", actorId: pA.id, args: { direction: C.RIGHT } },
          { factionId: "blue", kind: "pull", actorId: mB.id, args: { targetId: sC.id } },
          { factionId: "blue", kind: "move_follow", actorId: mB.id, args: { targetId: pA.id } },
          { factionId: "blue", kind: "move_follow", actorId: sC.id, args: { targetId: mB.id } },
        ]];
      } else {
        // Variant C: border pull across W1N1 <-> W0N1 (puller enters, bounces back, swaps 0-MOVE sled onto border)
        for (let x = 45; x <= 49; x++) t1[25 * 50 + x] = 0;
        t2[25 * 50 + 0] = 0;
        t2[25 * 50 + 1] = 0;
        ticks = Math.max(ticks, 4);
        const pA = spawnCreepRecord(fastWorld, { name: "bpA", ownerId: "blue", pos: { x: 48, y: 25, roomName: "W1N1" }, body: ["move", "move"] });
        const sB = spawnCreepRecord(fastWorld, { name: "bsB", ownerId: "blue", pos: { x: 47, y: 25, roomName: "W1N1" }, body: ["work", "work"] });
        const t0: Array<{ factionId: string; kind: string; actorId: string; args: Record<string, any> }> = [
          { factionId: "blue", kind: "pull", actorId: pA.id, args: { targetId: sB.id } },
          { factionId: "blue", kind: "move", actorId: pA.id, args: { direction: C.RIGHT } },
          { factionId: "blue", kind: "move_follow", actorId: sB.id, args: { targetId: pA.id } },
        ];
        if (rng() < 0.5) {
          const sC = spawnCreepRecord(fastWorld, { name: "bsC", ownerId: "blue", pos: { x: 46, y: 25, roomName: "W1N1" }, body: ["work"] });
          t0.push({ factionId: "blue", kind: "pull", actorId: sB.id, args: { targetId: sC.id } });
          t0.push({ factionId: "blue", kind: "move_follow", actorId: sC.id, args: { targetId: sB.id } });
        }
        // Tick 1: pA idles on W0N1:0,25 and bounces back to W1N1:49,25; Tick 2: swap sB onto exit tile
        const t1Intents: Array<{ factionId: string; kind: string; actorId: string; args: Record<string, any> }> = [];
        const t2Intents: Array<{ factionId: string; kind: string; actorId: string; args: Record<string, any> }> = [
          { factionId: "blue", kind: "pull", actorId: pA.id, args: { targetId: sB.id } },
          { factionId: "blue", kind: "move", actorId: pA.id, args: { direction: C.LEFT } },
          { factionId: "blue", kind: "move_follow", actorId: sB.id, args: { targetId: pA.id } },
        ];
        pullTickIntents = [t0, t1Intents, t2Intents];
      }
    } else if (archetype >= 0.47 && archetype < 0.54) {
      // Review 2.1 & 2.4 archetype: recycle_creep, remove_site (progress > 1), no-CARRY harvest overflow,
      // expiring tombstone onto existing ground pile, and short TTL (1..20t) death
      if (!fastWorld.structures["sp1"]) {
        fastWorld.structures["sp1"] = {
          id: "sp1", structureType: "spawn", ownerId: "blue", name: "Spawn1", pos: { x: 20, y: 20, roomName: "W1N1" },
          hits: 5000, hitsMax: 5000, store: { energy: 300 }, storeCapacity: 300, effects: [], notifyWhenAttacked: true,
        };
      }
      const sp = fastWorld.structures["sp1"];
      const recPos = { x: sp.pos.x + 1, y: sp.pos.y, roomName: "W1N1" };
      const hasContainerAtRec = Object.values(fastWorld.structures).some(
        (s) => s.structureType === "container" && s.pos.roomName === recPos.roomName && s.pos.x === recPos.x && s.pos.y === recPos.y,
      );
      if (rng() < 0.5 && !hasContainerAtRec) {
        fastWorld.structures["rec_ct"] = {
          id: "rec_ct", structureType: "container", pos: recPos,
          hits: C.CONTAINER_HITS, hitsMax: C.CONTAINER_HITS, store: { energy: 1850 + Math.floor(rng() * 150) },
          storeCapacity: C.CONTAINER_CAPACITY, ticksToDecay: C.CONTAINER_DECAY_TIME_OWNED, effects: [], notifyWhenAttacked: true,
        };
      }
      const victim = spawnCreepRecord(fastWorld, {
        name: "rec_v", ownerId: "blue", pos: recPos,
        body: ["work", "work", "carry", "move"],
        boosts: rng() < 0.5 ? { work: "LH" } : undefined,
      });
      victim.store.energy = Math.floor(rng() * 40);
      victim.ticksToLive = 1 + Math.floor(rng() * 20);
      // Site with progress > 1 for remove_site refund
      const remSitePos = pickFree("W1N1", t1, 22, 26, 20, 24);
      fastWorld.constructionSites["cs_rem"] = {
        id: "cs_rem", ownerId: rng() < 0.5 ? "blue" : "red", pos: remSitePos,
        structureType: "extension", progress: 10 + Math.floor(rng() * 500), progressTotal: 3000,
      };
      // No-CARRY creep harvesting beside source
      const src = fastWorld.sources["src1"];
      const mPos = { x: Math.min(48, src.pos.x + 1), y: src.pos.y, roomName: "W1N1" };
      t1[mPos.y * 50 + mPos.x] = 0;
      const miner = spawnCreepRecord(fastWorld, {
        name: "nocarry_m", ownerId: "blue", pos: mPos, body: ["work", "work", "work", "move"],
      });
      miner.ticksToLive = 1 + Math.floor(rng() * 20);
      // Expiring tombstone on top of existing ground pile
      const tbPos = pickFree("W1N1", t1, 28, 32, 20, 24);
      fastWorld.resources["pile_tb"] = { id: "pile_tb", pos: tbPos, resourceType: "energy", amount: 5 + Math.floor(rng() * 30) };
      fastWorld.tombstones["tb_exp"] = {
        id: "tb_exp", pos: tbPos, creepName: "dead_c", creepId: "dead_id", ownerId: "blue",
        deathTime: 0, ticksToDecay: 1 + Math.floor(rng() * 5), store: { energy: 10 + Math.floor(rng() * 40) },
      };
      // Heavy short-TTL creep (10 claim + 10 heal = 8500 energy, lifeTime 600) so death-by-age yields non-zero corpse energy
      const heavyPos = pickFree("W1N1", t1, 34, 38, 20, 24);
      const heavy = spawnCreepRecord(fastWorld, {
        name: "old_heavy", ownerId: "blue", pos: heavyPos,
        body: [...Array(10).fill("claim"), ...Array(10).fill("heal")],
      });
      heavy.ticksToLive = 1 + Math.floor(rng() * 3);
    } else if (archetype >= 0.54 && archetype < 0.70) {
      // Commit 2 siege-limits archetype: S1, S2, S4, S5, L4 (level-up, level-down, safeMode threshold), L5
      fastWorld.config.enableDecay = true;
      const sub = rng();
      if (sub < 0.26) {
        // S1 & S2: rampart decay timing (1 or undefined), hitsMax sync, PWR_SHIELD, and setPublic vs cross-faction move
        const rPos = { x: 18, y: 18, roomName: "W1N1" };
        t1[18 * 50 + 18] = 0; t1[18 * 50 + 17] = 0; t1[18 * 50 + 19] = 0;
        fastWorld.structures["r_s1"] = {
          id: "r_s1", structureType: "rampart", ownerId: "blue", isPublic: rng() < 0.25,
          pos: rPos, hits: rng() < 0.3 ? 250 : 5000, hitsMax: 300000, store: {}, storeCapacity: 0,
          ticksToDecay: rng() < 0.5 ? 1 : rng() < 0.5 ? undefined : 2,
          effects: rng() < 0.25 ? [{ effect: C.PWR_SHIELD, level: 1, ticksRemaining: Math.floor(rng() * 3) }] : [],
          notifyWhenAttacked: true,
        };
        spawnCreepRecord(fastWorld, { name: "r_own", ownerId: "blue", pos: { x: 17, y: 18, roomName: "W1N1" }, body: ["move"] });
        spawnCreepRecord(fastWorld, { name: "r_foe", ownerId: "red", pos: { x: 19, y: 18, roomName: "W1N1" }, body: ["move"] });
        fastWorld.structures["ctrl1"].level = 1 + Math.floor(rng() * 4);
      } else if (sub < 0.37) {
        // S4 & S5: RCL 1/2 room with 2 spawns & excess extensions + create_site burst
        fastWorld.structures["ctrl1"].level = rng() < 0.5 ? 1 : 2;
        if (!fastWorld.structures["sp1"]) {
          fastWorld.structures["sp1"] = {
            id: "sp1", structureType: "spawn", ownerId: "blue", name: "Spawn1",
            pos: { x: 25, y: 25, roomName: "W1N1" }, hits: 5000, hitsMax: 5000, store: { energy: 100 }, storeCapacity: 300, effects: [], notifyWhenAttacked: true,
          };
        }
        fastWorld.structures["sp2"] = {
          id: "sp2", structureType: "spawn", ownerId: "blue", name: "Spawn2",
          pos: { x: fastWorld.structures["ctrl1"].pos.x + 2, y: fastWorld.structures["ctrl1"].pos.y + 1, roomName: "W1N1" },
          hits: 5000, hitsMax: 5000, store: { energy: 250 }, storeCapacity: 300, effects: [], notifyWhenAttacked: true,
        };
        for (let k = 0; k < 6; k++) {
          const exPos = pickFree("W1N1", t1, 15, 22, 15, 22);
          fastWorld.structures[`ex_s5_${k}`] = {
            id: `ex_s5_${k}`, structureType: "extension", ownerId: "blue", pos: exPos,
            hits: 1000, hitsMax: 1000, store: { energy: 50 }, storeCapacity: 50, effects: [], notifyWhenAttacked: true,
          };
        }
      } else if (sub < 0.50) {
        // L4 level-up: ticksToDowngrade within 80 of max so canLevelUp fires tickResolver.ts:1840
        const ctrl = fastWorld.structures["ctrl1"];
        const lvl = 1 + Math.floor(rng() * 3);
        ctrl.ownerId = "blue";
        ctrl.level = lvl;
        ctrl.progress = Math.max(0, (C.CONTROLLER_LEVELS[lvl] ?? 200) - 5);
        ctrl.ticksToDowngrade = (C.CONTROLLER_DOWNGRADE[lvl] ?? 20000) - Math.floor(rng() * 80);
        ctrl.upgradeBlocked = 0;
        const upg = spawnCreepRecord(fastWorld, {
          name: "l4_u", ownerId: "blue",
          pos: { x: Math.min(48, ctrl.pos.x + 1), y: ctrl.pos.y, roomName: "W1N1" },
          body: ["work", "work", "carry", "move"],
        });
        upg.store.energy = 30;
        if (rng() < 0.35) {
          spawnCreepRecord(fastWorld, {
            name: "l4_atk", ownerId: "red",
            pos: { x: Math.max(1, ctrl.pos.x - 1), y: ctrl.pos.y, roomName: "W1N1" },
            body: ["claim", "move"],
          });
        }
      } else if (sub < 0.65) {
        // L4 level-down: level 2..3 near downgrade with no upgrader -> exercises npcAi.ts:529
        const ctrl = fastWorld.structures["ctrl1"];
        ctrl.ownerId = "blue";
        ctrl.level = 2 + Math.floor(rng() * 2);
        ctrl.progress = 0;
        ctrl.ticksToDowngrade = 1 + Math.floor(rng() * 3);
        ctrl.upgradeBlocked = rng() < 0.15 ? 2 : 0;
        if (rng() < 0.6) {
          spawnCreepRecord(fastWorld, {
            name: "l4_atk", ownerId: "red",
            pos: { x: Math.max(1, ctrl.pos.x - 1), y: ctrl.pos.y, roomName: "W1N1" },
            body: ["claim", "move"],
          });
        }
      } else if (sub < 0.80) {
        // L4 safe mode activation threshold (exercises both boundary and sign-flip region)
        const ctrl = fastWorld.structures["ctrl1"];
        const lvl = rng() < 0.5 ? 3 : 4;
        ctrl.ownerId = "blue";
        ctrl.level = lvl;
        ctrl.progress = 0;
        ctrl.safeModeAvailable = 1;
        ctrl.safeMode = 0;
        ctrl.safeModeCooldown = 0;
        ctrl.upgradeBlocked = 0;
        const half = (C.CONTROLLER_DOWNGRADE[lvl] ?? 20000) / 2;
        const thresh = half - C.CONTROLLER_DOWNGRADE_SAFEMODE_THRESHOLD;
        ctrl.ticksToDowngrade = rng() < 0.5
          ? Math.max(1, thresh - 5 + Math.floor(rng() * 11))
          : thresh + 50 + Math.floor(rng() * (half + 4500 - thresh - 50));
        if (rng() < 0.25) {
          spawnCreepRecord(fastWorld, {
            name: "l4_atk", ownerId: "red",
            pos: { x: Math.max(1, ctrl.pos.x - 1), y: ctrl.pos.y, roomName: "W1N1" },
            body: ["claim", "move"],
          });
        }
      } else {
        // L5: unowned reserved near 5000 cap + GCL 1 vs 2 claimer
        const ctrl = fastWorld.structures["ctrl1"];
        delete ctrl.ownerId;
        ctrl.level = 0;
        ctrl.progress = 0;
        delete ctrl.ticksToDowngrade;
        if (rng() < 0.5) {
          const resOwner = rng() < 0.7 ? "blue" : "red";
          ctrl.reservation = { ownerId: resOwner, username: resOwner, ticksToEnd: 4997 + Math.floor(rng() * 3) };
          spawnCreepRecord(fastWorld, {
            name: "l5_clm", ownerId: resOwner,
            pos: { x: Math.min(48, ctrl.pos.x + 1), y: ctrl.pos.y, roomName: "W1N1" },
            body: ["claim", "claim", "claim", "claim", "move"],
          });
        } else {
          ctrl.reservation = null;
          fastWorld.factions["blue"].gcl.level = rng() < 0.75 ? 1 : 2;
          fastWorld.factions["red"].gcl.level = rng() < 0.5 ? 1 : 2;
          spawnCreepRecord(fastWorld, {
            name: "l5_clm", ownerId: "blue",
            pos: { x: Math.min(48, ctrl.pos.x + 1), y: ctrl.pos.y, roomName: "W1N1" },
            body: ["claim", "claim", "move"],
          });
          fastWorld.structures["ctrl_w0"] = {
            id: "ctrl_w0", structureType: "controller", ownerId: "blue", level: 1,
            pos: { x: 25, y: 25, roomName: "W0N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0,
            progress: 0, ticksToDowngrade: 20000, effects: [], notifyWhenAttacked: true,
          };
        }
      }
    } else if (archetype >= 0.70 && archetype < 0.74) {
      // C8 nuke archetype: ready RCL 8 nuker + incoming nuke (timeToLand 1..3), rampart overflow, PWR_FORTIFY, safeMode, wipe targets
      ticks = Math.max(ticks, 4);
      const ctrl = fastWorld.structures["ctrl1"];
      ctrl.ownerId = "blue";
      ctrl.level = 8;
      ctrl.progress = 0;
      ctrl.progressTotal = 0;
      ctrl.safeMode = 50;
      ctrl.safeModeCooldown = 2000;
      ctrl.upgradeBlocked = rng() < 0.2 ? 5 : 0;
      fastWorld.structures["nuker1"] = {
        id: "nuker1", structureType: "nuker", ownerId: "blue",
        pos: { x: 30, y: 30, roomName: "W1N1" }, hits: 1000, hitsMax: 1000,
        store: { energy: C.NUKER_ENERGY_CAPACITY, G: C.NUKER_GHODIUM_CAPACITY },
        storeCapacity: C.NUKER_ENERGY_CAPACITY + C.NUKER_GHODIUM_CAPACITY,
        cooldown: 0, effects: [], notifyWhenAttacked: true,
      };
      if (!fastWorld.structures["sp1"]) {
        fastWorld.structures["sp1"] = {
          id: "sp1", structureType: "spawn", ownerId: "blue", name: "Spawn1",
          pos: { x: 20, y: 20, roomName: "W1N1" }, hits: 5000, hitsMax: 5000,
          store: { energy: 300 }, storeCapacity: 300, effects: [], notifyWhenAttacked: true,
        };
      } else {
        fastWorld.structures["sp1"].pos = { x: 20, y: 20, roomName: "W1N1" };
        fastWorld.structures["sp1"].store.energy = 300;
      }
      t1[20 * 50 + 20] = 0; t1[20 * 50 + 21] = 0; t1[21 * 50 + 20] = 0;
      fastWorld.structures["n_ramp"] = {
        id: "n_ramp", structureType: "rampart", ownerId: "blue", isPublic: false,
        pos: { x: 20, y: 20, roomName: "W1N1" }, hits: 2_000_000, hitsMax: 300_000_000,
        store: {}, storeCapacity: 0, ticksToDecay: 50,
        effects: [{ effect: C.PWR_FORTIFY, level: 1, ticksRemaining: 20 }], notifyWhenAttacked: true,
      };
      fastWorld.structures["n_ext"] = {
        id: "n_ext", structureType: "extension", ownerId: "blue",
        pos: { x: 21, y: 20, roomName: "W1N1" }, hits: 1000, hitsMax: 1000,
        store: { energy: 50 }, storeCapacity: 50,
        effects: [{ effect: C.EFFECT_INVULNERABILITY, ticksRemaining: 20 }], notifyWhenAttacked: true,
      };
      fastWorld.structures["n_wall"] = {
        id: "n_wall", structureType: "constructedWall",
        pos: { x: 20, y: 21, roomName: "W1N1" }, hits: 6_000_000, hitsMax: 300_000_000,
        store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
      };
      const v = spawnCreepRecord(fastWorld, {
        name: "n_vic", ownerId: "blue", pos: { x: 22, y: 20, roomName: "W1N1" },
        body: ["work", "carry", "move"],
      });
      v.store.energy = 25;
      fastWorld.constructionSites["n_cs"] = {
        id: "n_cs", ownerId: "blue", pos: { x: 25, y: 25, roomName: "W1N1" },
        structureType: "road", progress: 100, progressTotal: 300,
      };
      fastWorld.resources["n_res"] = {
        id: "n_res", pos: { x: 26, y: 25, roomName: "W1N1" }, resourceType: "energy", amount: 50,
      };
      fastWorld.tombstones["n_tomb"] = {
        id: "n_tomb", pos: { x: 27, y: 25, roomName: "W1N1" }, creepName: "old", creepId: "old1",
        ownerId: "blue", deathTime: 0, ticksToDecay: 50, store: { energy: 10 },
      };
      fastWorld.ruins["n_ruin"] = {
        id: "n_ruin", pos: { x: 28, y: 25, roomName: "W1N1" }, structureType: "extension",
        structureId: "old_ext", ownerId: "blue", destroyTime: 0, ticksToDecay: 50, store: { energy: 10 },
      };
      fastWorld.nukes["nuke0"] = {
        id: "nuke0", pos: { x: 20, y: 20, roomName: "W1N1" }, launchRoomName: "W0N1",
        ownerId: "red", timeToLand: 1 + Math.floor(rng() * 3),
      };
    } else if (archetype >= 0.74 && archetype < 0.79) {
      // Step 6: Labs boostCreep & unboostCreep (reverse order, costs, mineral depletion, mineral drop, cooldown)
      fastWorld.config.enableDecay = true;
      fastWorld.structures["ctrl1"].level = 8;
      t1[20 * 50 + 20] = 0; t1[20 * 50 + 21] = 0;
      const boostMins = ["XGHO2", "XUH2O", "XKH2O", "XLHO2", "XZH2O", "XGH2O"];
      const bm = boostMins[Math.floor(rng() * boostMins.length)];
      const minAmt = rng() < 0.4 ? 30 + Math.floor(rng() * 60) : 1000;
      fastWorld.structures["lab1"] = {
        id: "lab1", structureType: "lab", ownerId: "blue",
        pos: { x: 20, y: 20, roomName: "W1N1" }, hits: 500, hitsMax: 500,
        store: { energy: rng() < 0.2 ? 30 : 2000, [bm]: minAmt },
        storeCapacity: C.LAB_ENERGY_CAPACITY + C.LAB_MINERAL_CAPACITY,
        mineralType: bm, cooldown: rng() < 0.2 ? 3 : 0, effects: [], notifyWhenAttacked: true,
      };
      const mixedBody = rng() < 0.5
        ? ["tough", "tough", "attack", "attack", "ranged_attack", "heal", "work", "carry", "move"]
        : ["work", "work", "attack", "attack", "ranged_attack", "heal", "carry", "move"];
      const cr = spawnCreepRecord(fastWorld, {
        name: "lb_c", ownerId: "blue", pos: { x: 21, y: 20, roomName: "W1N1" },
        body: mixedBody,
        boosts: rng() < 0.5 ? { work: "LH", carry: "KH" } : undefined,
      });
      cr.store.energy = rng() < 0.5 ? 25 : 0;
    } else if (archetype >= 0.79 && archetype < 0.84) {
      // Step 6: Links transferEnergy & Terminal send across W1N1 <-> W0N1
      fastWorld.structures["ctrl1"].level = 8;
      t1[20 * 50 + 20] = 0; t1[20 * 50 + 30] = 0; t1[22 * 50 + 22] = 0; t2[22 * 50 + 22] = 0;
      const distX = 2 + Math.floor(rng() * 15);
      fastWorld.structures["link_a"] = {
        id: "link_a", structureType: "link", ownerId: "blue",
        pos: { x: 20, y: 20, roomName: "W1N1" }, hits: 1000, hitsMax: 1000,
        store: { energy: 200 + Math.floor(rng() * 601) }, storeCapacity: C.LINK_CAPACITY,
        cooldown: rng() < 0.2 ? 3 : 0, effects: [], notifyWhenAttacked: true,
      };
      fastWorld.structures["link_b"] = {
        id: "link_b", structureType: "link", ownerId: "blue",
        pos: { x: 20 + distX, y: 20, roomName: "W1N1" }, hits: 1000, hitsMax: 1000,
        store: { energy: rng() < 0.4 ? 600 + Math.floor(rng() * 200) : Math.floor(rng() * 300) },
        storeCapacity: C.LINK_CAPACITY, cooldown: 0, effects: [], notifyWhenAttacked: true,
      };
      fastWorld.structures["ctrl_w0"] = {
        id: "ctrl_w0", structureType: "controller", ownerId: "blue", level: rng() < 0.25 ? 5 : 8,
        pos: { x: 25, y: 25, roomName: "W0N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0,
        progress: 0, ticksToDowngrade: 20000, effects: [], notifyWhenAttacked: true,
      };
      const opTermEff = rng() < 0.35
        ? [{ effect: C.PWR_OPERATE_TERMINAL, level: 1 + Math.floor(rng() * 5), ticksRemaining: 2 + Math.floor(rng() * 5) }]
        : [];
      fastWorld.structures["term_w1"] = {
        id: "term_w1", structureType: "terminal", ownerId: "blue",
        pos: { x: 22, y: 22, roomName: "W1N1" }, hits: 3000, hitsMax: 3000,
        store: { energy: 5000 + Math.floor(rng() * 50000), H: 1000 },
        storeCapacity: C.TERMINAL_CAPACITY, cooldown: rng() < 0.2 ? 3 : 0,
        effects: opTermEff, notifyWhenAttacked: true,
      };
      fastWorld.structures["term_w0"] = {
        id: "term_w0", structureType: "terminal", ownerId: "blue",
        pos: { x: 22, y: 22, roomName: "W0N1" }, hits: 3000, hitsMax: 3000,
        store: { energy: rng() < 0.35 ? C.TERMINAL_CAPACITY - 100 - Math.floor(rng() * 500) : 10000 },
        storeCapacity: C.TERMINAL_CAPACITY, cooldown: 0, effects: [], notifyWhenAttacked: true,
      };
    } else if (archetype >= 0.84 && archetype < 0.90) {
      // Step 6: PowerCreep enableRoom + 6 powers (OPERATE/DISRUPT_TOWER, FORTIFY, SHIELD, DISRUPT/OPERATE_SPAWN)
      ticks = Math.max(ticks, 5);
      for (let y = 18; y <= 22; y++) {
        for (let x = 18; x <= 23; x++) t1[y * 50 + x] = 0;
      }
      const ctrl = fastWorld.structures["ctrl1"];
      ctrl.ownerId = "blue";
      ctrl.level = 8;
      ctrl.pos = { x: 19, y: 20, roomName: "W1N1" };
      ctrl.isPowerEnabled = rng() < 0.55;
      const lvl = () => 1 + Math.floor(rng() * 5);
      fastWorld.powerCreeps["pc1"] = {
        id: "pc1", name: "Op1", ownerId: "blue", className: "operator", level: 25,
        pos: { x: 20, y: 20, roomName: "W1N1" },
        hits: 4000, hitsMax: 5000, store: { ops: rng() < 0.15 ? 20 : 300 }, storeCapacity: 500,
        ticksToLive: 1000, spawnCooldownTime: 0, notifyWhenAttacked: true,
        powers: {
          [C.PWR_OPERATE_TOWER]: { level: lvl(), cooldown: 0 },
          [C.PWR_DISRUPT_TOWER]: { level: lvl(), cooldown: 0 },
          [C.PWR_FORTIFY]: { level: lvl(), cooldown: 0 },
          [C.PWR_SHIELD]: { level: lvl(), cooldown: 0 },
          [C.PWR_OPERATE_SPAWN]: { level: lvl(), cooldown: 0 },
          [C.PWR_DISRUPT_SPAWN]: { level: lvl(), cooldown: 0 },
        },
        effects: [],
      };
      const twEff: Array<{ effect: number; level?: number; ticksRemaining: number }> = [];
      if (rng() < 0.45) twEff.push({ effect: rng() < 0.5 ? C.PWR_OPERATE_TOWER : C.PWR_DISRUPT_TOWER, level: lvl(), ticksRemaining: 1 + Math.floor(rng() * 5) });
      fastWorld.structures["tw1"] = {
        id: "tw1", structureType: "tower", ownerId: "blue",
        pos: { x: 21, y: 19, roomName: "W1N1" }, hits: 3000, hitsMax: 3000,
        store: { energy: 1000 }, storeCapacity: 1000, effects: twEff, notifyWhenAttacked: true,
      };
      const spEff: Array<{ effect: number; level?: number; ticksRemaining: number }> = [];
      const spChoice = rng();
      if (spChoice < 0.35) spEff.push({ effect: C.PWR_OPERATE_SPAWN, level: 1, ticksRemaining: 4 });
      else if (spChoice < 0.7) spEff.push({ effect: C.PWR_DISRUPT_SPAWN, level: lvl(), ticksRemaining: 1 + Math.floor(rng() * 4) });
      const spPreSpawning = rng() < 0.5;
      fastWorld.structures["sp1"] = {
        id: "sp1", structureType: "spawn", ownerId: "blue", name: "Spawn1",
        pos: { x: 20, y: 19, roomName: "W1N1" }, hits: 5000, hitsMax: 5000,
        store: { energy: 300 }, storeCapacity: 300, effects: spEff, notifyWhenAttacked: true,
        spawning: spPreSpawning ? { name: "pre_s", needTime: 9, remainingTime: 4, body: ["move", "carry", "work"], ownerId: "blue", cost: 200 } : null,
      };
      if (spPreSpawning) {
        spawnCreepRecord(fastWorld, { name: "pre_s", ownerId: "blue", pos: { x: 20, y: 19, roomName: "W1N1" }, body: ["move", "carry", "work"], spawning: true });
      }
      const wallEff: Array<{ effect: number; level?: number; ticksRemaining: number }> = [];
      if (rng() < 0.45) wallEff.push({ effect: C.PWR_FORTIFY, level: lvl(), ticksRemaining: 1 + Math.floor(rng() * 5) });
      fastWorld.structures["pc_ramp"] = {
        id: "pc_ramp", structureType: "rampart", ownerId: "blue", isPublic: false,
        pos: { x: 22, y: 20, roomName: "W1N1" }, hits: 5000, hitsMax: C.RAMPART_HITS_MAX[8] ?? 300000000,
        store: {}, storeCapacity: 0, ticksToDecay: 100, effects: wallEff, notifyWhenAttacked: true,
      };
      fastWorld.structures["pc_wall"] = {
        id: "pc_wall", structureType: "constructedWall",
        pos: { x: 21, y: 21, roomName: "W1N1" }, hits: 5000, hitsMax: C.WALL_HITS_MAX,
        store: {}, storeCapacity: 0, effects: rng() < 0.4 ? [{ effect: C.PWR_FORTIFY, level: lvl(), ticksRemaining: 1 + Math.floor(rng() * 4) }] : [],
        notifyWhenAttacked: true,
      };
      if (rng() < 0.4) {
        fastWorld.constructionSites["pc_cs"] = {
          id: "pc_cs", ownerId: "blue", pos: { x: 20, y: 20, roomName: "W1N1" },
          structureType: "road", progress: 0, progressTotal: 300,
        };
      }
      spawnCreepRecord(fastWorld, {
        name: "pc_foe", ownerId: "red", pos: { x: 22, y: 21, roomName: "W1N1" },
        body: ["tough", "work", "work", "attack", "move"],
      });
    } else if (archetype >= 0.90 && archetype < 0.94) {
      // S6 + N6: source disrupt/regen, mineral regen + extractor cooldown, deposit harvest/decay, portal decay, powerBank hitback/decay
      ticks = Math.max(ticks, 5);
      fastWorld.config.enableDecay = true;
      fastWorld.structures["ctrl1"].level = 8;
      for (let y = 19; y <= 25; y++) {
        for (let x = 19; x <= 29; x++) t1[y * 50 + x] = 0;
      }
      for (const [sid, st] of Object.entries(fastWorld.structures)) {
        if (sid === "ctrl1") continue;
        if (st.pos.roomName === "W1N1" && st.pos.x >= 19 && st.pos.x <= 29 && st.pos.y >= 19 && st.pos.y <= 25) {
          delete fastWorld.structures[sid];
        }
      }
      fastWorld.sources["src1"] = {
        id: "src1",
        pos: { x: 20, y: 20, roomName: "W1N1" },
        energy: 2500,
        energyCapacity: C.SOURCE_ENERGY_CAPACITY,
        regenActive: true,
        ticksToRegeneration: 10 + Math.floor(rng() * 16),
        effects: rng() < 0.5
          ? [{ effect: C.PWR_DISRUPT_SOURCE, level: 1 + Math.floor(rng() * 5), ticksRemaining: 8 }]
          : [{ effect: C.PWR_REGEN_SOURCE, level: 1 + Math.floor(rng() * 5), ticksRemaining: 30 }],
      };
      const minEmpty = rng() < 0.5;
      fastWorld.minerals["min1"] = {
        id: "min1",
        pos: { x: 23, y: 20, roomName: "W1N1" },
        mineralType: "H",
        mineralAmount: minEmpty ? 0 : 100,
        density: 1 + Math.floor(rng() * 4),
        regenActive: minEmpty,
        ticksToRegeneration: minEmpty ? 1 + Math.floor(rng() * 4) : C.MINERAL_REGEN_TIME,
        effects: !minEmpty && rng() < 0.5
          ? [{ effect: C.PWR_REGEN_MINERAL, level: 1 + Math.floor(rng() * 5), ticksRemaining: 20 }]
          : [],
      };
      fastWorld.structures["ext_min1"] = {
        id: "ext_min1",
        structureType: "extractor",
        ownerId: "blue",
        pos: { x: 23, y: 20, roomName: "W1N1" },
        hits: C.EXTRACTOR_HITS,
        hitsMax: C.EXTRACTOR_HITS,
        store: {},
        storeCapacity: 0,
        cooldown: 0,
        effects: [],
        notifyWhenAttacked: true,
      };
      spawnCreepRecord(fastWorld, {
        name: "s6_m", ownerId: "blue", pos: { x: 23, y: 21, roomName: "W1N1" },
        body: ["work", "work", "carry", "move"],
      });
      fastWorld.deposits["dep1"] = {
        id: "dep1",
        pos: { x: 25, y: 20, roomName: "W1N1" },
        depositType: "silicon",
        harvested: 10,
        cooldown: 0,
        lastCooldown: 0,
        ticksToDecay: 1 + Math.floor(rng() * 25),
      };
      spawnCreepRecord(fastWorld, {
        name: "n6_d", ownerId: "blue", pos: { x: 25, y: 21, roomName: "W1N1" },
        body: ["work", "work", "carry", "move"],
      });
      fastWorld.structures["port1"] = {
        id: "port1",
        structureType: "portal",
        pos: { x: 27, y: 20, roomName: "W1N1" },
        hits: 0,
        hitsMax: 0,
        store: {},
        storeCapacity: 0,
        destination: { x: 25, y: 25, roomName: "W0N1" },
        ticksToDecay: Math.floor(rng() * 3),
        effects: [],
        notifyWhenAttacked: true,
      };
      fastWorld.structures["port_wall"] = {
        id: "port_wall",
        structureType: "constructedWall",
        pos: { x: 28, y: 21, roomName: "W1N1" },
        hits: 1000,
        hitsMax: C.WALL_HITS_MAX,
        store: {},
        storeCapacity: 0,
        effects: [],
        notifyWhenAttacked: true,
      };
      fastWorld.structures["pb1"] = {
        id: "pb1",
        structureType: "powerBank",
        pos: { x: 22, y: 23, roomName: "W1N1" },
        hits: 50000,
        hitsMax: C.POWER_BANK_HITS,
        power: 5000,
        store: { power: 5000 },
        storeCapacity: 0,
        ticksToDecay: 1 + Math.floor(rng() * 6),
        effects: [],
        notifyWhenAttacked: true,
      };
      spawnCreepRecord(fastWorld, {
        name: "n6_att", ownerId: "blue", pos: { x: 21, y: 23, roomName: "W1N1" },
        body: ["tough", "tough", "attack", "attack", "move"],
      });
    } else if (archetype >= 0.94 && archetype < 0.97) {
      // L1 + L2: custom energyStructures spawn ordering, renew boost stripping + excess drop, CLAIM non-renewable check
      ticks = Math.max(ticks, 5);
      fastWorld.structures["ctrl1"].level = 8;
      for (let y = 19; y <= 23; y++) {
        for (let x = 19; x <= 27; x++) t1[y * 50 + x] = 0;
      }
      for (const [sid, st] of Object.entries(fastWorld.structures)) {
        if (sid === "ctrl1") continue;
        if (st.pos.roomName === "W1N1" && st.pos.x >= 19 && st.pos.x <= 27 && st.pos.y >= 19 && st.pos.y <= 23) {
          delete fastWorld.structures[sid];
        }
      }
      fastWorld.structures["sp1"] = {
        id: "sp1", structureType: "spawn", ownerId: "blue", name: "Spawn1",
        pos: { x: 20, y: 20, roomName: "W1N1" }, hits: C.SPAWN_HITS, hitsMax: C.SPAWN_HITS,
        store: { energy: 300 }, storeCapacity: C.SPAWN_ENERGY_CAPACITY, effects: [], notifyWhenAttacked: true,
      };
      fastWorld.structures["ext_l1_1"] = {
        id: "ext_l1_1", structureType: "extension", ownerId: "blue",
        pos: { x: 24, y: 20, roomName: "W1N1" }, hits: C.EXTENSION_HITS, hitsMax: C.EXTENSION_HITS,
        store: { energy: 100 }, storeCapacity: 200, effects: [], notifyWhenAttacked: true,
      };
      fastWorld.structures["ext_l1_2"] = {
        id: "ext_l1_2", structureType: "extension", ownerId: "blue",
        pos: { x: 26, y: 20, roomName: "W1N1" }, hits: C.EXTENSION_HITS, hitsMax: C.EXTENSION_HITS,
        store: { energy: 100 }, storeCapacity: 200, effects: [], notifyWhenAttacked: true,
      };
      const boosted = spawnCreepRecord(fastWorld, {
        name: "l1_c", ownerId: "blue", pos: { x: 21, y: 20, roomName: "W1N1" },
        body: ["carry", "work", "move"],
        boosts: { carry: "KH", work: "LH" },
        ticksToLive: 800,
      });
      boosted.store.energy = 100;
      spawnCreepRecord(fastWorld, {
        name: "l2_c", ownerId: "blue", pos: { x: 20, y: 21, roomName: "W1N1" },
        body: ["claim", "move"],
        ticksToLive: 300,
      });
    } else if (archetype >= 0.97) {
      // S8: factory (leveled + PWR_OPERATE_FACTORY), powerSpawn (PWR_OPERATE_POWER), observer, storage, PWR_OPERATE_EXTENSION
      ticks = Math.max(ticks, 5);
      fastWorld.structures["ctrl1"].level = 8;
      fastWorld.structures["ctrl1"].isPowerEnabled = true;
      for (let y = 19; y <= 24; y++) {
        for (let x = 19; x <= 24; x++) t1[y * 50 + x] = 0;
      }
      for (const [sid, st] of Object.entries(fastWorld.structures)) {
        if (sid === "ctrl1") continue;
        if (st.pos.roomName === "W1N1" && st.pos.x >= 19 && st.pos.x <= 24 && st.pos.y >= 19 && st.pos.y <= 24) {
          delete fastWorld.structures[sid];
        }
      }
      const hasFacLevel = rng() < 0.7;
      fastWorld.structures["fac1"] = {
        id: "fac1", structureType: "factory", ownerId: "blue",
        level: hasFacLevel ? 1 : undefined,
        pos: { x: 20, y: 20, roomName: "W1N1" }, hits: C.FACTORY_HITS, hitsMax: C.FACTORY_HITS,
        store: { wire: 100, oxidant: 200, utrium_bar: 100, U: 1000, energy: 2000 },
        storeCapacity: C.FACTORY_CAPACITY, cooldown: 0,
        effects: hasFacLevel && rng() < 0.5
          ? [{ effect: C.PWR_OPERATE_FACTORY, level: 1, ticksRemaining: 10 }]
          : [],
        notifyWhenAttacked: true,
      };
      fastWorld.structures["ps1"] = {
        id: "ps1", structureType: "powerSpawn", ownerId: "blue",
        pos: { x: 21, y: 20, roomName: "W1N1" }, hits: C.POWER_SPAWN_HITS, hitsMax: C.POWER_SPAWN_HITS,
        store: { power: 50, energy: 5000 },
        storeCapacity: C.POWER_SPAWN_ENERGY_CAPACITY + C.POWER_SPAWN_POWER_CAPACITY,
        effects: rng() < 0.7
          ? [{ effect: C.PWR_OPERATE_POWER, level: 2, ticksRemaining: 10 }]
          : [],
        notifyWhenAttacked: true,
      };
      fastWorld.structures["obs1"] = {
        id: "obs1", structureType: "observer", ownerId: "blue",
        pos: { x: 22, y: 20, roomName: "W1N1" }, hits: C.OBSERVER_HITS, hitsMax: C.OBSERVER_HITS,
        store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
      };
      fastWorld.structures["stor1"] = {
        id: "stor1", structureType: "storage", ownerId: "blue",
        pos: { x: 20, y: 21, roomName: "W1N1" }, hits: C.STORAGE_HITS, hitsMax: C.STORAGE_HITS,
        store: { energy: 50000 }, storeCapacity: C.STORAGE_CAPACITY, effects: [], notifyWhenAttacked: true,
      };
      fastWorld.structures["ext_s8"] = {
        id: "ext_s8", structureType: "extension", ownerId: "blue",
        pos: { x: 21, y: 21, roomName: "W1N1" }, hits: C.EXTENSION_HITS, hitsMax: C.EXTENSION_HITS,
        store: { energy: 0 }, storeCapacity: 200, effects: [], notifyWhenAttacked: true,
      };
      fastWorld.powerCreeps["pc_s8"] = {
        id: "pc_s8", name: "OpS8", ownerId: "blue", className: "operator", level: 25,
        pos: { x: 21, y: 22, roomName: "W1N1" }, hits: 5000, hitsMax: 5000,
        store: { ops: 300 }, storeCapacity: 500, ticksToLive: 1000, spawnCooldownTime: 0,
        powers: {
          [C.PWR_OPERATE_FACTORY]: { level: 1, cooldown: 0 },
          [C.PWR_OPERATE_POWER]: { level: 2, cooldown: 0 },
          [C.PWR_OPERATE_OBSERVER]: { level: 1, cooldown: 0 },
          [C.PWR_OPERATE_EXTENSION]: { level: 1, cooldown: 0 },
          [C.PWR_DISRUPT_SOURCE]: { level: 1, cooldown: 0 },
          [C.PWR_REGEN_SOURCE]: { level: 1, cooldown: 0 },
          [C.PWR_REGEN_MINERAL]: { level: 1, cooldown: 0 },
        },
        effects: [], notifyWhenAttacked: true,
      };
    } else {
      const creepCount = 2 + Math.floor(rng() * 6);
      for (let k = 0; k < creepCount; k++) {
        const pos = pickFree("W1N1", t1, 10, 15, 10, 15);
        const ownerId = k % 2 === 0 ? "blue" : "red";
        const body = BODIES[Math.floor(rng() * BODIES.length)];
        const cr = spawnCreepRecord(fastWorld, { name: `c_${k}`, ownerId, pos, body });
        if (body.includes("carry")) cr.store.energy = Math.floor(rng() * 50);
        if (rng() < 0.35) cr.ticksToLive = 1 + Math.floor(rng() * 20);
      }
    }

    const refWorld = cloneWorldState(fastWorld);

    for (let t = 0; t < ticks; t++) {
      if (t === 0 && swapIds) {
        fastWorld.intents.push({ factionId: "blue", kind: "move", actorId: swapIds.a, args: { direction: C.RIGHT }, seq: fastWorld.intentSeq++ });
        fastWorld.intents.push({ factionId: "blue", kind: "move", actorId: swapIds.b, args: { direction: C.LEFT }, seq: fastWorld.intentSeq++ });
        fastWorld.intents.push({ factionId: "blue", kind: "move", actorId: swapIds.c, args: { direction: C.TOP }, seq: fastWorld.intentSeq++ });
      } else if (pullTickIntents && t < pullTickIntents.length) {
        for (const pi of pullTickIntents[t]) {
          fastWorld.intents.push({ ...pi, seq: fastWorld.intentSeq++ });
        }
      } else {
        generateRandomIntentsForTick(fastWorld, rng);
      }
      const intentsCopy = fastWorld.intents.map((it) => ({ ...it, args: { ...it.args } }));

      const activeRooms = new Set<string>();
      for (const c of Object.values(refWorld.creeps)) activeRooms.add(c.pos.roomName);
      for (const pc of Object.values(refWorld.powerCreeps)) {
        if (pc.pos) activeRooms.add(pc.pos.roomName);
      }
      for (const s of Object.values(refWorld.structures)) {
        if (
          s.ownerId ||
          s.structureType === "road" ||
          s.structureType === "container" ||
          s.structureType === "rampart" ||
          s.structureType === "powerBank" ||
          s.structureType === "portal" ||
          s.structureType === "keeperLair" ||
          s.structureType === "invaderCore"
        ) {
          activeRooms.add(s.pos.roomName);
        }
      }
      for (const cs of Object.values(refWorld.constructionSites)) activeRooms.add(cs.pos.roomName);
      for (const r of Object.values(refWorld.resources)) activeRooms.add(r.pos.roomName);
      for (const t of Object.values(refWorld.tombstones)) activeRooms.add(t.pos.roomName);
      for (const ru of Object.values(refWorld.ruins)) activeRooms.add(ru.pos.roomName);
      for (const n of Object.values(refWorld.nukes)) activeRooms.add(n.pos.roomName);
      for (const s of Object.values(refWorld.sources)) activeRooms.add(s.pos.roomName);
      for (const m of Object.values(refWorld.minerals)) activeRooms.add(m.pos.roomName);
      for (const d of Object.values(refWorld.deposits)) activeRooms.add(d.pos.roomName);
      for (const it of intentsCopy) {
        if (it.kind === "create_site" && refWorld.rooms[it.actorId]) activeRooms.add(it.actorId);
        if (it.kind === "launch_nuke" && it.args?.pos?.roomName && refWorld.rooms[it.args.pos.roomName]) {
          activeRooms.add(it.args.pos.roomName);
        }
        if (it.kind === "terminal_send" && it.args?.destination && refWorld.rooms[it.args.destination]) {
          activeRooms.add(it.args.destination);
        }
      }

      const refResults: Array<{ rn: string; refObjects: Record<string, any> }> = [];
      for (const rn of activeRooms) {
        const refObjects = await runRefereeTickForRoom(refWorld, rn, intentsCopy);
        refResults.push({ rn, refObjects });
      }
      runRefereeMarketTick(refResults.map((r) => r.refObjects), refWorld.time, Object.keys(refWorld.rooms));
      runRefereePowerTick(refResults.map((r) => r.refObjects), refWorld.time);
      refWorld.time += 1;
      const moves: InterRoomMove[] = [];
      const crossRoomNewNukeIds = new Set<string>();
      for (const { rn, refObjects } of refResults) {
        moves.push(...applyRefereeObjectsToWorld(refWorld, rn, refObjects, intentsCopy, crossRoomNewNukeIds));
      }
      if (moves.length > 0) applyInterRoomMoves(refWorld, moves);

      resolveTick(fastWorld);

      // Compare all active rooms between fastWorld and refWorld (via synthetic refObjects)
      const diffs: RuleDiff[] = [];
      let exitedOutOfWorld = false;
      for (const rn of activeRooms) {
        const r = refResults.find((x) => x.rn === rn);
        if (!r) continue;
        const d = diffRoomStates(fastWorld, r.refObjects, rn, refWorld.time - 1, undefined, intentsCopy);
        for (const item of d) {
          if (item.objectType === "nuke") continue; // compared globally below for cross-room launches
          if (item.field === "alive" && item.fastValue === true && item.refValue === false) {
            if (item.objectType === "powerCreep") {
              const fpc = fastWorld.powerCreeps[item.objectId];
              if (fpc?.pos && refWorld.powerCreeps[item.objectId]?.pos?.roomName === fpc.pos.roomName) continue;
            }
            const fc = fastWorld.creeps[item.objectId];
            if (fc && Object.values(refWorld.creeps).some((rc) => rc.name === fc.name)) continue;
          }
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

      if (!exitedOutOfWorld) {
        // C8: Global nuke parity check (covers self-room and cross-room launches)
        const fastNukes = Object.values(fastWorld.nukes);
        const refNukes = Object.values(refWorld.nukes);
        const matchedRefNukes = new Set<string>();
        for (const fn of fastNukes) {
          let rn = refWorld.nukes[fn.id];
          if (!rn) {
            rn = refNukes.find(
              (x) =>
                !matchedRefNukes.has(x.id) &&
                x.pos.roomName === fn.pos.roomName &&
                x.pos.x === fn.pos.x &&
                x.pos.y === fn.pos.y &&
                x.launchRoomName === fn.launchRoomName,
            )!;
          }
          if (!rn) {
            diffs.push({ roomName: fn.pos.roomName, tick: refWorld.time - 1, objectId: fn.id, objectType: "nuke", field: "exists", fastValue: true, refValue: false, intents: [] });
            continue;
          }
          matchedRefNukes.add(rn.id);
          if (fn.timeToLand !== rn.timeToLand) {
            diffs.push({ roomName: fn.pos.roomName, tick: refWorld.time - 1, objectId: fn.id, objectType: "nuke", field: "timeToLand", fastValue: fn.timeToLand, refValue: rn.timeToLand, intents: [] });
          }
        }
        for (const rn of refNukes) {
          if (matchedRefNukes.has(rn.id)) continue;
          diffs.push({ roomName: rn.pos.roomName, tick: refWorld.time - 1, objectId: rn.id, objectType: "nuke", field: "exists", fastValue: false, refValue: true, intents: [] });
        }

        for (const fid of Object.keys(fastWorld.factions)) {
          const fbb = fastWorld.factions[fid]?.ledger.borderBounces ?? 0;
          const rbb = refWorld.factions[fid]?.ledger.borderBounces ?? 0;
          if (fbb !== rbb) {
            diffs.push({
              roomName: "world",
              tick: refWorld.time - 1,
              objectId: fid,
              objectType: "faction",
              field: "borderBounces",
              fastValue: fbb,
              refValue: rbb,
              intents: [],
            });
          }
        }
      }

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
        if (!quiet) {
          console.error(JSON.stringify({ status: "DIFF_FOUND", ...failure }, null, 2));
          console.error(`Reproduce with: npm run sim:fuzz -- --cases ${cases} --seed ${seed}`);
        }
        return { passed: false, casesRun: ci + 1, elapsedSec: (performance.now() - startMs) / 1000, failure };
      }

      // Keep fastWorld and refWorld synced on auto-generated IDs (creeps, dropped resources, sites, structures, tombstones)
      for (const fc of Object.values(fastWorld.creeps)) {
        if (!refWorld.creeps[fc.id]) {
          const match = Object.values(refWorld.creeps).find(
            (rc) => rc.name === fc.name && rc.ownerId === fc.ownerId && Boolean(rc.spawning) === Boolean(fc.spawning),
          );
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
      for (const ft of Object.values(fastWorld.tombstones)) {
        if (!refWorld.tombstones[ft.id]) {
          const match = Object.values(refWorld.tombstones).find(
            (rt) =>
              rt.pos.roomName === ft.pos.roomName &&
              rt.pos.x === ft.pos.x &&
              rt.pos.y === ft.pos.y &&
              rt.creepName === ft.creepName &&
              rt.deathTime === ft.deathTime,
          );
          if (match) {
            delete refWorld.tombstones[match.id];
            match.id = ft.id;
            refWorld.tombstones[ft.id] = match;
          }
        }
      }
      for (const fn of Object.values(fastWorld.nukes)) {
        if (!refWorld.nukes[fn.id]) {
          const match = Object.values(refWorld.nukes).find(
            (rn) =>
              rn.pos.roomName === fn.pos.roomName &&
              rn.pos.x === fn.pos.x &&
              rn.pos.y === fn.pos.y &&
              rn.launchRoomName === fn.launchRoomName,
          );
          if (match) {
            delete refWorld.nukes[match.id];
            match.id = fn.id;
            refWorld.nukes[fn.id] = match;
          }
        }
      }
      for (const fr of Object.values(fastWorld.ruins)) {
        if (!refWorld.ruins[fr.id]) {
          const match = Object.values(refWorld.ruins).find(
            (rr) =>
              rr.pos.roomName === fr.pos.roomName &&
              rr.pos.x === fr.pos.x &&
              rr.pos.y === fr.pos.y &&
              rr.structureType === fr.structureType,
          );
          if (match) {
            delete refWorld.ruins[match.id];
            match.id = fr.id;
            refWorld.ruins[fr.id] = match;
          }
        }
      }
      for (const fm of Object.values(fastWorld.minerals)) {
        const rm = refWorld.minerals[fm.id];
        if (rm && rm.density !== fm.density) rm.density = fm.density;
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
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err: any) {
    console.error(err?.message ?? String(err));
    process.exit(1);
  }
  if (parsed.listMutations) {
    console.log(TEST_MUTATIONS.filter((m) => m !== "none").join("\n"));
    process.exit(0);
  }
  runFuzzSuite({
    cases: parsed.cases,
    seed: parsed.seed,
    mutation: parsed.mutation,
    quiet: parsed.quiet,
  })
    .then((res) => process.exit(res.passed ? 0 : 1))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
