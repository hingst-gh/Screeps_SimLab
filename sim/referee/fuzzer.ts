// sim/referee/fuzzer.ts — Differential fuzzer comparing Fast Engine vs @screeps/engine@4.4.4.
// Usage: npm run sim:fuzz -- --cases 5000 --seed 1

import { createPrng } from "../engine/prng.ts";
import { createFactionState, createWorldState, ensureRoom, spawnCreepRecord } from "../engine/worldState.ts";
import { resolveTick } from "../engine/tickResolver.ts";
import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import { posRange } from "../engine/coords.ts";
import { runRefereeTickForRoom, diffRoomStates } from "./converter.ts";
import { formatExclusionsNotice } from "./exclusions.ts";

function parseArgs(argv: string[]) {
  let cases = 5000;
  let seed = 1;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--cases" && argv[i + 1]) cases = Number(argv[++i]);
    if (argv[i] === "--seed" && argv[i + 1]) seed = Number(argv[++i]);
  }
  return { cases, seed };
}

function cloneWorldForFast(w: ReturnType<typeof createWorldState>) {
  const c = createWorldState(w.seed, w.config);
  c.time = w.time;
  c.factions = JSON.parse(JSON.stringify(w.factions));
  for (const f of Object.values(c.factions)) {
    f.observedRoomsNextTick = new Set();
  }
  for (const [k, r] of Object.entries(w.rooms)) {
    c.rooms[k] = { ...r, terrain: new Uint8Array(r.terrain), eventLog: [], visuals: {} };
  }
  c.creeps = JSON.parse(JSON.stringify(w.creeps));
  c.structures = JSON.parse(JSON.stringify(w.structures));
  c.sources = JSON.parse(JSON.stringify(w.sources));
  c.constructionSites = JSON.parse(JSON.stringify(w.constructionSites));
  c.resources = JSON.parse(JSON.stringify(w.resources));
  c.tombstones = JSON.parse(JSON.stringify(w.tombstones));
  c.ruins = JSON.parse(JSON.stringify(w.ruins));
  c.intents = JSON.parse(JSON.stringify(w.intents));
  c.intentSeq = w.intentSeq;
  return c;
}

async function runFuzzer(): Promise<void> {
  const { cases, seed } = parseArgs(process.argv.slice(2));
  const masterRng = createPrng(seed);
  console.log(`[sim:fuzz] Running ${cases} seeded cases (seed=${seed})`);
  console.log(`[sim:fuzz] ${formatExclusionsNotice()}`);

  const bodies = [
    ["attack", "move"],
    ["tough", "attack", "move"],
    ["ranged_attack", "move"],
    ["heal", "move"],
    ["work", "carry", "move"],
    ["attack", "ranged_attack", "heal", "move"],
    ["move", "move"],
    ["tough", "tough", "move"],
  ];

  const startMs = performance.now();
  for (let ci = 0; ci < cases; ci++) {
    const caseSeed = Math.floor(masterRng() * 0xffffffff);
    const rng = createPrng(caseSeed);
    const world = createWorldState(caseSeed, { enableInvaders: false, enableKeepers: false, enableDecay: false });
    world.factions["blue"] = createFactionState("blue", "blue");
    world.factions["red"] = createFactionState("red", "red");
    const roomName = "W1N1";
    const terrain = new Uint8Array(2500);
    for (let i = 0; i < 6; i++) {
      const wx = 8 + Math.floor(rng() * 14);
      const wy = 8 + Math.floor(rng() * 14);
      terrain[wy * 50 + wx] = rng() < 0.5 ? 1 : 2;
    }
    ensureRoom(world, roomName, terrain);

    const occupied = new Set<string>();
    const pickFree = (min = 8, max = 16): { x: number; y: number } => {
      for (let a = 0; a < 100; a++) {
        const x = min + Math.floor(rng() * (max - min + 1));
        const y = min + Math.floor(rng() * (max - min + 1));
        if ((terrain[y * 50 + x] & 1) === 0 && !occupied.has(`${x},${y}`)) {
          occupied.add(`${x},${y}`);
          return { x, y };
        }
      }
      return { x: min, y: min };
    };

    const srcPos = pickFree(10, 14);
    world.sources["src1"] = {
      id: "src1", pos: { ...srcPos, roomName }, energy: 3000, energyCapacity: 3000, ticksToRegeneration: 300, effects: [],
    };
    const ctrlPos = pickFree(10, 14);
    const ctrlLevel = rng() < 0.25 ? 8 : 2;
    world.structures["ctrl1"] = {
      id: "ctrl1", structureType: "controller", ownerId: "blue", pos: { ...ctrlPos, roomName },
      hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
      level: ctrlLevel, progress: 0, progressTotal: C.CONTROLLER_LEVELS[ctrlLevel] ?? 0, ticksToDowngrade: 15000,
    };

    const towers: string[] = [];
    if (rng() < 0.4) {
      const tp = pickFree(10, 14);
      world.structures["tw1"] = {
        id: "tw1", structureType: "tower", ownerId: "blue", pos: { ...tp, roomName },
        hits: 3000, hitsMax: 3000, store: { energy: 500 }, storeCapacity: 1000, effects: [], notifyWhenAttacked: true,
      };
      towers.push("tw1");
    }

    const ramparts: string[] = [];
    const rampCoords = new Set<string>();
    const rampCount = Math.floor(rng() * 3);
    for (let r = 0; r < rampCount; r++) {
      let rp = pickFree(10, 15);
      while (rampCoords.has(`${rp.x},${rp.y}`)) {
        occupied.delete(`${rp.x},${rp.y}`);
        rp = pickFree(10, 15);
      }
      rampCoords.add(`${rp.x},${rp.y}`);
      const id = `ramp_${r}`;
      world.structures[id] = {
        id, structureType: "rampart", ownerId: rng() < 0.5 ? "blue" : "red", pos: { ...rp, roomName },
        hits: 500 + Math.floor(rng() * 1000), hitsMax: 300000, store: {}, storeCapacity: 0,
        isPublic: rng() < 0.5, ticksToDecay: 100, effects: [], notifyWhenAttacked: true,
      };
      ramparts.push(id);
      occupied.delete(`${rp.x},${rp.y}`);
    }

    const creepCount = 2 + Math.floor(rng() * 7);
    const creepIds: string[] = [];
    for (let k = 0; k < creepCount; k++) {
      const pos = pickFree(10, 15);
      const ownerId = k % 2 === 0 ? "blue" : "red";
      const body = bodies[Math.floor(rng() * bodies.length)];
      const cr = spawnCreepRecord(world, {
        name: `c_${k}`,
        ownerId,
        pos: { ...pos, roomName },
        body,
      });
      if (body.includes("carry")) cr.store.energy = Math.floor(rng() * 50);
      creepIds.push(cr.id);
    }

    const push = (factionId: string, kind: string, actorId: string, args: Record<string, any>) => {
      world.intents.push({ factionId, kind, actorId, args, seq: world.intentSeq++ });
    };

    for (const cid of creepIds) {
      const cr = world.creeps[cid];
      if (rng() < 0.65) {
        const dir = 1 + Math.floor(rng() * 8);
        push(cr.ownerId, "move", cr.id, { direction: dir });
      }
      const actRoll = rng();
      if (cr.body.some((p) => p.type === "attack") && actRoll < 0.5) {
        const adj = creepIds.map((id) => world.creeps[id]).filter((t) => t.id !== cr.id && t.ownerId !== cr.ownerId && posRange(t.pos.x, t.pos.y, cr.pos.x, cr.pos.y) <= 1);
        if (adj.length > 0) push(cr.ownerId, "attack", cr.id, { targetId: adj[Math.floor(rng() * adj.length)].id });
      } else if (cr.body.some((p) => p.type === "ranged_attack") && actRoll < 0.5) {
        const near = creepIds.map((id) => world.creeps[id]).filter((t) => t.id !== cr.id && t.ownerId !== cr.ownerId && posRange(t.pos.x, t.pos.y, cr.pos.x, cr.pos.y) <= 3);
        if (near.length > 0) {
          if (rng() < 0.3) push(cr.ownerId, "ranged_mass_attack", cr.id, {});
          else push(cr.ownerId, "ranged_attack", cr.id, { targetId: near[Math.floor(rng() * near.length)].id });
        }
      } else if (cr.body.some((p) => p.type === "heal") && actRoll < 0.5) {
        const allies = creepIds.map((id) => world.creeps[id]).filter((t) => t.ownerId === cr.ownerId && posRange(t.pos.x, t.pos.y, cr.pos.x, cr.pos.y) <= 3);
        if (allies.length > 0) {
          const t = allies[Math.floor(rng() * allies.length)];
          if (posRange(t.pos.x, t.pos.y, cr.pos.x, cr.pos.y) <= 1) push(cr.ownerId, "heal", cr.id, { targetId: t.id });
          else push(cr.ownerId, "ranged_heal", cr.id, { targetId: t.id });
        }
      } else if (cr.body.some((p) => p.type === "work") && actRoll < 0.6) {
        if (posRange(cr.pos.x, cr.pos.y, srcPos.x, srcPos.y) <= 1) {
          push(cr.ownerId, "harvest", cr.id, { targetId: "src1" });
        } else if (cr.ownerId === "blue" && (cr.store.energy ?? 0) > 0 && posRange(cr.pos.x, cr.pos.y, ctrlPos.x, ctrlPos.y) <= 3) {
          push(cr.ownerId, "upgrade_controller", cr.id, { targetId: "ctrl1" });
        }
      }
    }

    for (const tid of towers) {
      const reds = creepIds.map((id) => world.creeps[id]).filter((c) => c.ownerId === "red");
      if (reds.length > 0 && rng() < 0.7) {
        push("blue", "tower_attack", tid, { targetId: reds[Math.floor(rng() * reds.length)].id });
      }
    }
    // Note: same-tick rampart_set_public vs hostile move is excluded (see exclusions.ts S2);
    // ramparts are still randomly generated as public/private every case to fuzz M7 & C2.

    const intentsCopy = JSON.parse(JSON.stringify(world.intents));
    const fastWorld = cloneWorldForFast(world);
    resolveTick(fastWorld);
    const refObjects = await runRefereeTickForRoom(world, roomName, intentsCopy);
    const diffs = diffRoomStates(fastWorld, refObjects, roomName, world.time);

    if (diffs.length > 0) {
      const refCreeps = Object.values(refObjects).filter((o: any) => o?.type === "creep");
      console.error(
        JSON.stringify(
          {
            status: "DIFF_FOUND",
            seed,
            caseIndex: ci,
            caseSeed,
            tick: world.time,
            diffs,
            creeps: Object.values(world.creeps).map((c) => ({ id: c.id, owner: c.ownerId, pos: c.pos, body: c.body.map((p) => p.type), fatigue: c.fatigue })),
            intents: intentsCopy.map((i: any) => ({ f: i.factionId, k: i.kind, a: i.actorId, args: i.args })),
            refCreeps: refCreeps.map((c: any) => ({ id: c._id, x: c.x, y: c.y, hits: c.hits, fatigue: c.fatigue })),
          },
          null,
          2,
        ),
      );
      process.exit(1);
    }
  }

  const elapsed = ((performance.now() - startMs) / 1000).toFixed(2);
  console.log(`[sim:fuzz] PASS: ${cases} cases matched @screeps/engine@4.4.4 with 0 diffs in ${elapsed}s`);
  process.exit(0);
}

runFuzzer().catch((err) => {
  console.error(err);
  process.exit(1);
});
