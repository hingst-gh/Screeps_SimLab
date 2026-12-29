import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertNoUnimportedRoomsInMemory,
  importMapFromScreeps,
  sanitizeImportedMapMemory,
} from "../maps/mapImporter.ts";
import { runMatch } from "../runner/matchRunner.ts";
import { loadReplayFile } from "../runner/recorder.ts";
import { resolveScenarioSpec } from "../scenarios/loader.ts";

const PLAIN_TERRAIN = "0".repeat(2500);

function makeGrid3x3MockFetch(opts: {
  gameTime?: number;
  myUsername?: string;
  memory: Record<string, any>;
  rooms: Record<string, { objects: any[]; users?: Record<string, any> }>;
}): typeof fetch {
  return (async (url: unknown) => {
    const s = String(url);
    if (s.includes("/api/auth/me")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ _id: "u_self", username: opts.myUsername ?? "MyRealHandle" }),
      };
    }
    if (s.includes("/api/game/time")) {
      if (opts.gameTime === undefined) return { ok: false, status: 404, json: async () => ({}) };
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
          ...(roomData.users ? { users: roomData.users } : {}),
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  }) as unknown as typeof fetch;
}

describe("Review 11 Fault 1 — imported memory room stripping, player anonymization, --memory-keys, and leak check", () => {
  it("drops unimported rooms everywhere, renames player names to player_1/player_2, supports --memory-keys, and catches leaks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r11-f1-"));
    const prevToken = process.env.SCREEPS_TOKEN;
    process.env.SCREEPS_TOKEN = "mock-token-r11-f1";
    try {
      // Pick W3N3 as center (3x3 grid: W2..W4, N2..N4 -> shifts cleanly to W15N15 sector).
      // Include a room W15N15 (colliding with neutral target sector!) in unimported scouting notes
      // to verify filtering checks BEFORE neutral rewriting.
      const rawMemory = {
        rooms: {
          W3N3: { role: "home", neighbor: "W3N4", farNote: "W9N9", owner: "MyRealHandle" },
          W9N9: { secret: "unimported-room-entry" },
        },
        creeps: {
          HW3N3_1: { home: "W3N3", role: "harvester" },
          HW3N4_1: { home: "W3N3", target: "W3N4", role: "remote" },
          HW9N9_1: { home: "W9N9", role: "drop-me" },
        },
        colonies: ["W3N3", "W9N9", "E45S12", "W15N15"],
        remotes: {
          W3N3: ["W3N4", "W8N8"],
          W9N9: ["W9N8"],
        },
        scouting: [
          { room: "W3N4", owner: "EnemyAlpha", note: "safe neighbor" },
          { room: "W9N9", owner: "EnemyBeta", note: "far enemy" },
          { pos: { roomName: "E12S34", x: 10, y: 10 }, note: "far pos" },
          "avoid W7N7",
        ],
        agreedRooms: { W3N3: "self", E20N20: "AllyGamma" },
        allies: ["AllyGamma", "Invader"],
        enemies: ["EnemyAlpha", "EnemyBeta"],
        diplomacy: {
          EnemyAlpha: { status: "hostile", lastRoom: "W3N4" },
          AllyGamma: { status: "nap" },
        },
        empire: {
          capital: "W9N9",
          home: "W3N3",
          lastHostile: "EnemyAlpha",
        },
      };

      const rooms: Record<string, { objects: any[]; users?: Record<string, any> }> = {
        W3N3: {
          objects: [
            { type: "controller", x: 10, y: 10, user: "u_self", level: 4 },
            { type: "source", x: 12, y: 10, energyCapacity: 3000 },
            {
              type: "creep",
              name: "HW3N3_1",
              x: 11,
              y: 10,
              user: "u_self",
              body: [{ type: "work", hits: 100 }, { type: "move", hits: 100 }],
              hits: 200,
              hitsMax: 200,
              ageTime: 75_000_850,
              store: { energy: 25 },
            },
          ],
          users: {
            u_self: { _id: "u_self", username: "MyRealHandle" },
            u_foreign: { _id: "u_foreign", username: "ApiNeighborUser" },
          },
        },
        W3N4: {
          objects: [
            { type: "controller", x: 20, y: 20 },
            {
              type: "creep",
              name: "HW3N4_1",
              x: 21,
              y: 20,
              user: "u_self",
              body: [{ type: "move", hits: 100 }],
              hits: 100,
              hitsMax: 100,
              ageTime: 75_000_420,
            },
          ],
        },
      };

      const impStrip = await importMapFromScreeps({
        center: "W3N3",
        size: 3,
        shard: "shard3",
        neutralId: "r11-f1-strip",
        outDir: join(dir, "strip"),
        apiCacheDir: join(dir, "cache"),
        rateMs: 0,
        withMemory: true,
        withCreeps: true,
        memoryMode: "strip",
        fetchImpl: makeGrid3x3MockFetch({ gameTime: 75_000_000, memory: rawMemory, rooms }),
      });

      assert.equal(impStrip.manifest.gameTime, 75_000_000);
      assert.equal(impStrip.manifest.memoryMode, "strip");
      const pub = JSON.parse(readFileSync(impStrip.memoryPath!, "utf8"));
      const dumped = JSON.stringify(pub);

      for (const badRoom of ["W9N9", "E45S12", "W8N8", "W9N8", "E12S34", "W7N7", "E20N20", "W3N3", "W3N4"]) {
        assert.ok(!dumped.includes(badRoom), `published memory.json leaked room ${badRoom}: ${dumped}`);
      }
      for (const badPlayer of ["MyRealHandle", "EnemyAlpha", "EnemyBeta", "AllyGamma", "ApiNeighborUser"]) {
        assert.ok(!dumped.includes(badPlayer), `published memory.json leaked player ${badPlayer}: ${dumped}`);
      }
      // Verify neutral center room stayed and colliding unimported W15N15 was NOT kept in colonies
      // (W3N3 shifts to W14N14 or W15N15 depending on posInSector: 3 -> -21+3=-18 => W18N18).
      const neutralCenter = impStrip.manifest.center;
      assert.deepEqual(pub.colonies, [neutralCenter]);
      assert.equal(pub.rooms[neutralCenter].owner, "self");
      assert.equal(pub.empire.home, neutralCenter);
      assert.equal(pub.empire.capital, undefined);
      assert.match(pub.empire.lastHostile, /^player_\d+$/);
      assert.equal(pub.scouting.length, 1);
      assert.match(pub.scouting[0].owner, /^player_\d+$/);
      assert.ok(pub.allies.some((a: string) => /^player_\d+$/.test(a)));
      assert.ok(pub.allies.includes("Invader"));
      assert.equal(pub.enemies.every((e: string) => /^player_\d+$/.test(e)), true);
      assert.equal(Object.keys(pub.diplomacy).every((k) => /^player_\d+$/.test(k)), true);
      assert.equal(Object.keys(pub.creeps).length, 2, "must include home + neighbor creeps");

      // Test --memory-keys allow-list mode
      const impKeys = await importMapFromScreeps({
        center: "W3N3",
        size: 3,
        shard: "shard3",
        neutralId: "r11-f1-keys",
        outDir: join(dir, "keys"),
        apiCacheDir: join(dir, "cache"),
        rateMs: 0,
        offline: true,
        withMemory: true,
        withCreeps: true,
        memoryMode: "keys",
        memoryKeys: ["rooms", "creeps"],
      });
      const pubKeys = JSON.parse(readFileSync(impKeys.memoryPath!, "utf8"));
      assert.deepEqual(Object.keys(pubKeys).sort(), ["creeps", "rooms"]);
      assert.deepEqual(Object.keys(pubKeys.rooms), [neutralCenter]);

      // memoryMode "keys" without memoryKeys must fail
      await assert.rejects(
        () =>
          importMapFromScreeps({
            center: "W3N3",
            size: 1,
            outDir: join(dir, "bad"),
            apiCacheDir: join(dir, "cache"),
            offline: true,
            withMemory: true,
            memoryMode: "keys",
          }),
        /allow-list|--memory-keys/i,
      );

      // assertNoUnimportedRoomsInMemory catches any leaked room outside neutral grid
      assert.throws(
        () =>
          assertNoUnimportedRoomsInMemory(
            { misc: { note: "still mentions E99S99" } },
            new Set([neutralCenter]),
            new Set(["W3N3"]),
          ),
        /E99S99/,
      );

      // Direct unit check on sanitizeImportedMapMemory neutralizing unimported room matching neutral target
      const collisionMap = new Map([["W3N3", "W15N15"]]);
      const collRes = sanitizeImportedMapMemory(
        { colonies: ["W3N3", "W15N15"] },
        collisionMap,
      );
      assert.deepEqual(collRes.colonies, ["W15N15"]);
    } finally {
      if (prevToken === undefined) delete process.env.SCREEPS_TOKEN;
      else process.env.SCREEPS_TOKEN = prevToken;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Review 11 Faults 2 & 3 — map gameTime/startTick relative clock and --with-creeps placement/TTL/Memory.creeps", () => {
  it("starts Game.time at map gameTime by default, honors startTick override, keeps events/record/sample relative, and places creeps with TTL and memory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r11-f23-"));
    const prevToken = process.env.SCREEPS_TOKEN;
    process.env.SCREEPS_TOKEN = "mock-token-r11-f23";
    try {
      const liveTick = 75_000_000;
      const rawMemory = {
        rooms: { W3N3: { nextRun: liveTick + 5 } },
        creeps: {
          HW3N3_1: { role: "miner", home: "W3N3" },
          HW3N4_1: { role: "scout", home: "W3N3" },
        },
      };
      const rooms: Record<string, { objects: any[] }> = {
        W3N3: {
          objects: [
            { type: "controller", x: 10, y: 10, user: "u_self", level: 3 },
            { type: "source", x: 12, y: 10, energyCapacity: 3000 },
            {
              type: "creep",
              name: "HW3N3_1",
              x: 11,
              y: 10,
              user: "u_self",
              body: [{ type: "work", hits: 100 }, { type: "carry", hits: 100 }, { type: "move", hits: 100 }],
              hits: 300,
              hitsMax: 300,
              ageTime: liveTick + 850,
              store: { energy: 30 },
            },
          ],
        },
        W3N4: {
          objects: [
            { type: "controller", x: 20, y: 20 },
            {
              type: "creep",
              name: "HW3N4_1",
              x: 20,
              y: 25,
              user: "u_self",
              body: [{ type: "move", hits: 100 }],
              hits: 100,
              hitsMax: 100,
              ageTime: liveTick + 420,
            },
          ],
        },
      };

      const imp = await importMapFromScreeps({
        center: "W3N3",
        size: 3,
        shard: "shard3",
        neutralId: "r11-f23-map",
        outDir: join(dir, "r11-f23-map"),
        apiCacheDir: join(dir, "cache"),
        rateMs: 0,
        withMemory: true,
        withCreeps: true,
        fetchImpl: makeGrid3x3MockFetch({ gameTime: liveTick, memory: rawMemory, rooms }),
      });

      assert.equal(imp.manifest.gameTime, liveTick);
      const center = imp.manifest.center;
      const baseStamp = JSON.parse(readFileSync(join(dir, "r11-f23-map", "rooms", `${center}-base.json`), "utf8"));
      assert.equal(baseStamp.creeps.length, 1);
      assert.equal(baseStamp.creeps[0].ticksToLive, 850);
      assert.equal(baseStamp.creeps[0].memory.role, "miner");

      const botPath = join(dir, "bot.js");
      writeFileSync(
        botPath,
        `module.exports.loop = function () {
          if (!Memory.log) Memory.log = [];
          if (Game.time <= ${liveTick + 2} || Game.time === 3) {
            Memory.log.push({
              t: Game.time,
              creeps: Object.keys(Game.creeps).sort().map(n => ({
                name: n,
                ttl: Game.creeps[n].ticksToLive,
                energy: Game.creeps[n].store.energy || 0,
                memRole: (Memory.creeps && Memory.creeps[n] && Memory.creeps[n].role) || null,
                my: Game.creeps[n].my,
              })),
            });
          }
          const rm = Memory.rooms && Memory.rooms["${center}"];
          if (rm && rm.nextRun && Game.time >= rm.nextRun && !Memory.ranScheduled) {
            Memory.ranScheduled = Game.time;
          }
        };`,
        "utf8",
      );

      const recPath = join(dir, "rec.jsonl.gz");
      const spec = await resolveScenarioSpec({
        name: "r11-f23-run",
        goal: "economy",
        maxTicks: 10,
        executionMode: "fast",
        record: recPath,
        recordFrom: 2,
        recordTo: 4,
        sample: { every: 5 },
        roomSpecs: [{ kind: "map", mapId: "r11-f23-map", mapsDir: dir }],
        seats: [{ id: "blue", bot: botPath, roomName: center }],
        events: [
          { tick: 7, kind: "console", seat: "blue", console: "JSON.stringify({ t: Game.time, ran: Memory.ranScheduled, log: Memory.log })" },
        ],
      });

      assert.equal(spec.startTick, liveTick);
      const res = await runMatch(spec, { record: { path: recPath, gzip: true } });
      assert.equal(res.botErrors.length, 0, JSON.stringify(res.botErrors));
      assert.equal(res.startTick, liveTick);
      assert.equal(res.ticksRun, 10);

      const ev = res.consoleResults?.[0];
      assert.ok(ev && ev.ok, JSON.stringify(ev));
      const payload = JSON.parse(String(ev.value));
      assert.equal(payload.t, liveTick + 6, "event tick 7 must execute at startTick + 6");
      assert.equal(payload.ran, liveTick + 5, "bot Memory.nextRun scheduled at liveTick + 5 must fire immediately");
      assert.equal(payload.log[0].t, liveTick);
      assert.equal(payload.log[0].creeps.length, 2, "both home and neighbor creeps must be present on tick 1");
      assert.ok(payload.log[0].creeps.every((c: any) => c.my === true));
      const miner = payload.log[0].creeps.find((c: any) => c.memRole === "miner");
      const scout = payload.log[0].creeps.find((c: any) => c.memRole === "scout");
      assert.ok(miner && miner.ttl === 850 && miner.energy === 30, JSON.stringify(miner));
      assert.ok(scout && scout.ttl === 420, JSON.stringify(scout));

      // Verify recording from/to stayed relative to startTick
      const replay = loadReplayFile(res.recordPath!);
      assert.equal(replay.header.startTick, liveTick);
      assert.deepEqual(
        replay.frames.map((f) => f.tick),
        [liveTick + 1, liveTick + 2, liveTick + 3],
      );

      // Verify explicit startTick override
      const overrideSpec = await resolveScenarioSpec({
        name: "r11-f23-override",
        goal: "economy",
        maxTicks: 4,
        startTick: 1,
        executionMode: "fast",
        roomSpecs: [{ kind: "map", mapId: "r11-f23-map", mapsDir: dir }],
        seats: [{ id: "blue", bot: botPath, roomName: center }],
        events: [{ tick: 3, kind: "console", seat: "blue", console: "String(Game.time)" }],
      });
      assert.equal(overrideSpec.startTick, 1);
      const ovRes = await runMatch(overrideSpec);
      assert.equal(ovRes.startTick, 1);
      assert.equal(ovRes.consoleResults?.[0]?.value, "3");
    } finally {
      if (prevToken === undefined) delete process.env.SCREEPS_TOKEN;
      else process.env.SCREEPS_TOKEN = prevToken;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
