import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SimDatabase, mergeMultipleDatabases } from "../db/database.ts";
import { captureWorldSnapshot, restoreWorldSnapshot } from "../engine/snapshot.ts";
import { createEmptyDeliveredBreakdown, createFactionState, createWorldState, ensureRoom, getRoomSeatEcon } from "../engine/worldState.ts";
import { importMapFromScreeps } from "../maps/mapImporter.ts";
import { getRulesSummary } from "../referee/rulesCatalog.ts";
import { formatRoomEconomyTable, runMatch } from "../runner/matchRunner.ts";
import { runBatchWithPool } from "../runner/pool.ts";
import { resolveScenarioSpec } from "../scenarios/loader.ts";
import type { RoomBlueprint } from "../maps/mapGenerator.ts";

const PLAIN_TERRAIN = "0".repeat(2500);
const CLI_PATH = resolve("sim/cli.ts");

function runCli(args: string[]) {
  return spawnSync(process.execPath, ["--no-warnings", CLI_PATH, ...args], {
    encoding: "utf8",
    timeout: 60_000,
  });
}

function makeMockFetch(opts: {
  gameTime: number;
  memory: Record<string, any>;
  rooms: Record<string, { objects: any[]; flags?: any }>;
}): typeof fetch {
  return (async (url: unknown) => {
    const s = String(url);
    if (s.includes("/api/auth/me")) {
      return { ok: true, status: 200, json: async () => ({ _id: "u_self", username: "LivePlayer" }) };
    }
    if (s.includes("/api/game/time")) {
      return { ok: true, status: 200, json: async () => ({ ok: 1, time: opts.gameTime }) };
    }
    if (s.includes("/api/user/memory")) {
      return { ok: true, status: 200, json: async () => ({ data: JSON.stringify(opts.memory) }) };
    }
    if (s.includes("/api/game/room-terrain")) {
      return { ok: true, status: 200, json: async () => ({ terrain: [{ terrain: PLAIN_TERRAIN }] }) };
    }
    if (s.includes("/api/game/room-objects")) {
      const m = /room=([^&]+)/.exec(s);
      const rn = m ? decodeURIComponent(m[1]) : "";
      const roomData = opts.rooms[rn] ?? { objects: [] };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          objects: roomData.objects,
          ...(roomData.flags !== undefined ? { flags: roomData.flags } : {}),
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  }) as unknown as typeof fetch;
}

describe("Review 13 Note 1 — outside-grid cached ID stripping and missingPaths report", () => {
  it("drops entries keyed or referencing outside cached IDs, preserves IDs in worldIds, and reports up to 10 missing paths", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r13-n1-"));
    const cacheRoot = resolve("sim/data/maps/_tmp_r13_n1_" + Date.now());
    const apiCacheDir = join(cacheRoot, "api-cache");
    const outDir = join(cacheRoot, "out");
    try {
      const homeCtrl = "600000000000000000000001";
      const homeSrc = "600000000000000000000002";
      const homeSpawn = "600000000000000000000003";
      const movedCreep = "600000000000000000000004";
      const outsideSrc = "6000000000000000000000aa";
      const outsideStruct = "6000000000000000000000bb";
      const outsideArrayItem = "6000000000000000000000cc";
      const unknownIds = Array.from({ length: 12 }, (_, i) => `7000000000000000000000${i.toString(16).padStart(2, "0")}`);

      // Seed cached /api/auth/me and objects for an outside-grid room (W99N99).
      // Include `movedCreep` in W99N99.json too to verify worldIds always takes precedence.
      mkdirSync(join(apiCacheDir, "objects"), { recursive: true });
      writeFileSync(
        join(apiCacheDir, "me.json"),
        JSON.stringify({ _id: "u_self", username: "LivePlayer" }),
        "utf8",
      );
      writeFileSync(
        join(apiCacheDir, "objects", "W99N99.json"),
        JSON.stringify({
          roomName: "W99N99",
          gameTime: 5000,
          objects: [
            { _id: outsideSrc, type: "source", x: 10, y: 10 },
            { _id: outsideStruct, type: "container", x: 11, y: 10 },
            { _id: outsideArrayItem, type: "rampart", x: 12, y: 10 },
            { _id: movedCreep, type: "creep", name: "Mover", x: 13, y: 10, user: "u_self" },
          ],
        }),
        "utf8",
      );

      const unknownTable: Record<string, any> = {};
      for (let i = 0; i < unknownIds.length; i++) {
        unknownTable[unknownIds[i]] = { idx: i };
      }

      const memory = {
        sources: {
          [homeSrc]: { role: "home" },
          [outsideSrc]: { role: "outside-key" },
        },
        trackedTargets: [homeSrc, outsideArrayItem, { id: outsideStruct, label: "drop-me" }, { id: movedCreep, label: "keep-me" }],
        primaryTarget: outsideStruct,
        moverId: movedCreep,
        unknowns: unknownTable,
      };

      const res = await importMapFromScreeps({
        center: "W3N3",
        size: 1,
        neutralId: "r13n1",
        outDir,
        apiCacheDir,
        withCreeps: true,
        withMemory: true,
        rateMs: 0,
        fetchImpl: makeMockFetch({
          gameTime: 5000,
          memory,
          rooms: {
            W3N3: {
              objects: [
                { _id: homeCtrl, type: "controller", x: 10, y: 10, user: "u_self", level: 4, progress: 100 },
                { _id: homeSrc, type: "source", x: 12, y: 10, energy: 3000, energyCapacity: 3000 },
                { _id: homeSpawn, type: "spawn", name: "Spawn1", x: 20, y: 20, user: "u_self", hits: 5000, hitsMax: 5000, store: { energy: 300 } },
                {
                  _id: movedCreep,
                  type: "creep",
                  name: "Mover",
                  x: 21,
                  y: 20,
                  user: "u_self",
                  hits: 100,
                  hitsMax: 100,
                  ageTime: 6000,
                  body: [{ type: "move", hits: 100 }],
                  store: {},
                },
              ],
            },
          },
        }),
      });

      assert.ok(res.memoryPath);
      const published = JSON.parse(readFileSync(res.memoryPath, "utf8"));
      assert.ok(published.sources[homeSrc]);
      assert.equal(published.sources[outsideSrc], undefined);
      assert.equal(published.primaryTarget, undefined);
      assert.equal(published.moverId, movedCreep);
      assert.deepEqual(published.trackedTargets, [homeSrc, { id: movedCreep, label: "keep-me" }]);

      assert.ok(res.memoryIdCheck);
      assert.equal(res.memoryIdCheck.outsideIdsDropped, 4);
      assert.equal(res.memoryIdCheck.foundInWorld, 2); // homeSrc + movedCreep
      assert.equal(res.memoryIdCheck.missingFromWorld, 12);
      assert.equal(res.memoryIdCheck.missingSample.length, 10);
      assert.equal(res.memoryIdCheck.missingPaths.length, 10);
      assert.equal(res.memoryIdCheck.missingPaths[0].id, unknownIds[0]);
      assert.equal(res.memoryIdCheck.missingPaths[0].path, `Memory.unknowns.${unknownIds[0]}`);

      // Also verify CLI offline import-map prints the missing paths and dropped count.
      const cliRes = runCli([
        "import-map", "W3N3",
        "--size", "1",
        "--neutral-id", "r13n1cli",
        "--out-dir", join(cacheRoot, "out-cli"),
        "--api-cache-dir", apiCacheDir,
        "--with-creeps",
        "--with-memory",
        "--offline",
      ]);
      assert.equal(cliRes.status, 0, cliRes.stderr);
      assert.ok(cliRes.stdout.includes("outside-id entries dropped"), cliRes.stdout);
      assert.ok(cliRes.stdout.includes(`Memory.unknowns.${unknownIds[0]}`), cliRes.stdout);
      assert.ok(cliRes.stdout.includes(unknownIds[0]), cliRes.stdout);
    } finally {
      rmSync(cacheRoot, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Review 13 Note 2 — deliveredTo target-type split", () => {
  it("tracks deliveredTo across all 6 target types, persists/migrates/merges SQLite, and handles snapshots", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r13-n2-"));
    try {
      const botPath = join(dir, "hauler.js");
      writeFileSync(
        botPath,
        `
module.exports.loop = function () {
  const room = Game.rooms.W2N2;
  const c = Game.creeps.Hauler;
  if (!room || !c) return;
  const byType = (t) => room.find(FIND_STRUCTURES, { filter: (s) => s.structureType === t })[0];
  if (Game.time === 1) c.transfer(byType(STRUCTURE_SPAWN), RESOURCE_ENERGY, 11);
  if (Game.time === 2) c.transfer(byType(STRUCTURE_EXTENSION), RESOURCE_ENERGY, 22);
  if (Game.time === 3) c.transfer(byType(STRUCTURE_TOWER), RESOURCE_ENERGY, 33);
  if (Game.time === 4) c.transfer(byType(STRUCTURE_STORAGE), RESOURCE_ENERGY, 44);
  if (Game.time === 5) c.transfer(byType(STRUCTURE_TERMINAL), RESOURCE_ENERGY, 55);
  if (Game.time === 6) c.transfer(byType(STRUCTURE_LINK), RESOURCE_ENERGY, 66);
  // Extra bounce hop into link so gross delivered > one-way deliveries.
  if (Game.time === 7) c.withdraw(byType(STRUCTURE_STORAGE), RESOURCE_ENERGY, 40);
  if (Game.time === 8) c.transfer(byType(STRUCTURE_LINK), RESOURCE_ENERGY, 40);
};
`,
        "utf8",
      );

      const blueprint: RoomBlueprint = {
        roomName: "W2N2",
        roomType: "normal",
        terrainEncoded: PLAIN_TERRAIN,
        sources: [],
        minerals: [],
        structures: [
          { structureType: "controller", x: 10, y: 10, ownerId: "blue", level: 8 },
          { structureType: "spawn", name: "S1", x: 24, y: 24, ownerId: "blue", store: { energy: 0 } },
          { structureType: "extension", x: 25, y: 24, ownerId: "blue", store: { energy: 0 } },
          { structureType: "tower", x: 26, y: 24, ownerId: "blue", store: { energy: 0 } },
          { structureType: "storage", x: 24, y: 25, ownerId: "blue", store: { energy: 0 } },
          { structureType: "terminal", x: 26, y: 25, ownerId: "blue", store: { energy: 0 } },
          { structureType: "link", x: 25, y: 26, ownerId: "blue", store: { energy: 0 } },
        ],
      };

      const spec = await resolveScenarioSpec({
        name: "r13-n2-delivered-to",
        goal: "economy",
        seed: 7,
        maxTicks: 10,
        roomSpecs: [{ kind: "blueprint", blueprint }],
        creeps: [
          {
            name: "Hauler",
            ownerId: "blue",
            roomName: "W2N2",
            x: 25,
            y: 25,
            body: ["carry", "carry", "carry", "carry", "carry", "carry", "move"],
            store: { energy: 300 },
          },
        ],
        sample: { every: 10 },
        seats: [{ id: "blue", username: "Blue", kind: "cjs", botPath, roomName: "W2N2" }],
      });

      const res = await runMatch(spec);
      assert.equal(res.errors.length, 0, res.errors.join("\n"));
      assert.ok(res.roomEconomy && res.roomEconomy.length === 1);
      const row = res.roomEconomy[0];
      assert.deepEqual(row.deliveredTo, {
        spawn: 11,
        extension: 22,
        tower: 33,
        storage: 44,
        terminal: 55,
        link: 106, // 66 + 40 bounce hop
      });
      const sumSplit =
        row.deliveredTo.spawn +
        row.deliveredTo.extension +
        row.deliveredTo.tower +
        row.deliveredTo.storage +
        row.deliveredTo.terminal +
        row.deliveredTo.link;
      assert.equal(row.energyDelivered, sumSplit);
      assert.equal(row.energyDelivered, 271);

      const tbl = formatRoomEconomyTable(res.roomEconomy);
      assert.ok(tbl.includes("deliv(sp/ex/tw/st/tm/lk)"), tbl);
      assert.ok(tbl.includes("11/22/33/44/55/106"), tbl);

      // SQLite insert, read, and merge preserve deliveredTo.
      const dbPathA = join(dir, "a.sqlite");
      const dbPathMerged = join(dir, "merged.sqlite");
      const dbA = new SimDatabase(dbPathA);
      try {
        const expId = dbA.createExperiment({ name: "e", suite: "economy", executionMode: "fast", workers: 1, config: {} });
        const batch = await runBatchWithPool({ experimentId: expId, scenarios: [spec], workers: 1, db: dbA, quiet: true });
        const loaded = dbA.getRoomEconomyPeriods(batch.results[0].runId!);
        assert.deepEqual(loaded[0].deliveredTo, row.deliveredTo);
      } finally {
        dbA.close();
      }

      mergeMultipleDatabases([dbPathA], dbPathMerged);
      const dbM = new SimDatabase(dbPathMerged);
      try {
        const runs = dbM.queryRuns({ limit: 5 });
        const loadedMerged = dbM.getRoomEconomyPeriods(runs[0].id);
        assert.deepEqual(loadedMerged[0].deliveredTo, row.deliveredTo);
      } finally {
        dbM.close();
      }

      // Legacy DB migration without delivered_to_json column succeeds cleanly.
      const legacyPath = join(dir, "legacy.sqlite");
      const rawDb = new DatabaseSync(legacyPath);
      rawDb.exec(`
        CREATE TABLE room_economy_periods (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id INTEGER NOT NULL,
          room_name TEXT NOT NULL,
          seat_id TEXT NOT NULL DEFAULT '',
          owner_id TEXT NOT NULL,
          period_start INTEGER NOT NULL,
          period_end INTEGER NOT NULL,
          energy_harvested INTEGER NOT NULL,
          energy_delivered INTEGER NOT NULL DEFAULT 0,
          energy_picked_up INTEGER NOT NULL DEFAULT 0,
          spawn_energy_spent INTEGER NOT NULL,
          build_energy_spent INTEGER NOT NULL,
          upgrade_energy_spent INTEGER NOT NULL,
          repair_energy_spent INTEGER NOT NULL,
          storage_energy INTEGER NOT NULL,
          storage_total INTEGER NOT NULL,
          storage_contents_json TEXT NOT NULL,
          creep_count INTEGER NOT NULL
        );
        INSERT INTO room_economy_periods (
          run_id, room_name, seat_id, owner_id, period_start, period_end,
          energy_harvested, energy_delivered, energy_picked_up,
          spawn_energy_spent, build_energy_spent, upgrade_energy_spent, repair_energy_spent,
          storage_energy, storage_total, storage_contents_json, creep_count
        ) VALUES (1, 'W2N2', 'blue', 'blue', 1, 10, 0, 50, 0, 0, 0, 0, 0, 0, 0, '{}', 1);
      `);
      rawDb.close();
      const migrated = new SimDatabase(legacyPath);
      try {
        const legRows = migrated.getRoomEconomyPeriods(1);
        assert.equal(legRows[0].energyDelivered, 50);
        assert.deepEqual(legRows[0].deliveredTo, createEmptyDeliveredBreakdown());
      } finally {
        migrated.close();
      }

      // Snapshot capture & restore preserves deliveredTo and backfills legacy snapshots missing it.
      const world = createWorldState(1);
      world.factions.blue = createFactionState("blue", "Blue");
      ensureRoom(world, "W2N2");
      const econ = getRoomSeatEcon(world, "W2N2", "blue")!;
      econ.energyDelivered = 77;
      econ.deliveredTo.spawn = 50;
      econ.deliveredTo.extension = 27;
      const snap = captureWorldSnapshot(world);
      const restored = restoreWorldSnapshot(snap);
      assert.deepEqual(restored.rooms.W2N2.econBySeat.blue.deliveredTo, {
        spawn: 50,
        extension: 27,
        tower: 0,
        storage: 0,
        terminal: 0,
        link: 0,
      });
      delete (snap.rooms.W2N2.econBySeat.blue as any).deliveredTo;
      const restoredLegacy = restoreWorldSnapshot(snap);
      assert.deepEqual(restoredLegacy.rooms.W2N2.econBySeat.blue.deliveredTo, createEmptyDeliveredBreakdown());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Review 13 Control 3 — scope rows X1..X6 in rules catalog and CLI", () => {
  it("reports X1..X6 states and supports --state partial/missing/done", () => {
    const summary = getRulesSummary();
    assert.equal(summary.counts.total, 53);
    assert.equal(summary.counts.done, 48);
    assert.equal(summary.counts.partial, 4);
    assert.equal(summary.counts.excluded, 0);
    assert.equal(summary.counts.missing, 1);

    const byId = new Map(summary.rules.map((r) => [r.id, r]));
    assert.equal(byId.get("X1")?.state, "partial");
    assert.equal(byId.get("X2")?.state, "done");
    assert.equal(byId.get("X3")?.state, "partial");
    assert.equal(byId.get("X4")?.state, "partial");
    assert.equal(byId.get("X5")?.state, "partial");
    assert.equal(byId.get("X6")?.state, "missing");

    const partialRes = runCli(["rules", "--state", "partial", "--json"]);
    assert.equal(partialRes.status, 0, partialRes.stderr);
    const partial = JSON.parse(partialRes.stdout);
    assert.deepEqual(partial.rules.map((r: any) => r.id), ["X1", "X3", "X4", "X5"]);

    const missRes = runCli(["rules", "--state", "missing", "--json"]);
    assert.equal(missRes.status, 0, missRes.stderr);
    assert.deepEqual(JSON.parse(missRes.stdout).rules.map((r: any) => r.id), ["X6"]);

    const doneRes = runCli(["rules", "--state", "done", "--json"]);
    assert.equal(doneRes.status, 0, doneRes.stderr);
    const doneIds = JSON.parse(doneRes.stdout).rules.map((r: any) => r.id);
    assert.equal(doneIds.length, 48);
    assert.ok(doneIds.includes("X2"));
  });
});
