// sim/tests/siege-setup.test.ts — Offline tests for Commit 4 siege setup (map pool, base stamps,
// deterministic snapshots, supply & events, console/flag shorthands, multi-seat isolation,
// api-report, and opponents manifest/loader).

import { it as test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createScreepsRealm } from "../engine/apiFactory.ts";
import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import {
  captureWorldSnapshot,
  loadSnapshotFile,
  restoreWorldSnapshot,
  saveSnapshotFile,
} from "../engine/snapshot.ts";
import { resolveTick } from "../engine/tickResolver.ts";
import {
  createFactionState,
  createWorldState,
  spawnCreepRecord,
} from "../engine/worldState.ts";
import {
  decodeTerrain,
  generate3x3FromCenterBlueprint,
  generateStandardRoom,
  loadRoomBlueprint,
  ROOM_SHAPE_TAGS,
} from "../maps/mapGenerator.ts";
import {
  DEFAULT_MAP_POOL_PATH,
  isHoldoutId,
  loadMapPool,
  loadTerrainFile,
} from "../maps/pool.ts";
import {
  applyBaseStampAndOverlays,
  parseBaseStamp,
  parseRampartOverlay,
} from "../maps/baseStamp.ts";
import {
  applyDefenderSupply,
  EventScheduler,
  mergeDefenderSupply,
  parseIncomeFlag,
  parseStockFlag,
} from "../runner/events.ts";
import { runMatch } from "../runner/matchRunner.ts";
import { resolveExecutionMode, type BotDriver } from "../runtime/botDrivers.ts";
import { runApiReport } from "../tools/apiReport.ts";
import {
  buildCleanChildEnv,
  DEFAULT_OPPONENTS_MANIFEST,
  ensureOpponentCached,
  listOpponents,
  validateOpponentEntry,
} from "../tools/opponents.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function getEdgeMatch(a: Uint8Array, b: Uint8Array, dir: 1 | 3 | 5 | 7): boolean {
  for (let i = 0; i < 50; i++) {
    const tA =
      dir === 1 ? a[0 * 50 + i] :
      dir === 5 ? a[49 * 50 + i] :
      dir === 3 ? a[i * 50 + 49] :
      a[i * 50 + 0];
    const tB =
      dir === 1 ? b[49 * 50 + i] :
      dir === 5 ? b[0 * 50 + i] :
      dir === 3 ? b[i * 50 + 0] :
      b[i * 50 + 49];
    if ((tA & 1) !== (tB & 1)) return false;
  }
  return true;
}

test("siege-setup 1: map pool covers 11 shape tags, deterministic SHA-256 holdout, 3x3 alignment & terrain loader", () => {
  const pool = loadMapPool(DEFAULT_MAP_POOL_PATH);
  assert.equal(pool.entries.length, 20);

  const seenTags = new Set<string>();
  let holdoutCount = 0;
  for (const e of pool.entries) {
    assert.equal(e.holdout, isHoldoutId(e.id));
    if (e.holdout) holdoutCount++;
    for (const t of e.tags) seenTags.add(t);
  }
  assert.equal(isHoldoutId("map-check-alpha"), isHoldoutId("map-check-alpha"));
  assert.ok(holdoutCount >= 2 && holdoutCount <= 10, `expected ~25% holdout, got ${holdoutCount}/20`);
  for (const tag of ROOM_SHAPE_TAGS) {
    assert.ok(seenTags.has(tag), `pool.json missing shape tag '${tag}'`);
  }

  const center = generateStandardRoom("W2N2", 42, "blue", 4);
  const grid = generate3x3FromCenterBlueprint(center, 42);
  assert.equal(grid.length, 9);
  const byName = new Map(grid.map((r) => [r.roomName, r]));
  const cTerr = decodeTerrain(byName.get("W2N2")!.terrainEncoded);
  assert.ok(getEdgeMatch(cTerr, decodeTerrain(byName.get("W2N3")!.terrainEncoded), 1), "north exit aligned");
  assert.ok(getEdgeMatch(cTerr, decodeTerrain(byName.get("W1N2")!.terrainEncoded), 3), "east exit aligned");
  assert.ok(getEdgeMatch(cTerr, decodeTerrain(byName.get("W2N1")!.terrainEncoded), 5), "south exit aligned");
  assert.ok(getEdgeMatch(cTerr, decodeTerrain(byName.get("W3N2")!.terrainEncoded), 7), "west exit aligned");

  const dir = makeTempDir("simlab-terrain-");
  try {
    const plain = "0".repeat(2500);
    const validFile = join(dir, "sample-terrain.json");
    writeFileSync(validFile, JSON.stringify({ room: "sample", terrain: plain }), "utf8");
    const loaded = loadTerrainFile(validFile);
    assert.equal(loaded.id, "sample");
    assert.equal(loaded.rooms.length, 9);
    assert.equal(loaded.centerBlueprint.terrainEncoded.length, 2500);

    const badLen = join(dir, "badlen-terrain.json");
    writeFileSync(badLen, JSON.stringify({ room: "badlen", terrain: "0".repeat(2499) }), "utf8");
    assert.throws(() => loadTerrainFile(badLen), /2,500/);

    const badChar = join(dir, "badchar-terrain.json");
    writeFileSync(badChar, JSON.stringify({ room: "badchar", terrain: "0".repeat(2499) + "9" }), "utf8");
    assert.throws(() => loadTerrainFile(badChar), /0-3/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("siege-setup 2: base stamp & rampart overlay validation (limits, walls, unknown map, hits max, meta ignored)", () => {
  const dir = makeTempDir("simlab-stamp-");
  try {
    // Controlled open plain room with one wall tile at (10,10)
    const chars = Array(2500).fill("0");
    chars[10 * 50 + 10] = "1";
    writeFileSync(join(dir, "flat-terrain.json"), JSON.stringify({ room: "flat", terrain: chars.join("") }), "utf8");
    const pool = loadMapPool(join(dir, "nonexistent-pool.json"), dir);

    // Valid base stamp with unknown keys (meta, customNote) + valid overlay
    const base = parseBaseStamp({
      room: "flat",
      rcl: 4,
      structures: [
        { type: "spawn", x: 25, y: 25 },
        { type: "extension", x: 25, y: 26 },
        { type: "storage", x: 26, y: 25 },
        { type: "tower", x: 24, y: 25 },
      ],
      meta: { controller: { x: 20, y: 20 }, sources: [{ x: 15, y: 15 }] },
      extraUnknownKey: "ignored-safely",
    });
    const overlay = parseRampartOverlay({
      room: "flat",
      rcl: 4,
      name: "tight",
      structures: [
        { type: "rampart", x: 25, y: 25, hits: 100000 },
        { type: "constructedWall", x: 23, y: 25, hits: 50000 },
      ],
      meta: { note: "ignored" },
    });
    const applied = applyBaseStampAndOverlays(pool, base, "blue", [overlay]);
    const center = applied.rooms[0];
    const spawn = center.structures.find((s) => s.structureType === "spawn")!;
    assert.equal(spawn.hits, C.SPAWN_HITS);
    assert.equal(spawn.store?.energy, C.SPAWN_ENERGY_CAPACITY);
    const ext = center.structures.find((s) => s.structureType === "extension")!;
    assert.equal(ext.store?.energy, C.EXTENSION_ENERGY_CAPACITY[4]);
    const tower = center.structures.find((s) => s.structureType === "tower")!;
    assert.equal(tower.store?.energy, C.TOWER_CAPACITY);
    const ramp = center.structures.find((s) => s.structureType === "rampart")!;
    assert.equal(ramp.hits, 100000);
    assert.equal(ramp.hitsMax, C.RAMPART_HITS_MAX[4]);
    const wall = center.structures.find((s) => s.structureType === "constructedWall")!;
    assert.equal(wall.hits, 50000);

    // Explicit store override is preserved on stamped structures
    const customBase = parseBaseStamp({
      room: "flat",
      rcl: 4,
      structures: [{ type: "tower", x: 24, y: 25, store: { energy: 123 } }],
    });
    const customApplied = applyBaseStampAndOverlays(pool, customBase, "blue");
    assert.equal(customApplied.rooms[0].structures.find((s) => s.structureType === "tower")!.store?.energy, 123);

    // Unknown map id
    const badMap = parseBaseStamp({ room: "no-such-map", rcl: 4, structures: [{ type: "spawn", x: 25, y: 25 }] });
    assert.throws(() => applyBaseStampAndOverlays(pool, badMap, "blue"), /Unknown map id/);

    // Structure on natural wall tile
    const onWall = parseBaseStamp({ room: "flat", rcl: 4, structures: [{ type: "spawn", x: 10, y: 10 }] });
    assert.throws(() => applyBaseStampAndOverlays(pool, onWall, "blue"), /natural wall tile/);

    // Exceeds CONTROLLER_STRUCTURES limit (2 spawns at RCL 4, limit is 1)
    const tooManySpawns = parseBaseStamp({
      room: "flat",
      rcl: 4,
      structures: [
        { type: "spawn", x: 25, y: 25 },
        { type: "spawn", x: 26, y: 25 },
      ],
    });
    assert.throws(() => applyBaseStampAndOverlays(pool, tooManySpawns, "blue"), /CONTROLLER_STRUCTURES/);

    // Overlay hits > max for RCL 4
    const overHits = parseRampartOverlay({
      room: "flat",
      rcl: 4,
      name: "too-strong",
      structures: [{ type: "rampart", x: 25, y: 25, hits: C.RAMPART_HITS_MAX[4] + 1 }],
    });
    assert.throws(() => applyBaseStampAndOverlays(pool, base, "blue", [overHits]), /exceeds max/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("siege-setup 3: deterministic snapshot save/load/restore resumes bit-identically", () => {
  const dir = makeTempDir("simlab-snap-");
  try {
    const buildWorld = () => {
      const w = createWorldState(12345, { enableInvaders: true, enableKeepers: false, enableDecay: true });
      w.factions["blue"] = createFactionState("blue", "Blue");
      w.factions["red"] = createFactionState("red", "Red");
      w.factions["blue"].rawMemory = JSON.stringify({ step: 1, tag: "alpha" });
      w.factions["blue"].segments[3] = "seg-data-hello";
      loadRoomBlueprint(w, generateStandardRoom("W2N2", 12345, "blue", 4));
      spawnCreepRecord(w, {
        name: "b1",
        ownerId: "blue",
        pos: { x: 20, y: 20, roomName: "W2N2" },
        body: ["move", "attack", "heal"],
      });
      spawnCreepRecord(w, {
        name: "r1",
        ownerId: "red",
        pos: { x: 21, y: 20, roomName: "W2N2" },
        body: ["move", "ranged_attack", "heal"],
      });
      return w;
    };

    const advance = (w: ReturnType<typeof createWorldState>, ticks: number) => {
      for (let i = 0; i < ticks; i++) {
        // Consume PRNG and IDs deterministically while ticking combat/decay
        if (w.time % 5 === 0) {
          w.rng();
          w.resources[w.ids.nextId()] = {
            id: `res_${w.time}`,
            pos: { x: 22, y: 22, roomName: "W2N2" },
            resourceType: "energy",
            amount: 10,
          };
        }
        const blueCreep = Object.values(w.creeps).find((c) => c.ownerId === "blue");
        const redCreep = Object.values(w.creeps).find((c) => c.ownerId === "red");
        if (blueCreep && redCreep) {
          w.intents.push({ factionId: "blue", kind: "attack", actorId: blueCreep.id, args: { targetId: redCreep.id }, seq: w.intentSeq++ });
          w.intents.push({ factionId: "red", kind: "ranged_attack", actorId: redCreep.id, args: { targetId: blueCreep.id }, seq: w.intentSeq++ });
        }
        resolveTick(w);
      }
    };

    const wCont = buildWorld();
    advance(wCont, 25);
    const snap = captureWorldSnapshot(wCont, { note: "tick25" });
    const snapPath = saveSnapshotFile(join(dir, "w25.json"), snap);
    advance(wCont, 35);

    const wResumed = restoreWorldSnapshot(loadSnapshotFile(snapPath));
    advance(wResumed, 35);

    assert.equal(wResumed.time, wCont.time);
    assert.equal(wResumed.rng.getState(), wCont.rng.getState());
    assert.equal(wResumed.ids.getCounter(), wCont.ids.getCounter());
    assert.equal(wResumed.factions["blue"].rawMemory, wCont.factions["blue"].rawMemory);
    assert.equal(wResumed.factions["blue"].segments[3], "seg-data-hello");
    const norm = (x: unknown) => JSON.parse(JSON.stringify(x));
    assert.deepEqual(norm(wResumed.creeps), norm(wCont.creeps));
    assert.deepEqual(norm(wResumed.structures), norm(wCont.structures));
    assert.deepEqual(norm(wResumed.resources), norm(wCont.resources));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("siege-setup 4: defender supply, remote income, cut_remote_income (same-tick cutoff), and closed mode", () => {
  const w = createWorldState(7, { enableInvaders: false, enableKeepers: false });
  w.factions["blue"] = createFactionState("blue", "Blue");
  loadRoomBlueprint(w, generateStandardRoom("W2N2", 7, "blue", 6));

  const storageId = w.ids.nextId();
  w.structures[storageId] = {
    id: storageId, structureType: "storage", ownerId: "blue",
    pos: { x: 24, y: 24, roomName: "W2N2" }, hits: C.STORAGE_HITS, hitsMax: C.STORAGE_HITS,
    store: { energy: 0 }, storeCapacity: C.STORAGE_CAPACITY, effects: [], notifyWhenAttacked: true,
  };
  const termId = w.ids.nextId();
  w.structures[termId] = {
    id: termId, structureType: "terminal", ownerId: "blue",
    pos: { x: 25, y: 24, roomName: "W2N2" }, hits: C.TERMINAL_HITS, hitsMax: C.TERMINAL_HITS,
    store: { energy: 0 }, storeCapacity: C.TERMINAL_CAPACITY, effects: [], notifyWhenAttacked: true,
  };
  const lab1 = w.ids.nextId();
  const lab2 = w.ids.nextId();
  w.structures[lab1] = {
    id: lab1, structureType: "lab", ownerId: "blue",
    pos: { x: 26, y: 24, roomName: "W2N2" }, hits: C.LAB_HITS, hitsMax: C.LAB_HITS,
    store: { energy: 0 }, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
  };
  w.structures[lab2] = {
    id: lab2, structureType: "lab", ownerId: "blue",
    pos: { x: 27, y: 24, roomName: "W2N2" }, hits: C.LAB_HITS, hitsMax: C.LAB_HITS,
    store: { energy: 0 }, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
  };

  // Object-form lab supply
  applyDefenderSupply(w, "W2N2", "blue", {
    storage: { energy: 50000 },
    terminal: { energy: 10000, G: 1000 },
    labs: { energy: 1000, XGH2O: 2000, XLHO2: 1500 },
  });
  assert.equal(w.structures[storageId].store.energy, 50000);
  assert.equal(w.structures[termId].store.G, 1000);
  assert.equal(w.structures[lab1].mineralType, "XGH2O");
  assert.equal(w.structures[lab1].store.XGH2O, 2000);
  assert.equal(w.structures[lab2].mineralType, "XLHO2");
  assert.equal(w.structures[lab2].store.XLHO2, 1500);

  // Array-form lab supply & overflow rejection
  assert.throws(
    () => applyDefenderSupply(w, "W2N2", "blue", { storage: { energy: C.STORAGE_CAPACITY + 1 } }),
    /exceeds capacity/,
  );
  applyDefenderSupply(w, "W2N2", "blue", { labs: [{ energy: 500 }, { energy: 750 }] });
  assert.equal(w.structures[lab1].store.energy, 500);
  assert.equal(w.structures[lab2].store.energy, 750);

  // Remote income delivers on ticks 10, cuts BEFORE delivery on tick 20
  const sched = new EventScheduler({
    defaultRoomName: "W2N2",
    events: [{ tick: 20, kind: "cut_remote_income", roomName: "W2N2" }],
  });
  sched.addIncomeFromSupply("blue", "W2N2", {
    income: { kind: "remote", amount: 1000, interval: 10 },
  });
  const emptyDrivers = new Map<string, BotDriver>();
  for (let t = 1; t <= 30; t++) {
    w.time = t;
    sched.processTick(w, emptyDrivers);
  }
  assert.equal(sched.remoteIncomeActive, false);
  assert.equal(sched.remoteEnergyDelivered, 1000);
  assert.equal(w.structures[storageId].store.energy, 51000);

  // Closed income delivers 0
  const closedSched = new EventScheduler({ defaultRoomName: "W2N2" });
  closedSched.addIncomeFromSupply("blue", "W2N2", { income: { kind: "closed" } });
  for (let t = 1; t <= 20; t++) {
    w.time = t;
    closedSched.processTick(w, emptyDrivers);
  }
  assert.equal(closedSched.remoteEnergyDelivered, 0);

  // Towers / spawns / extensions supply
  const twId = w.ids.nextId();
  w.structures[twId] = {
    id: twId, structureType: "tower", ownerId: "blue",
    pos: { x: 22, y: 24, roomName: "W2N2" }, hits: C.TOWER_HITS, hitsMax: C.TOWER_HITS,
    store: { energy: 0 }, storeCapacity: C.TOWER_CAPACITY, effects: [], notifyWhenAttacked: true,
  };
  const exId = w.ids.nextId();
  w.structures[exId] = {
    id: exId, structureType: "extension", ownerId: "blue",
    pos: { x: 23, y: 24, roomName: "W2N2" }, hits: C.EXTENSION_HITS, hitsMax: C.EXTENSION_HITS,
    store: { energy: 0 }, storeCapacity: C.EXTENSION_ENERGY_CAPACITY[6], effects: [], notifyWhenAttacked: true,
  };
  const sp = Object.values(w.structures).find((s) => s.structureType === "spawn")!;
  sp.store.energy = 0;
  applyDefenderSupply(w, "W2N2", "blue", { towers: "full", spawns: 250, extensions: "full" });
  assert.equal(w.structures[twId].store.energy, C.TOWER_CAPACITY);
  assert.equal(sp.store.energy, 250);
  assert.equal(w.structures[exId].store.energy, C.EXTENSION_ENERGY_CAPACITY[6]);

  // parseStockFlag, parseIncomeFlag, mergeDefenderSupply
  const parsed = parseStockFlag(
    "storage.energy=500000,terminal.energy=50000,towers=full,spawn=full,extensions=full,labs=XUH2O:3000,XLHO2:3000",
  );
  assert.deepEqual(parsed, {
    storage: { energy: 500000 },
    terminal: { energy: 50000 },
    towers: "full",
    spawns: "full",
    extensions: "full",
    labs: { XUH2O: 3000, XLHO2: 3000 },
  });
  const parsedWithEnergy = parseStockFlag("labs=energy:2000;XGHO2:1500", parsed);
  assert.deepEqual(parsedWithEnergy.labs, { XUH2O: 3000, XLHO2: 3000, energy: 2000, XGHO2: 1500 });
  assert.deepEqual(parseIncomeFlag("closed"), { kind: "closed" });
  assert.deepEqual(parseIncomeFlag("remote: 1000 every 50 ticks"), { kind: "remote", amount: 1000, interval: 50 });
  assert.deepEqual(parseIncomeFlag("remote: 500/25 terminal"), { kind: "remote", amount: 500, interval: 25, target: "terminal" });
  const merged = mergeDefenderSupply({ storage: { energy: 10, G: 5 } }, { storage: { energy: 20 }, income: { kind: "closed" } });
  assert.deepEqual(merged, { storage: { energy: 20, G: 5 }, income: { kind: "closed" } });
  assert.throws(() => parseStockFlag("unknown=1"), /Unknown --stock key/);
  assert.throws(() => parseIncomeFlag("maybe: 10"), /Invalid --income/);
});

test("siege-setup 5: attacker spawn_wave places boosted creeps avoiding structures, reduces TTL, records cost, and waits past tick 1", async () => {
  const bp = generateStandardRoom("W2N2", 99, "blue", 4);
  // Place a constructedWall on (1,20) to verify wave avoids non-walkable structure
  bp.structures.push({ structureType: "constructedWall", x: 1, y: 20, hits: 10000 });
  const res = await runMatch({
    name: "wave-test",
    suite: "test",
    variantLabel: "wave",
    subtitle: "wave",
    roomName: "W2N2",
    seed: 99,
    maxTicks: 15,
    goal: "defense",
    executionMode: "auto",
    rooms: [bp],
    factions: [
      { id: "blue", username: "Blue", kind: "scripted", behavior: "tower_defender" },
      { id: "red", username: "Red", kind: "scripted", behavior: "raider_pack" },
    ],
    creeps: [],
    events: [
      {
        tick: 5,
        kind: "spawn_wave",
        ownerId: "red",
        edge: "left",
        travelDistance: 120,
        creeps: [
          {
            name: "att1",
            body: ["move", "attack"],
            boosts: { attack: "XUH2O" },
          },
          {
            name: "clm1",
            body: ["move", "claim"],
          },
        ],
      },
    ],
  });

  // Did not exit early on tick 1 when creeps: []
  assert.equal(res.ticksRun, 15);
  assert.ok(res.attackerSupplyCost);
  // att1: move(50)+attack(80)=130 + boost 20; clm1: move(50)+claim(600)=650
  assert.equal(res.attackerSupplyCost!.bodyEnergy, 780);
  assert.equal(res.attackerSupplyCost!.boostEnergy, 20);
  assert.equal(res.attackerSupplyCost!.energy, 800);
  assert.equal(res.attackerSupplyCost!.compounds.XUH2O, 30);
  assert.equal(res.attackerSupplyCost!.wavesSpawned, 1);
  assert.equal(res.attackerSupplyCost!.creepsSpawned, 2);

  // Direct TTL check via EventScheduler
  const w = createWorldState(11);
  w.factions["red"] = createFactionState("red", "Red");
  loadRoomBlueprint(w, bp);
  const sched = new EventScheduler({
    defaultRoomName: "W2N2",
    events: [
      {
        tick: 1,
        kind: "spawn_wave",
        ownerId: "red",
        edge: "left",
        travelDistance: 100,
        creeps: [
          { name: "w_att", body: ["move", "attack"], boosts: { attack: "XUH2O" } },
          { name: "w_clm", body: ["move", "claim"] },
        ],
      },
    ],
  });
  sched.processTick(w, new Map());
  const att = Object.values(w.creeps).find((c) => c.name === "w_att")!;
  const clm = Object.values(w.creeps).find((c) => c.name === "w_clm")!;
  assert.equal(att.ticksToLive, C.CREEP_LIFE_TIME - 100);
  assert.equal(clm.ticksToLive, C.CREEP_CLAIM_LIFE_TIME - 100);
  assert.ok(!(att.pos.x === 1 && att.pos.y === 20), "must not spawn on wall");
  assert.ok(!(clm.pos.x === 1 && clm.pos.y === 20), "must not spawn on wall");
});

test("siege-setup 6: scripted console & flag events (both kind and shorthand forms) work in fast and vm modes", async () => {
  const dir = makeTempDir("simlab-evbot-");
  try {
    const botFile = join(dir, "main.js");
    writeFileSync(
      botFile,
      `
      globalThis.orderTarget = null;
      globalThis.setOrder = function(room) {
        globalThis.orderTarget = room;
        Memory.order = room;
        return "ok:" + room;
      };
      module.exports.loop = function() {
        Memory.seenFlags = Object.keys(Game.flags).sort();
        Memory.lastOrder = globalThis.orderTarget;
        Memory.lastTick = Game.time;
      };
      `,
      "utf8",
    );

    for (const mode of ["fast", "vm"] as const) {
      const res = await runMatch({
        name: `ev-${mode}`,
        suite: "test",
        variantLabel: mode,
        subtitle: mode,
        roomName: "W2N2",
        seed: 55,
        maxTicks: 4,
        goal: "economy",
        executionMode: mode,
        rooms: [generateStandardRoom("W2N2", 55, "blue", 3)],
        factions: [
          { id: "blue", username: "Blue", kind: "cjs", botPath: botFile },
        ],
        creeps: [],
        events: [
          { tick: 2, seat: "blue", console: "setOrder('W2N3')" },
          { tick: 2, seat: "blue", flag: { name: "raid1", room: "W2N2", x: 15, y: 15, color: C.COLOR_RED } },
          { tick: 3, kind: "console", seat: "blue", console: "Memory.extra = Memory.seenFlags.join(','); 'done'" },
          { tick: 3, kind: "flag", seat: "blue", flag: { name: "raid2", room: "W2N2", x: 16, y: 16, color: C.COLOR_BLUE } },
        ],
      });
      assert.equal(res.executionMode, mode);
      assert.equal(res.errors.length, 0, `unexpected errors in ${mode}: ${res.errors.join("; ")}`);
      assert.equal(res.consoleResults!.length, 2);
      assert.equal(res.consoleResults![0].ok, true);
      assert.equal(res.consoleResults![0].value, "ok:W2N3");
      assert.equal(res.consoleResults![1].ok, true);
      assert.equal(res.consoleResults![1].value, "done");
      assert.equal(res.botErrors.length, 0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("siege-setup 7: multi-seat isolation (identical bundle in 2 seats, empty Memory, zero leaks, deterministic)", async () => {
  const dir = makeTempDir("simlab-iso-");
  try {
    const botFile = join(dir, "main.js");
    writeFileSync(
      botFile,
      `
      if (globalThis.seatSecret === undefined) {
        globalThis.seatSecret = null;
      }
      module.exports.loop = function() {
        if (Game.time === 1) {
          Memory.initKeys = Object.keys(Memory);
          Memory.enumLeaks = Object.keys(globalThis).filter((k) => /^__sim/i.test(k));
          Memory.sawOther = globalThis.seatSecret !== null;
        }
        if (Game.time === 2 && Game.flags.tagA) {
          globalThis.seatSecret = "only-A";
          Memory.mine = "A";
        }
        if (Game.time === 3) {
          Memory.secret = globalThis.seatSecret;
          Memory.flagNames = Object.keys(Game.flags).sort();
        }
      };
      `,
      "utf8",
    );

    const runOnce = async () =>
      runMatch({
        name: "iso",
        suite: "test",
        variantLabel: "iso",
        subtitle: "iso",
        roomName: "W2N2",
        seed: 77,
        maxTicks: 4,
        goal: "arena",
        executionMode: "auto",
        rooms: [generateStandardRoom("W2N2", 77, "seatA", 3)],
        factions: [
          { id: "seatA", username: "SeatA", kind: "cjs", botPath: botFile },
          { id: "seatB", username: "SeatB", kind: "cjs", botPath: botFile },
        ],
        creeps: [],
        events: [
          { tick: 2, seat: "seatA", flag: { name: "tagA", room: "W2N2", x: 10, y: 10, color: C.COLOR_RED } },
          { tick: 2, seat: "seatB", console: "Memory.bCheck = (typeof seatSecret === 'undefined' ? 'undef' : seatSecret)" },
          { tick: 4, seat: "seatA", console: "Memory.aCheck = Memory.secret + '|' + Memory.flagNames.join(',') + '|' + Memory.initKeys.length + '|' + Memory.enumLeaks.length" },
          { tick: 4, seat: "seatB", console: "Memory.bAfter = String(globalThis.seatSecret) + '|' + Object.keys(Game.flags).length + '|' + Memory.sawOther" },
        ],
      });

    const r1 = await runOnce();
    const r2 = await runOnce();
    assert.equal(r1.executionMode, "vm");
    assert.equal(r1.errors.length, 0, r1.errors.join("; "));
    assert.equal(r1.consoleResults![1].value, "only-A|tagA|0|0");
    assert.equal(r1.consoleResults![2].value, "null|0|false");
    assert.deepEqual(
      r1.consoleResults!.map((c) => c.value),
      r2.consoleResults!.map((c) => c.value),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("siege-setup 8: api-report records missing and stubbed APIs without false positives, normal runs stay unwrapped", () => {
  const dir = makeTempDir("simlab-apirep-");
  try {
    const botFile = join(dir, "main.js");
    writeFileSync(
      botFile,
      `
      module.exports.loop = function() {
        void Game.getObjectsById;
        void Game.cpu.setShardLimits;
        void Game.cpu.unlock;
        Game.cpu.halt();
        Game.map.getRoomStatus("W2N2");
        RawMemory.setPublicSegments([1]);
        const room = Object.values(Game.rooms)[0];
        if (room) {
          void room.storage;
          void room.terminal;
          void room.nonExistentHelper;
        }
      };
      `,
      "utf8",
    );

    const rep = runApiReport({ botPath: botFile, ticks: 2, seed: 42, rcl: 4, mode: "vm" });
    assert.equal(rep.botErrors.length, 0);
    const find = (target: string, member: string) => rep.entries.find((e) => e.target === target && e.member === member);

    const go = find("Game", "getObjectsById");
    assert.ok(go && go.kind === "missing" && go.count === 2 && go.firstStackLine.length > 0);
    const ssl = find("Game.cpu", "setShardLimits");
    assert.ok(ssl && ssl.kind === "missing" && ssl.count === 2);
    const unl = find("Game.cpu", "unlock");
    assert.ok(unl && unl.kind === "missing" && unl.count === 2);
    const halt = find("Game.cpu", "halt");
    assert.ok(halt && halt.kind === "stub" && halt.count === 2);
    assert.equal(find("Game.map", "getRoomStatus"), undefined, "getRoomStatus is now implemented, not a stub");
    assert.equal(find("RawMemory", "setPublicSegments"), undefined, "setPublicSegments is now implemented, not a stub");
    const rMiss = find("Room", "nonExistentHelper");
    assert.ok(rMiss && rMiss.kind === "missing" && rMiss.count === 2);
    assert.equal(find("Room", "storage"), undefined, "absent room.storage must not false-positive");
    assert.equal(find("Room", "terminal"), undefined, "absent room.terminal must not false-positive");
    assert.deepEqual(rep.achievements, {
      creepsSpawned: 0,
      energyHarvested: 0,
      controllerLevel: 4,
      controllerProgress: 0,
      roomsEntered: 0,
      roomsEnteredList: [],
    });

    // Active bot that spawns, harvests, and walks north into neighbor room W2N3 in the 3x3 sector
    const activeBot = join(dir, "active.js");
    writeFileSync(
      activeBot,
      `
      module.exports.loop = function() {
        const room = Game.rooms["W2N2"];
        if (room) {
          const spawns = room.find(FIND_MY_SPAWNS);
          if (spawns[0] && !spawns[0].spawning && !Game.creeps.w1) {
            spawns[0].spawnCreep([WORK, CARRY, MOVE], "w1");
          }
          if (spawns[0] && !spawns[0].spawning && Game.creeps.w1 && !Game.creeps.s1) {
            spawns[0].spawnCreep([MOVE], "s1");
          }
        }
        const w1 = Game.creeps.w1;
        if (w1) {
          const src = w1.pos.findClosestByRange(FIND_SOURCES);
          if (src && w1.harvest(src) === ERR_NOT_IN_RANGE) w1.moveTo(src);
        }
        const s1 = Game.creeps.s1;
        if (s1 && s1.pos.roomName === "W2N2") {
          s1.moveTo(new RoomPosition(25, 0, "W2N2"));
        }
      };
      `,
      "utf8",
    );
    const activeRep = runApiReport({ botPath: activeBot, ticks: 120, seed: 42, rcl: 4, mode: "vm" });
    assert.equal(activeRep.botErrors.length, 0);
    assert.ok(activeRep.achievements.creepsSpawned >= 2, `expected >=2 spawned, got ${activeRep.achievements.creepsSpawned}`);
    assert.ok(activeRep.achievements.energyHarvested > 0, `expected energy harvested > 0`);
    assert.ok(activeRep.achievements.roomsEntered >= 2, `expected scout to enter neighbor room: ${JSON.stringify(activeRep.achievements.roomsEnteredList)}`);
    assert.ok(activeRep.achievements.roomsEnteredList.includes("W2N2"));
    assert.ok(activeRep.achievements.roomsEnteredList.includes("W2N3"));

    // Verify normal realm without apiTracker does not record/wrap missing properties
    const w = createWorldState(1);
    w.factions["blue"] = createFactionState("blue", "Blue");
    loadRoomBlueprint(w, generateStandardRoom("W2N2", 1, "blue", 3));
    const realm = createScreepsRealm({
      factionId: "blue",
      getWorld: () => w,
      emitIntent: () => {},
    });
    const ctx = realm.buildTickContext({
      visibleRooms: new Set(["W2N2"]),
      tickStartMs: 0,
      getNowMs: () => 0,
    });
    assert.equal(ctx.Game.time, 1);
    assert.equal(Object.prototype.toString.call(ctx.Game), "[object Object]");
    assert.equal(Object.getOwnPropertyDescriptor(ctx.Game, "time")?.enumerable, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("siege-setup 9: opponents manifest validation, clean env stripping, --offline refusal, local git fixture fetch/cache/tamper, and fast-mode refusal", () => {
  const entries = listOpponents(DEFAULT_OPPONENTS_MANIFEST);
  assert.equal(entries.length, 6);
  for (const e of entries) {
    assert.ok(e.url.startsWith("https://"));
    assert.match(e.commit, /^[0-9a-f]{40}$/);
    assert.equal(e.holdout, isHoldoutId(e.name));
  }

  // Reject unsafe URLs, short commits, and path traversal
  const validSha = "a".repeat(40);
  assert.throws(() => validateOpponentEntry({ name: "bad1", url: "git://example.com/a.git", commit: validSha, licence: "MIT", bundlePath: "main.js", buildSteps: [] }), /HTTPS/);
  assert.throws(() => validateOpponentEntry({ name: "bad2", url: "ssh://git@example.com/a.git", commit: validSha, licence: "MIT", bundlePath: "main.js", buildSteps: [] }), /HTTPS/);
  assert.throws(() => validateOpponentEntry({ name: "bad3", url: "https://example.com/a.git", commit: "deadbeef", licence: "MIT", bundlePath: "main.js", buildSteps: [] }), /40-char/);
  assert.throws(() => validateOpponentEntry({ name: "bad4", url: "https://example.com/a.git", commit: validSha, licence: "MIT", bundlePath: "../escape.js", buildSteps: [] }), /escapes|invalid/);

  // Fast mode refuses opponent seats
  assert.throws(() => resolveExecutionMode("fast", 1, true), /refused in fast/i);
  assert.equal(resolveExecutionMode("auto", 1, true), "vm");

  // Clean env strips sensitive variables and isolates HOME
  const clean = buildCleanChildEnv("/tmp/fake-home", true, {
    PATH: "/usr/bin",
    GITHUB_TOKEN: "secret1",
    SCREEPS_TOKEN: "secret2",
    API_KEY: "secret3",
    MY_SECRET: "secret4",
    DB_PASSWORD: "secret5",
    NPM_AUTH: "secret6",
    HTTPS_PROXY: "http://proxy:8080",
    NODE_ENV: "test",
  });
  assert.equal(clean.HOME, "/tmp/fake-home");
  assert.equal(clean.NPM_CONFIG_USERCONFIG, "/tmp/fake-home/.npmrc");
  assert.equal(clean.GIT_CONFIG_GLOBAL, "/tmp/fake-home/.gitconfig");
  assert.equal(clean.HTTPS_PROXY, "http://proxy:8080");
  for (const forbidden of ["GITHUB_TOKEN", "SCREEPS_TOKEN", "API_KEY", "MY_SECRET", "DB_PASSWORD", "NPM_AUTH"]) {
    assert.equal(clean[forbidden], undefined, `expected ${forbidden} to be stripped`);
  }

  // Local git repo fixture (100% offline with allowFileUrlForTest: true)
  const dir = makeTempDir("simlab-opp-");
  try {
    const repoDir = join(dir, "fixture-repo");
    const cacheDir = join(dir, "cache");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "main.js"), "module.exports.loop = function() {};\n", "utf8");
    const git = (args: string[]) => {
      const r = spawnSync("git", args, { cwd: repoDir, encoding: "utf8" });
      assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
      return r.stdout.trim();
    };
    git(["init"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    git(["add", "main.js"]);
    git(["commit", "-m", "init"]);
    const sha = git(["rev-parse", "HEAD"]);

    const manifestPath = join(dir, "opponents.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({
        opponents: [
          {
            name: "fixture-bot",
            url: pathToFileURL(repoDir).href,
            commit: sha,
            licence: "MIT",
            bundlePath: "main.js",
            buildSteps: [],
            needsInstallScripts: false,
            attacksOnItsOwn: false,
            howToAttack: "test",
          },
        ],
      }),
      "utf8",
    );

    // Offline fails when uncached
    assert.throws(
      () => ensureOpponentCached("fixture-bot", { manifestPath, cacheDir, offline: true, allowFileUrlForTest: true }),
      /not cached/,
    );

    // First fetch clones pinned commit, prints licence, writes meta.json
    const logs: string[] = [];
    const first = ensureOpponentCached("fixture-bot", {
      manifestPath,
      cacheDir,
      allowFileUrlForTest: true,
      onLog: (m) => logs.push(m),
    });
    assert.equal(first.fromCache, false);
    assert.ok(logs.some((l) => l.includes("MIT")), "must print licence on fetch");
    assert.ok(existsSync(join(first.cacheDir, "meta.json")));
    assert.ok(readFileSync(first.bundlePath, "utf8").includes("module.exports.loop"));

    // Second call hits cache
    const second = ensureOpponentCached("fixture-bot", {
      manifestPath,
      cacheDir,
      offline: true,
      allowFileUrlForTest: true,
    });
    assert.equal(second.fromCache, true);
    assert.equal(second.sha256, first.sha256);

    // Tampered bundle is caught by SHA-256 verification
    writeFileSync(first.bundlePath, "module.exports.loop = function() { /* tampered */ };\n", "utf8");
    assert.throws(
      () => ensureOpponentCached("fixture-bot", { manifestPath, cacheDir, offline: true, allowFileUrlForTest: true }),
      /SHA-256 mismatch/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("siege-setup 10: stamped run overrides suite roomName, records loadedStamp metadata, and snapshots both stamped room and attacked neighbor", async () => {
  const dir = makeTempDir("simlab-stamp-snap-");
  try {
    const plain = "0".repeat(2500);
    writeFileSync(join(dir, "flat-terrain.json"), JSON.stringify({ room: "flat", terrain: plain }), "utf8");
    const baseFile = join(dir, "base.json");
    writeFileSync(
      baseFile,
      JSON.stringify({
        room: "flat",
        rcl: 4,
        structures: [
          { type: "spawn", x: 25, y: 25 },
          { type: "tower", x: 24, y: 25 },
          { type: "storage", x: 26, y: 25 },
        ],
        meta: { controller: { x: 20, y: 20 }, sources: [{ x: 15, y: 15 }] },
      }),
      "utf8",
    );
    const overlayFile = join(dir, "ramparts.json");
    writeFileSync(
      overlayFile,
      JSON.stringify({
        room: "flat",
        rcl: 4,
        name: "box-overlay",
        structures: [{ type: "rampart", x: 25, y: 25, hits: 100000 }],
      }),
      "utf8",
    );
    const snapDir = join(dir, "snaps");
    const res = await runMatch(
      {
        name: "stamp-snap",
        suite: "test",
        variantLabel: "stamp-snap",
        subtitle: "stamp-snap",
        roomName: "W5N5",
        seed: 12,
        maxTicks: 4,
        goal: "defense",
        executionMode: "auto",
        rooms: [generateStandardRoom("W5N5", 12, "blue", 4)],
        base: baseFile,
        ramparts: overlayFile,
        terrainDir: dir,
        mapPoolPath: join(dir, "missing-pool.json"),
        factions: [
          { id: "blue", username: "Blue", kind: "scripted", behavior: "tower_defender" },
          { id: "red", username: "Red", kind: "scripted", behavior: "raider_pack" },
        ],
        creeps: [],
        events: [
          {
            tick: 1,
            kind: "spawn_wave",
            ownerId: "red",
            roomName: "W2N3",
            creeps: [{ name: "nb_raider", body: ["move", "attack"], x: 25, y: 25 }],
          },
        ],
      },
      { snapshotEvery: 2, snapshotsDir: snapDir },
    );

    assert.equal(res.roomName, "W2N2");
    assert.ok(res.loadedStamp);
    assert.equal(res.loadedStamp!.mapId, "flat");
    assert.equal(res.loadedStamp!.centerRoom, "W2N2");
    assert.equal(res.loadedStamp!.rcl, 4);
    assert.equal(res.loadedStamp!.baseFile, baseFile);
    assert.deepEqual(res.loadedStamp!.overlayNames, ["box-overlay"]);
    assert.equal(res.loadedStamp!.structureCounts.spawn, 1);
    assert.equal(res.loadedStamp!.structureCounts.tower, 1);
    assert.equal(res.loadedStamp!.structureCounts.storage, 1);
    assert.equal(res.loadedStamp!.structureCounts.rampart, 1);
    assert.equal(res.loadedStamp!.structureCounts.controller, 1);
    const finalStats = JSON.parse(res.finalStatsJson);
    assert.deepEqual(finalStats.loadedStamp, res.loadedStamp);

    const snappedRooms = new Set(res.snapshots.map((s) => s.roomName));
    assert.ok(snappedRooms.has("W2N2"), "must snapshot stamped center room W2N2");
    assert.ok(snappedRooms.has("W2N3"), "must snapshot attacked neighbor room W2N3");
    assert.ok(!snappedRooms.has("W5N5"), "must NOT snapshot overridden suite room W5N5");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("siege-setup 11: Game.map.getRoomStatus and isRoomAvailable handle world rooms, scenario overrides, closed out-of-world, and invalid names", () => {
  const w = createWorldState(1);
  w.factions["blue"] = createFactionState("blue", "Blue");
  const bp1 = generateStandardRoom("W2N2", 1, "blue", 3);
  const bp2 = generateStandardRoom("W2N3", 2, undefined, 0);
  bp2.status = { status: "novice", timestamp: 123456 };
  const bp3 = generateStandardRoom("W2N1", 3, undefined, 0);
  bp3.status = { status: "closed", timestamp: null };
  loadRoomBlueprint(w, bp1);
  loadRoomBlueprint(w, bp2);
  loadRoomBlueprint(w, bp3);

  const realm = createScreepsRealm({ factionId: "blue", getWorld: () => w, emitIntent: () => {} });
  const ctx = realm.buildTickContext({ visibleRooms: new Set(["W2N2"]), tickStartMs: 0, getNowMs: () => 0 });
  const map = ctx.Game.map;

  assert.deepEqual(map.getRoomStatus("W2N2"), { status: "normal", timestamp: null });
  assert.equal(map.isRoomAvailable("W2N2"), true);
  assert.deepEqual(map.getRoomStatus("W2N3"), { status: "novice", timestamp: 123456 });
  assert.equal(map.isRoomAvailable("W2N3"), true);
  assert.deepEqual(map.getRoomStatus("W2N1"), { status: "closed", timestamp: null });
  assert.equal(map.isRoomAvailable("W2N1"), false);
  assert.deepEqual(map.getRoomStatus("E50S50"), { status: "closed", timestamp: null });
  assert.equal(map.isRoomAvailable("E50S50"), false);
  assert.equal(map.getRoomStatus("invalid_room"), undefined);
  assert.equal(map.isRoomAvailable("invalid_room"), false);
});

test("siege-setup 12: RawMemory public and foreign segments sync between seats and enforce visibility", async () => {
  const dir = makeTempDir("simlab-fseg-");
  try {
    const botA = join(dir, "botA.js");
    const botB = join(dir, "botB.js");
    writeFileSync(
      botA,
      `
      module.exports.loop = function() {
        if (Game.time === 1) {
          RawMemory.segments[99] = "ally-beacon-v1";
          RawMemory.segments[98] = "secret-private";
          RawMemory.setPublicSegments([99]);
          RawMemory.setDefaultPublicSegment(99);
        }
        if (Game.time === 4) {
          RawMemory.setPublicSegments([]);
        }
      };
      `,
      "utf8",
    );
    writeFileSync(
      botB,
      `
      module.exports.loop = function() {
        if (Game.time === 1) {
          RawMemory.setActiveForeignSegment("SeatA");
        } else if (Game.time === 2) {
          Memory.t2 = RawMemory.foreignSegment;
          RawMemory.setActiveForeignSegment("SeatA", 98);
        } else if (Game.time === 3) {
          Memory.t3 = RawMemory.foreignSegment;
          RawMemory.setActiveForeignSegment("SeatA", 99);
        } else if (Game.time === 4) {
          Memory.t4 = RawMemory.foreignSegment;
        } else if (Game.time === 5) {
          Memory.t5 = RawMemory.foreignSegment;
        }
      };
      `,
      "utf8",
    );

    const res = await runMatch({
      name: "foreign-seg",
      suite: "test",
      variantLabel: "fseg",
      subtitle: "fseg",
      roomName: "W2N2",
      seed: 19,
      maxTicks: 6,
      goal: "arena",
      executionMode: "vm",
      rooms: [generateStandardRoom("W2N2", 19, "seatA", 3)],
      factions: [
        { id: "seatA", username: "SeatA", kind: "cjs", botPath: botA },
        { id: "seatB", username: "SeatB", kind: "cjs", botPath: botB },
      ],
      creeps: [],
      events: [
        { tick: 6, seat: "seatB", console: "JSON.stringify({ t2: Memory.t2, t3: Memory.t3, t4: Memory.t4, t5: Memory.t5 })" },
      ],
    });
    assert.equal(res.errors.length, 0, res.errors.join("; "));
    const out = JSON.parse(res.consoleResults![0].value);
    assert.deepEqual(out.t2, { username: "SeatA", id: 99, data: "ally-beacon-v1" });
    assert.equal(out.t3, null);
    assert.deepEqual(out.t4, { username: "SeatA", id: 99, data: "ally-beacon-v1" });
    assert.equal(out.t5, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
