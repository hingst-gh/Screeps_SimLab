import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SimDatabase, mergeMultipleDatabases } from "../db/database.ts";
import { formatRoomEconomyTable, runMatch } from "../runner/matchRunner.ts";
import { runMatrix, runMatrixMerge } from "../runner/matrixRunner.ts";
import { runBatchWithPool } from "../runner/pool.ts";
import { resolveScenarioSpec } from "../scenarios/loader.ts";
import { validateMatrixConfig } from "../scenarios/validation.ts";
import type { RoomBlueprint } from "../maps/mapGenerator.ts";

const PLAIN_TERRAIN = "0".repeat(2500);

describe("Review 12 Fault 3 — seed in matrix match_key, legacy merge dedup, and top-level seeds", () => {
  it("merges runs differing only in baseScenario.seed, averages top-level seeds, rejects conflict, and normalizes legacy DBs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r12-f3-"));
    try {
      const botPath = resolve("sim/bots/starter-eco/main.js");
      const baseTemplate = (seed: number) => ({
        name: "r12-f3-base",
        goal: "economy" as const,
        seed,
        maxTicks: 20,
        roomSpecs: [{ kind: "generated" as const, roomName: "W2N2", seed: 10, ownerId: "blue", rcl: 1 }],
        seats: [{ id: "blue", username: "Blue", kind: "cjs" as const, botPath, roomName: "W2N2" }],
      });

      const db5 = join(dir, "seed5.sqlite");
      const db6 = join(dir, "seed6.sqlite");
      const m5 = await runMatrix(
        {
          name: "r12-f3-same-axes",
          baseScenario: baseTemplate(5),
          axes: [{ name: "rcl", path: "roomSpecs.0.rcl", values: [1] }],
          measures: ["blueEnergyHarvested"],
        },
        { dbPath: db5, workers: 1, quiet: true },
      );
      const m6 = await runMatrix(
        {
          name: "r12-f3-same-axes",
          baseScenario: baseTemplate(6),
          axes: [{ name: "rcl", path: "roomSpecs.0.rcl", values: [1] }],
          measures: ["blueEnergyHarvested"],
        },
        { dbPath: db6, workers: 1, quiet: true },
      );
      assert.match(m5.rows[0].matchKey, /\|seed=5$/);
      assert.match(m6.rows[0].matchKey, /\|seed=6$/);

      const merged = runMatrixMerge([db5, db6], { outPath: join(dir, "merged.sqlite") });
      assert.equal(merged.duplicatesSkipped, 0);
      assert.equal(merged.runsCopied, 2);
      assert.equal(merged.measureTables[0].rows[0].runs, 2);

      // Top-level "seeds": [5, 6, 7] without axes expands and averages over seeds without grouping by seed.
      const dbSeeds = join(dir, "seeds-only.sqlite");
      const mSeeds = await runMatrix(
        {
          name: "r12-f3-seeds",
          baseScenario: baseTemplate(1),
          seeds: [5, 6, 7],
          measures: ["blueEnergyHarvested"],
        },
        { dbPath: dbSeeds, workers: 1, quiet: true },
      );
      assert.equal(mSeeds.executed, 3);
      assert.deepEqual(mSeeds.groupBy, []);
      assert.equal(mSeeds.measureTables[0].rows.length, 1);
      assert.equal(mSeeds.measureTables[0].rows[0].runs, 3);

      // Conflict between top-level seeds and explicit seed axis must fail validation.
      assert.throws(
        () =>
          validateMatrixConfig({
            name: "r12-f3-conflict",
            baseScenario: baseTemplate(1),
            seeds: [5, 6],
            axes: [{ name: "seed", path: "seed", values: [5, 6] }],
          }),
        /Conflicting matrix seed configuration/i,
      );

      // Legacy DBs whose match_key lacks seed= must still deduplicate by (match_key, seed).
      const legA = join(dir, "legacy-a.sqlite");
      const legB = join(dir, "legacy-b.sqlite");
      const spec5 = await resolveScenarioSpec({ ...baseTemplate(5), matchKey: "matrix|leg|rcl=1" });
      const spec6 = await resolveScenarioSpec({ ...baseTemplate(6), matchKey: "matrix|leg|rcl=1" });
      const dA = new SimDatabase(legA);
      const dB = new SimDatabase(legB);
      try {
        const eA = dA.createExperiment({ name: "leg", suite: "matrix", executionMode: "fast", workers: 1, config: {} });
        await runBatchWithPool({ experimentId: eA, scenarios: [spec5], workers: 1, db: dA, quiet: true });
        const eB = dB.createExperiment({ name: "leg", suite: "matrix", executionMode: "fast", workers: 1, config: {} });
        await runBatchWithPool({ experimentId: eB, scenarios: [spec6], workers: 1, db: dB, quiet: true });
      } finally {
        dA.close();
        dB.close();
      }
      const legMerged = mergeMultipleDatabases([legA, legB], join(dir, "legacy-merged.sqlite"));
      assert.equal(legMerged.duplicatesSkipped, 0);
      assert.equal(legMerged.runsCopied, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Review 12 Fault 4 — containmentLevel is always populated", () => {
  it("reports 'fast, shared context', 'vm context only', and 'scripted only'", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r12-f4-"));
    try {
      const botPath = join(dir, "noop.js");
      writeFileSync(botPath, "module.exports.loop = function () {};", "utf8");

      const fastSpec = await resolveScenarioSpec({
        name: "r12-f4-fast",
        goal: "economy",
        maxTicks: 2,
        executionMode: "fast",
        roomSpecs: [{ kind: "generated", roomName: "W2N2", seed: 1, ownerId: "blue", rcl: 1 }],
        seats: [{ id: "blue", bot: botPath, roomName: "W2N2" }],
        measures: ["containmentLevel"],
      });
      const fastRes = await runMatch(fastSpec);
      assert.equal(fastRes.containmentLevel, "fast, shared context");
      assert.equal(fastRes.measuredValues?.containmentLevel, "fast, shared context");

      const vmSpec = await resolveScenarioSpec({
        name: "r12-f4-vm",
        goal: "economy",
        maxTicks: 2,
        executionMode: "vm",
        roomSpecs: [{ kind: "generated", roomName: "W2N2", seed: 1, ownerId: "blue", rcl: 1 }],
        seats: [{ id: "blue", bot: botPath, roomName: "W2N2" }],
        measures: ["containmentLevel"],
      });
      const vmRes = await runMatch(vmSpec);
      assert.equal(vmRes.containmentLevel, "vm context only");
      assert.equal(vmRes.measuredValues?.containmentLevel, "vm context only");

      const scriptedSpec = await resolveScenarioSpec({
        name: "r12-f4-scripted",
        goal: "defense",
        maxTicks: 2,
        roomSpecs: [{ kind: "generated", roomName: "W2N2", seed: 1, ownerId: "blue", rcl: 1 }],
        seats: [{ id: "blue", username: "Blue", kind: "scripted", behavior: "tower_only", roomName: "W2N2" }],
        measures: ["containmentLevel"],
      });
      const scriptedRes = await runMatch(scriptedSpec);
      assert.equal(scriptedRes.containmentLevel, "scripted only");
      assert.equal(scriptedRes.measuredValues?.containmentLevel, "scripted only");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Review 12 Control 1 — per-seat room economy including remote rooms, energyDelivered, and energyPickedUp", () => {
  it("tracks remote room rows, exact delivery (6 structure types only), pickup, creepCount, SQLite persistence, and merge", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r12-c1-"));
    try {
      const botPath = join(dir, "eco-bot.js");
      writeFileSync(
        botPath,
        `module.exports.loop = function () {
          const home = Game.rooms.W2N2;
          if (home) {
            const hh = Game.creeps.homeHarv;
            const src = home.find(FIND_SOURCES)[0];
            if (hh && src && Game.time === 1) hh.harvest(src);

            const cTop = Game.creeps.cTop;
            if (cTop) {
              const sp = home.find(FIND_MY_STRUCTURES, { filter: s => s.structureType === STRUCTURE_SPAWN })[0];
              const ext = home.find(FIND_MY_STRUCTURES, { filter: s => s.structureType === STRUCTURE_EXTENSION })[0];
              const tw = home.find(FIND_MY_STRUCTURES, { filter: s => s.structureType === STRUCTURE_TOWER })[0];
              if (Game.time === 1 && sp) cTop.transfer(sp, RESOURCE_ENERGY, 10);
              if (Game.time === 2 && ext) cTop.transfer(ext, RESOURCE_ENERGY, 15);
              if (Game.time === 3 && tw) cTop.transfer(tw, RESOURCE_ENERGY, 20);
            }

            const cBot = Game.creeps.cBot;
            const buddy = Game.creeps.buddy;
            if (cBot) {
              const st = home.storage;
              const tm = home.terminal;
              const lk = home.find(FIND_MY_STRUCTURES, { filter: s => s.structureType === STRUCTURE_LINK })[0];
              const cn = home.find(FIND_STRUCTURES, { filter: s => s.structureType === STRUCTURE_CONTAINER })[0];
              if (Game.time === 1 && st) cBot.transfer(st, RESOURCE_ENERGY, 25);
              if (Game.time === 2 && tm) cBot.transfer(tm, RESOURCE_ENERGY, 30);
              if (Game.time === 3 && lk) cBot.transfer(lk, RESOURCE_ENERGY, 35);
              if (Game.time === 4 && cn) cBot.transfer(cn, RESOURCE_ENERGY, 40);
              if (Game.time === 5 && buddy) cBot.transfer(buddy, RESOURCE_ENERGY, 45);
            }
          }

          const remote = Game.rooms.W2N3;
          if (remote) {
            const rh = Game.creeps.remoteHarv;
            const rSrc = remote.find(FIND_SOURCES)[0];
            if (rh && rSrc && Game.time === 1) rh.harvest(rSrc);

            const rp = Game.creeps.remotePicker;
            const drop = remote.find(FIND_DROPPED_RESOURCES)[0];
            if (rp && drop && Game.time === 1) rp.pickup(drop);

            const rb = Game.creeps.remoteBuilder;
            const site = remote.find(FIND_CONSTRUCTION_SITES)[0];
            if (rb && site && Game.time === 1) rb.build(site);
          }
        };`,
        "utf8",
      );

      const homeBp: RoomBlueprint = {
        roomName: "W2N2",
        roomType: "normal",
        terrainEncoded: PLAIN_TERRAIN,
        sources: [{ x: 10, y: 10, energyCapacity: 3000 }],
        minerals: [],
        structures: [
          { structureType: "controller", x: 5, y: 5, ownerId: "blue", level: 8 },
          { structureType: "spawn", x: 24, y: 24, ownerId: "blue", name: "Spawn1", store: { energy: 250 } },
          { structureType: "extension", x: 25, y: 24, ownerId: "blue", store: { energy: 0 } },
          { structureType: "tower", x: 26, y: 24, ownerId: "blue", store: { energy: 950 } },
          { structureType: "storage", x: 24, y: 26, ownerId: "blue", store: { energy: 10000 } },
          { structureType: "terminal", x: 25, y: 26, ownerId: "blue", store: { energy: 0 } },
          { structureType: "link", x: 26, y: 26, ownerId: "blue", store: { energy: 750 } },
          { structureType: "container", x: 24, y: 27, store: { energy: 0 } },
        ],
      };

      const remoteBp: RoomBlueprint = {
        roomName: "W2N3",
        roomType: "normal",
        terrainEncoded: PLAIN_TERRAIN,
        sources: [{ x: 10, y: 10, energyCapacity: 3000 }],
        minerals: [],
        structures: [{ structureType: "controller", x: 5, y: 5 }],
        constructionSites: [{ structureType: "road", x: 20, y: 20, ownerId: "blue", progress: 0, progressTotal: 300 }],
        resources: [{ x: 15, y: 15, resourceType: "energy", amount: 60 }],
      };

      const baseInput = {
        name: "r12-c1-base",
        goal: "economy" as const,
        seed: 1,
        maxTicks: 5,
        roomSpecs: [
          { kind: "blueprint" as const, blueprint: homeBp },
          { kind: "blueprint" as const, blueprint: remoteBp },
        ],
        seats: [{ id: "blue", username: "Blue", kind: "cjs" as const, botPath, roomName: "W2N2" }],
        creeps: [
          { name: "homeHarv", ownerId: "blue", roomName: "W2N2", x: 10, y: 11, body: ["work", "carry", "move"] },
          { name: "cTop", ownerId: "blue", roomName: "W2N2", x: 25, y: 23, body: ["carry", "carry", "carry", "move"], store: { energy: 150 } },
          { name: "cBot", ownerId: "blue", roomName: "W2N2", x: 25, y: 27, body: ["carry", "carry", "carry", "carry", "carry", "move"], store: { energy: 250 } },
          { name: "buddy", ownerId: "blue", roomName: "W2N2", x: 26, y: 27, body: ["carry", "move"] },
          { name: "remoteHarv", ownerId: "blue", roomName: "W2N3", x: 10, y: 11, body: ["work", "carry", "move"] },
          { name: "remotePicker", ownerId: "blue", roomName: "W2N3", x: 15, y: 16, body: ["carry", "move"] },
          { name: "remoteBuilder", ownerId: "blue", roomName: "W2N3", x: 20, y: 21, body: ["work", "carry", "move"], store: { energy: 20 } },
        ],
        sample: { every: 5 },
      };

      const spec = await resolveScenarioSpec(baseInput);
      const dbA = join(dir, "a.sqlite");
      const dbB = join(dir, "b.sqlite");
      const dA = new SimDatabase(dbA);
      const dB = new SimDatabase(dbB);
      try {
        const expA = dA.createExperiment({ name: "c1", suite: "eco", executionMode: "fast", workers: 1, config: {} });
        const batchA = await runBatchWithPool({ experimentId: expA, scenarios: [spec], workers: 1, db: dA, quiet: true });
        const res = batchA.results[0];
        assert.equal(res.botErrors.length, 0, JSON.stringify(res.botErrors));
        assert.ok(res.roomEconomy && res.roomEconomy.length === 2, `expected 2 rows, got ${JSON.stringify(res.roomEconomy)}`);

        const homeRow = res.roomEconomy.find((r) => r.roomName === "W2N2")!;
        const remoteRow = res.roomEconomy.find((r) => r.roomName === "W2N3")!;
        assert.ok(homeRow && remoteRow);

        assert.equal(homeRow.seatId, "blue");
        assert.equal(homeRow.ownerId, "blue");
        assert.equal(homeRow.energyHarvested, 2);
        // 10(spawn) + 15(ext) + 20(tower) + 25(storage) + 30(terminal) + 35(link) = 135; container(40) and creep(45) excluded
        assert.equal(homeRow.energyDelivered, 135);
        assert.equal(homeRow.energyPickedUp, 0);
        assert.equal(homeRow.creepCount, 4);

        assert.equal(remoteRow.seatId, "blue");
        assert.equal(remoteRow.ownerId, "unowned");
        assert.equal(remoteRow.energyHarvested, 2);
        assert.equal(remoteRow.energyDelivered, 0);
        assert.equal(remoteRow.energyPickedUp, 50);
        assert.equal(remoteRow.buildEnergySpent, 5);
        assert.equal(remoteRow.creepCount, 3);

        assert.equal(homeRow.energyHarvested + remoteRow.energyHarvested, res.blueEnergyHarvested);

        const table = formatRoomEconomyTable(res.roomEconomy);
        assert.match(table, /\bseat\b/);
        assert.match(table, /\bdelivered\b/);
        assert.match(table, /\bpickedUp\b/);
        assert.match(table, /W2N3/);

        const loaded = dA.getRunById(res.runId!);
        assert.ok(loaded && loaded.roomEconomy?.length === 2);
        const lHome = loaded.roomEconomy.find((r: any) => r.roomName === "W2N2");
        const lRemote = loaded.roomEconomy.find((r: any) => r.roomName === "W2N3");
        assert.equal(lHome.seatId, "blue");
        assert.equal(lHome.energyDelivered, 135);
        assert.equal(lRemote.seatId, "blue");
        assert.equal(lRemote.energyPickedUp, 50);

        const spec2 = await resolveScenarioSpec({ ...baseInput, seed: 2, matchKey: "matrix|c1|seed=2" });
        const expB = dB.createExperiment({ name: "c1", suite: "eco", executionMode: "fast", workers: 1, config: {} });
        await runBatchWithPool({ experimentId: expB, scenarios: [spec2], workers: 1, db: dB, quiet: true });
      } finally {
        dA.close();
        dB.close();
      }

      const mergedDb = join(dir, "merged.sqlite");
      const merged = mergeMultipleDatabases([dbA, dbB], mergedDb);
      assert.equal(merged.runsCopied, 2);
      const dm = new SimDatabase(mergedDb);
      try {
        const rows = dm.runRawReadOnlyQuery(
          "SELECT room_name, seat_id, owner_id, energy_delivered, energy_picked_up FROM room_economy_periods ORDER BY run_id, room_name",
        );
        assert.equal(rows.length, 4);
        assert.equal(rows[0].room_name, "W2N2");
        assert.equal(rows[0].seat_id, "blue");
        assert.equal(rows[0].energy_delivered, 135);
        assert.equal(rows[1].room_name, "W2N3");
        assert.equal(rows[1].seat_id, "blue");
        assert.equal(rows[1].owner_id, "unowned");
        assert.equal(rows[1].energy_picked_up, 50);
      } finally {
        dm.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
