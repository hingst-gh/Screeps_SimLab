// sim/bench.ts — Benchmark printing all Table 0.1 rows from the Sim Lab brief.
// Usage: npm run sim:bench -- [--bot <path/to/dist/main.js>] [--ticks 1000]

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { createFactionState, createWorldState, ensureRoom, spawnCreepRecord } from "./engine/worldState.ts";
import { formatRoomName } from "./engine/coords.ts";
import { resolveTick } from "./engine/tickResolver.ts";
import { runRefereeTickForRoom, applyRefereeObjectsToWorld } from "./referee/converter.ts";
import { isUsingPathfinderFallback } from "./engine/pathfinder.ts";
import { formatExclusionsNotice } from "./referee/exclusions.ts";
import { runMatch } from "./runner/matchRunner.ts";
import { buildSuite } from "./scenarios/suites.ts";

function parseArgs(argv: string[]) {
  const envBot = process.env.SIM_BOT?.trim() ?? "";
  let botPath = envBot ? resolve(envBot) : "";
  let botTicks = 4000;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--bot" && argv[i + 1]) botPath = resolve(argv[++i]);
    if (argv[i] === "--ticks" && argv[i + 1]) botTicks = Number(argv[++i]);
  }
  return { botPath, botTicks };
}

function buildRcl8World(seed = 1, roomGridSize = 1) {
  const world = createWorldState(seed, {
    enableInvaders: false,
    enableKeepers: false,
    enableDecay: false,
    idleRoomFastPath: true,
  });
  world.factions["blue"] = createFactionState("blue", "blue");
  const half = Math.floor((roomGridSize - 1) / 2);
  for (let dy = -half; dy <= half; dy++) {
    for (let dx = -half; dx <= half; dx++) {
      const rn = formatRoomName(-2 + dx, -2 + dy);
      ensureRoom(world, rn);
      if (dx !== 0 || dy !== 0) {
        world.structures[`ctrl_${rn}`] = {
          id: `ctrl_${rn}`,
          structureType: "controller",
          pos: { x: 25, y: 12, roomName: rn },
          hits: 0,
          hitsMax: 0,
          store: {},
          storeCapacity: 0,
          effects: [],
          notifyWhenAttacked: true,
          progress: 0,
        };
      }
    }
  }
  const centerRn = formatRoomName(-2, -2);
  world.structures["ctrl"] = {
    id: "ctrl", structureType: "controller", ownerId: "blue", level: 8,
    pos: { x: 25, y: 12, roomName: centerRn }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true, progress: 0, ticksToDowngrade: 200000,
  };
  let sc = 0;
  for (let y = 10; y < 30 && sc < 400; y++) {
    for (let x = 10; x < 30 && sc < 400; x++) {
      if (x === 25 && y === 12) continue;
      world.structures[`rd_${sc}`] = {
        id: `rd_${sc}`, structureType: sc % 20 === 0 ? "rampart" : "road", ownerId: sc % 20 === 0 ? "blue" : undefined,
        pos: { x, y, roomName: centerRn }, hits: 5000, hitsMax: 5000, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true, isPublic: true,
      };
      sc++;
    }
  }
  for (let i = 0; i < 50; i++) {
    spawnCreepRecord(world, {
      name: `c${i}`, ownerId: "blue",
      pos: { x: 5 + (i % 10) * 4, y: 32 + Math.floor(i / 10) * 2, roomName: centerRn },
      body: ["work", "carry", "move", "move"],
    });
  }
  return world;
}

async function benchEmptyRulesOnly(ticks: number): Promise<number> {
  const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
  world.factions["blue"] = createFactionState("blue", "blue");
  ensureRoom(world, "W1N1");
  const t0 = performance.now();
  for (let i = 0; i < ticks; i++) resolveTick(world);
  const dt = (performance.now() - t0) / 1000;
  return Number((ticks / dt).toFixed(0));
}

async function benchRcl8RulesOnly(ticks: number, roomGridSize = 1): Promise<number> {
  const world = buildRcl8World(1, roomGridSize);
  const creepIds = Object.keys(world.creeps);
  const t0 = performance.now();
  for (let i = 0; i < ticks; i++) {
    for (let j = 0; j < creepIds.length; j++) {
      world.intents.push({
        factionId: "blue",
        kind: "move",
        actorId: creepIds[j],
        args: { direction: ((i + j) % 8) + 1 },
        seq: world.intentSeq++,
      });
    }
    resolveTick(world);
  }
  const dt = (performance.now() - t0) / 1000;
  return Number((ticks / dt).toFixed(0));
}

async function benchReferenceRulesOnly(ticks: number): Promise<number> {
  const world = buildRcl8World(1);
  const t0 = performance.now();
  for (let i = 0; i < ticks; i++) {
    const ref = await runRefereeTickForRoom(world, formatRoomName(-2, -2), []);
    applyRefereeObjectsToWorld(world, formatRoomName(-2, -2), ref);
    world.time += 1;
  }
  const dt = (performance.now() - t0) / 1000;
  return Number((ticks / dt).toFixed(0));
}

async function benchBot4Workers(botPath: string, ticksEach: number): Promise<{ totalTps: number; perWorldTps: number }> {
  const workerCode = `
    import { runMatch } from "./sim/runner/matchRunner.ts";
    import { buildSuite } from "./sim/scenarios/suites.ts";
    const spec = buildSuite("economy", {
      botPath: process.env.SIM_BENCH_BOT,
      limit: 1,
      maxTicks: Number(process.env.SIM_BENCH_TICKS),
      seed: 700 + Number(process.env.SIM_BENCH_IDX),
      mode: "fast",
    })[0];
    const res = await runMatch(spec);
    process.send?.({ ticksRun: res.ticksRun, durationMs: res.durationMs });
  `;
  const t0 = performance.now();
  const out = await Promise.all(
    [0, 1, 2, 3].map(
      (idx) =>
        new Promise<{ ticksRun: number; durationMs: number }>((res, rej) => {
          const child = spawn(
            process.execPath,
            ["--no-warnings", "--input-type=module", "-e", workerCode],
            {
              stdio: ["ignore", "inherit", "inherit", "ipc"],
              env: {
                ...process.env,
                SIM_BENCH_IDX: String(idx),
                SIM_BENCH_BOT: botPath,
                SIM_BENCH_TICKS: String(ticksEach),
              },
            },
          );
          let resolved = false;
          child.on("message", (m: any) => {
            resolved = true;
            res(m);
          });
          child.on("error", rej);
          child.on("exit", (code) => {
            if (!resolved && code !== 0) rej(new Error(`bench child exited ${code}`));
          });
        }),
    ),
  );
  const dt = (performance.now() - t0) / 1000;
  const totalTicks = out.reduce((a, b) => a + b.ticksRun, 0);
  const totalTps = Number((totalTicks / dt).toFixed(1));
  const perWorldTps = Number((totalTps / 4).toFixed(1));
  return { totalTps, perWorldTps };
}

async function main() {
  const { botPath, botTicks } = parseArgs(process.argv.slice(2));
  console.log("=== Unified Screeps Sim Lab — Table 0.1 Benchmark ===");
  console.log(`Node ${process.version} | ${process.platform} ${process.arch} | pathfinderFallback=${isUsingPathfinderFallback()}`);
  console.log(`Bot: ${botPath || "(none — pass --bot <path> or set SIM_BOT)"} | botTicks=${botTicks}`);
  console.log(formatExclusionsNotice());

  const rows: Array<Record<string, any>> = [];

  const emptyTps = await benchEmptyRulesOnly(2000);
  rows.push({ benchmark: "Empty room (fast, rules-only)", ticksPerSec: emptyTps, target: "-", notes: "" });

  const rcl8Tps1 = await benchRcl8RulesOnly(2000, 1);
  rows.push({ benchmark: "1-room map: RCL 8, 50 creeps (fast, rules-only)", ticksPerSec: rcl8Tps1, target: ">= 1,500", notes: rcl8Tps1 >= 1500 ? "PASS" : "MISS" });

  const rcl8Tps9 = await benchRcl8RulesOnly(1000, 3);
  rows.push({ benchmark: "9-room map (3x3, 1 active / 8 idle, fast)", ticksPerSec: rcl8Tps9, target: "measure", notes: "idleRoomFastPath=true" });

  const rcl8Tps25 = await benchRcl8RulesOnly(1000, 5);
  rows.push({ benchmark: "25-room map (5x5, 1 active / 24 idle, fast)", ticksPerSec: rcl8Tps25, target: "measure", notes: "idleRoomFastPath=true" });

  const refTps = await benchReferenceRulesOnly(50);
  rows.push({ benchmark: "Reference (@screeps/engine@4.4.4, rules-only)", ticksPerSec: refTps, target: "-", notes: "" });

  if (botPath && existsSync(botPath)) {
    const fastSpec = buildSuite("economy", { botPath, limit: 1, maxTicks: botTicks, seed: 700, mode: "fast" })[0];
    const fastRes = await runMatch(fastSpec);
    const fastEngineMsPerTick = Number((fastRes.engineTimeMs / Math.max(1, fastRes.ticksRun)).toFixed(3));
    const fastWallMsPerTick = Number((fastRes.durationMs / Math.max(1, fastRes.ticksRun)).toFixed(3));
    const fastBotMsPerTick = Number((fastRes.botTimeMs / Math.max(1, fastRes.ticksRun)).toFixed(3));
    const fastNonBotMsPerTick = Number(((fastRes.durationMs - fastRes.botTimeMs) / Math.max(1, fastRes.ticksRun)).toFixed(3));
    rows.push({
      benchmark: "Real bot, fast mode, 1 worker",
      ticksPerSec: fastRes.ticksPerSec,
      botMsPerT: fastBotMsPerTick,
      engineMsPerT: fastEngineMsPerTick,
      nonBotMsPerT: fastNonBotMsPerTick,
      totalMsPerT: fastWallMsPerTick,
      target: "nonBot<=0.5ms",
      notes: fastNonBotMsPerTick <= 0.5 ? "PASS" : "CHECK",
    });

    const vmSpec = buildSuite("economy", { botPath, limit: 1, maxTicks: botTicks, seed: 700, mode: "vm" })[0];
    const vmRes = await runMatch(vmSpec);
    rows.push({
      benchmark: "Real bot, vm mode, 1 worker",
      ticksPerSec: vmRes.ticksPerSec,
      botMsPerT: Number((vmRes.botTimeMs / Math.max(1, vmRes.ticksRun)).toFixed(3)),
      engineMsPerT: Number((vmRes.engineTimeMs / Math.max(1, vmRes.ticksRun)).toFixed(3)),
      nonBotMsPerT: Number(((vmRes.durationMs - vmRes.botTimeMs) / Math.max(1, vmRes.ticksRun)).toFixed(3)),
      totalMsPerT: Number((vmRes.durationMs / Math.max(1, vmRes.ticksRun)).toFixed(3)),
      target: "-",
      notes: `vs fast ${(vmRes.durationMs / Math.max(1, fastRes.durationMs)).toFixed(2)}x`,
    });

    const par4 = await benchBot4Workers(botPath, botTicks);
    rows.push({
      benchmark: "Real bot, fast mode, 4 worlds on 4 workers",
      ticksPerSec: par4.totalTps,
      target: "-",
      notes: `${par4.perWorldTps} t/s per world`,
    });

    const shadowSpec = buildSuite("economy", { botPath, limit: 1, maxTicks: botTicks, seed: 700, mode: "fast", shadowEvery: 50 })[0];
    const shadowRes = await runMatch(shadowSpec);
    const overheadPct = Number((((shadowRes.durationMs - fastRes.durationMs) / Math.max(1, fastRes.durationMs)) * 100).toFixed(1));
    rows.push({
      benchmark: "Real bot, --shadow 50 (1 worker)",
      ticksPerSec: shadowRes.ticksPerSec,
      engineMsPerT: Number((shadowRes.engineTimeMs / Math.max(1, shadowRes.ticksRun)).toFixed(3)),
      target: "<= 5% overhead, 0 diffs",
      notes: `${overheadPct}% | diffs=${shadowRes.ruleDiffsCount}`,
    });
  } else {
    const defSpec = buildSuite("defense-matrix", { useScriptedBaseline: true, limit: 1, maxTicks: 200, shadowEvery: 50 })[0];
    const shadowRes = await runMatch(defSpec);
    rows.push({
      benchmark: "Defense matrix baseline w/ --shadow 50",
      ticksPerSec: shadowRes.ticksPerSec,
      target: "0 diffs",
      notes: `diffs=${shadowRes.ruleDiffsCount}`,
    });
  }

  const raiderBot = resolve("sim/bots/raider-bot/main.js");
  if (existsSync(raiderBot)) {
    try {
      const isoSpec = buildSuite("arena", {
        botPath: raiderBot,
        opponentPaths: [raiderBot],
        limit: 1,
        maxTicks: 200,
        mode: "vm",
      })[0];
      if (isoSpec.factions[1]) {
        isoSpec.factions[1] = { ...isoSpec.factions[1], isOpponent: true };
      }
      isoSpec.unsafeOpponents = false;
      const isoRes = await runMatch(isoSpec);
      rows.push({
        benchmark: "2 seats (1 isolated opponent process, 200t)",
        ticksPerSec: isoRes.ticksPerSec,
        target: "measure",
        notes: isoRes.containmentLevel ?? "isolated",
      });
    } catch (err: any) {
      rows.push({
        benchmark: "2 seats (1 isolated opponent process, 200t)",
        ticksPerSec: 0,
        target: "measure",
        notes: `skipped: ${String(err?.message ?? err).slice(0, 48)}`,
      });
    }
  }

  console.table(rows);
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
