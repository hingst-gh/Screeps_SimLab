// sim/tests/review8-controls38.test.ts — Tests for Review 8 Controls 3–8.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { SimDatabase } from "../db/database.ts";
import { classifyRoomType } from "../engine/coords.ts";
import { encodeTerrain, type RoomBlueprint } from "../maps/mapGenerator.ts";
import { importMapFromScreeps } from "../maps/mapImporter.ts";
import { decodeScreepsMemoryPayload, importRoomFromScreeps } from "../maps/roomImporter.ts";
import { runMatch } from "../runner/matchRunner.ts";
import { runMatrix, runMatrixMerge } from "../runner/matrixRunner.ts";
import { extractMeasures, resolveScenarioSpec } from "../scenarios/loader.ts";
import type { ScenarioSpec } from "../scenarios/types.ts";

function makeOpenBlueprint(
  roomName: string,
  structures: RoomBlueprint["structures"] = [],
): RoomBlueprint {
  return {
    roomName,
    roomType: classifyRoomType(roomName),
    terrainEncoded: encodeTerrain(new Uint8Array(2500)),
    sources: [{ x: 10, y: 10, energyCapacity: 3000 }],
    minerals: [],
    structures,
  };
}

function extractJsonBlocks(mdPath: string): Array<{ heading: string; json: any }> {
  const text = readFileSync(mdPath, "utf8");
  const lines = text.split(/\r?\n/);
  const out: Array<{ heading: string; json: any }> = [];
  let heading = "";
  let inJson = false;
  let buf: string[] = [];
  for (const line of lines) {
    if (!inJson && /^#{2,3}\s+/.test(line)) heading = line.replace(/^#{2,3}\s+/, "").trim();
    else if (!inJson && line.trim() === "```json") {
      inJson = true;
      buf = [];
    } else if (inJson && line.trim() === "```") {
      inJson = false;
      out.push({ heading, json: JSON.parse(buf.join("\n")) });
    } else if (inJson) {
      buf.push(line);
    }
  }
  return out;
}

describe("Review 8 Control 3 — warmupTicks", () => {
  it("delays events by warmupTicks, suppresses early-stop during warmup, and runs warmupTicks + maxTicks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-c3-"));
    try {
      const botFile = join(dir, "watch.js");
      writeFileSync(
        botFile,
        `module.exports.loop = function () {
          if (Memory.firstRedTick === undefined) {
            const reds = Object.values(Game.creeps).filter((c) => !c.my);
            if (reds.length > 0) Memory.firstRedTick = Game.time;
          }
          const r = Game.rooms["W2N2"];
          if (r && Memory.firstRedTick === undefined) {
            const hostiles = r.find(FIND_HOSTILE_CREEPS);
            if (hostiles.length > 0) Memory.firstRedTick = Game.time;
          }
          Memory.lastTick = Game.time;
        };`,
        "utf8",
      );

      const spec = await resolveScenarioSpec({
        name: "c3-warmup",
        goal: "defense",
        seed: 31,
        warmupTicks: 50,
        maxTicks: 100,
        rooms: [
          makeOpenBlueprint("W2N2", [
            { structureType: "controller", x: 25, y: 12, ownerId: "blue", level: 4 },
            { structureType: "spawn", x: 25, y: 20, ownerId: "blue", name: "S1" },
          ]),
        ],
        seats: [{ id: "blue", username: "Blue", kind: "cjs", botPath: botFile, roomName: "W2N2" }],
        events: [
          {
            tick: 10,
            kind: "spawn_wave",
            ownerId: "red",
            roomName: "W2N2",
            x: 20,
            y: 20,
            creeps: [{ name: "delayed_raider", body: { move: 1, attack: 1 } }],
          },
        ],
        saveState: { path: join(dir, "end-state.json") },
      });

      const res = await runMatch(spec);
      assert.equal(res.warmupTicks, 50);
      assert.equal(res.ticksRun, 150, "should run warmupTicks (50) + maxTicks (100) without stopping early during warmup");
      assert.notEqual(res.terminationReason, "raiders_eliminated");

      const snap = JSON.parse(readFileSync(join(dir, "end-state.json"), "utf8"));
      const blueMem = JSON.parse(snap.factions.blue.rawMemory);
      assert.equal(blueMem.firstRedTick, 60, "spawn_wave at tick 10 should arrive at tick 60 (10 + warmupTicks 50)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("CLI run --warmup-ticks overrides warmupTicks cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-c3-cli-"));
    try {
      const scenFile = join(dir, "s.json");
      writeFileSync(
        scenFile,
        JSON.stringify({
          name: "c3-cli-warmup",
          goal: "defense",
          seed: 32,
          maxTicks: 30,
          rooms: [
            makeOpenBlueprint("W2N2", [
              { structureType: "controller", x: 25, y: 12, ownerId: "blue", level: 4 },
              { structureType: "spawn", x: 25, y: 20, ownerId: "blue", name: "S1" },
            ]),
          ],
          seats: [{ id: "blue", username: "Blue", kind: "scripted", behavior: "tower_only", roomName: "W2N2" }],
          events: [
            {
              tick: 15,
              kind: "spawn_wave",
              ownerId: "red",
              roomName: "W2N2",
              x: 5,
              y: 25,
              creeps: [{ name: "r1", body: ["move"] }],
            },
          ],
        }),
        "utf8",
      );

      const proc = spawnSync(
        process.execPath,
        ["--no-warnings", "sim/cli.ts", "run", scenFile, "--warmup-ticks", "20", "--ticks", "30", "--json"],
        { encoding: "utf8" },
      );
      assert.equal(proc.status, 0, proc.stderr || proc.stdout);
      const out = JSON.parse(proc.stdout);
      assert.equal(out.topRuns[0].ticksRun, 50);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Review 8 Control 4 — Base stamp creeps and --with-creeps", () => {
  it("spawns staffed creeps declared in BaseStampFile with BodySpec, store, TTL, boosts, and memory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-c4-stamp-"));
    try {
      const terrainFile = join(dir, "test-open-terrain.json");
      writeFileSync(
        terrainFile,
        JSON.stringify({
          id: "test-open",
          roomName: "W2N2",
          terrainEncoded: encodeTerrain(new Uint8Array(2500)),
          sources: [{ x: 10, y: 10, energyCapacity: 3000 }],
          minerals: [],
          controller: { x: 25, y: 12 },
        }),
        "utf8",
      );

      const baseFile = join(dir, "staffed-base.json");
      writeFileSync(
        baseFile,
        JSON.stringify({
          room: "gen-open-01",
          rcl: 6,
          safeModes: 1,
          structures: [
            { type: "controller", x: 25, y: 12, safeModeAvailable: 1 },
            { type: "spawn", x: 25, y: 20, name: "BaseSpawn" },
          ],
          creeps: [
            {
              name: "miner_1",
              x: 11,
              y: 10,
              body: { work: 2, carry: 1, move: 2 },
              store: { energy: 50 },
              ticksToLive: 900,
              boosts: { work: "XUHO2" },
              memory: { role: "miner", slot: 3 },
            },
          ],
        }),
        "utf8",
      );

      const botFile = join(dir, "inspect.js");
      writeFileSync(
        botFile,
        `module.exports.loop = function () {
          if (Memory.seen) return;
          const c = Game.creeps["miner_1"];
          if (c) {
            Memory.seen = {
              pos: c.pos.x + "," + c.pos.y,
              bodyLen: c.body.length,
              workBoosts: c.body.filter((p) => p.type === "work").map((p) => p.boost),
              energy: c.store.getUsedCapacity(RESOURCE_ENERGY),
              ttl: c.ticksToLive,
              mem: Memory.creeps["miner_1"],
            };
          }
        };`,
        "utf8",
      );

      const spec = await resolveScenarioSpec({
        name: "c4-staffed-base",
        goal: "economy",
        maxTicks: 5,
        base: baseFile,
        seats: [{ id: "blue", username: "Blue", kind: "cjs", botPath: botFile, roomName: "W2N2" }],
        saveState: { path: join(dir, "state.json") },
      });

      const res = await runMatch(spec);
      assert.equal(res.botErrors.length, 0);
      const snap = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
      const mem = JSON.parse(snap.factions.blue.rawMemory);
      assert.equal(mem.seen.pos, "11,10");
      assert.equal(mem.seen.bodyLen, 5);
      assert.deepEqual(mem.seen.workBoosts, ["XUHO2", "XUHO2"]);
      assert.equal(mem.seen.energy, 50);
      assert.ok(mem.seen.ttl >= 895 && mem.seen.ttl <= 900);
      assert.deepEqual(mem.seen.mem, { role: "miner", slot: 3 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("importRoomFromScreeps and importMapFromScreeps with withCreeps extract live creeps and sanitize real room names", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-c4-import-"));
    const prevToken = process.env.SCREEPS_TOKEN;
    process.env.SCREEPS_TOKEN = "mock-c4-token";
    try {
      const realRoom = "W14N12";
      const selfUser = "u_self_c4";
      const mockFetch: typeof fetch = async (url) => {
        const u = String(url);
        if (u.includes("/api/auth/me")) {
          return { ok: true, status: 200, text: async () => "", json: async () => ({ _id: selfUser, username: "Self" }) } as any;
        }
        if (u.includes("/api/game/room-terrain")) {
          return { ok: true, status: 200, text: async () => "", json: async () => ({ terrain: [{ terrain: encodeTerrain(new Uint8Array(2500)) }] }) } as any;
        }
        if (u.includes("/api/game/room-objects")) {
          return {
            ok: true,
            status: 200,
            text: async () => "",
            json: async () => ({
              objects: [
                { type: "source", x: 10, y: 10, energyCapacity: 3000 },
                { type: "controller", x: 25, y: 15, level: 5, user: selfUser, safeModeAvailable: 2 },
                { type: "spawn", x: 25, y: 20, user: selfUser, name: "HomeSpawn", store: { energy: 300 } },
                {
                  type: "creep",
                  name: `harv_${realRoom}_1`,
                  user: selfUser,
                  x: 11,
                  y: 10,
                  body: [
                    { type: "work", hits: 100 },
                    { type: "carry", hits: 100 },
                    { type: "move", hits: 100 },
                  ],
                  store: { energy: 40 },
                  ticksToLive: 1100,
                  memory: { role: "harvester" },
                },
              ],
            }),
          } as any;
        }
        return { ok: false, status: 404, text: async () => "", json: async () => ({}) } as any;
      };

      const roomRes = await importRoomFromScreeps({
        roomName: realRoom,
        neutralId: "imp-c4-room",
        cacheDir: join(dir, "room-cache"),
        outDir: join(dir, "room-out"),
        withCreeps: true,
        fetchImpl: mockFetch,
      });
      assert.ok(roomRes.baseStamp.creeps && roomRes.baseStamp.creeps.length === 1);
      assert.ok(!roomRes.baseStamp.creeps[0].name.includes(realRoom), "real room name must be sanitized from creep name");
      assert.deepEqual(roomRes.baseStamp.creeps[0].body, ["work", "carry", "move"]);
      assert.equal(roomRes.baseStamp.creeps[0].ticksToLive, 1100);
      assert.deepEqual(roomRes.baseStamp.creeps[0].store, { energy: 40 });
      assert.deepEqual(roomRes.baseStamp.creeps[0].memory, { role: "harvester" });

      const mapRes = await importMapFromScreeps({
        center: realRoom,
        size: 1,
        neutralId: "imp-c4-map",
        outDir: join(dir, "map-out"),
        apiCacheDir: join(dir, "api-cache"),
        rateMs: 0,
        withCreeps: true,
        fetchImpl: mockFetch,
      });
      const neutralCenter = mapRes.manifest.center;
      const basePath = join(mapRes.outDir, mapRes.manifest.rooms[neutralCenter].baseFile!);
      const parsedBase = JSON.parse(readFileSync(basePath, "utf8"));
      assert.equal(parsedBase.creeps.length, 1);
      assert.ok(!parsedBase.creeps[0].name.includes(realRoom), "map import must sanitize real room name from creep name");
    } finally {
      if (prevToken === undefined) delete process.env.SCREEPS_TOKEN;
      else process.env.SCREEPS_TOKEN = prevToken;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Review 8 Control 5 — --with-memory and initialMemoryFile", () => {
  it("decodes gz:<base64> and plain object payloads", () => {
    const sample = { mode: "siege", nested: { count: 4 } };
    const gz = "gz:" + gzipSync(Buffer.from(JSON.stringify(sample), "utf8")).toString("base64");
    assert.deepEqual(decodeScreepsMemoryPayload(gz), sample);
    assert.deepEqual(decodeScreepsMemoryPayload(sample), sample);
    assert.deepEqual(decodeScreepsMemoryPayload(JSON.stringify(sample)), sample);
  });

  it("fetches /api/user/memory into cache, works offline, refuses tracked paths, and feeds initialMemory automatically and via initialMemoryFile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-c5-"));
    const prevToken = process.env.SCREEPS_TOKEN;
    process.env.SCREEPS_TOKEN = "mock-c5-token";
    try {
      const realRoom = "W16N16";
      const selfUser = "u_self_c5";
      const memPayload = { squadTag: "delta", counter: 7 };
      const gzData = "gz:" + gzipSync(Buffer.from(JSON.stringify(memPayload), "utf8")).toString("base64");
      let memFetches = 0;

      const mockFetch: typeof fetch = async (url) => {
        const u = String(url);
        if (u.includes("/api/auth/me")) {
          return { ok: true, status: 200, text: async () => "", json: async () => ({ _id: selfUser, username: "Self" }) } as any;
        }
        if (u.includes("/api/user/memory")) {
          memFetches++;
          return { ok: true, status: 200, text: async () => "", json: async () => ({ ok: 1, data: gzData }) } as any;
        }
        if (u.includes("/api/game/room-terrain")) {
          return { ok: true, status: 200, text: async () => "", json: async () => ({ terrain: [{ terrain: encodeTerrain(new Uint8Array(2500)) }] }) } as any;
        }
        if (u.includes("/api/game/room-objects")) {
          return {
            ok: true,
            status: 200,
            text: async () => "",
            json: async () => ({
              objects: [
                { type: "source", x: 10, y: 10, energyCapacity: 3000 },
                { type: "controller", x: 25, y: 15, level: 4, user: selfUser, safeModeAvailable: 1 },
                { type: "spawn", x: 25, y: 20, user: selfUser, name: "Spawn1", store: { energy: 300 } },
              ],
            }),
          } as any;
        }
        return { ok: false, status: 404, text: async () => "", json: async () => ({}) } as any;
      };

      // Refuse writing memory to a tracked repository path.
      await assert.rejects(
        () =>
          importRoomFromScreeps({
            roomName: realRoom,
            withMemory: true,
            outMemoryPath: resolve("sim/scenarios/bad-mem-leak.json"),
            cacheDir: join(dir, "rc"),
            fetchImpl: mockFetch,
          }),
        /tracked repository path/,
      );

      // Room import with memory + offline replay from cache.
      const outMem = join(dir, "room-mem.json");
      const r1 = await importRoomFromScreeps({
        roomName: realRoom,
        neutralId: "imp-c5-room",
        cacheDir: join(dir, "rc"),
        outDir: join(dir, "ro"),
        outMemoryPath: outMem,
        withMemory: true,
        fetchImpl: mockFetch,
      });
      assert.equal(memFetches, 1);
      assert.deepEqual(r1.memory, memPayload);
      assert.ok(existsSync(outMem));
      assert.deepEqual(JSON.parse(readFileSync(outMem, "utf8")), memPayload);

      const rOffline = await importRoomFromScreeps({
        roomName: realRoom,
        neutralId: "imp-c5-room",
        cacheDir: join(dir, "rc"),
        withMemory: true,
        offline: true,
      });
      assert.deepEqual(rOffline.memory, memPayload);

      // Map import with memory writes memory.json and sets manifest.memoryFile.
      const mapsDir = join(dir, "maps");
      const mRes = await importMapFromScreeps({
        center: realRoom,
        size: 1,
        neutralId: "m-c5",
        outDir: join(mapsDir, "m-c5"),
        apiCacheDir: join(dir, "api-cache"),
        rateMs: 0,
        withMemory: true,
        fetchImpl: mockFetch,
      });
      assert.equal(mRes.manifest.memoryFile, "memory.json");
      assert.ok(mRes.memoryPath && existsSync(mRes.memoryPath));
      const mOffline = await importMapFromScreeps({
        center: realRoom,
        size: 1,
        neutralId: "m-c5",
        outDir: join(mapsDir, "m-c5"),
        apiCacheDir: join(dir, "api-cache"),
        rateMs: 0,
        withMemory: true,
        offline: true,
      });
      assert.ok(mOffline.memoryPath && existsSync(mOffline.memoryPath));

      // Verify kind:"map" auto-loads imported memory into blue seat when unset.
      const checkBot = join(dir, "check-mem.js");
      writeFileSync(
        checkBot,
        `module.exports.loop = function () {
          Memory.observed = { squadTag: Memory.squadTag, counter: Memory.counter, override: Memory.override };
        };`,
        "utf8",
      );
      const autoSpec = await resolveScenarioSpec({
        name: "c5-auto-mem",
        goal: "economy",
        maxTicks: 2,
        roomSpecs: [{ kind: "map", mapId: "m-c5", mapsDir, size: 1 }],
        seats: [{ id: "blue", username: "Blue", kind: "cjs", botPath: checkBot, roomName: mRes.manifest.center }],
        saveState: { path: join(dir, "auto-state.json") },
      });
      await runMatch(autoSpec);
      const autoMem = JSON.parse(JSON.parse(readFileSync(join(dir, "auto-state.json"), "utf8")).factions.blue.rawMemory);
      assert.equal(autoMem.observed.squadTag, "delta");
      assert.equal(autoMem.observed.counter, 7);

      // Verify explicit initialMemoryFile merges beneath inline initialMemory.
      const explicitSpec = await resolveScenarioSpec({
        name: "c5-explicit-mem",
        goal: "economy",
        maxTicks: 2,
        rooms: [
          makeOpenBlueprint("W2N2", [
            { structureType: "controller", x: 25, y: 12, ownerId: "blue", level: 4 },
            { structureType: "spawn", x: 25, y: 20, ownerId: "blue", name: "S1" },
          ]),
        ],
        seats: [
          {
            id: "blue",
            username: "Blue",
            kind: "cjs",
            botPath: checkBot,
            roomName: "W2N2",
            initialMemoryFile: outMem,
            initialMemory: { counter: 99, override: true },
          },
        ],
        saveState: { path: join(dir, "explicit-state.json") },
      });
      await runMatch(explicitSpec);
      const expMem = JSON.parse(JSON.parse(readFileSync(join(dir, "explicit-state.json"), "utf8")).factions.blue.rawMemory);
      assert.equal(expMem.observed.squadTag, "delta");
      assert.equal(expMem.observed.counter, 99);
      assert.equal(expMem.observed.override, true);
    } finally {
      if (prevToken === undefined) delete process.env.SCREEPS_TOKEN;
      else process.env.SCREEPS_TOKEN = prevToken;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Review 8 Control 6 — Multiple owned rooms for one seat & Example 8", () => {
  it("supports one bot owning two stamped rooms with disambiguated spawn names", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-c6-"));
    try {
      const botFile = join(dir, "multi.js");
      writeFileSync(
        botFile,
        `module.exports.loop = function () {
          Memory.ownedRooms = Object.keys(Game.rooms).filter((rn) => Game.rooms[rn].controller && Game.rooms[rn].controller.my).sort();
          Memory.spawnNames = Object.keys(Game.spawns).sort();
          Memory.spawnRooms = Object.values(Game.spawns).map((s) => s.room.name).sort();
        };`,
        "utf8",
      );

      const spec = await resolveScenarioSpec({
        name: "c6-two-rooms",
        goal: "economy",
        maxTicks: 3,
        seats: [
          {
            id: "blue",
            username: "MultiBlue",
            kind: "cjs",
            botPath: botFile,
            rooms: [
              {
                roomName: "W2N2",
                rcl: 6,
                basePath: "sim/maps/examples/rcl6-sample-base.json",
                rampartsPath: "sim/maps/examples/rcl6-sample-ramparts.json",
                stock: "rcl6-boosted",
              },
              {
                roomName: "W3N2",
                rcl: 6,
                basePath: "sim/maps/examples/rcl6-sample-base.json",
                stock: "rcl6-boosted",
              },
            ],
          },
        ],
        saveState: { path: join(dir, "state.json") },
      });

      const res = await runMatch(spec);
      assert.equal(res.botErrors.length, 0);
      assert.equal(res.roomsLoaded, 12);
      assert.ok(res.roomsLoadedNames.includes("W2N2") && res.roomsLoadedNames.includes("W3N2"));
      assert.deepEqual(res.seatStats.blue.ownedRooms, ["W2N2", "W3N2"]);
      assert.equal(res.seatStats.blue.spawnsInitial, 2);

      const mem = JSON.parse(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).factions.blue.rawMemory);
      assert.deepEqual(mem.ownedRooms, ["W2N2", "W3N2"]);
      assert.equal(mem.spawnNames.length, 2);
      assert.deepEqual(mem.spawnRooms, ["W2N2", "W3N2"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads and runs Example 8 from docs/scenarios.md", async () => {
    const blocks = extractJsonBlocks(resolve("docs/scenarios.md"));
    const ex8 = blocks.find((b) => b.heading.startsWith("8."));
    assert.ok(ex8, "Expected Example 8 in docs/scenarios.md");
    const spec = await resolveScenarioSpec(ex8.json);
    const res = await runMatch(spec);
    assert.equal(res.botErrors.length, 0, JSON.stringify(res.botErrors));
    assert.deepEqual(res.seatStats.blue.ownedRooms, ["W2N2", "W3N2"]);
    assert.equal(res.roomsLoaded, 12);
    assert.ok(res.roomsLoadedNames.includes("W2N2") && res.roomsLoadedNames.includes("W3N2"));
  });
});

describe("Review 8 Control 7 — matrix file axes, bare --resume, scenario_json, matrix merge", () => {
  it("swaps base/overlay/bot/state files, persists scenario_json, supports bare --resume, and merges DBs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-c7-"));
    try {
      const botA = join(dir, "botA.js");
      const botB = join(dir, "botB.js");
      writeFileSync(botA, "module.exports.loop = function () { Memory.who = 'A'; };", "utf8");
      writeFileSync(botB, "module.exports.loop = function () { Memory.who = 'B'; };", "utf8");

      const stateFile = join(dir, "saved-t10.json");
      const seedSpec = await resolveScenarioSpec({
        name: "c7-state-seed",
        goal: "economy",
        maxTicks: 10,
        base: "sim/maps/examples/rcl6-sample-base.json",
        stock: "rcl6-boosted",
        seats: [{ id: "blue", username: "Blue", kind: "scripted", behavior: "tower_only", roomName: "W2N2" }],
        saveState: { path: stateFile },
      });
      await runMatch(seedSpec);
      assert.ok(existsSync(stateFile));

      const dbPath = join(dir, "matrix1.sqlite");
      const cfg = {
        name: "c7-file-swap",
        baseScenario: {
          name: "c7-base",
          goal: "economy",
          maxTicks: 5,
          stock: "rcl6-boosted",
          seats: [{ id: "blue", username: "Blue", kind: "cjs", botPath: botA, roomName: "W2N2" }],
        },
        axes: [
          {
            name: "base",
            kind: "base",
            values: [{ label: "sample", file: resolve("sim/maps/examples/rcl6-sample-base.json") }],
          },
          {
            name: "overlay",
            kind: "overlay",
            values: [
              { label: "none", file: null },
              { label: "ramparts", file: resolve("sim/maps/examples/rcl6-sample-ramparts.json") },
            ],
          },
          {
            name: "bot",
            kind: "bot",
            seat: "blue",
            values: [
              { label: "a", file: botA },
              { label: "b", file: botB },
            ],
          },
        ],
        measures: ["ticksRun", "finalStorageEnergy", "finalTowerEnergy"],
      };
      const cfgPath = join(dir, "matrix.json");
      writeFileSync(cfgPath, JSON.stringify(cfg), "utf8");

      const first = await runMatrix(cfgPath, { dbPath, workers: 1, quiet: true });
      assert.equal(first.totalPlanned, 4);
      assert.equal(first.executed, 4);
      assert.equal(first.skippedResumed, 0);

      const db1 = new SimDatabase(dbPath);
      try {
        const rows = db1.runRawReadOnlyQuery("SELECT match_key, scenario_json FROM runs ORDER BY id ASC");
        assert.equal(rows.length, 4);
        for (const r of rows) {
          assert.ok(typeof r.scenario_json === "string" && r.scenario_json.length > 10);
          const parsed = JSON.parse(r.scenario_json);
          assert.ok(parsed.base.includes("rcl6-sample-base.json"));
          if (String(r.match_key).includes("overlay=ramparts")) {
            assert.ok(String(parsed.ramparts).includes("rcl6-sample-ramparts.json"));
          } else {
            assert.equal(parsed.ramparts, undefined);
          }
          if (String(r.match_key).includes("bot=b")) {
            assert.ok(String(parsed.factions[0].botPath).endsWith("botB.js"));
          } else {
            assert.ok(String(parsed.factions[0].botPath).endsWith("botA.js"));
          }
        }
      } finally {
        db1.close();
      }

      // Bare --resume via API.
      const resumedApi = await runMatrix(cfgPath, { dbPath, workers: 1, resume: true, quiet: true });
      assert.equal(resumedApi.skippedResumed, 4);
      assert.equal(resumedApi.executed, 0);

      // Bare --resume via CLI in both argument orders.
      const cliResume1 = spawnSync(
        process.execPath,
        ["--no-warnings", "sim/cli.ts", "matrix", cfgPath, "--db", dbPath, "--resume", "--workers", "1", "--json"],
        { encoding: "utf8" },
      );
      assert.equal(cliResume1.status, 0, cliResume1.stderr || cliResume1.stdout);
      const r1Json = JSON.parse(cliResume1.stdout);
      assert.equal(r1Json.skippedResumed, 4);
      assert.equal(r1Json.executed, 0);

      const cliResume2 = spawnSync(
        process.execPath,
        ["--no-warnings", "sim/cli.ts", "matrix", "--resume", cfgPath, "--db", dbPath, "--workers", "1", "--json"],
        { encoding: "utf8" },
      );
      assert.equal(cliResume2.status, 0, cliResume2.stderr || cliResume2.stdout);
      const r2Json = JSON.parse(cliResume2.stdout);
      assert.equal(r2Json.skippedResumed, 4);
      assert.equal(r2Json.executed, 0);

      // state/fromState axis + merge with overlap.
      const db2Path = join(dir, "matrix2.sqlite");
      const cfg2Path = join(dir, "matrix2.json");
      writeFileSync(
        cfg2Path,
        JSON.stringify({
          name: "c7-state-swap",
          baseScenario: {
            name: "c7-state-base",
            goal: "economy",
            maxTicks: 5,
            seats: [{ id: "blue", username: "Blue", kind: "cjs", botPath: botA, roomName: "W2N2" }],
          },
          axes: [
            {
              name: "state",
              kind: "state",
              values: [{ label: "t10", file: stateFile }],
            },
            {
              name: "bot",
              kind: "bot",
              seat: "blue",
              values: [
                { label: "a", file: botA },
                { label: "b", file: botB },
              ],
            },
          ],
          measures: ["ticksRun", "finalStorageEnergy"],
        }),
        "utf8",
      );
      const second = await runMatrix(cfg2Path, { dbPath: db2Path, workers: 1, quiet: true });
      assert.equal(second.executed, 2);

      // Merge db1 + db1 (overlapping) + db2 via API and verify deduplication & preserved scenario_json.
      const mergedPath = join(dir, "merged.sqlite");
      const merged = runMatrixMerge([dbPath, dbPath, db2Path], { outPath: mergedPath });
      assert.equal(merged.rows.length, 6);
      assert.equal(merged.duplicatesSkipped, 4);

      const cliMergedPath = join(dir, "merged-cli.sqlite");
      const cliMerge = spawnSync(
        process.execPath,
        ["--no-warnings", "sim/cli.ts", "matrix", "merge", dbPath, db2Path, "--out", cliMergedPath, "--json"],
        { encoding: "utf8" },
      );
      assert.equal(cliMerge.status, 0, cliMerge.stderr || cliMerge.stdout);
      const cmJson = JSON.parse(cliMerge.stdout);
      assert.equal(cmJson.runsCopied, 6);

      const mDb = new SimDatabase(cliMergedPath);
      try {
        const mRows = mDb.runRawReadOnlyQuery("SELECT match_key, scenario_json FROM runs");
        assert.equal(mRows.length, 6);
        for (const r of mRows) {
          assert.ok(r.scenario_json && JSON.parse(r.scenario_json));
        }
        const stateRows = mRows.filter((r) => String(r.match_key).includes("state=t10"));
        assert.equal(stateRows.length, 2);
        for (const sr of stateRows) {
          assert.equal(JSON.parse(sr.scenario_json).fromState, stateFile);
        }
      } finally {
        mDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Review 8 Control 8 — Sampling as measures and firstLostTickByType", () => {
  it("tracks barrier loss even with a road underneath, monotonic tile/energy samples, energy scalars, and measures CLI", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-c8-"));
    try {
      const attackerBot = join(dir, "breaker.js");
      writeFileSync(
        attackerBot,
        `module.exports.loop = function () {
          const r = Game.rooms["W2N2"];
          if (!r) return;
          const walls = r.lookForAt(LOOK_STRUCTURES, 15, 25).filter((s) => s.structureType === STRUCTURE_RAMPART);
          for (const c of Object.values(Game.creeps)) {
            if (c.my && walls.length > 0) c.attack(walls[0]);
          }
        };`,
        "utf8",
      );

      const spec = await resolveScenarioSpec({
        name: "c8-sampling",
        goal: "defense",
        executionMode: "vm",
        seed: 88,
        maxTicks: 15,
        rooms: [
          makeOpenBlueprint("W2N2", [
            { structureType: "controller", x: 25, y: 12, ownerId: "blue", level: 6 },
            { structureType: "spawn", x: 25, y: 20, ownerId: "blue", name: "S1", store: { energy: 300 } },
            { structureType: "storage", x: 25, y: 22, ownerId: "blue", store: { energy: 5000 } },
            { structureType: "tower", x: 25, y: 25, ownerId: "blue", store: { energy: 1000 } },
            { structureType: "road", x: 15, y: 25, hits: 5000 },
            { structureType: "rampart", x: 15, y: 25, ownerId: "blue", hits: 400 },
          ]),
        ],
        seats: [
          { id: "blue", username: "Blue", kind: "scripted", behavior: "tower_only", roomName: "W2N2" },
          { id: "red", username: "Red", kind: "cjs", botPath: attackerBot },
        ],
        creeps: [
          {
            name: "breaker_1",
            ownerId: "red",
            roomName: "W2N2",
            x: 16,
            y: 25,
            body: { tough: 10, attack: 5, move: 1 },
          },
        ],
        sample: {
          every: 2,
          tiles: [{ room: "W2N2", x: 15, y: 25, label: "north_gate" }],
        },
        measures: [
          "firstLostTickByType.rampart",
          "seatStats.blue.firstLostTickByType.rampart",
          "samples.firstTileLostTick.north_gate",
          "samples.tileHits.north_gate",
          "samples.energyOverTime.W2N2",
          "finalStorageEnergy",
          "finalSpawnEnergy",
          "finalTowerEnergy",
          "minStorageEnergy",
          "minSpawnEnergy",
          "minTowerEnergy",
        ],
      });

      const res = await runMatch(spec);
      assert.equal(res.botErrors.length, 0);
      assert.ok(res.firstLostTickByType && typeof res.firstLostTickByType.rampart === "number");
      assert.ok(res.firstLostTickByType.rampart > 0);
      assert.equal(res.seatStats.blue.firstLostTickByType.rampart, res.firstLostTickByType.rampart);

      assert.ok(res.samples);
      assert.equal(res.samples.every, 2);
      assert.equal(
        res.samples.firstTileLostTick.north_gate,
        res.firstLostTickByType.rampart,
        "road beneath destroyed rampart must not mask firstTileLostTick",
      );

      const tileSeries = res.samples.tileHits.north_gate;
      assert.ok(tileSeries.length >= 2);
      assert.ok(tileSeries[0].hits > 0);
      assert.equal(tileSeries[tileSeries.length - 1].hits, 0);
      for (let i = 1; i < tileSeries.length; i++) {
        assert.ok(tileSeries[i].tick > tileSeries[i - 1].tick, "tileHits ticks must be strictly increasing");
      }

      const energySeries = res.samples.energyOverTime.W2N2;
      assert.ok(energySeries.length >= 2);
      for (let i = 0; i < energySeries.length; i++) {
        for (const k of ["storage", "terminal", "spawns", "extensions", "towers"] as const) {
          assert.equal(typeof energySeries[i][k], "number");
        }
        if (i > 0) {
          assert.ok(energySeries[i].tick > energySeries[i - 1].tick, "energyOverTime ticks must be strictly increasing");
        }
      }

      assert.equal(res.finalStorageEnergy, 5000);
      assert.equal(res.minStorageEnergy, 5000);
      assert.equal(res.finalSpawnEnergy, 300);
      assert.equal(res.minSpawnEnergy, 300);
      assert.ok(typeof res.finalTowerEnergy === "number" && res.finalTowerEnergy < 1000);
      assert.equal(res.minTowerEnergy, res.finalTowerEnergy);

      const mv = extractMeasures(res, spec.measures!);
      assert.equal(mv["firstLostTickByType.rampart"], res.firstLostTickByType.rampart);
      assert.equal(mv["samples.firstTileLostTick.north_gate"], res.firstLostTickByType.rampart);
      assert.ok(Array.isArray(mv["samples.tileHits.north_gate"]));
      assert.ok(Array.isArray(mv["samples.energyOverTime.W2N2"]));
      assert.equal(mv.finalTowerEnergy, res.finalTowerEnergy);
      assert.equal(mv.minTowerEnergy, res.minTowerEnergy);

      const mProc = spawnSync(process.execPath, ["--no-warnings", "sim/cli.ts", "measures"], { encoding: "utf8" });
      assert.equal(mProc.status, 0);
      for (const expected of [
        "firstLostTickByType",
        "finalStorageEnergy",
        "finalSpawnEnergy",
        "finalTowerEnergy",
        "minStorageEnergy",
        "minSpawnEnergy",
        "minTowerEnergy",
        "samples.firstTileLostTick",
        "samples.tileHits",
        "samples.energyOverTime",
        "seatStats.<seat>.ownedRooms",
        "seatStats.<seat>.firstLostTickByType",
      ]) {
        assert.ok(mProc.stdout.includes(expected), `measures CLI output missing '${expected}'`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
