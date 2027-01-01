import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { SimDatabase, mergeMultipleDatabases } from "../db/database.ts";
import { generateStandardRoom } from "../maps/mapGenerator.ts";
import {
  formatImportCallPlan,
  importMapFromScreeps,
  type ImportMapCallPlan,
} from "../maps/mapImporter.ts";
import { formatSeatCpuPeriodsTable, runMatch } from "../runner/matchRunner.ts";
import { runBatchWithPool } from "../runner/pool.ts";
import { loadScenarioFile } from "../scenarios/loader.ts";

function makeMockJsonResponse(body: unknown, status = 200): any {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function makeRoomTerrain(roomName: string, terrainEncoded = "0".repeat(2500)) {
  return { ok: 1, terrain: [{ room: roomName, terrain: terrainEncoded }] };
}

function withToken<T>(token: string | undefined, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.SCREEPS_TOKEN;
  if (token === undefined) delete process.env.SCREEPS_TOKEN;
  else process.env.SCREEPS_TOKEN = token;
  return fn().finally(() => {
    if (prev === undefined) delete process.env.SCREEPS_TOKEN;
    else process.env.SCREEPS_TOKEN = prev;
  });
}

describe("Review 14 Controls 4 & 5 — CPU periods, import-map cost controls, and replay export note", () => {
  it("Control 4: records rising per-seat CPU periods, exposes measures, formats table, persists to SQLite, and merges with legacy DB", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "simlab-r14-c4-"));
    try {
      const blueBotPath = join(tmp, "blue-ramp.js");
      writeFileSync(
        blueBotPath,
        `module.exports.loop = function() {
          const room = Game.rooms.W2N2;
          if (!room) return;
          const calls = Game.time <= 50 ? 1 : Game.time <= 100 ? 5 : 15;
          for (let i = 0; i < calls; i++) {
            room.find(FIND_SOURCES);
          }
        };`,
        "utf8",
      );
      const redBotPath = join(tmp, "red-idle.js");
      writeFileSync(
        redBotPath,
        `module.exports.loop = function() {
          const room = Game.rooms.W3N2;
          if (room) room.find(FIND_SOURCES);
        };`,
        "utf8",
      );

      const bpBlue = generateStandardRoom("W2N2", 42, "blue", 2);
      const bpRed = generateStandardRoom("W3N2", 43, "red", 2);
      const scenPath = join(tmp, "cpu-periods.json");
      writeFileSync(
        scenPath,
        JSON.stringify({
          name: "cpu-periods-ramp",
          suite: "economy",
          goal: "economy",
          maxTicks: 125,
          seed: 42,
          executionMode: "vm",
          cpuMode: "model",
          rooms: [bpBlue, bpRed],
          seats: [
            { id: "blue", roomName: "W2N2", botPath: blueBotPath, cpu: { limit: 50, bucket: 5000 } },
            { id: "red", roomName: "W3N2", botPath: redBotPath, cpu: { limit: 50, bucket: 5000 } },
          ],
          sample: { every: 50 },
          measures: ["cpuPeriods", "samples.cpuPeriods", "samples.cpuPeriodsBySeat.blue"],
        }),
        "utf8",
      );

      const spec = (await loadScenarioFile(scenPath))[0];
      const res = await runMatch(spec);

      assert.ok(Array.isArray(res.cpuPeriods), "cpuPeriods should be populated on MatchResult");
      assert.equal(res.cpuPeriods.length, 6, "3 periods x 2 seats = 6 rows");
      assert.ok(res.samples?.cpuPeriodsBySeat?.blue, "samples.cpuPeriodsBySeat.blue should exist");
      const blueRows = res.samples.cpuPeriodsBySeat.blue;
      assert.equal(blueRows.length, 3);
      assert.deepEqual(
        blueRows.map((r) => [r.periodStart, r.periodEnd, r.ticks]),
        [
          [1, 50, 50],
          [51, 100, 50],
          [101, 125, 25],
        ],
      );
      assert.ok(
        blueRows[2].mean > blueRows[1].mean && blueRows[1].mean > blueRows[0].mean,
        `expected blue mean CPU to rise across periods, got ${blueRows.map((r) => r.mean).join(", ")}`,
      );
      assert.ok(
        blueRows[2].p95 > blueRows[0].p95,
        `expected blue p95 CPU to rise late in run, got ${blueRows.map((r) => r.p95).join(", ")}`,
      );
      assert.ok(
        blueRows[2].worst > blueRows[0].worst,
        `expected blue worst CPU to rise late in run, got ${blueRows.map((r) => r.worst).join(", ")}`,
      );

      const table = formatSeatCpuPeriodsTable(res.cpuPeriods);
      for (const token of ["Seat CPU periods:", "blue", "red", "1-50", "51-100", "101-125"]) {
        assert.ok(table.includes(token), `expected table to contain '${token}', got:\n${table}`);
      }

      assert.ok(res.measuredValues, "measuredValues should be populated");
      assert.equal(res.measuredValues.cpuPeriods.length, 6);
      assert.equal(res.measuredValues["samples.cpuPeriods"].length, 6);
      assert.equal(res.measuredValues["samples.cpuPeriodsBySeat.blue"].length, 3);

      // Persist via pool into DB A.
      const dbAPath = join(tmp, "a.sqlite");
      const dbA = new SimDatabase(dbAPath);
      try {
        const expA = dbA.createExperiment({
          name: "cpu-a",
          suite: "economy",
          executionMode: "vm",
          workers: 1,
          config: {},
        });
        const poolRes = await runBatchWithPool({
          experimentId: expA,
          scenarios: [{ ...spec, matchKey: "cpu-a|seed=42" }],
          workers: 1,
          db: dbA,
          quiet: true,
        });
        const runIdA = poolRes.results[0].runId!;
        assert.ok(runIdA > 0);
        const dbRows = dbA.getSeatCpuPeriods(runIdA);
        assert.equal(dbRows.length, 6);
        assert.deepEqual(
          dbRows.map((r) => [r.seatId, r.periodEnd]),
          [
            ["blue", 50],
            ["blue", 100],
            ["blue", 125],
            ["red", 50],
            ["red", 100],
            ["red", 125],
          ],
        );
        const runRecord = dbA.getRunById(runIdA);
        assert.equal(runRecord.cpuPeriods.length, 6);
      } finally {
        dbA.close();
      }

      // Create legacy DB B lacking seat_cpu_periods table.
      const dbBPath = join(tmp, "b.sqlite");
      const dbB = new SimDatabase(dbBPath);
      try {
        const expB = dbB.createExperiment({
          name: "legacy-b",
          suite: "economy",
          executionMode: "vm",
          workers: 1,
          config: {},
        });
        await runBatchWithPool({
          experimentId: expB,
          scenarios: [{ ...spec, maxTicks: 10, seed: 43, sample: undefined, matchKey: "legacy-b|seed=43" }],
          workers: 1,
          db: dbB,
          quiet: true,
        });
      } finally {
        dbB.close();
      }
      const rawB = new DatabaseSync(dbBPath);
      try {
        rawB.exec("DROP TABLE IF EXISTS seat_cpu_periods;");
      } finally {
        rawB.close();
      }

      const mergedPath = join(tmp, "merged.sqlite");
      const mergeInfo = mergeMultipleDatabases([dbAPath, dbBPath], mergedPath);
      assert.equal(mergeInfo.runsCopied, 2);
      const merged = new SimDatabase(mergedPath);
      try {
        const runs = merged.runRawReadOnlyQuery("SELECT id, match_key FROM runs ORDER BY id ASC");
        const runA = runs.find((r: any) => String(r.match_key).includes("cpu-a"))!;
        assert.ok(runA);
        assert.equal(merged.getSeatCpuPeriods(Number(runA.id)).length, 6);
      } finally {
        merged.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Control 5a: dry-run on 7x7 and 9x9 makes zero API calls, writes no files, and reports exact or min..max ranges", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "simlab-r14-c5a-"));
    try {
      const fetchCalls: string[] = [];
      const fetchImpl: typeof fetch = async (input) => {
        fetchCalls.push(String(input));
        throw new Error(`Unexpected fetch during dry-run: ${String(input)}`);
      };

      const out7 = join(tmp, "out-7x7");
      const cache7 = join(tmp, "cache-7x7");
      await withToken("test-token", async () => {
        const res7 = await importMapFromScreeps({
          center: "W10N10",
          size: 7,
          objectsFor: "owned",
          dryRun: true,
          outDir: out7,
          apiCacheDir: cache7,
          rateMs: 0,
          fetchImpl,
        });
        assert.equal(res7.dryRun, true);
        assert.equal(res7.apiCalls, 0);
        assert.equal(fetchCalls.length, 0);
        assert.equal(existsSync(out7), false);
        assert.equal(existsSync(cache7), false);
        assert.ok(res7.plan);
        assert.equal(res7.plan.totalRooms, 49);
        assert.equal(res7.plan.terrainToFetch, 49);
        assert.equal(res7.plan.authMeCall, 1);
        assert.equal(res7.plan.userRoomsCall, 1);
        assert.equal(res7.plan.objectsToFetchMin, 0);
        assert.equal(res7.plan.objectsToFetchMax, 49);
        assert.equal(res7.plan.totalCallsMin, 51);
        assert.equal(res7.plan.totalCallsMax, 101);
        const text7 = formatImportCallPlan(res7.plan);
        assert.ok(text7.includes("7x7"), text7);
        assert.ok(text7.includes("objectsFor=owned"), text7);
        assert.ok(text7.includes("51..101"), text7);

        const out9 = join(tmp, "out-9x9");
        const cache9 = join(tmp, "cache-9x9");
        const res9 = await importMapFromScreeps({
          center: "W10N10",
          size: 9,
          objectsFor: "none",
          dryRun: true,
          outDir: out9,
          apiCacheDir: cache9,
          rateMs: 0,
          fetchImpl,
        });
        assert.equal(res9.dryRun, true);
        assert.equal(res9.apiCalls, 0);
        assert.equal(fetchCalls.length, 0);
        assert.equal(existsSync(out9), false);
        assert.equal(existsSync(cache9), false);
        assert.ok(res9.plan);
        assert.equal(res9.plan.totalRooms, 81);
        assert.equal(res9.plan.authMeCall, 0);
        assert.equal(res9.plan.userRoomsCall, 0);
        assert.equal(res9.plan.objectsToFetchMin, 0);
        assert.equal(res9.plan.objectsToFetchMax, 0);
        assert.equal(res9.plan.totalCallsMin, 81);
        assert.equal(res9.plan.totalCallsMax, 81);
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Control 5b & 5c: objects-for none uses terrain only (49 calls); objects-for owned uses user/rooms (54 calls) and updates 9x9 dry-run", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "simlab-r14-c5bc-"));
    try {
      const dummyTerrain = "0".repeat(2500);
      const callsNone: string[] = [];
      const fetchNone: typeof fetch = async (input) => {
        const url = String(input);
        callsNone.push(url);
        const parsed = new URL(url);
        if (parsed.pathname === "/api/game/room-terrain") {
          return makeMockJsonResponse(makeRoomTerrain(parsed.searchParams.get("room")!, dummyTerrain));
        }
        throw new Error(`Unexpected endpoint for objectsFor=none: ${parsed.pathname}`);
      };

      await withToken("test-token", async () => {
        const resNone = await importMapFromScreeps({
          center: "W10N10",
          size: 7,
          objectsFor: "none",
          outDir: join(tmp, "out-none"),
          apiCacheDir: join(tmp, "cache-none"),
          rateMs: 0,
          fetchImpl: fetchNone,
        });
        assert.equal(resNone.apiCalls, 49);
        assert.equal(callsNone.length, 49);
        assert.equal(resNone.objectsSkipped, 49);
        assert.equal(resNone.roomsImported, 49);
        assert.equal(resNone.manifest.objectsFor, "none");

        const ownedCalls: string[] = [];
        let planSawFetchCount = -1;
        let capturedPlan: ImportMapCallPlan | undefined;
        const ownedRooms = new Set(["W10N10", "W11N10"]);
        const fetchOwned: typeof fetch = async (input) => {
          const url = String(input);
          ownedCalls.push(url);
          const parsed = new URL(url);
          if (parsed.pathname === "/api/auth/me") {
            return makeMockJsonResponse({ _id: "u1", username: "me" });
          }
          if (parsed.pathname === "/api/user/rooms") {
            assert.equal(parsed.searchParams.get("id"), "u1");
            return makeMockJsonResponse({ shards: { shard3: ["W10N10", "W11N10", "E99S99"] } });
          }
          if (parsed.pathname === "/api/game/room-terrain") {
            return makeMockJsonResponse(makeRoomTerrain(parsed.searchParams.get("room")!, dummyTerrain));
          }
          if (parsed.pathname === "/api/game/room-objects") {
            const rn = parsed.searchParams.get("room")!;
            assert.ok(ownedRooms.has(rn), `should only fetch objects for owned room, got ${rn}`);
            return makeMockJsonResponse({
              ok: 1,
              objects: [
                { _id: `${rn === "W10N10" ? "a" : "b"}`.repeat(24), type: "controller", x: 25, y: 25, user: "u1", level: 4 },
                { _id: `${rn === "W10N10" ? "c" : "d"}`.repeat(24), type: "spawn", x: 24, y: 24, user: "u1", name: `Spawn_${rn}` },
              ],
            });
          }
          if (parsed.pathname === "/api/game/time") {
            return makeMockJsonResponse({ ok: 1, time: 5000 });
          }
          throw new Error(`Unexpected endpoint: ${parsed.pathname}`);
        };

        const cacheOwned = join(tmp, "cache-owned");
        const resOwned = await importMapFromScreeps({
          center: "W10N10",
          size: 7,
          objectsFor: "owned",
          outDir: join(tmp, "out-owned"),
          apiCacheDir: cacheOwned,
          rateMs: 0,
          fetchImpl: fetchOwned,
          onPlan: (p) => {
            capturedPlan = p;
            planSawFetchCount = ownedCalls.filter(
              (u) => u.includes("/api/game/room-terrain") || u.includes("/api/game/room-objects"),
            ).length;
          },
        });
        assert.ok(capturedPlan);
        assert.equal(planSawFetchCount, 0, "onPlan must fire before any terrain or object fetches");
        assert.equal(capturedPlan.ownedRoomsKnown, 3);
        assert.equal(capturedPlan.ownedRoomsInGrid, 2);
        assert.equal(capturedPlan.objectsToFetchMin, 2);
        assert.equal(capturedPlan.objectsToFetchMax, 2);
        assert.equal(resOwned.apiCalls, 54);
        assert.equal(resOwned.objectsSkipped, 47);
        assert.equal(resOwned.manifest.selfRooms.length, 2);
        assert.equal(resOwned.manifest.objectsFor, "owned");

        const resDry9 = await importMapFromScreeps({
          center: "W10N10",
          size: 9,
          objectsFor: "owned",
          dryRun: true,
          outDir: join(tmp, "out-owned-9"),
          apiCacheDir: cacheOwned,
          rateMs: 0,
          fetchImpl: async () => {
            throw new Error("Should not fetch during dry-run");
          },
        });
        assert.ok(resDry9.plan);
        assert.equal(resDry9.plan.terrainCachedLocal, 49);
        assert.equal(resDry9.plan.terrainToFetch, 32);
        assert.equal(resDry9.plan.ownedRoomsInGrid, 2);
        assert.equal(resDry9.plan.objectsCached, 2);
        assert.equal(resDry9.plan.objectsToFetchMin, 0);
        assert.equal(resDry9.plan.objectsToFetchMax, 0);
        assert.equal(resDry9.plan.totalCallsMin, 32);
        assert.equal(resDry9.plan.totalCallsMax, 32);
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Control 5d: reuses shared terrain cache across different map ids (5x5 -> 7x7)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "simlab-r14-c5d-"));
    try {
      const dummyTerrain = "0".repeat(2500);
      const sharedTerrain = join(tmp, "shared-terrain");
      const fetchTerrainOnly: typeof fetch = async (input) => {
        const parsed = new URL(String(input));
        if (parsed.pathname === "/api/game/room-terrain") {
          return makeMockJsonResponse(makeRoomTerrain(parsed.searchParams.get("room")!, dummyTerrain));
        }
        throw new Error(`Unexpected endpoint: ${parsed.pathname}`);
      };

      const resA = await importMapFromScreeps({
        center: "W10N10",
        size: 5,
        neutralId: "map-a",
        objectsFor: "none",
        outDir: join(tmp, "out-a"),
        apiCacheDir: join(tmp, "cache-a"),
        terrainCacheDir: sharedTerrain,
        rateMs: 0,
        fetchImpl: fetchTerrainOnly,
      });
      assert.equal(resA.apiCalls, 25);
      assert.equal(resA.roomsImported, 25);

      const resB = await importMapFromScreeps({
        center: "W10N10",
        size: 7,
        neutralId: "map-b",
        objectsFor: "none",
        outDir: join(tmp, "out-b"),
        apiCacheDir: join(tmp, "cache-b"),
        terrainCacheDir: sharedTerrain,
        rateMs: 0,
        fetchImpl: fetchTerrainOnly,
      });
      assert.equal(resB.terrainReusedFromShared, 25);
      assert.equal(resB.terrainCached, 25);
      assert.equal(resB.apiCalls, 24);
      assert.equal(resB.roomsImported, 49);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Control 5e: CLI exposes import-map flags, --dry-run JSON, and replay export real-terrain warning", () => {
    const tmp = mkdtempSync(join(tmpdir(), "simlab-r14-c5e-"));
    try {
      const help = spawnSync(process.execPath, ["--no-warnings", "sim/cli.ts", "--help"], {
        encoding: "utf8",
      });
      assert.equal(help.status, 0, help.stderr);
      for (const token of ["--dry-run", "--objects-for", "--terrain-cache-dir", "real terrain", ".sim-cache"]) {
        assert.ok(help.stdout.includes(token), `expected --help to contain '${token}'`);
      }

      const replayErr = spawnSync(process.execPath, ["--no-warnings", "sim/cli.ts", "replay", "export"], {
        encoding: "utf8",
      });
      assert.notEqual(replayErr.status, 0);
      assert.ok(replayErr.stderr.includes("real terrain"), replayErr.stderr);
      assert.ok(replayErr.stderr.includes(".sim-cache"), replayErr.stderr);

      const outDir = join(tmp, "cli-dry-out");
      const cacheDir = join(tmp, "cli-dry-cache");
      const dry = spawnSync(
        process.execPath,
        [
          "--no-warnings",
          "sim/cli.ts",
          "import-map",
          "W10N10",
          "--size",
          "7",
          "--objects-for",
          "none",
          "--dry-run",
          "--out-dir",
          outDir,
          "--api-cache-dir",
          cacheDir,
          "--json",
        ],
        { encoding: "utf8" },
      );
      assert.equal(dry.status, 0, dry.stderr);
      const parsed = JSON.parse(dry.stdout);
      assert.equal(parsed.dryRun, true);
      assert.equal(parsed.apiCalls, 0);
      assert.equal(parsed.plan.totalCallsMin, 49);
      assert.equal(existsSync(outDir), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
