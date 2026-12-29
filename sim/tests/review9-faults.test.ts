import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import { classifyRoomType, formatRoomName, parseRoomName } from "../engine/coords.ts";
import { createFactionState, createWorldState, ensureRoom, spawnCreepRecord } from "../engine/worldState.ts";
import { encodeTerrain, type RoomBlueprint } from "../maps/mapGenerator.ts";
import { importMapFromScreeps } from "../maps/mapImporter.ts";
import { runMatch } from "../runner/matchRunner.ts";
import { FastRealmDriver, VmSandboxDriver } from "../runtime/botDrivers.ts";
import { ApiReportTracker } from "../tools/apiReport.ts";

function makeOpenRoom(
  roomName: string,
  structures: RoomBlueprint["structures"],
  opts?: { closedBorders?: boolean; controllerPos?: { x: number; y: number }; controllerLevel?: number; controllerOwner?: string },
): RoomBlueprint {
  const terrain = new Uint8Array(2500);
  if (opts?.closedBorders) {
    for (let i = 0; i < 50; i++) {
      terrain[i] = 1;
      terrain[49 * 50 + i] = 1;
      terrain[i * 50] = 1;
      terrain[i * 50 + 49] = 1;
    }
  }
  const cPos = opts?.controllerPos ?? { x: 40, y: 40 };
  const ctrl = {
    x: cPos.x,
    y: cPos.y,
    level: opts?.controllerLevel ?? 6,
    ownerId: opts?.controllerOwner ?? "blue",
  };
  return {
    roomName,
    roomType: "normal",
    terrainEncoded: encodeTerrain(terrain),
    sources: [{ x: 10, y: 40, energyCapacity: 3000 }],
    minerals: [{ x: 40, y: 10, mineralType: "H", mineralAmount: 50000, density: 2 }],
    structures: [
      { structureType: "controller", x: cPos.x, y: cPos.y, ownerId: ctrl.ownerId, level: ctrl.level },
      ...structures,
    ],
  };
}

function makeClosedRingStructures(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  hits: number,
  ownerId = "blue",
): RoomBlueprint["structures"] {
  const out: RoomBlueprint["structures"] = [];
  for (let x = x1; x <= x2; x++) {
    out.push({ structureType: "rampart", x, y: y1, ownerId, hits, hitsMax: C.RAMPART_HITS_MAX[8] });
    out.push({ structureType: "rampart", x, y: y2, ownerId, hits, hitsMax: C.RAMPART_HITS_MAX[8] });
  }
  for (let y = y1 + 1; y < y2; y++) {
    out.push({ structureType: "rampart", x: x1, y, ownerId, hits, hitsMax: C.RAMPART_HITS_MAX[8] });
    out.push({ structureType: "rampart", x: x2, y, ownerId, hits, hitsMax: C.RAMPART_HITS_MAX[8] });
  }
  return out;
}

describe("Review 9 Fault 2 — hits/hitsMax undefined on indestructible objects", () => {
  it("reports undefined hits/hitsMax and ERR_INVALID_TARGET in both FastRealmDriver and VmSandboxDriver with no missing apiReport entries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r9-f2-"));
    try {
      const botPath = join(dir, "main.js");
      writeFileSync(
        botPath,
        `
module.exports.loop = function() {
  const enc = (v) => v === undefined ? "__UNDEF__" : v;
  const room = Game.rooms.W1N1;
  const ctrl = room.controller;
  const all = room.find(FIND_STRUCTURES);
  const byType = (t) => all.find((s) => s.structureType === t);
  const lair = byType(STRUCTURE_KEEPER_LAIR);
  const portal = byType(STRUCTURE_PORTAL);
  const spawn = byType(STRUCTURE_SPAWN);
  const tower = byType(STRUCTURE_TOWER);
  const rampart = byType(STRUCTURE_RAMPART);
  const wall = byType(STRUCTURE_WALL);
  const pb = byType(STRUCTURE_POWER_BANK);
  const core = byType(STRUCTURE_INVADER_CORE);
  const c = Game.creeps.tester;
  const src = room.find(FIND_SOURCES)[0];
  const min = room.find(FIND_MINERALS)[0];
  const dep = room.find(FIND_DEPOSITS)[0];
  const res = room.find(FIND_DROPPED_RESOURCES)[0];
  const tomb = room.find(FIND_TOMBSTONES)[0];
  const ruin = room.find(FIND_RUINS)[0];
  const site = room.find(FIND_CONSTRUCTION_SITES)[0];
  const flag = room.find(FIND_FLAGS)[0];
  const nuke = room.find(FIND_NUKES)[0];
  Memory.report = {
    ctrlHits: enc(ctrl.hits),
    ctrlHitsMax: enc(ctrl.hitsMax),
    ctrlHasHits: "hits" in ctrl,
    ctrlHasHitsMax: "hitsMax" in ctrl,
    lairHits: enc(lair.hits),
    lairHitsMax: enc(lair.hitsMax),
    portalHits: enc(portal.hits),
    portalHitsMax: enc(portal.hitsMax),
    nonStruct: [src, min, dep, res, tomb, ruin, site, flag, nuke].map((o) => ({ h: enc(o.hits), hm: enc(o.hitsMax) })),
    destructible: [spawn, tower, rampart, wall, pb, core].map((o) => ({ t: o.structureType, h: typeof o.hits, hm: typeof o.hitsMax })),
    errs: {
      destroyCtrl: ctrl.destroy(),
      attackCtrl: c.attack(ctrl),
      rangedPortal: c.rangedAttack(portal),
      dismantleLair: c.dismantle(lair),
      repairCtrl: c.repair(ctrl),
      towerAttackCtrl: tower.attack(ctrl),
      towerRepairCtrl: tower.repair(ctrl),
    },
  };
};
`,
        "utf8",
      );

      for (const mode of ["fast", "vm"] as const) {
        const w = createWorldState(7, { enableInvaders: false, enableKeepers: false, enableDecay: false });
        w.factions.blue = createFactionState("blue", "blue", { cpuLimit: 100 });
        w.factions.red = createFactionState("red", "red", { cpuLimit: 100 });
        ensureRoom(w, "W1N1");
        ensureRoom(w, "W0N1");
        w.sources.src1 = { id: "src1", pos: { x: 10, y: 10, roomName: "W1N1" }, energy: 3000, energyCapacity: 3000, ticksToRegeneration: 300, effects: [] };
        w.minerals.min1 = { id: "min1", pos: { x: 11, y: 10, roomName: "W1N1" }, mineralType: "H", mineralAmount: 50000, density: 2, ticksToRegeneration: 50000, effects: [] };
        w.deposits.dep1 = { id: "dep1", pos: { x: 12, y: 10, roomName: "W1N1" }, depositType: "metal", harvested: 0, cooldown: 0, lastCooldown: 0, ticksToDecay: 10000 };
        w.resources.res1 = { id: "res1", pos: { x: 13, y: 10, roomName: "W1N1" }, resourceType: "energy", amount: 50 };
        w.tombstones.tb1 = { id: "tb1", pos: { x: 14, y: 10, roomName: "W1N1" }, creepName: "dead", creepId: "d1", ownerId: "blue", deathTime: 0, ticksToDecay: 50, store: { energy: 10 } };
        w.ruins.ru1 = { id: "ru1", pos: { x: 15, y: 10, roomName: "W1N1" }, structureType: "extension", structureId: "e1", ownerId: "blue", destroyTime: 0, ticksToDecay: 50, store: { energy: 10 } };
        w.constructionSites.cs1 = { id: "cs1", ownerId: "blue", pos: { x: 16, y: 10, roomName: "W1N1" }, structureType: "road", progress: 0, progressTotal: 300 };
        w.flags.F1 = { id: "flag1", ownerId: "blue", name: "F1", pos: { x: 17, y: 10, roomName: "W1N1" }, color: 1, secondaryColor: 1 };
        w.nukes.nk1 = { id: "nk1", pos: { x: 18, y: 10, roomName: "W1N1" }, launchRoomName: "W0N1", ownerId: "red", timeToLand: 1000 };
        w.structures.ctrl1 = {
          id: "ctrl1", structureType: "controller", ownerId: "blue", pos: { x: 20, y: 20, roomName: "W1N1" },
          hits: 0, hitsMax: 0, level: 8, progress: 0, progressTotal: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
        };
        w.structures.lair1 = {
          id: "lair1", structureType: "keeperLair", ownerId: "Source Keeper", pos: { x: 21, y: 20, roomName: "W1N1" },
          hits: 0, hitsMax: 0, ticksToSpawn: 100, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
        };
        w.structures.port1 = {
          id: "port1", structureType: "portal", pos: { x: 21, y: 21, roomName: "W1N1" },
          hits: 0, hitsMax: 0, destination: { x: 25, y: 25, roomName: "W0N1" }, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
        };
        w.structures.sp1 = {
          id: "sp1", structureType: "spawn", ownerId: "blue", name: "Spawn1", pos: { x: 25, y: 25, roomName: "W1N1" },
          hits: 5000, hitsMax: 5000, store: { energy: 300 }, storeCapacity: 300, effects: [], notifyWhenAttacked: true,
        };
        w.structures.tw1 = {
          id: "tw1", structureType: "tower", ownerId: "blue", pos: { x: 24, y: 25, roomName: "W1N1" },
          hits: 3000, hitsMax: 3000, store: { energy: 1000 }, storeCapacity: 1000, effects: [], notifyWhenAttacked: true,
        };
        w.structures.rm1 = {
          id: "rm1", structureType: "rampart", ownerId: "blue", pos: { x: 25, y: 24, roomName: "W1N1" },
          hits: 10000, hitsMax: 300_000_000, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
        };
        w.structures.wl1 = {
          id: "wl1", structureType: "constructedWall", pos: { x: 26, y: 25, roomName: "W1N1" },
          hits: 10000, hitsMax: 300_000_000, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
        };
        w.structures.pb1 = {
          id: "pb1", structureType: "powerBank", pos: { x: 27, y: 25, roomName: "W1N1" },
          hits: C.POWER_BANK_HITS, hitsMax: C.POWER_BANK_HITS, power: 5000, store: { power: 5000 }, storeCapacity: 0, ticksToDecay: 5000, effects: [], notifyWhenAttacked: true,
        };
        w.structures.ic1 = {
          id: "ic1", structureType: "invaderCore", ownerId: "Invader", level: 0, pos: { x: 28, y: 25, roomName: "W1N1" },
          hits: C.INVADER_CORE_HITS, hitsMax: C.INVADER_CORE_HITS, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
        };
        const cr = spawnCreepRecord(w, {
          name: "tester", ownerId: "blue", pos: { x: 20, y: 21, roomName: "W1N1" },
          body: ["attack", "ranged_attack", "work", "carry", "move"],
        });
        cr.store.energy = 50;

        const tracker = new ApiReportTracker();
        const drv = mode === "fast"
          ? new FastRealmDriver({ factionId: "blue", botPath, world: w, quiet: true, apiTracker: tracker })
          : new VmSandboxDriver({ factionId: "blue", botPath, world: w, quiet: true, apiTracker: tracker });
        await drv.runTick(w);
        const raw = drv.flushMemory(w);
        const mem = JSON.parse(raw || "{}");
        drv.dispose();

        assert.ok(mem && mem.report, `${mode}: report missing`);
        const rep = mem.report;
        assert.equal(rep.ctrlHits, "__UNDEF__");
        assert.equal(rep.ctrlHitsMax, "__UNDEF__");
        assert.equal(rep.ctrlHasHits, true);
        assert.equal(rep.ctrlHasHitsMax, true);
        assert.equal(rep.lairHits, "__UNDEF__");
        assert.equal(rep.lairHitsMax, "__UNDEF__");
        assert.equal(rep.portalHits, "__UNDEF__");
        assert.equal(rep.portalHitsMax, "__UNDEF__");
        for (const o of rep.nonStruct) {
          assert.equal(o.h, "__UNDEF__");
          assert.equal(o.hm, "__UNDEF__");
        }
        for (const o of rep.destructible) {
          assert.equal(o.h, "number", `${mode}: ${o.t}.hits`);
          assert.equal(o.hm, "number", `${mode}: ${o.t}.hitsMax`);
        }
        assert.equal(rep.errs.destroyCtrl, C.ERR_INVALID_TARGET);
        assert.equal(rep.errs.attackCtrl, C.ERR_INVALID_TARGET);
        assert.equal(rep.errs.rangedPortal, C.ERR_INVALID_TARGET);
        assert.equal(rep.errs.dismantleLair, C.ERR_INVALID_TARGET);
        assert.equal(rep.errs.repairCtrl, C.ERR_INVALID_TARGET);
        assert.equal(rep.errs.towerAttackCtrl, C.ERR_INVALID_TARGET);
        assert.equal(rep.errs.towerRepairCtrl, C.ERR_INVALID_TARGET);

        const missingCtrlHits = tracker
          .getEntries()
          .filter(
            (e) =>
              e.kind === "missing" &&
              (e.member === "hits" || e.member === "hitsMax") &&
              (e.target === "StructureController" || e.target === "StructureKeeperLair" || e.target === "StructurePortal"),
          );
        assert.deepEqual(missingCtrlHits, [], `${mode}: Structure hits/hitsMax must not be flagged missing`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Review 9 Fault 3 — breachTick on closed-ring rampart layouts & recomputation", () => {
  it("stays null (held) on an open-ground closed ring with open exits when attackers roam outside without breaking ramparts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r9-f3a-"));
    try {
      const attackerBot = join(dir, "atk.js");
      writeFileSync(
        attackerBot,
        `
module.exports.loop = function() {
  for (const name in Game.creeps) {
    const c = Game.creeps[name];
    if (c.room.name !== "W2N2") {
      c.moveTo(new RoomPosition(19, 25, "W2N2"));
      continue;
    }
    const r = c.pos.findClosestByRange(FIND_HOSTILE_STRUCTURES, { filter: (s) => s.structureType === STRUCTURE_RAMPART });
    if (r) {
      if (c.pos.isNearTo(r)) c.attack(r);
      else c.moveTo(r);
    }
  }
};
`,
        "utf8",
      );
      const center = makeOpenRoom("W2N2", [
        { structureType: "spawn", x: 25, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
        ...makeClosedRingStructures(20, 20, 30, 30, 10_000_000),
      ]);
      const neighbor = makeOpenRoom("W1N2", [], { controllerOwner: undefined, controllerLevel: 0 });
      const res = await runMatch({
        name: "ring_open_held",
        suite: "siege",
        variantLabel: "ring",
        subtitle: "open exits",
        roomName: "W2N2",
        seed: 1,
        maxTicks: 80,
        goal: "defense",
        executionMode: "fast",
        rooms: [center, neighbor],
        factions: [
          { id: "blue", username: "Blue", kind: "scripted", behavior: "tower_only", safeModes: 0 },
          { id: "red", username: "Red", kind: "cjs", botPath: attackerBot },
        ],
        creeps: [
          { name: "ra1", ownerId: "red", roomName: "W1N2", x: 45, y: 25, body: ["attack", "move"] },
          { name: "ra2", ownerId: "red", roomName: "W1N2", x: 45, y: 26, body: ["attack", "move"] },
        ],
      });
      assert.equal(res.firstLineRampartLostTick, null);
      assert.equal(res.breachTick, null);
      assert.equal(res.outcome, "held");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stays null (held) on a closed-border single-room ring layout when no rampart falls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r9-f3b-"));
    try {
      const attackerBot = join(dir, "atk.js");
      writeFileSync(
        attackerBot,
        `
module.exports.loop = function() {
  for (const name in Game.creeps) {
    const c = Game.creeps[name];
    const r = c.pos.findClosestByRange(FIND_HOSTILE_STRUCTURES, { filter: (s) => s.structureType === STRUCTURE_RAMPART });
    if (r) {
      if (c.pos.isNearTo(r)) c.attack(r);
      else c.moveTo(r);
    }
  }
};
`,
        "utf8",
      );
      const room = makeOpenRoom(
        "W2N2",
        [
          { structureType: "spawn", x: 25, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
          ...makeClosedRingStructures(20, 20, 30, 30, 10_000_000),
        ],
        { closedBorders: true },
      );
      const res = await runMatch({
        name: "ring_closed_border_held",
        suite: "siege",
        variantLabel: "ring",
        subtitle: "closed border",
        roomName: "W2N2",
        seed: 1,
        maxTicks: 40,
        goal: "defense",
        executionMode: "fast",
        rooms: [room],
        factions: [
          { id: "blue", username: "Blue", kind: "scripted", behavior: "tower_only", safeModes: 0 },
          { id: "red", username: "Red", kind: "cjs", botPath: attackerBot },
        ],
        creeps: [
          { name: "rb1", ownerId: "red", roomName: "W2N2", x: 10, y: 25, body: ["attack", "move"] },
        ],
      });
      assert.equal(res.firstLineRampartLostTick, null);
      assert.equal(res.breachTick, null);
      assert.equal(res.outcome, "held");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps breachTick null when outer ring breaks in a double-ring layout, then fires when inner ring opens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r9-f3c-"));
    try {
      const attackerBot = join(dir, "atk.js");
      writeFileSync(
        attackerBot,
        `
module.exports.loop = function() {
  for (const name in Game.creeps) {
    const c = Game.creeps[name];
    const outer = Game.rooms.W2N2.lookForAt(LOOK_STRUCTURES, 18, 25).find((s) => s.structureType === STRUCTURE_RAMPART);
    if (outer) {
      if (c.pos.isNearTo(outer)) c.dismantle(outer);
      else c.moveTo(outer);
      continue;
    }
    const inner = Game.rooms.W2N2.lookForAt(LOOK_STRUCTURES, 22, 25).find((s) => s.structureType === STRUCTURE_RAMPART);
    if (inner && Game.time >= 15) {
      if (c.pos.isNearTo(inner)) c.dismantle(inner);
      else c.moveTo(inner);
    } else if (!c.pos.isEqualTo(20, 25)) {
      c.moveTo(20, 25);
    }
  }
};
`,
        "utf8",
      );
      const outer = makeClosedRingStructures(18, 18, 32, 32, 10_000_000).map((s) =>
        s.x === 18 && s.y === 25 ? { ...s, hits: 100 } : s,
      );
      const inner = makeClosedRingStructures(22, 22, 28, 28, 10_000_000).map((s) =>
        s.x === 22 && s.y === 25 ? { ...s, hits: 100 } : s,
      );
      const room = makeOpenRoom("W2N2", [
        { structureType: "spawn", x: 25, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
        ...outer,
        ...inner,
      ]);

      // Stop before tick 15: outer ring broke on tick 1 and creep walked inside the outer ring gap, inner intact -> null
      const resMid = await runMatch({
        name: "double_ring_mid",
        suite: "siege",
        variantLabel: "ring",
        subtitle: "outer broken",
        roomName: "W2N2",
        seed: 1,
        maxTicks: 10,
        goal: "defense",
        executionMode: "fast",
        rooms: [room],
        factions: [
          { id: "blue", username: "Blue", kind: "scripted", behavior: "tower_only", safeModes: 0 },
          { id: "red", username: "Red", kind: "cjs", botPath: attackerBot },
        ],
        creeps: [
          { name: "dm1", ownerId: "red", roomName: "W2N2", x: 17, y: 25, body: ["work", "work", "move"] },
        ],
      });
      assert.equal(resMid.firstLineRampartLostTick, 2);
      assert.equal(resMid.breachTick, null);
      assert.equal(resMid.outcome, "held");

      // Run past tick 15: inner ring breaks when Game.time >= 15 -> breachTick fires on that exact tick
      const resFull = await runMatch({
        name: "double_ring_full",
        suite: "siege",
        variantLabel: "ring",
        subtitle: "inner broken",
        roomName: "W2N2",
        seed: 1,
        maxTicks: 30,
        goal: "defense",
        executionMode: "fast",
        rooms: [room],
        factions: [
          { id: "blue", username: "Blue", kind: "scripted", behavior: "tower_only", safeModes: 0 },
          { id: "red", username: "Red", kind: "cjs", botPath: attackerBot },
        ],
        creeps: [
          { name: "dm1", ownerId: "red", roomName: "W2N2", x: 17, y: 25, body: ["work", "work", "move"] },
        ],
      });
      assert.equal(resFull.firstLineRampartLostTick, 2);
      assert.ok(resFull.breachTick != null && resFull.breachTick >= 16, `expected breachTick >= 16, got ${resFull.breachTick}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sets breachTick on the exact tick a single closed ring opens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r9-f3d-"));
    try {
      const attackerBot = join(dir, "atk.js");
      writeFileSync(
        attackerBot,
        `
module.exports.loop = function() {
  const c = Game.creeps.dm1;
  if (!c) return;
  const r = Game.rooms.W2N2.lookForAt(LOOK_STRUCTURES, 20, 25).find((s) => s.structureType === STRUCTURE_RAMPART);
  if (r && Game.time >= 5) c.dismantle(r);
};
`,
        "utf8",
      );
      const ring = makeClosedRingStructures(20, 20, 30, 30, 10_000_000).map((s) =>
        s.x === 20 && s.y === 25 ? { ...s, hits: 100 } : s,
      );
      const room = makeOpenRoom("W2N2", [
        { structureType: "spawn", x: 25, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
        ...ring,
      ]);
      const res = await runMatch({
        name: "single_ring_breach",
        suite: "siege",
        variantLabel: "ring",
        subtitle: "single open",
        roomName: "W2N2",
        seed: 1,
        maxTicks: 12,
        goal: "defense",
        executionMode: "fast",
        rooms: [room],
        factions: [
          { id: "blue", username: "Blue", kind: "scripted", behavior: "tower_only", safeModes: 0 },
          { id: "red", username: "Red", kind: "cjs", botPath: attackerBot },
        ],
        creeps: [
          { name: "dm1", ownerId: "red", roomName: "W2N2", x: 19, y: 25, body: ["work", "work", "move"] },
        ],
      });
      assert.equal(res.firstLineRampartLostTick, 6);
      assert.equal(res.breachTick, 6);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Review 9 Fault 4 — fixed-sector neutral room naming in import-map", () => {
  it("maps different sectors with identical intra-sector position to the same neutral center, preserves room types, and avoids real overlap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r9-f4-"));
    try {
      const makeMockFetch = () => {
        const plain = "0".repeat(2500);
        return (async (url: unknown) => {
          const s = String(url);
          if (s.includes("/api/auth/me")) {
            return { ok: true, status: 200, text: async () => "", json: async () => ({ _id: "u_self" }) };
          }
          if (s.includes("/api/game/room-terrain")) {
            return { ok: true, status: 200, text: async () => "", json: async () => ({ terrain: [{ terrain: plain }] }) };
          }
          if (s.includes("/api/game/room-objects")) {
            return { ok: true, status: 200, text: async () => "", json: async () => ({ objects: [] }) };
          }
          return { ok: false, status: 404, text: async () => "", json: async () => ({}) };
        }) as unknown as typeof fetch;
      };

      const runImport = async (center: string, size: number, tag: string) => {
        const outDir = join(dir, "maps", tag);
        const apiCacheDir = join(dir, "cache", tag);
        const res = await importMapFromScreeps({
          center,
          size,
          shard: "shard3",
          neutralId: tag,
          outDir,
          apiCacheDir,
          rateMs: 0,
          fetchImpl: makeMockFetch(),
        });
        return res;
      };

      const r1 = await runImport("E23S14", 3, "m1");
      const r2 = await runImport("E53S44", 3, "m2");
      assert.equal(r1.manifest.center, "W17N16");
      assert.equal(r2.manifest.center, "W17N16");

      for (const [res, realCenter] of [[r1, "E23S14"], [r2, "E53S44"]] as const) {
        const manifestText = readFileSync(res.manifestPath, "utf8");
        assert.ok(!manifestText.includes(realCenter));
        const roomsDir = join(res.outDir, "rooms");
        if (existsSync(roomsDir)) {
          for (const f of readdirSync(roomsDir)) {
            assert.ok(!readFileSync(join(roomsDir, f), "utf8").includes(realCenter));
          }
        }
      }

      const verifyRoomTypes = (res: Awaited<ReturnType<typeof runImport>>, realCenter: string, size: number) => {
        const half = (size - 1) / 2;
        const rc = parseRoomName(realCenter)!;
        const nc = parseRoomName(res.manifest.center)!;
        for (let dy = -half; dy <= half; dy++) {
          for (let dx = -half; dx <= half; dx++) {
            const realName = formatRoomName(rc.wx + dx, rc.wy + dy);
            const neutName = formatRoomName(nc.wx + dx, nc.wy + dy);
            assert.equal(
              res.manifest.rooms[neutName]?.roomType,
              classifyRoomType(realName),
              `${realCenter} -> ${res.manifest.center}: ${realName} vs ${neutName}`,
            );
          }
        }
      };

      const r3 = await runImport("W33N44", 5, "m3");
      assert.equal(r3.manifest.center, "W13N14");
      verifyRoomTypes(r3, "W33N44", 5);

      const r4 = await runImport("E19S19", 5, "m4");
      assert.equal(r4.manifest.center, "W11N11");
      verifyRoomTypes(r4, "E19S19", 5);

      // Overlap with W15N15 sector steps cleanly to W25N25 sector (W23N24)
      const r5 = await runImport("W13N14", 3, "m5");
      assert.equal(r5.manifest.center, "W23N24");
      verifyRoomTypes(r5, "W13N14", 3);
      assert.ok(!Object.keys(r5.manifest.rooms).includes("W13N14"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
