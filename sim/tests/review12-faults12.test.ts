import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importMapFromScreeps } from "../maps/mapImporter.ts";
import { importRoomFromScreeps } from "../maps/roomImporter.ts";
import { runMatch } from "../runner/matchRunner.ts";
import { resolveScenarioSpec } from "../scenarios/loader.ts";

const PLAIN_TERRAIN = "0".repeat(2500);

const IDS = {
  controller: "5bbca1000000000000000001",
  source: "5bbca1000000000000000002",
  mineral: "5bbca1000000000000000003",
  spawn: "5bbca1000000000000000004",
  storage: "5bbca1000000000000000005",
  site: "5bbca1000000000000000006",
  creep: "5bbca1000000000000000007",
  resource: "5bbca1000000000000000008",
  tombstone: "5bbca1000000000000000009",
  ruin: "5bbca100000000000000000a",
  flag: "5bbca100000000000000000b",
  remoteSource: "5bbca100000000000000000c",
  remoteCtrl: "5bbca100000000000000000d",
  remoteCreep: "5bbca100000000000000000e",
  missing: "5bbca10000000000000000ff",
};

function makeFault12MockFetch(state: {
  gameTime: number;
  apiCalls: string[];
  memory: Record<string, any>;
  rooms: Record<string, { objects: any[]; flags?: any; users?: Record<string, any> }>;
}): typeof fetch {
  return (async (url: unknown) => {
    const s = String(url);
    state.apiCalls.push(s);
    if (s.includes("/api/auth/me")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ _id: "u_self", username: "LivePlayer" }),
      };
    }
    if (s.includes("/api/game/time")) {
      return { ok: true, status: 200, json: async () => ({ ok: 1, time: state.gameTime }) };
    }
    if (s.includes("/api/user/memory")) {
      return { ok: true, status: 200, json: async () => ({ data: JSON.stringify(state.memory) }) };
    }
    if (s.includes("/api/game/room-terrain")) {
      return { ok: true, status: 200, json: async () => ({ terrain: [{ terrain: PLAIN_TERRAIN }] }) };
    }
    if (s.includes("/api/game/room-objects")) {
      const m = /room=([^&]+)/.exec(s);
      const rn = m ? decodeURIComponent(m[1]) : "";
      const roomData = state.rooms[rn] ?? { objects: [] };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          objects: roomData.objects,
          ...(roomData.flags !== undefined ? { flags: roomData.flags } : {}),
          ...(roomData.users ? { users: roomData.users } : {}),
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  }) as unknown as typeof fetch;
}

function makeRichRooms(baseTick: number): Record<string, { objects: any[]; flags?: any; users?: Record<string, any> }> {
  return {
    W3N3: {
      objects: [
        { _id: IDS.controller, type: "controller", x: 10, y: 10, user: "u_self", level: 4, progress: 12345 },
        {
          _id: IDS.source,
          type: "source",
          x: 12,
          y: 10,
          energy: 1800,
          energyCapacity: 3000,
          nextRegenerationTime: baseTick + 180,
        },
        {
          _id: IDS.mineral,
          type: "mineral",
          x: 15,
          y: 10,
          mineralType: "U",
          mineralAmount: 30000,
          density: 3,
          nextRegenerationTime: baseTick + 5000,
        },
        {
          _id: IDS.spawn,
          type: "spawn",
          name: "HomeSpawn",
          x: 20,
          y: 20,
          user: "u_self",
          hits: 5000,
          hitsMax: 5000,
          store: { energy: 300 },
        },
        {
          _id: IDS.storage,
          type: "storage",
          x: 22,
          y: 20,
          user: "u_self",
          hits: 10000,
          hitsMax: 10000,
          store: { energy: 50000 },
        },
        {
          _id: IDS.site,
          type: "constructionSite",
          x: 24,
          y: 20,
          user: "u_self",
          structureType: "extension",
          progress: 500,
          progressTotal: 3000,
        },
        {
          _id: IDS.creep,
          type: "creep",
          name: "MinerAlpha",
          x: 13,
          y: 10,
          user: "u_self",
          body: [{ type: "work", hits: 100 }, { type: "move", hits: 100 }],
          hits: 200,
          hitsMax: 200,
          ageTime: baseTick + 850,
          store: { energy: 0 },
        },
        {
          _id: IDS.resource,
          type: "energy",
          x: 14,
          y: 10,
          resourceType: "energy",
          energy: 250,
        },
        {
          _id: IDS.tombstone,
          type: "tombstone",
          x: 16,
          y: 10,
          user: "u_self",
          creepName: "FallenHauler",
          creepId: "5bbca1000000000000000099",
          deathTime: baseTick - 30,
          decayTime: baseTick + 120,
          store: { energy: 75 },
        },
        {
          _id: IDS.ruin,
          type: "ruin",
          x: 17,
          y: 10,
          user: "u_self",
          structure: { id: "5bbca1000000000000000088", type: "container" },
          destroyTime: baseTick - 100,
          decayTime: baseTick + 400,
          store: { energy: 120 },
        },
        {
          _id: IDS.flag,
          type: "flag",
          name: "RaidPoint",
          x: 30,
          y: 30,
          user: "u_self",
          color: 1,
          secondaryColor: 2,
        },
      ],
      users: {
        u_self: { _id: "u_self", username: "LivePlayer" },
      },
    },
    W3N4: {
      objects: [
        {
          _id: IDS.remoteCtrl,
          type: "controller",
          x: 20,
          y: 20,
          reservation: { user: "u_self", endTime: baseTick + 3200 },
        },
        {
          _id: IDS.remoteSource,
          type: "source",
          x: 22,
          y: 20,
          energy: 2100,
          energyCapacity: 3000,
          nextRegenerationTime: baseTick + 111,
        },
        {
          _id: IDS.remoteCreep,
          type: "creep",
          name: "RemoteScout",
          x: 21,
          y: 20,
          user: "u_self",
          body: [{ type: "move", hits: 100 }],
          hits: 100,
          hitsMax: 100,
          ageTime: baseTick + 600,
        },
      ],
    },
  };
}

describe("Review 12 Fault 1 — preserve live object IDs, real names, transient objects, and memoryIdCheck", () => {
  it("preserves live IDs and real names across import-room and import-map and exposes them to the bot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r12-f1-"));
    const prevToken = process.env.SCREEPS_TOKEN;
    process.env.SCREEPS_TOKEN = "mock-token-r12-f1";
    try {
      const baseTick = 75_000_000;
      const rooms = makeRichRooms(baseTick);
      const memory = {
        rooms: {
          W3N3: {
            controllerId: IDS.controller,
            sourceId: IDS.source,
            mineralId: IDS.mineral,
            spawnId: IDS.spawn,
            storageId: IDS.storage,
            siteId: IDS.site,
            resourceId: IDS.resource,
            tombstoneId: IDS.tombstone,
            ruinId: IDS.ruin,
            flagId: IDS.flag,
            missingId: IDS.missing,
          },
          W3N4: {
            remoteSourceId: IDS.remoteSource,
          },
        },
        spawns: { HomeSpawn: { role: "main" } },
        flags: { RaidPoint: { squad: "alpha" } },
        creeps: {
          MinerAlpha: { targetId: IDS.source, role: "miner" },
          RemoteScout: { targetId: IDS.remoteSource, creepId: IDS.remoteCreep, role: "scout" },
        },
      };

      // 1. Check import-room preserves live IDs and real names when neutralId is unset.
      const roomRes = await importRoomFromScreeps({
        roomName: "W3N3",
        shard: "shard3",
        cacheDir: join(dir, "room-cache"),
        outDir: join(dir, "room-out"),
        withCreeps: true,
        fetchImpl: makeFault12MockFetch({ gameTime: baseTick, apiCalls: [], memory, rooms }),
      });
      assert.equal(roomRes.blueprint.sources[0].id, IDS.source);
      assert.equal(roomRes.blueprint.minerals[0].id, IDS.mineral);
      assert.equal(roomRes.blueprint.structures.find((s) => s.structureType === "controller")?.id, IDS.controller);
      assert.equal(roomRes.blueprint.structures.find((s) => s.structureType === "spawn")?.id, IDS.spawn);
      assert.equal(roomRes.blueprint.structures.find((s) => s.structureType === "spawn")?.name, "HomeSpawn");
      assert.equal(roomRes.blueprint.structures.find((s) => s.structureType === "storage")?.id, IDS.storage);
      assert.equal(roomRes.blueprint.constructionSites?.[0].id, IDS.site);
      assert.equal(roomRes.blueprint.resources?.[0].id, IDS.resource);
      assert.equal(roomRes.blueprint.tombstones?.[0].id, IDS.tombstone);
      assert.equal(roomRes.blueprint.ruins?.[0].id, IDS.ruin);
      assert.equal(roomRes.blueprint.flags?.[0].id, IDS.flag);
      assert.equal(roomRes.blueprint.flags?.[0].name, "RaidPoint");
      assert.equal(roomRes.baseStamp.creeps?.[0].id, IDS.creep);
      assert.equal(roomRes.baseStamp.creeps?.[0].name, "MinerAlpha");

      // 2. Check import-map preserves live IDs, real names, Memory.spawns/flags/creeps, and memoryIdCheck.
      const mapRes = await importMapFromScreeps({
        center: "W3N3",
        size: 3,
        shard: "shard3",
        neutralId: "r12-f1-map",
        outDir: join(dir, "r12-f1-map"),
        apiCacheDir: join(dir, "api-cache"),
        rateMs: 0,
        withMemory: true,
        withCreeps: true,
        fetchImpl: makeFault12MockFetch({ gameTime: baseTick, apiCalls: [], memory, rooms }),
      });

      assert.ok(mapRes.memoryIdCheck, "memoryIdCheck must be present when withMemory is true");
      assert.equal(mapRes.memoryIdCheck!.totalInMemory, 13);
      assert.equal(mapRes.memoryIdCheck!.foundInWorld, 12);
      assert.equal(mapRes.memoryIdCheck!.missingFromWorld, 1);
      assert.deepEqual(mapRes.memoryIdCheck!.missingSample, [IDS.missing]);

      const pubMem = JSON.parse(readFileSync(mapRes.memoryPath!, "utf8"));
      assert.deepEqual(pubMem.spawns, { HomeSpawn: { role: "main" } });
      assert.deepEqual(pubMem.flags, { RaidPoint: { squad: "alpha" } });
      assert.equal(pubMem.creeps.MinerAlpha.targetId, IDS.source);
      assert.equal(pubMem.creeps.RemoteScout.targetId, IDS.remoteSource);

      // 3. Run a bot against the imported map and verify Game.getObjectById and real names work.
      const botPath = join(dir, "bot.js");
      writeFileSync(
        botPath,
        `module.exports.loop = function () {
          if (Memory._checked) return;
          const ids = ${JSON.stringify({
            controller: IDS.controller,
            source: IDS.source,
            mineral: IDS.mineral,
            spawn: IDS.spawn,
            storage: IDS.storage,
            site: IDS.site,
            creep: IDS.creep,
            resource: IDS.resource,
            tombstone: IDS.tombstone,
            ruin: IDS.ruin,
            remoteSource: IDS.remoteSource,
            remoteCreep: IDS.remoteCreep,
          })};
          const found = {};
          for (const [k, id] of Object.entries(ids)) {
            const obj = Game.getObjectById(id);
            found[k] = obj ? obj.id : null;
          }
          Memory._checked = {
            found,
            spawnName: Game.spawns.HomeSpawn ? Game.spawns.HomeSpawn.id : null,
            flagName: Game.flags.RaidPoint ? Game.flags.RaidPoint.pos.x + "," + Game.flags.RaidPoint.pos.y : null,
            creepName: Game.creeps.MinerAlpha ? Game.creeps.MinerAlpha.id : null,
            remoteCreepName: Game.creeps.RemoteScout ? Game.creeps.RemoteScout.id : null,
            memSpawn: Memory.spawns && Memory.spawns.HomeSpawn ? Memory.spawns.HomeSpawn.role : null,
            memFlag: Memory.flags && Memory.flags.RaidPoint ? Memory.flags.RaidPoint.squad : null,
            memCreep: Memory.creeps && Memory.creeps.MinerAlpha ? Memory.creeps.MinerAlpha.targetId : null,
          };
        };`,
        "utf8",
      );

      const spec = await resolveScenarioSpec({
        name: "r12-f1-verify",
        goal: "economy",
        maxTicks: 2,
        executionMode: "fast",
        roomSpecs: [{ kind: "map", mapId: "r12-f1-map", mapsDir: dir }],
        seats: [{ id: "blue", bot: botPath, roomName: mapRes.manifest.center }],
        events: [{ tick: 2, kind: "console", seat: "blue", console: "JSON.stringify(Memory._checked)" }],
      });

      const matchRes = await runMatch(spec);
      assert.equal(matchRes.botErrors.length, 0, JSON.stringify(matchRes.botErrors));
      const ev = matchRes.consoleResults?.[0];
      assert.ok(ev && ev.ok, JSON.stringify(ev));
      const checked = JSON.parse(String(ev.value));
      for (const [k, expectedId] of Object.entries({
        controller: IDS.controller,
        source: IDS.source,
        mineral: IDS.mineral,
        spawn: IDS.spawn,
        storage: IDS.storage,
        site: IDS.site,
        creep: IDS.creep,
        resource: IDS.resource,
        tombstone: IDS.tombstone,
        ruin: IDS.ruin,
        remoteSource: IDS.remoteSource,
        remoteCreep: IDS.remoteCreep,
      })) {
        assert.equal(checked.found[k], expectedId, `Game.getObjectById failed for ${k}`);
      }
      assert.equal(checked.spawnName, IDS.spawn);
      assert.equal(checked.flagName, "30,30");
      assert.equal(checked.creepName, IDS.creep);
      assert.equal(checked.remoteCreepName, IDS.remoteCreep);
      assert.equal(checked.memSpawn, "main");
      assert.equal(checked.memFlag, "alpha");
      assert.equal(checked.memCreep, IDS.source);
    } finally {
      if (prevToken === undefined) delete process.env.SCREEPS_TOKEN;
      else process.env.SCREEPS_TOKEN = prevToken;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Review 12 Fault 2 — per-room cached gameTime and stale-object refusal", () => {
  it("uses cached room gameTime without --refresh, refuses uncached live memory against stale objects, and refreshes cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r12-f2-"));
    const prevToken = process.env.SCREEPS_TOKEN;
    process.env.SCREEPS_TOKEN = "mock-token-r12-f2";
    try {
      const apiCacheDir = join(dir, "api-cache");
      const baseTick = 75_000_000;
      const laterTick = 75_001_500;
      const memory = { rooms: { W3N3: { sourceId: IDS.source } }, creeps: { MinerAlpha: { role: "miner" } } };

      const state1 = { gameTime: baseTick, apiCalls: [] as string[], memory, rooms: makeRichRooms(baseTick) };
      const first = await importMapFromScreeps({
        center: "W3N3",
        size: 3,
        shard: "shard3",
        neutralId: "r12-f2-map",
        outDir: join(dir, "out1"),
        apiCacheDir,
        rateMs: 0,
        withCreeps: true,
        withMemory: true,
        fetchImpl: makeFault12MockFetch(state1),
      });
      assert.equal(first.manifest.gameTime, baseTick);
      const center = first.manifest.center;
      assert.equal(first.manifest.rooms[center].objectsGameTime, baseTick);

      // Second import without --refresh while server tick has advanced by 1,500 ticks.
      const state2 = { gameTime: laterTick, apiCalls: [] as string[], memory, rooms: makeRichRooms(laterTick) };
      const second = await importMapFromScreeps({
        center: "W3N3",
        size: 3,
        shard: "shard3",
        neutralId: "r12-f2-map",
        outDir: join(dir, "out2"),
        apiCacheDir,
        rateMs: 0,
        withCreeps: true,
        fetchImpl: makeFault12MockFetch(state2),
      });
      assert.equal(second.apiCalls, 0, "cached objects/terrain should make 0 API calls without --refresh");
      assert.equal(second.manifest.gameTime, baseTick, "manifest.gameTime must come from cached room objects");
      assert.equal(second.manifest.rooms[center].creeps?.[0].ticksToLive, 850);
      assert.equal(second.manifest.rooms[center].sources[0].ticksToRegeneration, 180);
      assert.equal(second.manifest.rooms[center].tombstones?.[0].ticksToDecay, 120);
      assert.equal(second.manifest.rooms[center].ruins?.[0].ticksToDecay, 400);
      const northNeutral = Object.keys(second.manifest.rooms).find(
        (rn) => second.manifest.rooms[rn].controller?.reservation?.ownerId === "self",
      )!;
      assert.equal(second.manifest.rooms[northNeutral].controller?.reservation?.ticksToEnd, 3200);

      // Remove cached memory.json and try fetching live memory against stale cached objects (no --refresh).
      const memCacheFile = join(apiCacheDir, "memory.json");
      rmSync(memCacheFile);
      const state3 = { gameTime: laterTick, apiCalls: [] as string[], memory, rooms: makeRichRooms(laterTick) };
      await assert.rejects(
        () =>
          importMapFromScreeps({
            center: "W3N3",
            size: 3,
            shard: "shard3",
            neutralId: "r12-f2-map",
            outDir: join(dir, "out3"),
            apiCacheDir,
            rateMs: 0,
            withCreeps: true,
            withMemory: true,
            fetchImpl: makeFault12MockFetch(state3),
          }),
        /--refresh/,
      );
      assert.equal(existsSync(memCacheFile), false, "rejected run must not write memory.json into cache");

      // Re-run with --refresh -> fetches fresh objects and memory together at laterTick.
      const state4 = { gameTime: laterTick, apiCalls: [] as string[], memory, rooms: makeRichRooms(laterTick) };
      const refreshed = await importMapFromScreeps({
        center: "W3N3",
        size: 3,
        shard: "shard3",
        neutralId: "r12-f2-map",
        outDir: join(dir, "out4"),
        apiCacheDir,
        rateMs: 0,
        refresh: true,
        withCreeps: true,
        withMemory: true,
        fetchImpl: makeFault12MockFetch(state4),
      });
      assert.equal(refreshed.manifest.gameTime, laterTick);
      assert.equal(refreshed.manifest.rooms[center].objectsGameTime, laterTick);
      assert.equal(refreshed.manifest.rooms[center].creeps?.[0].ticksToLive, 850);
      assert.equal(existsSync(memCacheFile), true);
    } finally {
      if (prevToken === undefined) delete process.env.SCREEPS_TOKEN;
      else process.env.SCREEPS_TOKEN = prevToken;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
