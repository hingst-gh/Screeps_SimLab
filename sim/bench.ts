// sim/bench.ts — Phase 1 benchmark measuring all Section 0.1 / 0.3 rows.
// Usage: npm run sim:bench

import { Worker } from "node:worker_threads";
import { createFactionState, createWorldState, ensureRoom, spawnCreepRecord } from "./engine/worldState.ts";
import { resolveTick } from "./engine/tickResolver.ts";
import { createScreepsRealm } from "./engine/apiFactory.ts";
import { runRefereeTickForRoom, applyRefereeObjectsToWorld } from "./referee/converter.ts";
import { isUsingPathfinderFallback } from "./engine/pathfinder.ts";
import { formatExclusionsNotice } from "./referee/exclusions.ts";
import { runMatch } from "./runner/matchRunner.ts";
import { buildSuite } from "./scenarios/suites.ts";

function buildRcl8World(seed = 1) {
  const world = createWorldState(seed, { enableInvaders: false, enableKeepers: false, enableDecay: false });
  world.factions["blue"] = createFactionState("blue", "blue");
  ensureRoom(world, "W1N1");
  world.structures["ctrl"] = {
    id: "ctrl", structureType: "controller", ownerId: "blue", level: 8,
    pos: { x: 25, y: 12, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true, progress: 0, ticksToDowngrade: 200000,
  };
  let sc = 0;
  for (let y = 10; y < 30 && sc < 400; y++) {
    for (let x = 10; x < 30 && sc < 400; x++) {
      if (x === 25 && y === 12) continue;
      world.structures[`rd_${sc}`] = {
        id: `rd_${sc}`, structureType: sc % 20 === 0 ? "rampart" : "road", ownerId: sc % 20 === 0 ? "blue" : undefined,
        pos: { x, y, roomName: "W1N1" }, hits: 5000, hitsMax: 5000, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true, isPublic: true,
      };
      sc++;
    }
  }
  for (let i = 0; i < 50; i++) {
    spawnCreepRecord(world, {
      name: `c${i}`, ownerId: "blue",
      pos: { x: 5 + (i % 10) * 4, y: 32 + Math.floor(i / 10) * 2, roomName: "W1N1" },
      body: ["work", "carry", "move", "move"],
    });
  }
  return world;
}

async function benchEmpty(ticks: number): Promise<number> {
  const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
  world.factions["blue"] = createFactionState("blue", "blue");
  ensureRoom(world, "W1N1");
  const t0 = performance.now();
  for (let i = 0; i < ticks; i++) resolveTick(world);
  const dt = (performance.now() - t0) / 1000;
  return Number((ticks / dt).toFixed(0));
}

async function benchRcl8(ticks: number): Promise<number> {
  const world = buildRcl8World(1);
  const realm = createScreepsRealm({
    factionId: "blue",
    getWorld: () => world,
    emitIntent: (i) => world.intents.push({ ...i, seq: world.intentSeq++ }),
  });
  const vis = new Set(["W1N1"]);
  const t0 = performance.now();
  for (let i = 0; i < ticks; i++) {
    const ctx = realm.buildTickContext({ visibleRooms: vis, tickStartMs: 0, getNowMs: () => 0 });
    for (const c of Object.values<any>(ctx.Game.creeps)) {
      c.move(((i + c.pos.x) % 8) + 1);
    }
    resolveTick(world);
  }
  const dt = (performance.now() - t0) / 1000;
  return Number((ticks / dt).toFixed(0));
}

async function benchReference(ticks: number): Promise<number> {
  const world = buildRcl8World(1);
  const t0 = performance.now();
  for (let i = 0; i < ticks; i++) {
    const ref = await runRefereeTickForRoom(world, "W1N1", []);
    applyRefereeObjectsToWorld(world, "W1N1", ref);
    world.time += 1;
  }
  const dt = (performance.now() - t0) / 1000;
  return Number((ticks / dt).toFixed(0));
}

async function bench4Workers(ticksEach: number): Promise<number> {
  const code = `
    import { parentPort } from "node:worker_threads";
    import { createFactionState, createWorldState, ensureRoom, spawnCreepRecord } from "./sim/engine/worldState.ts";
    import { resolveTick } from "./sim/engine/tickResolver.ts";
    const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
    world.factions["blue"] = createFactionState("blue", "blue");
    ensureRoom(world, "W1N1");
    for (let i = 0; i < 50; i++) spawnCreepRecord(world, { name: "c"+i, ownerId: "blue", pos: { x: 5+(i%10)*4, y: 32+Math.floor(i/10)*2, roomName: "W1N1" }, body: ["work","carry","move","move"] });
    for (let t = 0; t < ${ticksEach}; t++) resolveTick(world);
    parentPort.postMessage(${ticksEach});
  `;
  const t0 = performance.now();
  const counts = await Promise.all(
    [0, 1, 2, 3].map(
      () =>
        new Promise<number>((res, rej) => {
          const w = new Worker(code, { eval: true, execArgv: ["--no-warnings"] });
          w.on("message", (m) => res(Number(m)));
          w.on("error", rej);
        }),
    ),
  );
  const dt = (performance.now() - t0) / 1000;
  const total = counts.reduce((a, b) => a + b, 0);
  return Number((total / dt).toFixed(0));
}

async function main() {
  console.log("=== Unified Screeps Sim Lab — Benchmark ===");
  console.log(`Node ${process.version} | ${process.platform} ${process.arch} | pathfinderFallback=${isUsingPathfinderFallback()}`);
  console.log(formatExclusionsNotice());

  const emptyTps = await benchEmpty(2000);
  const rcl8Tps = await benchRcl8(1000);
  const refTps = await benchReference(50);
  const parallelTps = await bench4Workers(1000);
  const defSpec = buildSuite("defense-matrix", { useScriptedBaseline: true, limit: 1, maxTicks: 200, shadowEvery: 50 })[0];
  const shadowRes = await runMatch(defSpec);

  console.table([
    { benchmark: "Empty room (fast, rules-only)", ticksPerSec: emptyTps },
    { benchmark: "RCL 8: 50 creeps, 400 structures (fast + API)", ticksPerSec: rcl8Tps },
    { benchmark: "4 workers parallel (50 creeps each)", ticksPerSec: parallelTps },
    { benchmark: "Defense matrix w/ --shadow 50", ticksPerSec: shadowRes.ticksPerSec, ruleDiffs: shadowRes.ruleDiffsCount },
    { benchmark: "Reference (@screeps/engine@4.4.4 processRoom)", ticksPerSec: refTps },
  ]);
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
