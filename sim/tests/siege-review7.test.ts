// sim/tests/siege-review7.test.ts — Tests for Review 7 siege comparison improvements.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SimDatabase } from "../db/database.ts";
import { encodeTerrain, generate3x3FromCenterBlueprint, type RoomBlueprint } from "../maps/mapGenerator.ts";
import { inferTerrainShapeTags, loadMapPool } from "../maps/pool.ts";
import { parseStockFlag } from "../runner/events.ts";
import { runMatch } from "../runner/matchRunner.ts";
import { formatMatrixTable, runSiegeMatrix } from "../runner/siegeMatrix.ts";
import { buildAttackPlan, type AttackPlanName } from "../scenarios/attackPlans.ts";
import { loadScenarioFile } from "../scenarios/loader.ts";
import { analyzeWeakPoints } from "../scenarios/weakPoint.ts";
import type { ScenarioSpec } from "../scenarios/types.ts";

function makeOpenTerrain(exits: { top?: boolean; bottom?: boolean; left?: boolean; right?: boolean } = {
  top: true, bottom: true, left: true, right: true,
}): string {
  const t = new Uint8Array(2500);
  for (let i = 0; i < 50; i++) {
    t[0 * 50 + i] = exits.top && i >= 18 && i <= 31 ? 0 : 1;
    t[49 * 50 + i] = exits.bottom && i >= 18 && i <= 31 ? 0 : 1;
    t[i * 50 + 0] = exits.left && i >= 18 && i <= 31 ? 0 : 1;
    t[i * 50 + 49] = exits.right && i >= 18 && i <= 31 ? 0 : 1;
  }
  return encodeTerrain(t);
}

function makeRoomBp(structures: RoomBlueprint["structures"], roomName = "W2N2"): RoomBlueprint {
  return {
    roomName,
    roomType: "normal",
    terrainEncoded: makeOpenTerrain(),
    sources: [{ x: 10, y: 10, energyCapacity: 3000 }],
    minerals: [],
    structures,
  };
}

function makeFortressRamparts(
  hitsBySide: { top: number; bottom: number; left: number; right: number },
  cornerHits?: number,
): Array<{
  type: string;
  x: number;
  y: number;
  hits: number;
}> {
  const out: Array<{ type: string; x: number; y: number; hits: number }> = [];
  for (let x = 20; x <= 30; x++) {
    const isCorner = x === 20 || x === 30;
    out.push({ type: "rampart", x, y: 20, hits: isCorner && cornerHits !== undefined ? cornerHits : hitsBySide.top });
    out.push({ type: "rampart", x, y: 30, hits: isCorner && cornerHits !== undefined ? cornerHits : hitsBySide.bottom });
  }
  for (let y = 21; y <= 29; y++) {
    out.push({ type: "rampart", x: 20, y, hits: hitsBySide.left });
    out.push({ type: "rampart", x: 30, y, hits: hitsBySide.right });
  }
  return out;
}

describe("Review 7 siege comparison improvements", () => {
  it("--entry-rank all separates overlays that share rank 1, supports single rank & 4-part --record-match", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r7-ranks-"));
    try {
      const mapId = "SYN_RANK_MAP";
      const terrainFile = join(dir, `${mapId}-terrain.json`);
      writeFileSync(terrainFile, JSON.stringify({ room: mapId, terrain: makeOpenTerrain() }), "utf8");
      const basePath = join(dir, "base.json");
      writeFileSync(
        basePath,
        JSON.stringify({
          room: mapId,
          rcl: 8,
          safeModes: 0,
          sources: [{ x: 25, y: 25 }],
          controller: { x: 25, y: 24, level: 8 },
          structures: [
            { type: "spawn", x: 25, y: 25, name: "S1" },
            { type: "storage", x: 24, y: 25 },
            { type: "terminal", x: 26, y: 25 },
          ],
        }),
        "utf8",
      );
      const ovWeakSouth = join(dir, "ov-weak-south.json");
      const ovStrongSouth = join(dir, "ov-strong-south.json");
      writeFileSync(
        ovWeakSouth,
        JSON.stringify({
          room: mapId,
          rcl: 8,
          name: "weak_south",
          structures: makeFortressRamparts({ top: 50_000, bottom: 120_000, left: 5_000_000, right: 5_000_000 }, 5_000_000),
        }),
        "utf8",
      );
      writeFileSync(
        ovStrongSouth,
        JSON.stringify({
          room: mapId,
          rcl: 8,
          name: "strong_south",
          structures: makeFortressRamparts({ top: 50_000, bottom: 5_000_000, left: 150_000, right: 5_000_000 }, 5_000_000),
        }),
        "utf8",
      );

      const dbPath = join(dir, "ranks.sqlite");
      const recDir = join(dir, "replays");
      const summary = await runSiegeMatrix({
        basePath,
        terrainDir: dir,
        rampartPaths: [ovWeakSouth, ovStrongSouth],
        attacks: ["dismantler"],
        seeds: 1,
        ticks: 260,
        workers: 2,
        dbPath,
        snapshotsDir: join(dir, "snaps"),
        recordDir: recDir,
        recordMatch: ["weak_south:dismantler:100:2"],
        noCalibrationRow: true,
        noCalibrate: true,
        quiet: true,
      });

      assert.ok(summary.rankRows && summary.rankRows.length >= 4, `Expected multi-rank breakdown rows, got ${summary.rankRows?.length}`);
      assert.ok(summary.tableText.includes("Per Entry Rank:"), "Table must contain Per Entry Rank section");
      assert.ok(summary.tableText.includes("CoreLost"), "Table must contain CoreLost median column");
      assert.equal(summary.recordedReplays.length, 1, "4-part --record-match should record exactly 1 replay");
      assert.ok(summary.recordedReplays[0].includes("__r2"), `Expected __r2 suffix in replay path: ${summary.recordedReplays[0]}`);

      const db = new SimDatabase(dbPath);
      try {
        const rows = db.runRawReadOnlyQuery(
          "SELECT variant_label, entry_rank, entry_x, entry_y, breach_tick, first_line_rampart_lost_tick FROM runs ORDER BY variant_label, entry_rank",
        ) as Array<Record<string, any>>;
        const distinctRanks = new Set(rows.map((r) => r.entry_rank));
        assert.ok(distinctRanks.has(1) && distinctRanks.has(2), `Expected ranks 1 and 2 in SQLite, got ${JSON.stringify([...distinctRanks])}`);
        const wsR1 = rows.find((r) => r.variant_label === "weak_south vs dismantler" && r.entry_rank === 1);
        const ssR1 = rows.find((r) => r.variant_label === "strong_south vs dismantler" && r.entry_rank === 1);
        assert.equal(wsR1?.entry_y, ssR1?.entry_y, "Rank 1 should match (north wall)");
        const wsR2 = rows.find((r) => r.variant_label === "weak_south vs dismantler" && r.entry_rank === 2);
        const ssR2 = rows.find((r) => r.variant_label === "strong_south vs dismantler" && r.entry_rank === 2);
        assert.ok(wsR2 && ssR2);
        assert.notEqual(wsR2.entry_y, ssR2.entry_y, "Rank 2 should differ between weak_south (bottom) and strong_south (left)");
      } finally {
        db.close();
      }

      // Single rank selection runs only rank 2
      const dbR2 = join(dir, "r2.sqlite");
      const s2 = await runSiegeMatrix({
        basePath,
        terrainDir: dir,
        rampartPaths: [ovWeakSouth],
        attacks: ["dismantler"],
        entryRank: 2,
        seeds: 1,
        ticks: 40,
        workers: 1,
        dbPath: dbR2,
        snapshotsDir: join(dir, "snaps2"),
        noCalibrationRow: true,
        noCalibrate: true,
        quiet: true,
      });
      assert.equal(s2.executed, 1);
      const db2 = new SimDatabase(dbR2);
      try {
        const rr = db2.runRawReadOnlyQuery("SELECT entry_rank FROM runs") as Array<{ entry_rank: number }>;
        assert.equal(rr[0].entry_rank, 2);
      } finally {
        db2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("failed-wave target switching ignores a newly built 1-hit rampart near target 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r7-switch-"));
    try {
      const defenderBot = join(dir, "builder.js");
      writeFileSync(
        defenderBot,
        `module.exports.loop = function () {
          var room = Game.rooms.W2N2;
          if (!room) return;
          if (Game.time === 1) {
            room.createConstructionSite(25, 22, STRUCTURE_RAMPART);
          }
          var creeps = Object.values(Game.creeps);
          if (creeps.length > 0 && creeps[0].store.energy > 0) {
            var sites = room.find(FIND_CONSTRUCTION_SITES);
            if (sites.length > 0) {
              creeps[0].build(sites[0]);
            }
          }
        };`,
        "utf8",
      );

      const center = makeRoomBp([
        { structureType: "controller", x: 25, y: 25, ownerId: "blue", level: 8 },
        { structureType: "spawn", x: 25, y: 26, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
        // Heavy walls at target 0 (top) and target 1 (bottom)
        { structureType: "constructedWall", x: 25, y: 20, hits: 50_000_000, hitsMax: 300_000_000 },
        { structureType: "constructedWall", x: 25, y: 30, hits: 50_000_000, hitsMax: 300_000_000 },
      ]);
      const rooms = generate3x3FromCenterBlueprint(center, 1);
      const spec: ScenarioSpec = {
        name: "switch-test",
        suite: "siege",
        variantLabel: "switch",
        subtitle: "",
        roomName: "W2N2",
        seed: 1,
        maxTicks: 120,
        goal: "defense",
        executionMode: "vm",
        enableDecay: false,
        rooms,
        factions: [
          { id: "blue", username: "Blue", kind: "cjs", botPath: defenderBot, safeModes: 0 },
          {
            id: "red",
            username: "dismantler",
            kind: "cjs",
            botPath: buildAttackPlan({ planName: "dismantler", targetRoom: "W2N2", boostTier: 3 }).bundlePath,
            initialMemory: {
              plan: {
                targetRoom: "W2N2",
                entrySide: "top",
                targets: [
                  { x: 25, y: 20, standX: 25, standY: 19, side: "top", reason: "rank1" },
                  { x: 25, y: 30, standX: 25, standY: 31, side: "bottom", reason: "rank2" },
                ],
              },
            },
          },
        ],
        creeps: [
          {
            name: "bldr",
            ownerId: "blue",
            roomName: "W2N2",
            x: 25,
            y: 23,
            body: ["work", "carry", "move"],
          },
        ],
        events: [],
        reinforcements: [
          {
            ownerId: "red",
            roomName: "W2N2",
            targetRoomName: "W2N2",
            startTick: 20,
            interval: 30,
            mode: "count",
            maxWaves: 2,
            edge: "top",
            positions: [{ x: 25, y: 1 }],
            creeps: [{ name: "dm_a", body: ["work", "move"] }],
            alternateTargets: [
              { targetPos: { x: 25, y: 20 }, standPos: { x: 25, y: 19 }, roomName: "W2N2", edge: "top", positions: [{ x: 25, y: 1 }] },
              { targetPos: { x: 25, y: 30 }, standPos: { x: 25, y: 31 }, roomName: "W2N2", edge: "bottom", positions: [{ x: 25, y: 48 }] },
            ],
            respectSafeMode: false,
            namePrefix: "dis",
          },
        ],
        recordMemoryPath: undefined,
      };
      // Give builder energy to actually build the 1-hit rampart at (25,22)
      const { createWorldState, createFactionState, spawnCreepRecord } = await import("../engine/worldState.ts");
      const { loadRoomBlueprint } = await import("../maps/mapGenerator.ts");
      const { EventScheduler } = await import("../runner/events.ts");
      const { FastRealmDriver } = await import("../runtime/botDrivers.ts");
      const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
      world.factions.blue = createFactionState("blue", "Blue");
      world.factions.red = createFactionState("red", "Red");
      for (const r of rooms) loadRoomBlueprint(world, r);
      const b = spawnCreepRecord(world, {
        name: "bldr",
        ownerId: "blue",
        pos: { x: 25, y: 23, roomName: "W2N2" },
        body: ["work", "carry", "move"],
      });
      b.store.energy = 50;
      const sched = new EventScheduler({
        defaultRoomName: "W2N2",
        events: [],
        reinforcements: spec.reinforcements,
      });
      const drv = new FastRealmDriver({
        factionId: "blue",
        botPath: defenderBot,
        world,
        quiet: true,
      });
      const map = new Map([["blue", drv]]);
      // Tick 1: place construction site; add a freshly built 1-hit rampart inside range 2 after wave 1 spawns
      const { resolveTick } = await import("../engine/tickResolver.ts");
      for (let t = 1; t <= 60; t++) {
        sched.processTick(world, map);
        if (t === 25) {
          // Simulate defender completing a 1-hit rampart at (25,22), within range 2 of (25,20)
          world.structures.fake_1hit_ramp = {
            id: "fake_1hit_ramp",
            structureType: "rampart",
            pos: { x: 25, y: 22, roomName: "W2N2" },
            ownerId: "blue",
            hits: 1,
            hitsMax: 300_000_000,
            isPublic: false,
            effects: [],
            nextDecayTime: 0,
            store: {},
            storeCapacity: {},
          } as any;
        }
        resolveTick(world);
      }
      const wave2Creeps = Object.values(world.creeps).filter((c) => c.ownerId === "red" && c.name.includes("_w2"));
      assert.ok(wave2Creeps.length > 0, "Expected wave 2 creep to spawn");
      assert.ok(
        wave2Creeps.some((c) => c.name.includes("_w2p1_")),
        `Expected wave 2 to switch to alternate target p1 despite 1-hit rampart, got ${wave2Creeps.map((c) => c.name).join(", ")}`,
      );
      drv.dispose?.();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("dual-squad assigns distinct ranked entries on different sides and deduplicates unordered pairs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r7-dual-"));
    try {
      const mapId = "SYN_DUAL_MAP";
      writeFileSync(join(dir, `${mapId}-terrain.json`), JSON.stringify({ room: mapId, terrain: makeOpenTerrain() }), "utf8");
      const basePath = join(dir, "base.json");
      writeFileSync(
        basePath,
        JSON.stringify({
          room: mapId,
          rcl: 8,
          safeModes: 0,
          sources: [{ x: 25, y: 25 }],
          controller: { x: 25, y: 24, level: 8 },
          structures: [{ type: "spawn", x: 25, y: 26, name: "S1" }],
        }),
        "utf8",
      );
      const ovPath = join(dir, "ov.json");
      writeFileSync(
        ovPath,
        JSON.stringify({
          room: mapId,
          rcl: 8,
          name: "three_sides",
          structures: makeFortressRamparts({ top: 100_000, bottom: 200_000, left: 300_000, right: 5_000_000 }),
        }),
        "utf8",
      );
      const dbPath = join(dir, "dual.sqlite");
      const summary = await runSiegeMatrix({
        basePath,
        terrainDir: dir,
        rampartPaths: [ovPath],
        attacks: ["dual-squad"],
        seeds: 1,
        ticks: 40,
        workers: 1,
        dbPath,
        snapshotsDir: join(dir, "snaps"),
        noCalibrationRow: true,
        noCalibrate: true,
        quiet: true,
      });
      assert.ok(summary.executed >= 2 && summary.executed <= 2, `Expected 2 deduplicated dual-squad pairs for 3 sides, got ${summary.executed}`);
      const db = new SimDatabase(dbPath);
      try {
        const rows = db.runRawReadOnlyQuery(
          "SELECT entry_rank, entry_x, entry_y, entry_reason, secondary_entry_rank, secondary_entry_x, secondary_entry_y, secondary_entry_reason FROM runs ORDER BY entry_rank",
        ) as Array<Record<string, any>>;
        for (const r of rows) {
          assert.ok(r.entry_rank !== null && r.secondary_entry_rank !== null);
          assert.notEqual(r.entry_rank, r.secondary_entry_rank);
          assert.ok(r.entry_x !== r.secondary_entry_x || r.entry_y !== r.secondary_entry_y);
          assert.ok(typeof r.secondary_entry_reason === "string" && r.secondary_entry_reason.length > 0);
        }
        const pairs = new Set(rows.map((r) => `${Math.min(r.entry_rank, r.secondary_entry_rank)}:${Math.max(r.entry_rank, r.secondary_entry_rank)}`));
        assert.equal(pairs.size, rows.length, "Unordered pairs must not repeat");
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("seeds vary squad make-up, wave timing, targetOrder, and equal-rank side under identical budget", () => {
    const plans: AttackPlanName[] = ["dismantler", "ranged-quad", "dual-squad", "melee-breach"];
    const seeds = [100, 101, 102, 103, 104, 105];
    for (const planName of plans) {
      const built = seeds.map((seed) =>
        buildAttackPlan({
          planName,
          targetRoom: "W2N2",
          boostTier: 3,
          size: 2,
          seed,
          wavesMode: { kind: "continuous" },
        }),
      );
      const budgets = new Set(built.map((b) => b.defaultBudgetEnergy));
      assert.equal(budgets.size, 1, `${planName}: defaultBudgetEnergy must match across seeds`);

      const intervals = new Set(built.map((b) => b.defaultWaveInterval));
      assert.ok(intervals.size >= 2, `${planName}: expected varied wave intervals across seeds`);
      const sortedInt = [...intervals].sort((a, b) => a - b);
      assert.ok(sortedInt[sortedInt.length - 1] - sortedInt[0] >= 30, `${planName}: wave interval spread must be >= 30t`);

      const orders = new Set(built.map((b) => JSON.stringify(b.initialMemory.plan.targetOrder)));
      assert.ok(orders.size >= 2, `${planName}: expected varied targetOrder across seeds`);

      const variants = new Set(built.map((b) => b.initialMemory.plan.squadVariant));
      assert.ok(variants.size >= 2, `${planName}: expected varied squadVariant across seeds`);

      const bodies = new Set(built.map((b) => JSON.stringify(b.reinforcement?.creeps.map((c) => c.body))));
      assert.ok(bodies.size >= 2, `${planName}: expected varied creep bodies across seeds`);
    }

    // Equal-rank symmetric 4-sided box should vary rank-1 side across seeds
    const symStructs: RoomBlueprint["structures"] = [
      { structureType: "spawn", x: 25, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
      ...makeFortressRamparts({ top: 100_000, bottom: 100_000, left: 100_000, right: 100_000 }).map((r) => ({
        structureType: r.type,
        x: r.x,
        y: r.y,
        ownerId: "blue",
        hits: r.hits,
        hitsMax: 300_000_000,
      })),
    ];
    const symBp = makeRoomBp(symStructs);
    const sides = new Set<string>();
    for (let s = 100; s < 120; s++) {
      const wps = analyzeWeakPoints(symBp, { defenderId: "blue", planName: "dismantler", maxCandidates: 3, seed: s });
      sides.add(wps[0].side);
    }
    assert.ok(sides.size >= 2, `Expected symmetric equal-rank room to vary approach side across seeds, got ${JSON.stringify([...sides])}`);
  });

  it("tracks detailed core-loss milestones, runs to tick limit by default, honors stopOnCoreLost, and keeps core_lost on early wave end", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r7-core-"));
    try {
      const center = makeRoomBp([
        { structureType: "controller", x: 25, y: 12, ownerId: "blue", level: 8 },
        { structureType: "spawn", x: 25, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
        { structureType: "storage", x: 26, y: 25, ownerId: "blue", hits: 10000, hitsMax: 10000, store: { energy: 50000 } },
        { structureType: "terminal", x: 24, y: 25, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 50000 } },
        { structureType: "tower", x: 25, y: 24, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 0 } },
      ]);
      const rooms = generate3x3FromCenterBlueprint(center, 1);
      const plan = buildAttackPlan({
        planName: "melee-breach",
        targetRoom: "W2N2",
        boostTier: 3,
        size: 2,
        entrySide: "left",
        startTick: 1,
        wavesMode: { kind: "continuous" },
      });

      const baseSpec: ScenarioSpec = {
        name: "core-milestone-test",
        suite: "siege",
        variantLabel: "v vs melee-breach",
        subtitle: "",
        roomName: "W2N2",
        seed: 100,
        maxTicks: 250,
        goal: "defense",
        executionMode: "fast",
        enableDecay: false,
        rooms,
        factions: [
          { id: "blue", username: "TowerOnly", kind: "scripted", behavior: "tower_only", safeModes: 0 },
          { id: "red", username: "melee-breach", kind: "cjs", botPath: plan.bundlePath, initialMemory: plan.initialMemory },
        ],
        creeps: [],
        events: plan.events,
        reinforcements: plan.reinforcement ? [plan.reinforcement] : undefined,
        safeModes: 0,
      };

      const fullRes = await runMatch(baseSpec);
      assert.equal(fullRes.ticksRun, 250, "Default siege run must continue to tick limit after core loss");
      assert.ok(typeof fullRes.coreLostTick === "number" && fullRes.coreLostTick < 250);
      assert.ok(["spawn", "storage", "terminal"].includes(String(fullRes.firstCoreLostType)));
      assert.ok(fullRes.spawnLostTick !== null && fullRes.allSpawnsLostTick !== null);
      assert.ok(fullRes.storageLostTick !== null && fullRes.terminalLostTick !== null);
      assert.ok(fullRes.lastTowerLostTick !== null);
      assert.equal(fullRes.outcome, "breached_spawn_lost");

      const stoppedRes = await runMatch({ ...baseSpec, stopOnCoreLost: true });
      assert.equal(stoppedRes.terminationReason, "core_lost");
      assert.ok(stoppedRes.ticksRun < fullRes.ticksRun, `Expected stopOnCoreLost to stop early (${stoppedRes.ticksRun} vs ${fullRes.ticksRun})`);

      // Verify finite wave that destroys a core structure then expires still reports core_lost / breached_spawn_lost (not breached_survived)
      const oneWaveRes = await runMatch({
        ...baseSpec,
        maxTicks: 1800,
        reinforcements: undefined,
        events: [
          {
            tick: 1,
            kind: "spawn_wave",
            ownerId: "red",
            roomName: "W2N2",
            edge: "left",
            positions: [{ x: 24, y: 26 }],
            creeps: [{ name: "fin_a", body: ["attack", "attack", "attack", "attack", "move"] }],
          },
        ],
        // Destroy only terminal (keep spawn alive) so outcome is strictly core_lost
        rooms: generate3x3FromCenterBlueprint(
          makeRoomBp([
            { structureType: "controller", x: 25, y: 12, ownerId: "blue", level: 8 },
            { structureType: "spawn", x: 10, y: 10, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
            { structureType: "terminal", x: 24, y: 25, ownerId: "blue", hits: 100, hitsMax: 3000, store: {} },
          ]),
          1,
        ),
        factions: [
          { id: "blue", username: "TowerOnly", kind: "scripted", behavior: "tower_only", safeModes: 0 },
          { id: "red", username: "melee-breach", kind: "cjs", botPath: plan.bundlePath, initialMemory: { plan: { targetRoom: "W2N2", entrySide: "left", targetOrder: ["terminal", "spawn", "storage", "tower"] } } },
        ],
      });
      assert.ok(oneWaveRes.terminalLostTick !== null);
      assert.equal(oneWaveRes.firstCoreLostType, "terminal");
      assert.ok(oneWaveRes.outcome === "core_lost" || oneWaveRes.outcome === "breached_spawn_lost", `Got outcome=${oneWaveRes.outcome}`);

      const table = formatMatrixTable(
        [
          {
            variant: "v",
            attack: "melee-breach",
            runs: 1,
            held: 0,
            breachedSurvived: 0,
            medianBreachTick: fullRes.breachTick ?? null,
            medianCoreLostTick: fullRes.coreLostTick ?? null,
            medianWaves: 1,
            medianSafeModeTicks: 0,
            medianTowerEnergy: 0,
            medianRepairEnergy: 0,
            medianLowestRampartHits: null,
            medianLowestLineRampartHits: null,
            medianLowestBuiltRampartHits: null,
            medianStructuresLost: fullRes.blueStructuresLost,
            medianAttackerCost: 0,
            entrySummary: "20,25",
            medianScore: fullRes.netEfficiencyScore,
          },
        ],
        [],
        {
          tuning: { runs: 1, held: 0, breachedSurvived: 0, medianScore: fullRes.netEfficiencyScore },
          holdout: { runs: 0, held: 0, breachedSurvived: 0, medianScore: 0 },
        },
      );
      assert.ok(table.includes("CoreLost"), "formatMatrixTable must include CoreLost header");
      assert.ok(table.includes(String(fullRes.coreLostTick)), "formatMatrixTable must render medianCoreLostTick value");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves base safeModes default, allows --safe-modes override, supports --stock rcl8-boosted, emits scenarios, and infers terrain shape tags", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r7-misc-"));
    try {
      const mapId = "SYN_MISC_MAP";
      const tOneExit = makeOpenTerrain({ top: true });
      const tFourExit = makeOpenTerrain({ top: true, bottom: true, left: true, right: true });
      const swampArr = new Uint8Array(2500);
      for (let y = 1; y < 49; y++) for (let x = 1; x < 49; x++) swampArr[y * 50 + x] = (x + y) % 2 === 0 ? 2 : 0;
      const wallHeavyArr = new Uint8Array(2500);
      for (let y = 1; y < 49; y++) for (let x = 1; x < 49; x++) wallHeavyArr[y * 50 + x] = (x % 2 === 0 || y % 3 === 0) ? 1 : 0;
      const narrowArr = new Uint8Array(2500);
      for (let y = 1; y < 49; y++) for (let x = 1; x < 49; x++) narrowArr[y * 50 + x] = (x % 3 === 0) ? 1 : 0;

      assert.ok(inferTerrainShapeTags(tOneExit).includes("one_exit"));
      assert.ok(inferTerrainShapeTags(tFourExit).includes("four_exits"));
      assert.ok(inferTerrainShapeTags(encodeTerrain(swampArr)).includes("heavy_swamp"));
      assert.ok(inferTerrainShapeTags(encodeTerrain(wallHeavyArr)).includes("little_building_room"));
      assert.ok(inferTerrainShapeTags(encodeTerrain(narrowArr)).includes("narrow_corridors"));
      assert.ok(inferTerrainShapeTags(tFourExit).includes("open_ground"));

      const terrainDir = join(dir, "terrains");
      const { mkdirSync } = await import("node:fs");
      mkdirSync(terrainDir, { recursive: true });
      writeFileSync(join(terrainDir, `${mapId}-terrain.json`), JSON.stringify({ room: mapId, terrain: tOneExit }), "utf8");
      writeFileSync(
        join(terrainDir, "EXPLICIT-terrain.json"),
        JSON.stringify({ room: "EXPLICIT", terrain: tFourExit, tags: ["narrow_corridors"] }),
        "utf8",
      );
      const pool = loadMapPool(undefined, terrainDir);
      assert.ok(pool.byId.get(mapId)?.tags.includes("one_exit"));
      assert.deepEqual(pool.byId.get("EXPLICIT")?.tags, ["narrow_corridors"]);

      const basePath = join(dir, "base.json");
      writeFileSync(
        basePath,
        JSON.stringify({
          room: mapId,
          rcl: 8,
          safeModes: 2,
          meta: { sources: [{ x: 25, y: 25 }], controller: { x: 25, y: 24 } },
          structures: [
            { type: "controller", x: 25, y: 24 },
            { type: "spawn", x: 25, y: 26, name: "S1" },
            { type: "extension", x: 25, y: 27 },
            { type: "storage", x: 25, y: 25 },
            { type: "terminal", x: 26, y: 25 },
            { type: "tower", x: 24, y: 25 },
            { type: "lab", x: 24, y: 26 },
            { type: "lab", x: 26, y: 26 },
            { type: "lab", x: 24, y: 27 },
            { type: "lab", x: 26, y: 27 },
            { type: "lab", x: 24, y: 28 },
            { type: "lab", x: 26, y: 28 },
          ],
        }),
        "utf8",
      );
      const emitDir = join(dir, "emitted");
      const supply = parseStockFlag("rcl8-boosted");
      assert.ok(supply.labs, "rcl8-boosted preset must populate labs");

      const smRes = await runSiegeMatrix({
        basePath,
        terrainDir,
        attacks: ["dismantler"],
        entryRank: 1,
        seeds: 1,
        ticks: 20,
        workers: 1,
        supply,
        emitScenariosDir: emitDir,
        dbPath: join(dir, "misc.sqlite"),
        snapshotsDir: join(dir, "snaps"),
        noCalibrationRow: true,
        noCalibrate: true,
        quiet: true,
      });
      const files = readdirSync(emitDir).filter((f) => f.endsWith(".json"));
      assert.equal(files.length, 1);
      assert.equal(smRes.emittedScenarios?.length, 1);

      const loaded = await loadScenarioFile(join(emitDir, files[0]));
      assert.equal(loaded.length, 1);
      const ctrl = loaded[0].rooms[0].structures.find((s) => s.structureType === "controller");
      assert.equal(ctrl?.safeModeAvailable, 2, "Base safeModes: 2 must be preserved when --safe-modes is omitted");

      const rawJson = JSON.parse(readFileSync(join(emitDir, files[0]), "utf8"));
      assert.equal(rawJson.safeModes, undefined, "safeModes override should not be forced when omitted");

      // Override to 0
      const emitDir0 = join(dir, "emitted0");
      await runSiegeMatrix({
        basePath,
        terrainDir,
        attacks: ["dismantler"],
        entryRank: 1,
        seeds: 1,
        ticks: 20,
        workers: 1,
        safeModes: 0,
        emitScenariosDir: emitDir0,
        dbPath: join(dir, "misc0.sqlite"),
        snapshotsDir: join(dir, "snaps0"),
        noCalibrationRow: true,
        noCalibrate: true,
        quiet: true,
      });
      const f0 = readdirSync(emitDir0).filter((f) => f.endsWith(".json"))[0];
      const raw0 = JSON.parse(readFileSync(join(emitDir0, f0), "utf8"));
      assert.equal(raw0.safeModes, 0, "--safe-modes 0 must override base default");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
