import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SimDatabase } from "../db/database.ts";
import { formatRoomEconomyTable, runMatch } from "../runner/matchRunner.ts";
import { formatGenericMatrixTable, runMatrix } from "../runner/matrixRunner.ts";
import { runBatchWithPool } from "../runner/pool.ts";
import { resolveScenarioSpec } from "../scenarios/loader.ts";
import type { RoomBlueprint } from "../maps/mapGenerator.ts";

const PLAIN_TERRAIN = "0".repeat(2500);

function round4(n: number): number {
  return Number(n.toFixed(4));
}

describe("Review 11 Control 1 — per-room periodic economy measures and SQLite table", () => {
  it("records periodic economy rows (including trailing partial period), startTick alignment, measures, and SQLite persistence for starter-eco", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r11-c1-eco-"));
    try {
      const botPath = resolve("sim/bots/starter-eco/main.js");
      const spec = await resolveScenarioSpec({
        name: "r11-c1-starter",
        goal: "economy",
        seed: 42,
        maxTicks: 160,
        roomSpecs: [{ kind: "generated", roomName: "W2N2", seed: 42, ownerId: "blue", rcl: 1 }],
        seats: [{ id: "blue", username: "Blue", kind: "cjs", botPath, roomName: "W2N2" }],
        sample: { every: 50 },
        measures: ["roomEconomy", "samples.economyPeriods", "samples.economyByRoom"],
      });

      const dbPath = join(dir, "eco.sqlite");
      const db = new SimDatabase(dbPath);
      try {
        const expId = db.createExperiment({
          name: "r11-c1-eco",
          suite: "economy",
          executionMode: "auto",
          workers: 1,
          config: {},
        });
        const batch = await runBatchWithPool({
          experimentId: expId,
          scenarios: [spec],
          workers: 1,
          db,
          quiet: true,
        });
        assert.equal(batch.results.length, 1);
        const res = batch.results[0];
        assert.ok(res.roomEconomy && res.roomEconomy.length === 4, `expected 4 periods, got ${res.roomEconomy?.length}`);
        assert.deepEqual(
          res.roomEconomy.map((r) => [r.periodStart, r.periodEnd]),
          [
            [1, 50],
            [51, 100],
            [101, 150],
            [151, 160],
          ],
        );
        for (const row of res.roomEconomy) {
          assert.equal(row.roomName, "W2N2");
          assert.equal(row.ownerId, "blue");
          assert.equal(row.storageEnergy, 0);
          assert.equal(row.storageTotal, 0);
          assert.deepEqual(row.storageContents, {});
          assert.ok(row.creepCount >= 0);
        }
        const totalHarvest = res.roomEconomy.reduce((a, r) => a + r.energyHarvested, 0);
        const totalSpawn = res.roomEconomy.reduce((a, r) => a + r.spawnEnergySpent, 0);
        assert.equal(totalHarvest, res.blueEnergyHarvested);
        assert.ok(totalHarvest > 0, "expected starter-eco to harvest energy");
        assert.ok(totalSpawn > 0, "expected starter-eco to spend spawn energy");

        const table = formatRoomEconomyTable(res.roomEconomy);
        assert.match(table, /Room economy periods:/);
        assert.match(table, /W2N2/);
        assert.match(table, /1-50/);
        assert.match(table, /151-160/);

        assert.equal(res.measuredValues?.roomEconomy?.length, 4);
        assert.equal(res.measuredValues?.["samples.economyPeriods"]?.length, 4);
        assert.equal(res.measuredValues?.["samples.economyByRoom"]?.W2N2?.length, 4);

        const sqlRows = db.runRawReadOnlyQuery(
          "SELECT room_name, owner_id, period_start, period_end, energy_harvested, spawn_energy_spent, storage_energy, storage_total, storage_contents_json, creep_count FROM room_economy_periods ORDER BY period_end ASC",
        );
        assert.equal(sqlRows.length, 4);
        assert.equal(sqlRows[0].period_start, 1);
        assert.equal(sqlRows[0].period_end, 50);
        assert.equal(sqlRows[3].period_start, 151);
        assert.equal(sqlRows[3].period_end, 160);

        const fullRun = db.getRunById(res.runId!);
        assert.ok(fullRun && Array.isArray(fullRun.roomEconomy));
        assert.equal(fullRun.roomEconomy.length, 4);
        assert.equal(fullRun.roomEconomy[0].roomName, "W2N2");
        assert.equal(fullRun.roomEconomy[3].periodEnd, 160);
      } finally {
        db.close();
      }

      // Check startTick > 1 alignment
      const offsetSpec = await resolveScenarioSpec({
        name: "r11-c1-offset",
        goal: "economy",
        seed: 42,
        startTick: 5000,
        maxTicks: 110,
        roomSpecs: [{ kind: "generated", roomName: "W2N2", seed: 42, ownerId: "blue", rcl: 1 }],
        seats: [{ id: "blue", username: "Blue", kind: "cjs", botPath, roomName: "W2N2" }],
        sample: { every: 50 },
      });
      const offsetRes = await runMatch(offsetSpec);
      assert.deepEqual(
        offsetRes.roomEconomy?.map((r) => [r.periodStart, r.periodEnd]),
        [
          [5000, 5049],
          [5050, 5099],
          [5100, 5109],
        ],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tracks exact harvest, spawn+renew, build, upgrade, creep+tower repair, storageContents, and creepCount across multiple owned rooms/seats", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r11-c1-exact-"));
    try {
      const blueBotPath = join(dir, "blue.js");
      writeFileSync(
        blueBotPath,
        `
        module.exports.loop = function () {
          const room = Game.rooms.W2N2;
          if (!room) return;
          const sp = Game.spawns.Spawn1;
          const src = room.find(FIND_SOURCES)[0];
          const ctrl = room.controller;
          const storage = room.storage;
          const road = room.find(FIND_STRUCTURES).find(s => s.structureType === STRUCTURE_ROAD);
          const tower = room.find(FIND_MY_STRUCTURES).find(s => s.structureType === STRUCTURE_TOWER);
          const harv = Game.creeps.harv;
          const worker = Game.creeps.worker;
          const renewMe = Game.creeps.renewMe;
          if (harv && src) harv.harvest(src);
          if (tower && road && road.hits < road.hitsMax && !Memory.towerRepaired) {
            tower.repair(road);
            Memory.towerRepaired = true;
          }
          if (sp && renewMe && !Memory.renewed) {
            const rc = sp.renewCreep(renewMe);
            if (rc === OK) Memory.renewed = true;
          } else if (sp && !Memory.spawned) {
            const rc = sp.spawnCreep([MOVE], "baby1");
            if (rc === OK) Memory.spawned = true;
          }
          if (worker) {
            if (!Memory.siteCreated) {
              room.createConstructionSite(23, 26, STRUCTURE_ROAD);
              Memory.siteCreated = true;
            }
            if (!Memory.withdrew && storage) {
              if (worker.withdraw(storage, RESOURCE_ENERGY, 50) === OK) Memory.withdrew = true;
            } else if (!Memory.built) {
              const sites = room.find(FIND_CONSTRUCTION_SITES);
              if (sites.length > 0 && worker.build(sites[0]) === OK) Memory.built = true;
            } else if (!Memory.repaired && road) {
              if (worker.repair(road) === OK) Memory.repaired = true;
            } else if (ctrl && !Memory.upgraded) {
              if (worker.upgradeController(ctrl) === OK) Memory.upgraded = true;
            }
          }
        };
        `,
        "utf8",
      );

      const redBotPath = join(dir, "red.js");
      writeFileSync(
        redBotPath,
        `
        module.exports.loop = function () {
          const room = Game.rooms.W3N2;
          if (!room) return;
          const src = room.find(FIND_SOURCES)[0];
          const c = Game.creeps.redHarv;
          if (c && src) c.harvest(src);
        };
        `,
        "utf8",
      );

      const blueBp: RoomBlueprint = {
        roomName: "W2N2",
        roomType: "normal",
        terrainEncoded: PLAIN_TERRAIN,
        sources: [{ x: 26, y: 26, energyCapacity: 3000 }],
        minerals: [],
        structures: [
          { structureType: "controller", x: 25, y: 23, ownerId: "blue", level: 4 },
          { structureType: "spawn", x: 25, y: 25, ownerId: "blue", name: "Spawn1", store: { energy: 300 } },
          { structureType: "storage", x: 24, y: 25, ownerId: "blue", store: { energy: 12000, U: 500 } },
          { structureType: "tower", x: 23, y: 24, ownerId: "blue", store: { energy: 500 } },
          { structureType: "road", x: 24, y: 24, hits: 1000, hitsMax: 5000 },
        ],
      };

      const redBp: RoomBlueprint = {
        roomName: "W3N2",
        roomType: "normal",
        terrainEncoded: PLAIN_TERRAIN,
        sources: [{ x: 26, y: 26, energyCapacity: 3000 }],
        minerals: [],
        structures: [
          { structureType: "controller", x: 25, y: 23, ownerId: "red", level: 2 },
          { structureType: "spawn", x: 25, y: 25, ownerId: "red", name: "RedSpawn", store: { energy: 300 } },
          { structureType: "storage", x: 24, y: 25, ownerId: "red", store: { energy: 5000 } },
        ],
      };

      const spec = await resolveScenarioSpec({
        name: "r11-c1-exact",
        goal: "arena",
        executionMode: "vm",
        seed: 7,
        maxTicks: 10,
        roomSpecs: [
          { kind: "blueprint", blueprint: blueBp },
          { kind: "blueprint", blueprint: redBp },
        ],
        seats: [
          { id: "blue", username: "Blue", kind: "cjs", botPath: blueBotPath, roomName: "W2N2" },
          { id: "red", username: "Red", kind: "cjs", botPath: redBotPath, roomName: "W3N2" },
        ],
        creeps: [
          { name: "harv", ownerId: "blue", roomName: "W2N2", x: 25, y: 26, body: ["work", "work", "carry", "move"] },
          { name: "worker", ownerId: "blue", roomName: "W2N2", x: 24, y: 26, body: ["work", "work", "carry", "move"] },
          { name: "renewMe", ownerId: "blue", roomName: "W2N2", x: 26, y: 25, body: ["move"], ticksToLive: 500 },
          { name: "redHarv", ownerId: "red", roomName: "W3N2", x: 25, y: 26, body: ["work", "carry", "move"] },
        ],
        sample: { every: 10 },
      });

      const res = await runMatch(spec);
      assert.equal(res.botErrors.length, 0, JSON.stringify(res.botErrors));
      assert.ok(res.roomEconomy && res.roomEconomy.length === 2);

      const blueRow = res.roomEconomy.find((r) => r.roomName === "W2N2")!;
      const redRow = res.roomEconomy.find((r) => r.roomName === "W3N2")!;
      assert.ok(blueRow && redRow);
      assert.equal(blueRow.ownerId, "blue");
      assert.equal(redRow.ownerId, "red");
      assert.equal(blueRow.periodStart, 1);
      assert.equal(blueRow.periodEnd, 10);

      assert.ok(blueRow.energyHarvested > 0, "blue harvested");
      assert.equal(blueRow.energyHarvested, res.seatStats.blue.energyHarvested);
      // Spawn1 renews [MOVE] (cost 20) + spawns [MOVE] (cost 50) = 70
      assert.equal(blueRow.spawnEnergySpent, 70);
      assert.ok(blueRow.buildEnergySpent > 0, "blue built road site");
      assert.ok(blueRow.upgradeEnergySpent > 0, "blue upgraded controller");
      // Tower repair (10) + creep repair (2) = 12
      assert.ok(blueRow.repairEnergySpent >= 12, `expected repairEnergySpent >= 12, got ${blueRow.repairEnergySpent}`);
      assert.equal(blueRow.storageEnergy, 11950);
      assert.equal(blueRow.storageTotal, 12450);
      assert.deepEqual(blueRow.storageContents, { U: 500, energy: 11950 });
      assert.equal(blueRow.creepCount, 4); // harv, worker, renewMe, baby1

      assert.ok(redRow.energyHarvested > 0, "red harvested");
      assert.equal(redRow.energyHarvested, res.seatStats.red.energyHarvested);
      assert.equal(redRow.storageEnergy, 5000);
      assert.equal(redRow.storageTotal, 5000);
      assert.deepEqual(redRow.storageContents, { energy: 5000 });
      assert.equal(redRow.creepCount, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Review 11 Control 2 — per-measure matrix mean/min/max tables, CSV outputs, and matrix merge", () => {
  it("writes per-measure text/CSV summary tables with exact mean/min/max and preserves room_economy_periods across CLI matrix merge", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r11-c2-"));
    try {
      const botPath = resolve("sim/bots/starter-eco/main.js");
      const baseScenario = {
        name: "r11-c2-base",
        goal: "economy" as const,
        maxTicks: 80,
        sample: { every: 40 },
        roomSpecs: [{ kind: "generated" as const, roomName: "W2N2", seed: 101, ownerId: "blue", rcl: 1 }],
        seats: [{ id: "blue", username: "Blue", kind: "cjs" as const, botPath, roomName: "W2N2" }],
      };
      const measures = ["outcome", "ticksRun", "blueEnergyHarvested"];

      const dbFull = join(dir, "full.sqlite");
      const summary = await runMatrix(
        {
          name: "r11-c2-full",
          baseScenario,
          axes: [
            { name: "rcl", path: "roomSpecs.0.rcl", values: [1, 2] },
            { name: "seed", path: "seed", values: [101, 102, 103] },
          ],
          measures,
        },
        { dbPath: dbFull, workers: 2, quiet: true },
      );

      assert.equal(summary.executed, 6);
      assert.equal(summary.measureTables.length, 3);
      assert.equal(formatGenericMatrixTable(summary), summary.tableText);

      // Verify exact arithmetic mean/min/max for blueEnergyHarvested per rcl
      const harvTable = summary.measureTables.find((t) => t.measure === "blueEnergyHarvested")!;
      assert.equal(harvTable.numeric, true);
      for (const rclVal of ["1", "2"]) {
        const vals = summary.rows
          .filter((r) => r.axisValues.rcl === rclVal)
          .map((r) => Number(r.measures.blueEnergyHarvested));
        assert.equal(vals.length, 3);
        const expectedMean = round4(vals.reduce((a, b) => a + b, 0) / 3);
        const expectedMin = round4(Math.min(...vals));
        const expectedMax = round4(Math.max(...vals));
        const tRow = harvTable.rows.find((r) => r.groupValues.rcl === rclVal)!;
        assert.equal(tRow.runs, 3);
        assert.equal(tRow.mean, expectedMean);
        assert.equal(tRow.min, expectedMin);
        assert.equal(tRow.max, expectedMax);
      }

      // Check files written to disk
      assert.ok(existsSync(summary.summaryTextPath));
      assert.ok(existsSync(summary.summaryCsvPath));
      assert.equal(readFileSync(summary.summaryTextPath, "utf8").trim(), summary.tableText.trim());
      assert.equal(readFileSync(summary.summaryCsvPath, "utf8").trim(), summary.summaryCsv.trim());
      assert.match(summary.tableText, /Measure: outcome/);
      assert.match(summary.tableText, /Measure: ticksRun/);
      assert.match(summary.tableText, /Measure: blueEnergyHarvested/);
      assert.match(summary.tableText, /mean/);
      assert.match(summary.tableText, /min/);
      assert.match(summary.tableText, /max/);

      for (const m of measures) {
        const p = summary.measureCsvPaths[m];
        assert.ok(p && existsSync(p), `expected per-measure CSV for ${m}`);
      }
      const harvCsvLines = readFileSync(summary.measureCsvPaths.blueEnergyHarvested, "utf8").trim().split("\n");
      assert.equal(harvCsvLines[0], "rcl,runs,mean,min,max");
      assert.equal(harvCsvLines.length, 3); // header + rcl=1 + rcl=2

      // Now run two partial DBs and merge via CLI (--csv and --json)
      const dbA = join(dir, "partA.sqlite");
      const dbB = join(dir, "partB.sqlite");
      await runMatrix(
        {
          name: "r11-c2-split",
          baseScenario,
          axes: [
            { name: "rcl", path: "roomSpecs.0.rcl", values: [1] },
            { name: "seed", path: "seed", values: [101, 102] },
          ],
          measures,
        },
        { dbPath: dbA, workers: 1, quiet: true },
      );
      await runMatrix(
        {
          name: "r11-c2-split",
          baseScenario,
          axes: [
            { name: "rcl", path: "roomSpecs.0.rcl", values: [1] },
            { name: "seed", path: "seed", values: [103, 104] },
          ],
          measures,
        },
        { dbPath: dbB, workers: 1, quiet: true },
      );

      const countEcon = (p: string): number => {
        const d = new SimDatabase(p);
        try {
          return Number(d.runRawReadOnlyQuery("SELECT COUNT(*) AS cnt FROM room_economy_periods")[0].cnt);
        } finally {
          d.close();
        }
      };
      const econCountA = countEcon(dbA);
      const econCountB = countEcon(dbB);
      assert.ok(econCountA > 0 && econCountB > 0);

      const mergedCsvDb = join(dir, "merged.sqlite");
      const cliCsv = spawnSync(
        process.execPath,
        ["--no-warnings", "sim/cli.ts", "matrix", "merge", dbA, dbB, "--out", mergedCsvDb, "--csv"],
        { encoding: "utf8" },
      );
      assert.equal(cliCsv.status, 0, cliCsv.stderr || cliCsv.stdout);
      const csvLines = cliCsv.stdout.trim().split("\n");
      assert.equal(csvLines[0], "measure,rcl,runs,count,mean,min,max,values");
      assert.equal(csvLines.length, 4); // header + 3 measures

      // Merged DB must preserve all room_economy_periods rows from A and B
      assert.equal(countEcon(mergedCsvDb), econCountA + econCountB);
      assert.ok(existsSync(join(dir, "merged.summary.txt")));
      assert.ok(existsSync(join(dir, "merged.summary.csv")));
      assert.ok(existsSync(join(dir, "merged.blueEnergyHarvested.csv")));

      const mergedJsonDb = join(dir, "merged-json.sqlite");
      const cliJson = spawnSync(
        process.execPath,
        ["--no-warnings", "sim/cli.ts", "matrix", "merge", dbA, dbB, "--out", mergedJsonDb, "--json"],
        { encoding: "utf8" },
      );
      assert.equal(cliJson.status, 0, cliJson.stderr || cliJson.stdout);
      const mj = JSON.parse(cliJson.stdout);
      assert.equal(mj.runsCopied, 4);
      assert.equal(mj.measureTables.length, 3);
      const mergedHarvVals = mj.rows.map((r: any) => Number(r.measures.blueEnergyHarvested));
      const mergedHarvTable = mj.measureTables.find((t: any) => t.measure === "blueEnergyHarvested");
      assert.equal(mergedHarvTable.rows[0].runs, 4);
      assert.equal(mergedHarvTable.rows[0].mean, round4(mergedHarvVals.reduce((a: number, b: number) => a + b, 0) / 4));
      assert.equal(mergedHarvTable.rows[0].min, round4(Math.min(...mergedHarvVals)));
      assert.equal(mergedHarvTable.rows[0].max, round4(Math.max(...mergedHarvVals)));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
