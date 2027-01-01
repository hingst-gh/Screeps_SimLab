import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { applyBaseStampAndOverlays, type BaseStampFile, type RampartOverlayFile } from "../maps/baseStamp.ts";
import type { LoadedMapPool } from "../maps/pool.ts";
import { runMatch } from "../runner/matchRunner.ts";
import { loadScenarioFile } from "../scenarios/loader.ts";
import type { ImportedMapManifest } from "../maps/mapImporter.ts";
import { encodeTerrain } from "../maps/mapGenerator.ts";
import { computeFactionVision } from "../engine/tickResolver.ts";
import { createFactionState, createWorldState, spawnCreepRecord } from "../engine/worldState.ts";
import { VmSandboxDriver } from "../runtime/botDrivers.ts";

function makeTerrainStr(walls: Array<[number, number]> = []): string {
  const arr = new Uint8Array(2500);
  for (let i = 0; i < 50; i++) {
    arr[i] = 1;
    arr[49 * 50 + i] = 1;
    arr[i * 50] = 1;
    arr[i * 50 + 49] = 1;
  }
  for (let i = 15; i <= 35; i++) {
    arr[i] = 0;
    arr[49 * 50 + i] = 0;
    arr[i * 50] = 0;
    arr[i * 50 + 49] = 0;
  }
  for (const [x, y] of walls) arr[y * 50 + x] = 1;
  return encodeTerrain(arr);
}

function makeImportedMapFixture(tmpDir: string, mapId: string) {
  const mapsDir = join(tmpDir, "maps");
  const mapDir = join(mapsDir, mapId);
  const roomsDir = join(mapDir, "rooms");
  mkdirSync(roomsDir, { recursive: true });

  const selfRoom = "W15N15";
  const secondRoom = "W16N15";
  const selfTerrain = makeTerrainStr([]);
  const secondTerrain = makeTerrainStr([
    [10, 10],
    [11, 10],
    [12, 10],
  ]);

  const selfBase: BaseStampFile = {
    room: selfRoom,
    rcl: 3,
    structures: [
      { type: "controller", x: 25, y: 30 },
      { type: "spawn", x: 25, y: 25, name: "HomeSpawn" },
    ],
  };
  writeFileSync(join(roomsDir, `${selfRoom}-base.json`), JSON.stringify(selfBase), "utf8");

  const manifest: ImportedMapManifest = {
    schemaVersion: 1,
    mapId,
    shard: "shard3",
    center: selfRoom,
    size: 3,
    withForeign: false,
    selfRooms: [selfRoom],
    foreignOwners: [],
    rooms: {
      [selfRoom]: {
        roomName: selfRoom,
        roomType: "normal",
        terrainEncoded: selfTerrain,
        sources: [{ x: 10, y: 20, energyCapacity: 3000 }],
        minerals: [{ x: 40, y: 40, mineralType: "H", mineralAmount: 35000, density: 2 }],
        structures: [
          { structureType: "controller", x: 25, y: 30, level: 3, ownerId: "self" },
          { structureType: "spawn", x: 25, y: 25, ownerId: "self", name: "HomeSpawn", hits: 5000, hitsMax: 5000, store: { energy: 300 } },
        ],
        controller: { x: 25, y: 30, level: 3, ownerId: "self" },
        baseFile: `rooms/${selfRoom}-base.json`,
        ownership: "self",
        ownerId: "self",
      },
      [secondRoom]: {
        roomName: secondRoom,
        roomType: "normal",
        terrainEncoded: secondTerrain,
        sources: [{ x: 15, y: 15, energyCapacity: 3000 }],
        minerals: [{ x: 35, y: 35, mineralType: "O", mineralAmount: 35000, density: 2 }],
        structures: [{ structureType: "controller", x: 25, y: 35, level: 0 }],
        controller: { x: 25, y: 35, level: 0 },
        ownership: "unowned",
      },
    },
  };
  writeFileSync(join(mapDir, "map.json"), JSON.stringify(manifest), "utf8");
  return { mapsDir, selfRoom, secondRoom };
}

describe("Review 14 Controls 1 & 3", () => {
  it("Control 1: applyBaseStampAndOverlays keeps strict wall errors by default and skips overlapping tiles when skipWallTiles is true", () => {
    const terrain = makeTerrainStr([[20, 20], [21, 21]]);
    const pool: LoadedMapPool = { entries: [], byId: new Map() };
    const existingBlueprint = {
      roomName: "W16N15",
      roomType: "normal" as const,
      terrainEncoded: terrain,
      sources: [{ x: 15, y: 15, energyCapacity: 3000 }],
      minerals: [{ x: 35, y: 35, mineralType: "O", mineralAmount: 35000, density: 2 }],
      structures: [{ structureType: "controller", x: 25, y: 35, level: 0 }],
    };
    const stamp: BaseStampFile = {
      room: "W9N9",
      rcl: 3,
      structures: [
        { type: "spawn", x: 25, y: 25, name: "S1" },
        { type: "extension", x: 20, y: 20 }, // wall
        { type: "extension", x: 25, y: 35 }, // controller tile
        { type: "tower", x: 15, y: 15 }, // source tile
        { type: "extractor", x: 30, y: 30 }, // no mineral here
        { type: "road", x: 20, y: 20 }, // roads allowed on wall
        { type: "extension", x: 26, y: 25 }, // valid
        { type: "extension", x: 0, y: 25 }, // out of bounds
      ],
    };
    const overlay: RampartOverlayFile = {
      room: "W9N9",
      rcl: 3,
      name: "ov",
      structures: [
        { type: "rampart", x: 21, y: 21 }, // wall
        { type: "rampart", x: 25, y: 25 }, // valid
        { type: "constructedWall", x: 15, y: 15 }, // source tile
      ],
    };

    assert.throws(
      () => applyBaseStampAndOverlays(pool, stamp, "red", [overlay], { existingBlueprint }),
      /natural wall tile/,
    );

    const applied = applyBaseStampAndOverlays(pool, stamp, "red", [overlay], {
      existingBlueprint,
      skipWallTiles: true,
    });
    assert.equal(applied.skippedCount, 7);
    assert.deepEqual(applied.skippedByType, {
      constructedWall: 1,
      extension: 3,
      extractor: 1,
      rampart: 1,
      tower: 1,
    });
    assert.equal(applied.skippedStructures.some((s) => s.reason === "wall" && s.x === 20 && s.y === 20), true);
    assert.equal(applied.skippedStructures.some((s) => s.reason === "controller_tile" && s.x === 25 && s.y === 35), true);
    assert.equal(applied.skippedStructures.some((s) => s.reason === "source_tile" && s.type === "tower"), true);
    assert.equal(applied.skippedStructures.some((s) => s.reason === "no_mineral" && s.type === "extractor"), true);
    assert.equal(applied.skippedStructures.some((s) => s.reason === "out_of_bounds" && s.x === 0), true);
    assert.equal(applied.counts.spawn, 1);
    assert.equal(applied.counts.extension, 1);
    assert.equal(applied.counts.rampart, 1);
    assert.equal(applied.counts.road, 1);
  });

  it("Control 1: second seat on an imported map accepts a base stamp on real terrain, skips walls, nudges wall-colliding creeps, and reports skipped counts", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "simlab-r14-c1-base-"));
    try {
      const { mapsDir, selfRoom, secondRoom } = makeImportedMapFixture(tmp, "map-r14-base");
      const botPath = join(tmp, "bot.js");
      writeFileSync(
        botPath,
        `module.exports.loop = function() {
          Memory.seenRooms = Object.keys(Game.rooms).sort();
          Memory.spawns = Object.keys(Game.spawns).sort();
          Memory.creeps = Object.values(Game.creeps).map(c => ({ name: c.name, room: c.room ? c.room.name : null, x: c.pos.x, y: c.pos.y }));
        };`,
        "utf8",
      );
      const redBasePath = join(tmp, "red-base.json");
      const redBase: BaseStampFile = {
        room: "W5N5",
        rcl: 2,
        structures: [
          { type: "spawn", x: 25, y: 25, name: "RedSpawn" },
          { type: "extension", x: 10, y: 10 }, // wall in W16N15
          { type: "extension", x: 11, y: 10 }, // wall in W16N15
          { type: "extension", x: 24, y: 25 }, // open in W16N15
        ],
        creeps: [
          { name: "OnWallCreep", x: 12, y: 10, body: ["move"] },
        ],
      };
      writeFileSync(redBasePath, JSON.stringify(redBase), "utf8");

      const scenPath = join(tmp, "scen.json");
      writeFileSync(
        scenPath,
        JSON.stringify({
          name: "r14-imported-two-bases",
          maxTicks: 3,
          seed: 7,
          executionMode: "vm",
          roomSpecs: [{ kind: "map", mapId: "map-r14-base", mapsDir, rooms: [selfRoom, secondRoom] }],
          seats: [
            { id: "blue", roomName: selfRoom, botPath },
            { id: "red", roomName: secondRoom, botPath, basePath: redBasePath },
          ],
        }),
        "utf8",
      );

      const snap2Path = join(tmp, "snap2.json");
      const [spec] = await loadScenarioFile(scenPath);
      spec.saveState = { path: snap2Path };
      const res = await runMatch(spec);
      assert.equal(res.botErrors.length, 0);
      assert.ok(res.stampedSeats && res.stampedSeats.length === 1);
      assert.equal(res.stampedSeats[0].seatId, "red");
      assert.equal(res.stampedSeats[0].roomName, secondRoom);
      assert.equal(res.stampedSeats[0].skippedCount, 2);
      assert.deepEqual(res.stampedSeats[0].skippedByType, { extension: 2 });
      const parsedFinal = JSON.parse(res.finalStatsJson);
      assert.equal(parsedFinal.stampedSeats[0].skippedCount, 2);
      assert.equal(res.seatStats.red.spawnsRemaining, 1);
      assert.equal(res.seatStats.blue.spawnsRemaining, 1);
      assert.equal(res.seatStats.red.rclReached, 2);
      assert.equal(res.seatStats.red.ownedRooms.includes(secondRoom), true);
      const redMem = JSON.parse(JSON.parse((await import("node:fs")).readFileSync(snap2Path, "utf8")).factions.red.rawMemory);
      const nudged = redMem.creeps.find((c: any) => c.name === "OnWallCreep");
      assert.ok(nudged);
      assert.equal(nudged.room, secondRoom);
      assert.notEqual(`${nudged.x},${nudged.y}`, "12,10");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Control 1: second seat on an imported map accepts spawn + structures + creeps[] and rejects spawn on a wall", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "simlab-r14-c1-spawn-"));
    try {
      const { mapsDir, selfRoom, secondRoom } = makeImportedMapFixture(tmp, "map-r14-spawn");
      const botPath = join(tmp, "bot.js");
      writeFileSync(
        botPath,
        `module.exports.loop = function() {
          const sp = Game.spawns.RedOutpost;
          if (sp && !sp.spawning && Game.time === 1) {
            sp.spawnCreep([MOVE], "BornFromSpawn");
          }
          Memory.roomVisible = Boolean(Game.rooms["${secondRoom}"]);
          Memory.spawnEnergy = sp ? sp.store.energy : -1;
          Memory.creeps = Object.keys(Game.creeps).sort();
        };`,
        "utf8",
      );

      const scenPath = join(tmp, "scen.json");
      writeFileSync(
        scenPath,
        JSON.stringify({
          name: "r14-imported-seat-spawn",
          maxTicks: 5,
          seed: 11,
          executionMode: "vm",
          roomSpecs: [{ kind: "map", mapId: "map-r14-spawn", mapsDir, rooms: [selfRoom, secondRoom] }],
          seats: [
            { id: "blue", roomName: selfRoom, botPath },
            {
              id: "red",
              roomName: secondRoom,
              rcl: 2,
              botPath,
              skipWallTiles: true,
              spawn: { x: 20, y: 20, name: "RedOutpost", energy: 300 },
              structures: [
                { type: "extension", x: 10, y: 10 }, // wall -> skipped
                { type: "extension", x: 21, y: 20, energy: 50 },
                { type: "storage", x: 22, y: 20, store: { energy: 1000 } },
              ],
            },
          ],
          creeps: [
            { name: "StarterScout", ownerId: "red", roomName: secondRoom, x: 20, y: 21, body: ["move"] },
          ],
        }),
        "utf8",
      );

      const [spec] = await loadScenarioFile(scenPath);
      const res = await runMatch(spec);
      assert.equal(res.botErrors.length, 0);
      assert.equal(res.seatStats.red.spawnsRemaining, 1);
      assert.equal(res.seatStats.red.rclReached, 2);
      assert.equal(res.seatStats.red.creepsSpawned >= 2, true);
      assert.equal(res.stampedSeats?.[0].skippedCount, 1);
      assert.deepEqual(res.stampedSeats?.[0].skippedByType, { extension: 1 });

      const badPath = join(tmp, "scen-bad-spawn.json");
      writeFileSync(
        badPath,
        JSON.stringify({
          name: "r14-bad-spawn",
          maxTicks: 2,
          seed: 11,
          executionMode: "vm",
          roomSpecs: [{ kind: "map", mapId: "map-r14-spawn", mapsDir, rooms: [selfRoom, secondRoom] }],
          seats: [
            { id: "blue", roomName: selfRoom, botPath },
            { id: "red", roomName: secondRoom, botPath, spawn: { x: 10, y: 10 } },
          ],
        }),
        "utf8",
      );
      const [badSpec] = await loadScenarioFile(badPath);
      await assert.rejects(() => runMatch(badSpec), /natural wall tile/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Control 3 (F3): roomless seat sees rooms holding its creeps or structures from tick 1 (terrain-file, blueprint, fast, vm)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "simlab-r14-c3-"));
    try {
      const terrainFileW5 = join(tmp, "terrain-w5n5.json");
      writeFileSync(terrainFileW5, JSON.stringify({ room: "W5N5", terrain: makeTerrainStr([]) }), "utf8");
      const terrainFileCustom = join(tmp, "terrain-custom.json");
      writeFileSync(terrainFileCustom, JSON.stringify({ room: "custom-arena", terrain: makeTerrainStr([]) }), "utf8");

      const probeBot = join(tmp, "probe.js");
      writeFileSync(
        probeBot,
        `module.exports.loop = function() {
          Memory.ticks = Memory.ticks || [];
          Memory.ticks.push({
            t: Game.time,
            rooms: Object.keys(Game.rooms).sort(),
            creeps: Object.values(Game.creeps).map(c => ({ name: c.name, room: c.room ? c.room.name : null, posRoom: c.pos.roomName })),
          });
        };`,
        "utf8",
      );

      for (const executionMode of ["fast", "vm"] as const) {
        // Case A: terrain-file with valid room name W5N5, no rs.roomName, no seat.roomName
        const scenA = join(tmp, `scenA-${executionMode}.json`);
        const objA = {
          name: `f3-a-${executionMode}`,
          maxTicks: 2,
          seed: 5,
          executionMode,
          roomSpecs: [{ kind: "terrain-file", terrainFile: terrainFileW5, autoNeighbors: false }],
          seats: [{ id: "scout", botPath: probeBot }],
          creeps: [
            { name: "c1", ownerId: "scout", roomName: "W5N5", x: 10, y: 10, body: ["move"] },
            { name: "c2", ownerId: "scout", roomName: "W5N5", x: 11, y: 10, body: ["move"] },
          ],
        };
        writeFileSync(scenA, JSON.stringify(objA), "utf8");
        const snapPathA = join(tmp, `snapA-${executionMode}.json`);
        const [specA] = await loadScenarioFile(scenA);
        specA.saveState = { path: snapPathA };
        const resA = await runMatch(specA);
        assert.equal(resA.botErrors.length, 0);
        const snapA = JSON.parse((await import("node:fs")).readFileSync(snapPathA, "utf8"));
        const memA = JSON.parse(snapA.factions.scout.rawMemory);
        assert.equal(memA.ticks.length, 2);
        for (const row of memA.ticks) {
          assert.deepEqual(row.rooms, ["W5N5"]);
          assert.equal(row.creeps.length, 2);
          for (const cr of row.creeps) assert.equal(cr.room, "W5N5");
        }
      }

      // Case B: terrain-file with custom id inferred from creeps[].roomName
      const scenB = join(tmp, "scenB.json");
      writeFileSync(
        scenB,
        JSON.stringify({
          name: "f3-custom-inferred",
          maxTicks: 2,
          seed: 5,
          executionMode: "vm",
          roomSpecs: [{ kind: "terrain-file", terrainFile: terrainFileCustom, autoNeighbors: false }],
          seats: [{ id: "scout", botPath: probeBot }],
          creeps: [{ name: "c1", ownerId: "scout", roomName: "W7N3", x: 15, y: 15, body: ["move"] }],
        }),
        "utf8",
      );
      const snapBPath = join(tmp, "snapB.json");
      const [specB] = await loadScenarioFile(scenB);
      specB.saveState = { path: snapBPath };
      const resB = await runMatch(specB);
      assert.equal(resB.botErrors.length, 0);
      const memB = JSON.parse(JSON.parse((await import("node:fs")).readFileSync(snapBPath, "utf8")).factions.scout.rawMemory);
      assert.deepEqual(memB.ticks[0].rooms, ["W7N3"]);
      assert.equal(memB.ticks[0].creeps[0].room, "W7N3");

      // Case C: terrain-only blueprint (no controller, no sources) + roomless seat with owned rampart (no creeps)
      const scenC = join(tmp, "scenC.json");
      writeFileSync(
        scenC,
        JSON.stringify({
          name: "f3-structure-only",
          maxTicks: 1,
          seed: 5,
          executionMode: "fast",
          roomSpecs: [
            {
              kind: "blueprint",
              blueprint: {
                roomName: "W9N9",
                roomType: "normal",
                terrainEncoded: makeTerrainStr([]),
                sources: [],
                minerals: [],
                structures: [{ structureType: "rampart", x: 25, y: 25, ownerId: "scout", hits: 1000, hitsMax: 10000 }],
              },
            },
          ],
          seats: [{ id: "scout", botPath: probeBot }],
        }),
        "utf8",
      );
      const snapCPath = join(tmp, "snapC.json");
      const [specC] = await loadScenarioFile(scenC);
      specC.saveState = { path: snapCPath };
      await runMatch(specC);
      const memC = JSON.parse(JSON.parse((await import("node:fs")).readFileSync(snapCPath, "utf8")).factions.scout.rawMemory);
      assert.deepEqual(memC.ticks[0].rooms, ["W9N9"]);

      // Case D: evalConsole preserves observedRoomsNextTick
      const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
      world.rooms.W5N5 = {
        name: "W5N5",
        roomType: "normal",
        terrain: new Uint8Array(2500),
        harvestedEnergyTotal: 0,
        econBySeat: {},
        eventLog: [],
        visuals: {},
      };
      world.factions.scout = createFactionState("scout", "scout");
      world.factions.scout.observedRoomsNextTick.add("W5N5");
      spawnCreepRecord(world, { name: "x", ownerId: "scout", pos: { x: 5, y: 5, roomName: "W5N5" }, body: ["move"] });
      const drv = new VmSandboxDriver({ factionId: "scout", botPath: probeBot, world, quiet: true });
      drv.evalConsole("Game.time", world);
      assert.equal(world.factions.scout.observedRoomsNextTick.has("W5N5"), true);
      assert.equal(computeFactionVision(world, "scout").has("W5N5"), true);
      assert.equal(world.factions.scout.observedRoomsNextTick.size, 0);
      drv.dispose();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
