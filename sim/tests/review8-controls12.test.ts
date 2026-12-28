// sim/tests/review8-controls12.test.ts — Tests for Review 8 Controls 1 & 2.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { classifyRoomType, formatRoomName, parseRoomName } from "../engine/coords.ts";
import { closeEdgesToMissingNeighbors, decodeTerrain, encodeTerrain, generateStandardRoom, type RoomBlueprint } from "../maps/mapGenerator.ts";
import { importMapFromScreeps, loadImportedMap } from "../maps/mapImporter.ts";
import { runMatch } from "../runner/matchRunner.ts";
import { expandBodySpec } from "../scenarios/bodySpec.ts";
import { resolveScenarioSpec } from "../scenarios/loader.ts";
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

describe("Review 8 Control 1 — Force handed to any bot's code", () => {
  it("expands BodySpec shorthand in canonical order and rejects bad parts/counts", () => {
    const body = expandBodySpec({ move: 2, heal: 1, tough: 2, ranged_attack: 1 });
    assert.deepEqual(body, ["tough", "tough", "ranged_attack", "heal", "move", "move"]);
    assert.throws(() => expandBodySpec({ tuogh: 1 }), /Did you mean 'tough'/);
    assert.throws(() => expandBodySpec({ move: 51 }), /1\.\.50/);
    assert.throws(() => expandBodySpec({ move: 0 }), /1\.\.50/);
  });

  it("roomless CJS seat receives handed creeps w/ memory, initialMemory, flag, console, and repeating spawn_wave", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-c1-"));
    try {
      const botFile = join(dir, "att.js");
      writeFileSync(
        botFile,
        `module.exports.loop = function () {
          if (!Memory.seen) Memory.seen = { creeps: {}, flags: [], cmd: null };
          if (Memory.command) Memory.seen.cmd = Memory.command;
          for (const fn in Game.flags) {
            if (!Memory.seen.flags.includes(fn)) Memory.seen.flags.push(fn);
          }
          for (const cn in Game.creeps) {
            const c = Game.creeps[cn];
            const cm = Memory.creeps && Memory.creeps[cn];
            if (!Memory.seen.creeps[cn]) {
              Memory.seen.creeps[cn] = {
                role: cm && cm.role,
                wave: cm && cm.wave,
                pos: c.pos.x + "," + c.pos.y,
                parts: c.body.map((p) => p.type).join(","),
                boosts: c.body.filter((p) => p.boost).map((p) => p.type + ":" + p.boost),
                tick: Game.time,
              };
            }
          }
        };`,
        "utf8",
      );

      const spec = await resolveScenarioSpec({
        name: "c1-handed-test",
        goal: "defense",
        executionMode: "vm",
        seed: 71,
        rooms: [
          makeOpenBlueprint("W2N2", [
            { structureType: "controller", x: 25, y: 12, ownerId: "blue", level: 4 },
            { structureType: "spawn", x: 25, y: 20, ownerId: "blue", name: "S1" },
          ]),
        ],
        seats: [
          { id: "blue", username: "Blue", kind: "scripted", behavior: "tower_only", roomName: "W2N2" },
          {
            id: "red",
            username: "Attacker",
            kind: "cjs",
            botPath: botFile,
            initialMemory: { targetRoom: "W2N2" },
          },
        ],
        creeps: [
          {
            name: "alpha_1",
            ownerId: "red",
            roomName: "W2N2",
            x: 15,
            y: 15,
            body: { move: 2, ranged_attack: 1, tough: 1 },
            boosts: { ranged_attack: "XKHO2" },
            memory: { role: "kiter", squad: "A" },
          },
        ],
        events: [
          {
            tick: 1,
            kind: "flag",
            seat: "red",
            flag: { name: "raid_flag", room: "W2N2", x: 25, y: 25, color: 1 },
          },
          {
            tick: 1,
            kind: "console",
            seat: "red",
            console: "Memory.command = 'engage'; 'ok';",
          },
          {
            tick: 5,
            kind: "spawn_wave",
            ownerId: "red",
            roomName: "W2N2",
            x: 20,
            y: 20,
            boosts: { tough: "XGHO2" },
            memory: { role: "breacher", wave: "r1" },
            repeatEvery: 10,
            repeatCount: 2,
            creeps: [{ name: "rep_c", body: { tough: 1, work: 1, move: 2 } }],
          },
        ],
        endConditions: { maxTicks: 25, disableEarlyStop: true },
      });

      const res = await runMatch(spec);
      assert.equal(res.botErrors.length, 0, JSON.stringify(res.botErrors));
      assert.equal(res.seatStats.red.creepsSpawned, 3);
      // Read Memory via saveState snapshot to inspect exact bot-observed Memory.
      const snapPath = join(dir, "end.json");
      await runMatch({ ...spec, saveState: { path: snapPath } });
      const snap = JSON.parse(readFileSync(snapPath, "utf8"));
      const mem = JSON.parse(snap.factions.red.rawMemory);
      assert.equal(mem.seen.cmd, "engage");
      assert.deepEqual(mem.seen.flags, ["raid_flag"]);
      assert.equal(mem.seen.creeps.alpha_1.role, "kiter");
      assert.equal(mem.seen.creeps.alpha_1.parts, "tough,ranged_attack,move,move");
      assert.deepEqual(mem.seen.creeps.alpha_1.boosts, ["ranged_attack:XKHO2"]);

      const repNames = Object.keys(mem.seen.creeps)
        .filter((k) => k.includes("rep_c"))
        .sort((a, b) => mem.seen.creeps[a].tick - mem.seen.creeps[b].tick);
      assert.equal(repNames.length, 2, `expected 2 repeated wave creeps, got ${JSON.stringify(repNames)}`);
      for (const rn of repNames) {
        assert.equal(mem.seen.creeps[rn].role, "breacher");
        assert.equal(mem.seen.creeps[rn].wave, "r1");
        assert.deepEqual(mem.seen.creeps[rn].boosts, ["tough:XGHO2"]);
      }
      assert.equal(mem.seen.creeps[repNames[0]].pos, "20,20");
      assert.notEqual(mem.seen.creeps[repNames[1]].pos, "20,20");
      const [rx, ry] = mem.seen.creeps[repNames[1]].pos.split(",").map(Number);
      assert.ok(Math.max(Math.abs(rx - 20), Math.abs(ry - 20)) <= 1, `expected tick-15 creep adjacent to (20,20), got ${rx},${ry}`);
      const waveTicks = repNames.map((rn) => mem.seen.creeps[rn].tick);
      assert.deepEqual(waveTicks, [5, 15]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads and runs worked Examples 6 & 7 from docs/scenarios.md", async () => {
    const blocks = extractJsonBlocks(resolve("docs/scenarios.md"));
    const ex6 = blocks.find((b) => b.heading.startsWith("6."));
    const ex7 = blocks.find((b) => b.heading.startsWith("7."));
    assert.ok(ex6, "Example 6 missing from docs/scenarios.md");
    assert.ok(ex7, "Example 7 missing from docs/scenarios.md");

    for (const ex of [ex6, ex7]) {
      const spec = await resolveScenarioSpec(ex.json, { baseDir: resolve(".") });
      spec.maxTicks = 40;
      const res = await runMatch(spec);
      assert.equal(res.botErrors.length, 0, `${ex.heading}: ${JSON.stringify(res.botErrors)}`);
      assert.equal(res.errors.length, 0, `${ex.heading}: ${JSON.stringify(res.errors)}`);
      assert.ok(res.ticksRun >= 1);
    }
  });
});

describe("Review 8 Control 2 — import-map, partial loading, edge closing, idle-room fast path", () => {
  it("imports a 3x3 section with neutral shift, forever terrain cache, dated objects cache, resume, offline, foreign renaming, and partial load closing edges", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-c2-"));
    const prevToken = process.env.SCREEPS_TOKEN;
    process.env.SCREEPS_TOKEN = "mock-token-never-saved";
    try {
      const centerReal = "W25N25";
      const realCenterCoords = parseRoomName(centerReal)!;
      const selfUser = "real_self_uid_999";
      const foreignUser = "real_enemy_uid_777";
      const apiCacheDir = join(dir, "api-cache");
      const outDir = join(dir, "maps", "neutral-sec");

      const calls: string[] = [];
      let failOnceOn = "";
      const makeMockFetch = (): typeof fetch => async (url: string) => {
        calls.push(url);
        if (url.includes("/api/auth/me")) {
          return { ok: true, status: 200, text: async () => "", json: async () => ({ _id: selfUser, username: "MyName" }) };
        }
        const u = new URL(url);
        const room = u.searchParams.get("room") ?? "";
        if (failOnceOn && room === failOnceOn && url.includes("room-objects")) {
          failOnceOn = "";
          return { ok: false, status: 500, text: async () => "boom", json: async () => ({}) };
        }
        if (url.includes("room-terrain")) {
          // Open edges everywhere so closeEdgesToMissingNeighbors clearly flips them to wall=1!
          return {
            ok: true,
            status: 200,
            text: async () => "",
            json: async () => ({ terrain: [{ terrain: encodeTerrain(new Uint8Array(2500)) }] }),
          };
        }
        if (url.includes("room-objects")) {
          const isSelf = room === centerReal;
          const isForeign = room === formatRoomName(realCenterCoords.wx + 1, realCenterCoords.wy);
          const objects: any[] = [{ type: "source", x: 10, y: 10, energyCapacity: 3000 }];
          if (isSelf) {
            objects.push({ type: "controller", x: 25, y: 12, user: selfUser, level: 5, progress: 100, safeModeAvailable: 2 });
            objects.push({ type: "spawn", x: 25, y: 25, user: selfUser, name: "S1" });
            objects.push({ type: "rampart", x: 25, y: 25, user: selfUser, hits: 10000 });
          } else if (isForeign) {
            objects.push({ type: "controller", x: 25, y: 12, user: foreignUser, level: 4 });
            objects.push({ type: "tower", x: 20, y: 20, user: foreignUser, store: { energy: 500 } });
          } else {
            objects.push({ type: "controller", x: 25, y: 12 });
          }
          return { ok: true, status: 200, text: async () => "", json: async () => ({ objects }) };
        }
        return { ok: false, status: 404, text: async () => "", json: async () => ({}) };
      };

      // Simulate interruption on one room, then resume cleanly.
      failOnceOn = formatRoomName(realCenterCoords.wx - 1, realCenterCoords.wy);
      await assert.rejects(
        () =>
          importMapFromScreeps({
            center: centerReal,
            size: 3,
            shard: "shard3",
            neutralId: "neutral-sec",
            outDir,
            apiCacheDir,
            rateMs: 0,
            splitRamparts: true,
            withForeign: true,
            fetchImpl: makeMockFetch(),
          }),
        /HTTP 500/,
      );
      const callsBeforeResume = calls.length;
      calls.length = 0;

      const resumed = await importMapFromScreeps({
        center: centerReal,
        size: 3,
        shard: "shard3",
        neutralId: "neutral-sec",
        outDir,
        apiCacheDir,
        rateMs: 0,
        splitRamparts: true,
        withForeign: true,
        fetchImpl: makeMockFetch(),
      });
      assert.ok(callsBeforeResume > 0);
      assert.equal(resumed.apiCalls, calls.length);
      assert.equal(resumed.roomsImported, 9);
      assert.ok(!calls.some((u) => u.includes("/api/auth/me")), "me.json should be cached");

      // Refresh: terrain MUST NOT be re-fetched; objects MUST be re-fetched (9 calls + 1 me).
      calls.length = 0;
      const refreshed = await importMapFromScreeps({
        center: centerReal,
        size: 3,
        shard: "shard3",
        neutralId: "neutral-sec",
        outDir,
        apiCacheDir,
        rateMs: 0,
        splitRamparts: true,
        withForeign: true,
        refresh: true,
        fetchImpl: makeMockFetch(),
      });
      assert.equal(calls.filter((u) => u.includes("room-terrain")).length, 0, "terrain must be cached forever");
      assert.equal(calls.filter((u) => u.includes("room-objects")).length, 9);
      assert.equal(refreshed.apiCalls, calls.length);

      // Offline: 0 API calls.
      calls.length = 0;
      const off = await importMapFromScreeps({
        center: centerReal,
        size: 3,
        shard: "shard3",
        neutralId: "neutral-sec",
        outDir,
        apiCacheDir,
        rateMs: 0,
        offline: true,
        fetchImpl: makeMockFetch(),
      });
      assert.equal(off.apiCalls, 0);

      // Check zero leaks in manifest + rooms/*.json
      const manifestText = readFileSync(off.manifestPath, "utf8");
      assert.ok(!manifestText.includes(centerReal), "real center room leaked into manifest");
      assert.ok(!manifestText.includes(selfUser), "real self userId leaked into manifest");
      assert.ok(!manifestText.includes(foreignUser), "real foreign userId leaked into manifest");
      assert.ok(!manifestText.includes("mock-token-never-saved"), "token leaked into manifest");
      assert.deepEqual(off.manifest.foreignOwners, ["foreign_1"]);
      for (const f of readdirSync(join(outDir, "rooms"))) {
        const body = readFileSync(join(outDir, "rooms", f), "utf8");
        assert.ok(!body.includes(centerReal) && !body.includes(selfUser) && !body.includes(foreignUser));
      }
      // Verify neutral room types match original grid room types.
      assert.equal(classifyRoomType(off.manifest.center), classifyRoomType(centerReal));

      // Verify without --with-foreign omits foreign tower while keeping foreign controller.
      const noForDir = join(dir, "maps", "neutral-nofor");
      const noFor = await importMapFromScreeps({
        center: centerReal,
        size: 3,
        shard: "shard3",
        neutralId: "neutral-nofor",
        outDir: noForDir,
        apiCacheDir,
        rateMs: 0,
        offline: true,
      });
      const nc = parseRoomName(noFor.manifest.center)!;
      const eastNeutral = formatRoomName(nc.wx + 1, nc.wy);
      assert.equal(
        noFor.manifest.rooms[eastNeutral].structures.some((s) => s.structureType === "tower"),
        false,
      );
      assert.equal(
        noFor.manifest.rooms[eastNeutral].structures.some((s) => s.structureType === "controller"),
        true,
      );

      // Partial load: size 1 closes ALL 4 borders; size 3 leaves internal edges open & outer closed.
      const p1 = loadImportedMap("neutral-sec", { mapsDir: join(dir, "maps"), size: 1 });
      assert.equal(p1.blueprints.length, 1);
      const t1 = decodeTerrain(p1.blueprints[0].terrainEncoded);
      for (let i = 0; i < 50; i++) {
        assert.equal(t1[i] & 1, 1);
        assert.equal(t1[49 * 50 + i] & 1, 1);
        assert.equal(t1[i * 50] & 1, 1);
        assert.equal(t1[i * 50 + 49] & 1, 1);
      }

      const pRooms = loadImportedMap("neutral-sec", {
        mapsDir: join(dir, "maps"),
        rooms: [off.manifest.center, eastNeutral],
      });
      assert.equal(pRooms.blueprints.length, 2);
      const tc = decodeTerrain(pRooms.blueprints[0].terrainEncoded);
      // Shared right border x=49 stays open (0); missing left border x=0 is closed (1).
      assert.equal(tc[25 * 50 + 49] & 1, 0);
      assert.equal(tc[25 * 50 + 0] & 1, 1);

      // Run a scenario with kind: "map" and verify roomsLoaded / roomsLoadedNames + foreign_1 passive faction.
      const spec = await resolveScenarioSpec({
        name: "c2-run-map",
        goal: "economy",
        maxTicks: 5,
        roomSpecs: [{ kind: "map", mapId: "neutral-sec", mapsDir: join(dir, "maps"), rooms: [off.manifest.center, eastNeutral] }],
        seats: [{ id: "self", username: "Self", kind: "scripted", behavior: "tower_only", roomName: off.manifest.center }],
        measures: ["roomsLoaded", "roomsLoadedNames"],
      });
      const res = await runMatch(spec);
      assert.equal(res.roomsLoaded, 2);
      assert.deepEqual(res.roomsLoadedNames, [off.manifest.center, eastNeutral].sort());
      assert.equal(res.measuredValues?.roomsLoaded, 2);
    } finally {
      if (prevToken === undefined) delete process.env.SCREEPS_TOKEN;
      else process.env.SCREEPS_TOKEN = prevToken;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("closeEdgesToMissingNeighbors leaves shared interior edges open", () => {
    const a = makeOpenBlueprint("W2N2");
    const b = makeOpenBlueprint("W3N2");
    const closed = closeEdgesToMissingNeighbors([a, b]);
    const ta = decodeTerrain(closed[0].terrainEncoded);
    // W3N2 is to the LEFT (x=0) of W2N2!
    assert.equal(ta[25 * 50 + 0] & 1, 0);
    assert.equal(ta[25 * 50 + 49] & 1, 1);
  });

  it("9-room and 25-room idleRoomFastPath shadow runs produce 0 rule diffs", async () => {
    for (const gridSize of [3, 5]) {
      const half = (gridSize - 1) / 2;
      const rooms: RoomBlueprint[] = [];
      const center = formatRoomName(-15, -15);
      for (let dy = -half; dy <= half; dy++) {
        for (let dx = -half; dx <= half; dx++) {
          const rn = formatRoomName(-15 + dx, -15 + dy);
          if (dx === 0 && dy === 0) {
            rooms.push(generateStandardRoom(rn, 77, "blue", 2));
          } else {
            rooms.push(generateStandardRoom(rn, 77 + dx * 10 + dy));
          }
        }
      }
      const spec: ScenarioSpec = {
        name: `shadow-${gridSize}x${gridSize}`,
        suite: "test",
        variantLabel: "shadow",
        subtitle: "",
        roomName: center,
        seed: 77,
        maxTicks: 20,
        goal: "economy",
        executionMode: "fast",
        shadowEvery: 10,
        rooms: closeEdgesToMissingNeighbors(rooms),
        factions: [{ id: "blue", username: "Blue", kind: "scripted", behavior: "tower_only", roomName: center }],
        creeps: [{ name: "w1", ownerId: "blue", roomName: center, x: 25, y: 25, body: ["work", "carry", "move"] }],
      };
      const res = await runMatch(spec);
      assert.equal(res.roomsLoaded, gridSize * gridSize);
      assert.equal(res.ruleDiffsCount, 0, `${gridSize}x${gridSize} diffs: ${JSON.stringify(res.ruleDiffs.slice(0, 5))}`);
    }
  });

  it("CLI import-map refuses --token and rejects unknown flags with suggestions", () => {
    const tProc = spawnSync(process.execPath, ["--no-warnings", "sim/cli.ts", "import-map", "W1N1", "--token", "secret"], {
      encoding: "utf8",
    });
    assert.notEqual(tProc.status, 0);
    assert.match(tProc.stderr, /SCREEPS_TOKEN/);

    const badProc = spawnSync(process.execPath, ["--no-warnings", "sim/cli.ts", "import-map", "W1N1", "--siez", "3"], {
      encoding: "utf8",
    });
    assert.notEqual(badProc.status, 0);
    assert.match(badProc.stderr, /--size/);
  });

  it("remaps imported self ownership to blue, stamps base/ramparts onto size-1 map keeping roomsLoaded=1, and refuses tracked outDir", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-c2-remap-"));
    const prevToken = process.env.SCREEPS_TOKEN;
    process.env.SCREEPS_TOKEN = "mock-remap-token";
    try {
      const mapsDir = join(dir, "maps");
      const apiCacheDir = join(dir, "api-cache");
      const outDir = join(mapsDir, "m-remap");
      const centerReal = "W10N10";
      const selfUser = "u_self_remap";

      const resImp = await importMapFromScreeps({
        center: centerReal,
        size: 1,
        shard: "shard3",
        neutralId: "m-remap",
        outDir,
        apiCacheDir,
        rateMs: 0,
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes("/api/auth/me")) return { ok: true, status: 200, text: async () => "", json: async () => ({ _id: selfUser, username: "Me" }) } as any;
          if (u.includes("room-terrain")) return { ok: true, status: 200, text: async () => "", json: async () => ({ terrain: [{ terrain: encodeTerrain(new Uint8Array(2500)) }] }) } as any;
          if (u.includes("room-objects")) {
            return {
              ok: true,
              status: 200,
              text: async () => "",
              json: async () => ({
                objects: [
                  { type: "source", x: 10, y: 10, energyCapacity: 3000 },
                  { type: "controller", x: 25, y: 15, level: 4, user: selfUser, safeModeAvailable: 2 },
                  { type: "spawn", x: 25, y: 25, user: selfUser, name: "MainSpawn", store: { energy: 300 } },
                  { type: "rampart", x: 25, y: 25, user: selfUser, hits: 100000 },
                ],
              }),
            } as any;
          }
          return { ok: false, status: 404, text: async () => "", json: async () => ({}) } as any;
        },
      });
      const neutral = resImp.manifest.center;
      assert.ok(resImp.manifest.rooms[neutral].baseFile, "splitRamparts should default to true");
      assert.ok(resImp.manifest.rooms[neutral].rampartsFile, "splitRamparts should default to true");

      // 1. Remap "self" ownership to "blue" automatically when no seat is named "self".
      const remapSpec = await resolveScenarioSpec({
        name: "c2-remap-blue",
        goal: "economy",
        maxTicks: 3,
        roomSpecs: [{ kind: "map", mapId: "m-remap", mapsDir, size: 1 }],
        seats: [{ id: "blue", username: "Blue", kind: "scripted", behavior: "tower_only", roomName: neutral }],
      });
      const remapRes = await runMatch(remapSpec);
      assert.equal(remapRes.roomsLoaded, 1);
      assert.equal(remapRes.seatStats.blue.spawnsInitial, 1);
      assert.equal(remapRes.seatStats.blue.rclReached, 4);

      // 2. Stamping base + ramparts onto a size-1 partial map preserves roomsLoaded === 1.
      const stampSpec = await resolveScenarioSpec({
        name: "c2-stamp-partial",
        goal: "economy",
        maxTicks: 3,
        roomSpecs: [{ kind: "map", mapId: "m-remap", mapsDir, size: 1 }],
        seats: [
          {
            id: "blue",
            username: "Blue",
            kind: "scripted",
            behavior: "tower_only",
            roomName: neutral,
            basePath: join(outDir, resImp.manifest.rooms[neutral].baseFile!),
            rampartsPath: join(outDir, resImp.manifest.rooms[neutral].rampartsFile!),
          },
        ],
      });
      const stampRes = await runMatch(stampSpec);
      assert.equal(stampRes.roomsLoaded, 1);
      assert.equal(stampRes.seatStats.blue.spawnsInitial, 1);
      assert.equal(stampRes.seatStats.blue.rampartsInitial, 1);

      // 3. Refuse writing to tracked repository directory.
      await assert.rejects(
        () =>
          importMapFromScreeps({
            center: centerReal,
            size: 1,
            outDir: resolve("sim/scenarios/bad-map-leak"),
            apiCacheDir,
            offline: true,
          }),
        /tracked repository path/i,
      );
    } finally {
      if (prevToken === undefined) delete process.env.SCREEPS_TOKEN;
      else process.env.SCREEPS_TOKEN = prevToken;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
