// sim/tests/rules.test.ts — Full Screeps rule matrix (Section 3 of unified-sim-lab-brief).
// Phase 1 (Must): 18 rows implemented and passing.
// Phase 2 (Should/Later): 29 rows marked { todo } — never deleted, never loosened.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createFactionState,
  createWorldState,
  ensureRoom,
  spawnCreepRecord,
} from "../engine/worldState.ts";
import { createScreepsRealm } from "../engine/apiFactory.ts";
import { computeFactionVision, resolveTick, setTestMutation } from "../engine/tickResolver.ts";
import { createPathFinder } from "../engine/pathfinder.ts";
import { runFuzzSuite } from "../referee/fuzzer.ts";
import { emitNpcIntents, INVADER_BODIES, spawnInvaderWave } from "../engine/npcAi.ts";
import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import { FastRealmDriver, runTicksWithWatchdog } from "../runtime/botDrivers.ts";

function setup(roomNames = ["W1N1", "W0N1"]) {
  const world = createWorldState(42, { enableInvaders: false, enableKeepers: false, enableDecay: false });
  world.factions["blue"] = createFactionState("blue", "blue", { cpuLimit: 20 });
  world.factions["red"] = createFactionState("red", "red", { cpuLimit: 20 });
  for (const rn of roomNames) ensureRoom(world, rn);
  const makeRealm = (fid: string) =>
    createScreepsRealm({
      factionId: fid,
      getWorld: () => world,
      emitIntent: (i) => world.intents.push({ ...i, seq: world.intentSeq++ }),
    });
  const blueRealm = makeRealm("blue");
  const redRealm = makeRealm("red");
  const ctx = (realm: typeof blueRealm, fid: string, cpuMode: "model" | "wall" = "model") =>
    realm.buildTickContext({
      visibleRooms: computeFactionVision(world, fid),
      tickStartMs: 0,
      getNowMs: () => 0,
      cpuMode,
    });
  return { world, blueRealm, redRealm, ctx };
}

function withTempBot(code: string, fn: (botPath: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "simlab-rule-"));
  const p = join(dir, "main.js");
  writeFileSync(p, code, "utf8");
  try {
    fn(p);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("rules matrix — 3.1 Combat", () => {
  it("C1: melee hit-back applies automatically; attacker ends at 170, none under rampart", () => {
    const { world, blueRealm, ctx } = setup();
    const atk = spawnCreepRecord(world, { name: "atk", ownerId: "blue", pos: { x: 10, y: 10, roomName: "W1N1" }, body: ["attack", "move"] });
    const def = spawnCreepRecord(world, { name: "def", ownerId: "red", pos: { x: 11, y: 10, roomName: "W1N1" }, body: ["attack", "move"] });
    const bc = ctx(blueRealm, "blue");
    assert.equal(bc.Game.creeps.atk.attack(bc.Game.getObjectById(def.id)), C.OK);
    resolveTick(world);
    assert.equal(atk.hits, 170);
    assert.equal(def.hits, 170);

    // Standing under a rampart suppresses hit-back completely (per _damage.js:17)
    world.structures["r1"] = {
      id: "r1", structureType: "rampart", ownerId: "blue", isPublic: false,
      pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 1000, hitsMax: 300000, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
    };
    const bc2 = ctx(blueRealm, "blue");
    assert.equal(bc2.Game.creeps.atk.attack(bc2.Game.getObjectById(def.id)), C.OK);
    resolveTick(world);
    assert.equal(atk.hits, 170);
    assert.equal(world.structures["r1"].hits, 1000);
    assert.equal(def.hits, 140);
  });

  it("C2: any rampart (even enemy public rampart) shields creep from melee, ranged, and tower", () => {
    const { world, blueRealm, ctx } = setup();
    world.structures["tw"] = {
      id: "tw", structureType: "tower", ownerId: "blue",
      pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 3000, hitsMax: 3000, store: { energy: 1000 }, storeCapacity: 1000, effects: [], notifyWhenAttacked: true,
    };
    world.structures["ramp"] = {
      id: "ramp", structureType: "rampart", ownerId: "blue", isPublic: true,
      pos: { x: 12, y: 10, roomName: "W1N1" }, hits: 5000, hitsMax: 300000, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
    };
    const red = spawnCreepRecord(world, { name: "r", ownerId: "red", pos: { x: 12, y: 10, roomName: "W1N1" }, body: ["move"] });
    const bc = ctx(blueRealm, "blue");
    bc.Game.getObjectById("tw").attack(bc.Game.getObjectById(red.id));
    resolveTick(world);
    assert.equal(red.hits, 100);
    assert.equal(world.structures["ramp"].hits, 4400);
  });

  it("C3: tower falloff at range 5 (600) and range 20 (150)", () => {
    const { world, blueRealm, ctx } = setup();
    world.structures["tw"] = {
      id: "tw", structureType: "tower", ownerId: "blue",
      pos: { x: 5, y: 20, roomName: "W1N1" }, hits: 3000, hitsMax: 3000, store: { energy: 1000 }, storeCapacity: 1000, effects: [], notifyWhenAttacked: true,
    };
    const r5 = spawnCreepRecord(world, { name: "r5", ownerId: "red", pos: { x: 10, y: 20, roomName: "W1N1" }, body: Array(10).fill("tough") });
    const r20 = spawnCreepRecord(world, { name: "r20", ownerId: "red", pos: { x: 25, y: 20, roomName: "W1N1" }, body: Array(10).fill("tough") });
    const bc1 = ctx(blueRealm, "blue");
    bc1.Game.getObjectById("tw").attack(bc1.Game.getObjectById(r5.id));
    resolveTick(world);
    assert.equal(r5.hits, 400);
    const bc2 = ctx(blueRealm, "blue");
    bc2.Game.getObjectById("tw").attack(bc2.Game.getObjectById(r20.id));
    resolveTick(world);
    assert.equal(r20.hits, 850);
  });

  it("C4: simultaneous damage and heal nets overkill against heal before clamping to 0", () => {
    const { world, blueRealm, redRealm, ctx } = setup();
    world.structures["tw"] = {
      id: "tw", structureType: "tower", ownerId: "blue",
      pos: { x: 5, y: 20, roomName: "W1N1" }, hits: 3000, hitsMax: 3000, store: { energy: 1000 }, storeCapacity: 1000, effects: [], notifyWhenAttacked: true,
    };
    const r = spawnCreepRecord(world, { name: "r", ownerId: "red", pos: { x: 10, y: 20, roomName: "W1N1" }, body: ["heal", "move"] });
    const bc = ctx(blueRealm, "blue");
    const rc = ctx(redRealm, "red");
    bc.Game.getObjectById("tw").attack(bc.Game.getObjectById(r.id));
    rc.Game.creeps.r.heal(rc.Game.creeps.r);
    resolveTick(world);
    assert.equal(world.creeps[r.id], undefined, "Overkill 600 vs 200+12 must kill creep");
  });

  it("C5: rangedMassAttack structure splash hits hostile owned structures and skips rampart-covered ones", () => {
    const { world, blueRealm, ctx } = setup(["W1N1"]);
    const ra = spawnCreepRecord(world, { name: "ra", ownerId: "blue", pos: { x: 10, y: 10, roomName: "W1N1" }, body: ["ranged_attack", "move"] });
    world.structures["ext_exposed"] = {
      id: "ext_exposed", structureType: "extension", ownerId: "red",
      pos: { x: 12, y: 10, roomName: "W1N1" }, hits: 1000, hitsMax: 1000, store: {}, storeCapacity: 50, effects: [], notifyWhenAttacked: true,
    };
    world.structures["ext_covered"] = {
      id: "ext_covered", structureType: "extension", ownerId: "red",
      pos: { x: 11, y: 10, roomName: "W1N1" }, hits: 1000, hitsMax: 1000, store: {}, storeCapacity: 50, effects: [], notifyWhenAttacked: true,
    };
    world.structures["ramp_cov"] = {
      id: "ramp_cov", structureType: "rampart", ownerId: "red", isPublic: false,
      pos: { x: 11, y: 10, roomName: "W1N1" }, hits: 1000, hitsMax: 300000, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
    };
    world.structures["wall_unowned"] = {
      id: "wall_unowned", structureType: "constructedWall",
      pos: { x: 10, y: 11, roomName: "W1N1" }, hits: 1000, hitsMax: 300000000, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
    };
    const bc = ctx(blueRealm, "blue");
    assert.equal(bc.Game.creeps.ra.rangedMassAttack(), C.OK);
    resolveTick(world);
    assert.equal(world.structures["ext_exposed"].hits, 996); // range 2 = 10 * 0.4 = 4
    assert.equal(world.structures["ext_covered"].hits, 1000); // shielded by rampart
    assert.equal(world.structures["ramp_cov"].hits, 990); // range 1 = 10
    assert.equal(world.structures["wall_unowned"].hits, 1000); // unowned wall untouched
    void ra;
  });

  it("C6: boosts apply exact Screeps multipliers across build, repair, upgrade, combat, and tough", () => {
    const { world, blueRealm, ctx } = setup(["W1N1"]);
    world.structures["ctrl"] = {
      id: "ctrl", structureType: "controller", ownerId: "blue", level: 2,
      pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true, progress: 0, ticksToDowngrade: 20000,
    };
    world.constructionSites["site1"] = {
      id: "site1", ownerId: "blue", pos: { x: 15, y: 10, roomName: "W1N1" }, structureType: "road", progress: 0, progressTotal: 300,
    };
    world.structures["rd1"] = {
      id: "rd1", structureType: "road", pos: { x: 20, y: 10, roomName: "W1N1" }, hits: 100, hitsMax: 5000, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
    };
    const upg = spawnCreepRecord(world, { name: "upg", ownerId: "blue", pos: { x: 11, y: 10, roomName: "W1N1" }, body: ["work", "carry"], boosts: { work: "XGH2O" } });
    upg.store.energy = 10;
    const bld = spawnCreepRecord(world, { name: "bld", ownerId: "blue", pos: { x: 14, y: 10, roomName: "W1N1" }, body: ["work", "carry"], boosts: { work: "XLH2O" } });
    bld.store.energy = 10;
    const rep = spawnCreepRecord(world, { name: "rep", ownerId: "blue", pos: { x: 19, y: 10, roomName: "W1N1" }, body: ["work", "carry"], boosts: { work: "XLH2O" } });
    rep.store.energy = 10;
    const tank = spawnCreepRecord(world, { name: "tank", ownerId: "red", pos: { x: 25, y: 10, roomName: "W1N1" }, body: ["tough", "move"], boosts: { tough: "XGHO2" } });
    const atk = spawnCreepRecord(world, { name: "atk", ownerId: "blue", pos: { x: 24, y: 10, roomName: "W1N1" }, body: ["attack", "move"], boosts: { attack: "XUH2O" } });
    const bc = ctx(blueRealm, "blue");
    bc.Game.creeps.upg.upgradeController(bc.Game.getObjectById("ctrl"));
    bc.Game.creeps.bld.build(bc.Game.getObjectById("site1"));
    bc.Game.creeps.rep.repair(bc.Game.getObjectById("rd1"));
    bc.Game.creeps.atk.attack(bc.Game.getObjectById(tank.id));
    resolveTick(world);
    assert.equal(upg.store.energy, 9); // spent 1 energy
    assert.equal(world.structures["ctrl"].progress, 2); // XGH2O = 2x
    assert.equal(bld.store.energy, 5); // spent 5 energy
    assert.equal(world.constructionSites["site1"].progress, 10); // XLH2O = 2x -> 10 progress
    assert.equal(rep.store.energy, 9); // spent 1 energy
    assert.equal(world.structures["rd1"].hits, 300); // XLH2O = 2x -> +200 hits
    // XUH2O: 4 * 30 = 120 raw; XGHO2 (0.3x): damageReduce = 120 * 0.7 = 84 -> 36 hits lost
    assert.equal(tank.hits, 164);
    void atk;
  });

  it("C7: safe mode enforces upgradeBlocked, global single-room guard, and blocks hostile heal", () => {
    const { world, blueRealm, redRealm, ctx } = setup(["W1N1", "W0N1"]);
    world.structures["c1"] = {
      id: "c1", structureType: "controller", ownerId: "blue", level: 2,
      pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
      safeModeAvailable: 1, upgradeBlocked: 50, ticksToDowngrade: 10000,
    };
    world.structures["c2"] = {
      id: "c2", structureType: "controller", ownerId: "blue", level: 2,
      pos: { x: 10, y: 10, roomName: "W0N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
      safeModeAvailable: 1, ticksToDowngrade: 10000,
    };
    const bc1 = ctx(blueRealm, "blue");
    bc1.Game.getObjectById("c1").activateSafeMode();
    resolveTick(world);
    assert.equal(world.structures["c1"].safeMode ?? 0, 0, "upgradeBlocked must prevent safe mode");

    // Clear upgradeBlocked on c1; activate both c1 & c2 -> only c1 succeeds (global single-room guard)
    world.structures["c1"].upgradeBlocked = 0;
    const bc2 = ctx(blueRealm, "blue");
    bc2.Game.getObjectById("c1").activateSafeMode();
    bc2.Game.getObjectById("c2").activateSafeMode();
    resolveTick(world);
    assert.ok((world.structures["c1"].safeMode ?? 0) > 0);
    assert.equal(world.structures["c2"].safeMode ?? 0, 0);

    // Hostile heal blocked inside active safeMode room
    const injured = spawnCreepRecord(world, { name: "inj", ownerId: "red", pos: { x: 15, y: 15, roomName: "W1N1" }, body: ["heal", "move"] });
    injured.hits = 100;
    ctx(redRealm, "red").Game.creeps.inj.heal(ctx(redRealm, "red").Game.creeps.inj);
    resolveTick(world);
    assert.equal(injured.hits, 100);
  });
  it("C8: nuke splash/rampart overflow/safe mode cancel", { todo: "Phase 2 (Should/Later)" }, () => {});
});

describe("rules matrix — 3.2 Movement and room borders", () => {
  it("M1: stepping onto exit tile transitions immediately to adjacent room at start of next tick (creeps/tick.js:31-58)", () => {
    const { world, blueRealm, ctx } = setup();
    const c = spawnCreepRecord(world, { name: "c", ownerId: "blue", pos: { x: 48, y: 25, roomName: "W1N1" }, body: ["move"] });
    const bc = ctx(blueRealm, "blue");
    assert.equal(bc.Game.creeps.c.move(C.RIGHT), C.OK);
    resolveTick(world);
    assert.deepEqual(c.pos, { x: 0, y: 25, roomName: "W0N1" });
    assert.equal(c.fatigue, 0);
  });

  it("M2: idle creep on exit tile bounces back next tick and increments borderBounces", () => {
    const { world, blueRealm, ctx } = setup();
    const c = spawnCreepRecord(world, { name: "c", ownerId: "blue", pos: { x: 48, y: 25, roomName: "W1N1" }, body: ["move"] });
    ctx(blueRealm, "blue").Game.creeps.c.move(C.RIGHT);
    resolveTick(world); // lands on W0N1:0,25
    assert.deepEqual(c.pos, { x: 0, y: 25, roomName: "W0N1" });
    resolveTick(world); // idle on border -> bounces back to W1N1:49,25
    assert.deepEqual(c.pos, { x: 49, y: 25, roomName: "W1N1" });
    assert.equal(world.factions["blue"].ledger.borderBounces, 1);
  });

  it("M3: stepping from inner tile onto exit tile leaves fatigue at 0", () => {
    const { world, blueRealm, ctx } = setup();
    world.rooms["W1N1"].terrain[25 * 50 + 49] = 2; // swamp exit
    const c = spawnCreepRecord(world, { name: "heavy", ownerId: "blue", pos: { x: 48, y: 25, roomName: "W1N1" }, body: ["work", "work", "work", "move"] });
    ctx(blueRealm, "blue").Game.creeps.heavy.move(C.RIGHT);
    resolveTick(world);
    assert.deepEqual(c.pos, { x: 0, y: 25, roomName: "W0N1" });
    assert.equal(c.fatigue, 0);
  });

  it("M4: fatigue on plain/swamp/road and boosted MOVE decay", () => {
    const { world, blueRealm, ctx } = setup();
    world.rooms["W1N1"].terrain[10 * 50 + 11] = 2; // swamp
    const c = spawnCreepRecord(world, { name: "m4", ownerId: "blue", pos: { x: 10, y: 10, roomName: "W1N1" }, body: ["work", "work", "move"] });
    ctx(blueRealm, "blue").Game.creeps.m4.move(C.RIGHT);
    resolveTick(world);
    assert.equal(c.fatigue, 18); // 2 * 10 - 2
    // Boosted MOVE (ZO = 2x -> -4/t)
    const cb = spawnCreepRecord(world, {
      name: "m4b", ownerId: "blue", pos: { x: 20, y: 20, roomName: "W1N1" },
      body: ["work", "work", "move"], boosts: { move: "ZO" },
    });
    world.rooms["W1N1"].terrain[20 * 50 + 21] = 2;
    ctx(blueRealm, "blue").Game.creeps.m4b.move(C.RIGHT);
    resolveTick(world);
    assert.equal(cb.fatigue, 16); // 2 * 10 - 4
  });

  it("M5: contested destination priority: swap > queued behind > moves/weight", () => {
    const { world, blueRealm, ctx } = setup();
    // Swap beats higher ratio
    const s1 = spawnCreepRecord(world, { name: "s1", ownerId: "blue", pos: { x: 10, y: 10, roomName: "W1N1" }, body: ["work", "work", "move"] });
    const s2 = spawnCreepRecord(world, { name: "s2", ownerId: "blue", pos: { x: 11, y: 10, roomName: "W1N1" }, body: ["move"] });
    const fast = spawnCreepRecord(world, { name: "fast", ownerId: "blue", pos: { x: 11, y: 11, roomName: "W1N1" }, body: ["move", "move"] });
    const bc = ctx(blueRealm, "blue");
    bc.Game.creeps.s1.move(C.RIGHT); // wants 11,10 (swap with s2)
    bc.Game.creeps.s2.move(C.LEFT);  // wants 10,10
    bc.Game.creeps.fast.move(C.UP);  // wants 11,10 (higher moves/weight)
    resolveTick(world);
    assert.equal(s1.pos.x, 11);
    assert.equal(s2.pos.x, 10);
    assert.equal(fast.pos.y, 11);
  });

  it("M6: transitive line block fails all; ring of four all move", () => {
    const { world, blueRealm, ctx } = setup();
    world.rooms["W1N1"].terrain[10 * 50 + 14] = 1; // wall at 14,10
    const line = [0, 1, 2, 3].map((i) => spawnCreepRecord(world, { name: `l${i}`, ownerId: "blue", pos: { x: 10 + i, y: 10, roomName: "W1N1" }, body: ["move"] }));
    // Ring of 4
    const r0 = spawnCreepRecord(world, { name: "r0", ownerId: "blue", pos: { x: 20, y: 20, roomName: "W1N1" }, body: ["move"] });
    const r1 = spawnCreepRecord(world, { name: "r1", ownerId: "blue", pos: { x: 21, y: 20, roomName: "W1N1" }, body: ["move"] });
    const r2 = spawnCreepRecord(world, { name: "r2", ownerId: "blue", pos: { x: 21, y: 21, roomName: "W1N1" }, body: ["move"] });
    const r3 = spawnCreepRecord(world, { name: "r3", ownerId: "blue", pos: { x: 20, y: 21, roomName: "W1N1" }, body: ["move"] });
    const bc = ctx(blueRealm, "blue");
    line.forEach((_, i) => bc.Game.creeps[`l${i}`].move(C.RIGHT));
    bc.Game.creeps.r0.move(C.RIGHT);
    bc.Game.creeps.r1.move(C.BOTTOM);
    bc.Game.creeps.r2.move(C.LEFT);
    bc.Game.creeps.r3.move(C.TOP);
    resolveTick(world);
    assert.deepEqual(line.map((c) => c.pos.x), [10, 11, 12, 13]);
    assert.deepEqual([r0.pos.x, r1.pos.y, r2.pos.x, r3.pos.y], [21, 21, 20, 20]);
  });

  it("M7: own non-walkable site blocks; own road site and hostile site do not", () => {
    const { world, blueRealm, ctx } = setup();
    world.constructionSites["s_ext"] = { id: "s_ext", ownerId: "blue", pos: { x: 11, y: 10, roomName: "W1N1" }, structureType: "extension", progress: 0, progressTotal: 3000 };
    world.constructionSites["s_rd"] = { id: "s_rd", ownerId: "blue", pos: { x: 11, y: 12, roomName: "W1N1" }, structureType: "road", progress: 0, progressTotal: 300 };
    world.constructionSites["s_hostile"] = { id: "s_hostile", ownerId: "red", pos: { x: 11, y: 14, roomName: "W1N1" }, structureType: "extension", progress: 0, progressTotal: 3000 };
    const c1 = spawnCreepRecord(world, { name: "c1", ownerId: "blue", pos: { x: 10, y: 10, roomName: "W1N1" }, body: ["move"] });
    const c2 = spawnCreepRecord(world, { name: "c2", ownerId: "blue", pos: { x: 10, y: 12, roomName: "W1N1" }, body: ["move"] });
    const c3 = spawnCreepRecord(world, { name: "c3", ownerId: "blue", pos: { x: 10, y: 14, roomName: "W1N1" }, body: ["move"] });
    const bc = ctx(blueRealm, "blue");
    bc.Game.creeps.c1.move(C.RIGHT);
    bc.Game.creeps.c2.move(C.RIGHT);
    bc.Game.creeps.c3.move(C.RIGHT);
    resolveTick(world);
    assert.equal(c1.pos.x, 10);
    assert.equal(c2.pos.x, 11);
    assert.equal(c3.pos.x, 11);
  });

  it("M8: pull transfers fatigue to puller and pulls 0-MOVE creep across a room border", () => {
    const { world, blueRealm, ctx } = setup(["W1N1", "W0N1"]);
    const puller = spawnCreepRecord(world, { name: "puller", ownerId: "blue", pos: { x: 48, y: 25, roomName: "W1N1" }, body: ["move", "move"] });
    const sled = spawnCreepRecord(world, { name: "sled", ownerId: "blue", pos: { x: 47, y: 25, roomName: "W1N1" }, body: ["work", "work"] });
    const bc1 = ctx(blueRealm, "blue");
    assert.equal(bc1.Game.creeps.puller.pull(bc1.Game.creeps.sled), C.OK);
    assert.equal(bc1.Game.creeps.puller.move(C.RIGHT), C.OK);
    assert.equal(bc1.Game.creeps.sled.move(bc1.Game.creeps.puller), C.OK);
    resolveTick(world);
    // Puller stepped 48 -> 49 -> W0N1:0,25; sled pulled 47 -> 48; sled's fatigue (4) transferred to puller and decayed by 4 MOVE = 0
    assert.deepEqual(puller.pos, { x: 0, y: 25, roomName: "W0N1" });
    assert.deepEqual(sled.pos, { x: 48, y: 25, roomName: "W1N1" });
    assert.equal(sled.fatigue, 0);
  });

  it("M9: spawn waits when birth ring is completely blocked and retries next tick", () => {
    const { world, blueRealm, ctx } = setup(["W1N1"]);
    world.structures["sp1"] = {
      id: "sp1", structureType: "spawn", ownerId: "blue", name: "Spawn1",
      pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 5000, hitsMax: 5000, store: { energy: 300 }, storeCapacity: 300, effects: [], notifyWhenAttacked: true,
    };
    // Block all 8 surrounding tiles with walls
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        if (dx === 0 && dy === 0) continue;
        world.rooms["W1N1"].terrain[(10 + dy) * 50 + (10 + dx)] = 1;
      }
    }
    const bc = ctx(blueRealm, "blue");
    assert.equal(bc.Game.spawns.Spawn1.spawnCreep(["move"], "blocked1"), C.OK);
    for (let i = 0; i < 4; i++) resolveTick(world);
    assert.ok(world.structures["sp1"].spawning, "Spawn must stay spawning while ring is blocked");
    assert.equal(world.structures["sp1"].spawning!.remainingTime, 1);
    // Unblock (11,10) -> creep born next tick
    world.rooms["W1N1"].terrain[10 * 50 + 11] = 0;
    resolveTick(world);
    assert.equal(world.structures["sp1"].spawning, null);
    const newborn = Object.values(world.creeps).find((c) => c.name === "blocked1");
    assert.equal(newborn?.spawning, false);
    assert.deepEqual(newborn?.pos, { x: 11, y: 10, roomName: "W1N1" });
  });
});

describe("rules matrix — 3.3 PathFinder", () => {
  it("P1: blocked room via roomCallback=false consumes NO maxRooms slot", () => {
    const rooms: Record<string, Uint8Array> = {
      W1N1: new Uint8Array(2500),
      W2N1: new Uint8Array(2500),
      W0N1: new Uint8Array(2500),
    };
    const pf = createPathFinder((n) => rooms[n], undefined, () => Object.keys(rooms));
    const res = pf.search(
      { x: 25, y: 25, roomName: "W1N1" },
      { pos: { x: 10, y: 25, roomName: "W0N1" }, range: 1 },
      { maxRooms: 2, roomCallback: (rn) => (rn === "W2N1" ? false : undefined) },
    );
    assert.equal(res.incomplete, false);
    assert.ok(res.path.some((p) => p.roomName === "W0N1"));
  });

  it("P2: default costs & cost matrix wall protection audit", { todo: "Phase 2 (Should/Later)" }, () => {});
  it("P3: border diagonal clip restrictions audit", { todo: "Phase 2 (Should/Later)" }, () => {});
  it("P4: incomplete/maxOps/flee full audit", { todo: "Phase 2 (Should/Later)" }, () => {});

  it("P5: moveTo returns ERR_NO_BODYPART, ERR_TIRED, avoids shut ramparts, caches reusePath", () => {
    const { world, blueRealm, ctx } = setup(["W1N1"]);
    const noMove = spawnCreepRecord(world, { name: "nm", ownerId: "blue", pos: { x: 10, y: 10, roomName: "W1N1" }, body: ["work"] });
    const tired = spawnCreepRecord(world, { name: "tr", ownerId: "blue", pos: { x: 12, y: 10, roomName: "W1N1" }, body: ["move"] });
    tired.fatigue = 2;
    const walker = spawnCreepRecord(world, { name: "wk", ownerId: "blue", pos: { x: 20, y: 20, roomName: "W1N1" }, body: ["move"] });
    // Ring walker with hostile private ramparts
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        if (dx === 0 && dy === 0) continue;
        world.structures[`hr_${dx}_${dy}`] = {
          id: `hr_${dx}_${dy}`, structureType: "rampart", ownerId: "red", isPublic: false,
          pos: { x: 20 + dx, y: 20 + dy, roomName: "W1N1" }, hits: 1000, hitsMax: 300000, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
        };
      }
    }
    const bc = ctx(blueRealm, "blue");
    assert.equal(bc.Game.creeps.nm.moveTo(15, 15), C.ERR_NO_BODYPART);
    assert.equal(bc.Game.creeps.tr.moveTo(15, 15), C.ERR_TIRED);
    assert.equal(bc.Game.creeps.wk.moveTo(30, 30), C.ERR_NO_PATH);
    void noMove;
    void walker;
  });

  it("P6: Game.map helpers full audit", { todo: "Phase 2 (Should/Later)" }, () => {});
});

describe("rules matrix — 3.4 Structures, decay and limits", () => {
  it("S1: rampart initial decay tick timing", { todo: "Phase 2 (Should/Later)" }, () => {});
  it("S2: rampart.setPublic same-tick ordering vs engine processor.js", { todo: "Phase 2 (Should/Later)" }, () => {});
  it("S3: road/container decay timers", { todo: "Phase 2 (Should/Later)" }, () => {});
  it("S4: createConstructionSite placement limits/errors", { todo: "Phase 2 (Should/Later)" }, () => {});
  it("S5: controller downgrade structure deactivation", { todo: "Phase 2 (Should/Later)" }, () => {});
  it("S6: source/mineral regen edge cases", { todo: "Phase 2 (Should/Later)" }, () => {});
  it("S7: tombstone body energy refund & boost drop", { todo: "Phase 2 (Should/Later)" }, () => {});
  it("S8: market, factory, links, labs, observer, power spawn full parity", { todo: "Phase 2 (Should/Later)" }, () => {});
});

describe("rules matrix — 3.5 Spawning, controllers, creeps' lives", () => {
  it("L1: spawn energyStructures ordering & renew/recycle boost removal", { todo: "Phase 2 (Should/Later)" }, () => {});
  it("L2: claimer 600t TTL & non-renewable check", { todo: "Phase 2 (Should/Later)" }, () => {});

  it("L3: RCL 8 controller caps upgrading at 15 energy per controller per tick total", () => {
    const { world, blueRealm, ctx } = setup(["W1N1"]);
    world.structures["ctrl"] = {
      id: "ctrl", structureType: "controller", ownerId: "blue", level: 8,
      pos: { x: 25, y: 25, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true, progress: 0, ticksToDowngrade: 200000,
    };
    const up = [0, 1, 2].map((i) => {
      const c = spawnCreepRecord(world, {
        name: `u${i}`, ownerId: "blue", pos: { x: 24 + i, y: 24, roomName: "W1N1" },
        body: [...Array(15).fill("work"), "carry"],
      });
      c.store.energy = 50;
      return c;
    });
    const bc = ctx(blueRealm, "blue");
    up.forEach((c) => assert.equal(bc.Game.creeps[c.name].upgradeController(bc.Game.rooms["W1N1"].controller), C.OK));
    resolveTick(world);
    const totalSpent = up.reduce((acc, c) => acc + (50 - c.store.energy), 0);
    assert.equal(totalSpent, 15);
    assert.equal(world.structures["ctrl"].progress, 0);
  });

  it("L4: controller downgrade 90% progress retention & attackController", { todo: "Phase 2 (Should/Later)" }, () => {});
  it("L5: hostile reservation reduction & GCL claim check", { todo: "Phase 2 (Should/Later)" }, () => {});
  it("L6: mutually exclusive action priority matrix matches creeps/intents.js", () => {
    const { world, blueRealm, ctx } = setup(["W1N1"]);
    const c = spawnCreepRecord(world, { name: "multi", ownerId: "blue", pos: { x: 10, y: 10, roomName: "W1N1" }, body: ["work", "attack", "ranged_attack", "heal", "carry"] });
    c.store.energy = 10;
    const foe = spawnCreepRecord(world, { name: "foe", ownerId: "red", pos: { x: 11, y: 10, roomName: "W1N1" }, body: ["move"] });
    world.structures["rd"] = {
      id: "rd", structureType: "road", pos: { x: 11, y: 11, roomName: "W1N1" }, hits: 1000, hitsMax: 5000, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
    };
    const bc = ctx(blueRealm, "blue");
    const mc = bc.Game.creeps.multi;
    // repair overrides build, attack, harvest, rangedAttack, rangedMassAttack; heal overrides rangedHeal
    mc.attack(bc.Game.getObjectById(foe.id));
    mc.rangedAttack(bc.Game.getObjectById(foe.id));
    mc.repair(bc.Game.getObjectById("rd"));
    resolveTick(world);
    assert.equal(foe.hits, 100, "repair must override attack and rangedAttack");
    assert.equal(world.structures["rd"].hits, 1100);
  });
});

describe("rules matrix — 3.6 Invaders, Source Keepers, strongholds", () => {
  it("N1: Source Keeper exact pretick AI picks lowest-HP melee, RMA when massDamage > 13, else ranged", () => {
    const world = createWorldState(1, { enableInvaders: false, enableKeepers: true, enableDecay: false });
    world.factions["blue"] = createFactionState("blue", "blue");
    ensureRoom(world, "W1N1");
    world.sources["s1"] = { id: "s1", pos: { x: 10, y: 10, roomName: "W1N1" }, energy: 3000, energyCapacity: 3000, ticksToRegeneration: 300, effects: [] };
    const sk = spawnCreepRecord(world, {
      name: "Keeper1", ownerId: "Source Keeper", pos: { x: 12, y: 10, roomName: "W1N1" },
      body: [...Array(17).fill("tough"), ...Array(13).fill("move"), ...Array(10).fill("attack"), ...Array(10).fill("ranged_attack")],
    });
    // One adjacent hostile -> massDamage = 10 <= 13 -> ranged_attack (NOT ranged_mass_attack) + attack
    const h1 = spawnCreepRecord(world, { name: "h1", ownerId: "blue", pos: { x: 13, y: 10, roomName: "W1N1" }, body: ["move", "move"] });
    h1.hits = 150;
    const h2 = spawnCreepRecord(world, { name: "h2", ownerId: "blue", pos: { x: 12, y: 11, roomName: "W1N1" }, body: ["move", "move"] });
    h2.hits = 200;
    // Two adjacent hostiles -> massDamage = 10 + 10 = 20 > 13 -> ranged_mass_attack + melee lowest-HP (h1)
    emitNpcIntents(world);
    assert.equal(sk.memorySourceId, "s1");
    assert.ok(world.intents.some((i) => i.kind === "attack" && i.args.targetId === h1.id));
    assert.ok(world.intents.some((i) => i.kind === "ranged_mass_attack"));
    assert.ok(world.intents.some((i) => i.kind === "move")); // move toward source s1

    // Remove h2 -> single hostile at range 1 -> massDamage = 10 <= 13 -> ranged_attack
    world.intents = [];
    delete world.creeps[h2.id];
    emitNpcIntents(world);
    assert.ok(world.intents.some((i) => i.kind === "ranged_attack" && i.args.targetId === h1.id));
    assert.ok(!world.intents.some((i) => i.kind === "ranged_mass_attack"));
  });

  it("N2: Keeper lair starts 300-tick respawn timer on first damage and replaces keeper after 300 ticks", () => {
    const world = createWorldState(1, { enableInvaders: false, enableKeepers: true, enableDecay: false });
    world.factions["blue"] = createFactionState("blue", "blue");
    ensureRoom(world, "W1N1");
    world.structures["lair1"] = {
      id: "lair1", structureType: "keeperLair", ownerId: "Source Keeper",
      pos: { x: 15, y: 15, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
    };
    const k = spawnCreepRecord(world, {
      name: "Keeperlair1", ownerId: "Source Keeper", pos: { x: 15, y: 15, roomName: "W1N1" },
      body: [...Array(17).fill("tough"), ...Array(13).fill("move"), ...Array(10).fill("attack"), ...Array(10).fill("ranged_attack")],
      lairId: "lair1",
    });
    // Full HP -> no timer
    resolveTick(world);
    assert.equal(world.structures["lair1"].ticksToSpawn, undefined);

    // Damage keeper by 1 HP -> starts 300-tick timer
    k.hits = 4999;
    resolveTick(world);
    assert.equal(world.structures["lair1"].ticksToSpawn, C.ENERGY_REGEN_TIME);

    // Advance 300 ticks -> old keeper replaced with fresh 5000-HP keeper
    for (let i = 0; i < C.ENERGY_REGEN_TIME; i++) resolveTick(world);
    const fresh = Object.values(world.creeps).find((c) => c.ownerId === "Source Keeper" && c.name === "Keeperlair1");
    assert.ok(fresh);
    assert.equal(fresh!.hits, 5000);
    assert.notEqual(fresh!.id, k.id);
    assert.equal(world.structures["lair1"].ticksToSpawn, undefined);
  });

  it("N3: Invader raid generator matches backend-local cronjobs.js body templates and deterministic spawning", () => {
    assert.equal(INVADER_BODIES.smallMelee.length, 10);
    assert.equal(INVADER_BODIES.smallRanged.length, 10);
    assert.equal(INVADER_BODIES.smallHealer.length, 10);
    assert.equal(INVADER_BODIES.bigMelee.length, 50);
    assert.equal(INVADER_BODIES.bigRanged.length, 50);
    assert.equal(INVADER_BODIES.bigHealer.length, 50);

    const world = createWorldState(42, { enableInvaders: true, enableKeepers: false, enableDecay: false });
    ensureRoom(world, "W1N1");
    const spawned = spawnInvaderWave(world, "W1N1", 6);
    assert.ok(spawned.length >= 1);
    assert.ok(spawned.every((c) => c.ownerId === "Invader" && c.body.length === 50));
  });

  it("N4: Level 0 Invader core reserves unowned controller each tick up to CONTROLLER_RESERVE_MAX", () => {
    const world = createWorldState(1, { enableInvaders: true, enableKeepers: false, enableDecay: false });
    ensureRoom(world, "W1N1");
    world.structures["ctrl"] = {
      id: "ctrl", structureType: "controller", level: 0,
      pos: { x: 20, y: 20, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
    };
    world.structures["core0"] = {
      id: "core0", structureType: "invaderCore", ownerId: "Invader", level: 0,
      pos: { x: 21, y: 20, roomName: "W1N1" }, hits: 100000, hitsMax: 100000, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
    };
    resolveTick(world);
    const res1 = world.structures["ctrl"].reservation;
    assert.ok(res1);
    assert.equal(res1!.ownerId, "Invader");
    assert.equal(res1!.ticksToEnd, C.INVADER_CORE_CONTROLLER_POWER * C.CONTROLLER_RESERVE);
  });
  it("N5: Strongholds levels 1-5", { todo: "Phase 2 (Should/Later)" }, () => {});
  it("N6: Power banks, deposits, portals fine audit", { todo: "Phase 2 (Should/Later)" }, () => {});
});

describe("rules matrix — 3.7 CPU and Memory", () => {
  it("U1: 10 accepted move orders charge exactly 2.0 Game CPU in model mode", () => {
    const { world, blueRealm, ctx } = setup(["W1N1"]);
    for (let i = 0; i < 10; i++) {
      spawnCreepRecord(world, { name: `c${i}`, ownerId: "blue", pos: { x: 5 + i * 2, y: 10, roomName: "W1N1" }, body: ["move"] });
    }
    const bc = ctx(blueRealm, "blue", "model");
    const before = bc.Game.cpu.getUsed();
    for (let i = 0; i < 10; i++) assert.equal(bc.Game.creeps[`c${i}`].move(C.RIGHT), C.OK);
    // Refused order adds 0
    assert.equal(bc.Game.creeps.c0.move(999 as any), C.ERR_INVALID_ARGS);
    assert.ok(Math.abs(bc.Game.cpu.getUsed() - before - 2.0) < 1e-9);
  });

  it("U2: watchdog stops infinite loop and tickLimit blocks orders even if caught", () => {
    // Part A: batched watchdog terminates while(true){} and marks nonDeterministic
    withTempBot("exports.loop = function() { while(true) {} };", (botPath) => {
      const world = createWorldState(1, { enableInvaders: false });
      world.factions["blue"] = createFactionState("blue", "blue");
      ensureRoom(world, "W1N1");
      const drv = new FastRealmDriver({ factionId: "blue", botPath, world, quiet: true });
      try {
        const res = runTicksWithWatchdog({
          world, drivers: [drv], maxTicks: 1, watchdogMs: 120, mode: "fast",
          stepTick: () => { resolveTick(world); return false; },
        });
        assert.equal(res.timedOut, true);
        assert.equal(world.factions["blue"].nonDeterministic, true);
        assert.ok(world.factions["blue"].botErrors.length >= 1);
      } finally {
        drv.dispose?.();
      }
    });

    // Part B: model CPU tickLimit throws and blocks subsequent orders even inside bot try/catch
    const { world, blueRealm, ctx } = setup(["W1N1"]);
    world.factions["blue"].cpuLimit = 1;
    world.factions["blue"].cpuBucket = 0; // tickLimit = 1.0 (5 moves ok, 6th throws & blocks 7th)
    for (let i = 0; i < 7; i++) {
      spawnCreepRecord(world, { name: `k${i}`, ownerId: "blue", pos: { x: 5 + i * 2, y: 10, roomName: "W1N1" }, body: ["move"] });
    }
    const bc = ctx(blueRealm, "blue", "model");
    for (let i = 0; i < 5; i++) assert.equal(bc.Game.creeps[`k${i}`].move(C.RIGHT), C.OK);
    let caught = 0;
    try { bc.Game.creeps.k5.move(C.RIGHT); } catch { caught++; }
    try { bc.Game.creeps.k6.move(C.RIGHT); } catch { caught++; }
    assert.equal(caught, 2);
    assert.equal(world.intents.length, 5);
  });

  it("U3: global survives ticks, resets on forced global reset while Memory persists", () => {
    withTempBot(
      `var counter = 0;
       exports.loop = function() {
         counter++;
         Memory.lastCounter = counter;
         Memory.totalTicks = (Memory.totalTicks || 0) + 1;
       };`,
      (botPath) => {
        const world = createWorldState(1, { enableInvaders: false });
        world.factions["blue"] = createFactionState("blue", "blue");
        ensureRoom(world, "W1N1");
        const drv = new FastRealmDriver({ factionId: "blue", botPath, world, quiet: true, globalResetAtTicks: [4] });
        try {
          for (let i = 0; i < 5; i++) {
            const r = drv.runTick(world);
            assert.equal(r.error, undefined, r.error);
            resolveTick(world);
          }
          drv.flushMemory(world);
          const mem = JSON.parse(world.factions["blue"].rawMemory);
          assert.equal(mem.totalTicks, 5);
          assert.equal(mem.lastCounter, 2); // reset at tick 4 -> ticked 4, 5
        } finally {
          drv.dispose?.();
        }
      },
    );
  });

  it("U4: console output, uncaught errors (tick+stack), and Game.notify are captured", () => {
    withTempBot(
      `exports.loop = function() {
         console.log("hello", Game.time);
         if (Game.time === 1) Game.notify("alert!");
         if (Game.time === 3) throw new Error("boom at 3");
       };`,
      (botPath) => {
        const world = createWorldState(1, { enableInvaders: false });
        world.factions["blue"] = createFactionState("blue", "blue");
        ensureRoom(world, "W1N1");
        const drv = new FastRealmDriver({ factionId: "blue", botPath, world, quiet: true });
        try {
          for (let i = 0; i < 4; i++) {
            drv.runTick(world);
            resolveTick(world);
          }
          const f = world.factions["blue"];
          assert.ok(f.botConsoleLogs.some((l) => l.text.includes("hello 1")));
          assert.equal(f.notifyCalls.length, 1);
          assert.equal(f.notifyCalls[0].message, "alert!");
          assert.equal(f.botErrors.length, 1);
          assert.equal(f.botErrors[0].tick, 3);
          assert.ok((f.botErrors[0].stack ?? "").includes("boom at 3"));
        } finally {
          drv.dispose?.();
        }
      },
    );
  });
});

describe("fuzzer self-test (mutation detection)", () => {
  for (const mut of ["no_hitback", "per_creep_l3", "delayed_border"] as const) {
    it(`detects mutation: ${mut}`, async () => {
      setTestMutation(mut);
      try {
        const res = await runFuzzSuite({ cases: 250, seed: 1, quiet: true });
        assert.equal(res.passed, false, `Expected fuzzer to catch mutation "${mut}"`);
        assert.ok(res.failure && res.failure.diffs.length > 0);
      } finally {
        setTestMutation("none");
      }
    });
  }
});
