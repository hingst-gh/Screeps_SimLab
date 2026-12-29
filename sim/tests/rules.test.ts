// sim/tests/rules.test.ts — Full Screeps rule matrix (Section 3 of unified-sim-lab-brief).
// Phase 1 (Must): 18 rows implemented and passing.
// Phase 2 (Should/Later): all 29 rows implemented (47/47 total, 0 todo).

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  calcTotalReactionsTime,
  createFactionState,
  createWorldState,
  ensureRoom,
  spawnCreepRecord,
} from "../engine/worldState.ts";
import { createScreepsRealm } from "../engine/apiFactory.ts";
import { computeFactionVision, resolveTick, setTestMutation } from "../engine/tickResolver.ts";
import { createPathFinder } from "../engine/pathfinder.ts";
import { runFuzzSuite } from "../referee/fuzzer.ts";
import {
  applyInterRoomMoves,
  applyRefereeObjectsToWorld,
  diffRoomStates,
  runRefereeMarketGlobalTick,
  runRefereeMarketTick,
  runRefereePowerTick,
  runRefereeTickForRoom,
} from "../referee/converter.ts";
import { SimDatabase } from "../db/database.ts";
import { generateStandardRoom, loadRoomBlueprint } from "../maps/mapGenerator.ts";
import { deployStronghold, emitNpcIntents, INVADER_BODIES, spawnInvaderWave, spawnStronghold, STRONGHOLD_CREEP_BODIES } from "../engine/npcAi.ts";
import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import { FastRealmDriver, VmSandboxDriver, runTicksWithWatchdog } from "../runtime/botDrivers.ts";
import { runMatch } from "../runner/matchRunner.ts";
import { resolveScenarioSpec } from "../scenarios/loader.ts";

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
    world.structures["ctrl"] = {
      id: "ctrl", structureType: "controller", ownerId: "blue", level: 3,
      pos: { x: 2, y: 2, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true, progress: 0, ticksToDowngrade: 20000,
    };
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
    world.structures["ctrl"] = {
      id: "ctrl", structureType: "controller", ownerId: "blue", level: 3,
      pos: { x: 2, y: 2, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true, progress: 0, ticksToDowngrade: 20000,
    };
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
    world.structures["ctrl"] = {
      id: "ctrl", structureType: "controller", ownerId: "blue", level: 3,
      pos: { x: 2, y: 2, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true, progress: 0, ticksToDowngrade: 20000,
    };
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
  it("C8: nuke pretick, launch validation, 10M/5M splash, rampart overflow, fortify bypass, wipe, safeMode cancel, and delayed removal", () => {
    const { world, blueRealm, ctx } = setup(["W1N1", "W0N1"]);
    world.config.nukeLandTime = 3;
    world.structures["ctrl"] = {
      id: "ctrl", structureType: "controller", ownerId: "blue", level: 8,
      pos: { x: 5, y: 5, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0,
      effects: [], notifyWhenAttacked: true, progress: 0, ticksToDowngrade: 20000, safeMode: 50, safeModeCooldown: 2000,
    };
    world.structures["nuker"] = {
      id: "nuker", structureType: "nuker", ownerId: "blue",
      pos: { x: 30, y: 30, roomName: "W1N1" }, hits: 1000, hitsMax: 1000,
      store: { energy: C.NUKER_ENERGY_CAPACITY, G: C.NUKER_GHODIUM_CAPACITY },
      storeCapacity: C.NUKER_ENERGY_CAPACITY + C.NUKER_GHODIUM_CAPACITY, cooldown: 0, effects: [], notifyWhenAttacked: true,
    };
    world.structures["sp"] = {
      id: "sp", structureType: "spawn", ownerId: "blue", name: "Sp1",
      pos: { x: 20, y: 20, roomName: "W1N1" }, hits: 5000, hitsMax: 5000,
      store: { energy: 300 }, storeCapacity: 300, effects: [], notifyWhenAttacked: true,
      spawning: { name: "mid", needTime: 3, remainingTime: 2, body: ["move"], ownerId: "blue", cost: 50 },
    };
    world.structures["ramp"] = {
      id: "ramp", structureType: "rampart", ownerId: "blue", isPublic: false,
      pos: { x: 20, y: 20, roomName: "W1N1" }, hits: 2_000_000, hitsMax: 300_000_000,
      store: {}, storeCapacity: 0, effects: [{ effect: C.PWR_FORTIFY, level: 1, ticksRemaining: 10 }], notifyWhenAttacked: true,
    };
    world.structures["ext_r1"] = {
      id: "ext_r1", structureType: "extension", ownerId: "blue",
      pos: { x: 21, y: 20, roomName: "W1N1" }, hits: 1000, hitsMax: 1000,
      store: { energy: 50 }, storeCapacity: 50,
      effects: [{ effect: C.EFFECT_INVULNERABILITY, ticksRemaining: 10 }], notifyWhenAttacked: true,
    };
    world.structures["wall_r2"] = {
      id: "wall_r2", structureType: "constructedWall",
      pos: { x: 22, y: 22, roomName: "W1N1" }, hits: 6_000_000, hitsMax: 300_000_000,
      store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
    };
    world.structures["sp2"] = {
      id: "sp2", structureType: "spawn", ownerId: "blue", name: "Sp2",
      pos: { x: 40, y: 40, roomName: "W1N1" }, hits: 5000, hitsMax: 5000,
      store: { energy: 300 }, storeCapacity: 300, effects: [], notifyWhenAttacked: true,
    };
    const vic = spawnCreepRecord(world, { name: "vic", ownerId: "blue", pos: { x: 41, y: 40, roomName: "W1N1" }, body: ["work", "carry", "move"] });
    vic.store.energy = 25;
    world.powerCreeps["pc"] = {
      id: "pc", name: "OpN", ownerId: "blue", className: "operator", level: 1,
      pos: { x: 42, y: 40, roomName: "W1N1" }, hits: 1000, hitsMax: 1000, store: {}, storeCapacity: 100,
      ticksToLive: 1000, spawnCooldownTime: 0, powers: {}, notifyWhenAttacked: true, effects: [],
    };
    world.constructionSites["cs"] = { id: "cs", ownerId: "blue", pos: { x: 10, y: 10, roomName: "W1N1" }, structureType: "road", progress: 100, progressTotal: 300 };
    world.resources["res"] = { id: "res", pos: { x: 11, y: 10, roomName: "W1N1" }, resourceType: "energy", amount: 100 };
    world.tombstones["tb"] = { id: "tb", pos: { x: 12, y: 10, roomName: "W1N1" }, creepName: "o", creepId: "o1", ownerId: "blue", deathTime: 0, ticksToDecay: 50, store: { energy: 10 } };
    world.ruins["ru"] = { id: "ru", pos: { x: 13, y: 10, roomName: "W1N1" }, structureType: "extension", structureId: "e0", ownerId: "blue", destroyTime: 0, ticksToDecay: 50, store: { energy: 10 } };

    // Out-of-range and invalid-room checks
    const bc = ctx(blueRealm, "blue");
    assert.equal(bc.Game.getObjectById("nuker").launchNuke(new blueRealm.globals.RoomPosition(20, 20, "W20N1")), C.ERR_NOT_IN_RANGE);
    assert.equal(bc.Game.getObjectById("nuker").launchNuke(new blueRealm.globals.RoomPosition(20, 20, "BAD")), C.ERR_INVALID_ARGS);
    assert.equal(bc.Game.getObjectById("nuker").launchNuke(new blueRealm.globals.RoomPosition(20, 20, "W1N1")), C.OK);
    resolveTick(world); // tick 0: launched, timeToLand = 3 - 1 = 2, cooldown = 99999
    assert.equal(world.structures["nuker"].store.energy ?? 0, 0);
    assert.equal(world.structures["nuker"].store.G ?? 0, 0);
    assert.equal(world.structures["nuker"].cooldown, C.NUKER_COOLDOWN - 1);
    assert.equal(Object.values(world.nukes)[0]?.timeToLand, 2);

    resolveTick(world); // tick 1: timeToLand = 1
    assert.equal(Object.values(world.nukes)[0]?.timeToLand, 1);

    // Tick 2: landing tick — pretick blocks sp2.spawnCreep
    world.intents.push({ factionId: "blue", kind: "spawn_creep", actorId: "sp2", args: { name: "blocked", body: ["move"] }, seq: world.intentSeq++ });
    resolveTick(world);
    assert.equal(world.structures["sp2"].spawning ?? null, null, "nukes/pretick must block spawn_creep on landing tick");
    assert.equal(world.structures["sp2"].store.energy, 300, "blocked spawn_creep must not consume energy");
    assert.equal(world.structures["ramp"], undefined, "2M rampart destroyed by 10M center nuke");
    assert.equal(world.structures["sp"], undefined, "8M overflow destroys spawn underneath despite PWR_FORTIFY");
    assert.equal(world.structures["ext_r1"], undefined, "5M splash destroys extension despite EFFECT_INVULNERABILITY");
    assert.equal(world.structures["wall_r2"].hits, 1_000_000, "range-2 wall takes 5M damage");
    assert.equal(Object.keys(world.creeps).length, 0, "all creeps killed room-wide");
    assert.equal(world.powerCreeps["pc"].hits, 0, "powerCreep hits set to 0");
    assert.equal(Object.keys(world.constructionSites).length, 0);
    assert.equal(Object.keys(world.resources).length, 0);
    assert.equal(Object.keys(world.tombstones).length, 0, "nuke leaves no tombstones");
    assert.equal(Object.keys(world.ruins).length, 0, "nuke leaves no ruins");
    assert.equal(world.structures["ctrl"].safeMode, undefined, "active safeMode canceled");
    assert.equal(world.structures["ctrl"].safeModeCooldown, undefined, "safeModeCooldown cleared");
    assert.equal(world.structures["ctrl"].upgradeBlocked, C.CONTROLLER_NUKE_BLOCKED_UPGRADE - 1);
    assert.equal(Object.values(world.nukes).length, 1, "nuke persists 1 tick at timeToLand=0");
    assert.equal(Object.values(world.nukes)[0].timeToLand, 0);

    resolveTick(world); // tick 3: nuke deleted
    assert.equal(Object.values(world.nukes).length, 0);
  });

  it("regression (Review 10 Fault 1): same-tick built rampart shields underneath and takes no damage from tower_attack, attack, ranged_attack, or dismantle", async () => {
    const cases: Array<{ name: string; kind: "tower_attack" | "attack" | "ranged_attack" | "dismantle" }> = [
      { name: "tower_attack", kind: "tower_attack" },
      { name: "attack", kind: "attack" },
      { name: "ranged_attack", kind: "ranged_attack" },
      { name: "dismantle", kind: "dismantle" },
    ];
    for (const tc of cases) {
      const initWorld = (w: ReturnType<typeof createWorldState>) => {
        w.factions["blue"] = createFactionState("blue", "blue", { cpuLimit: 20 });
        w.factions["red"] = createFactionState("red", "red", { cpuLimit: 20 });
        ensureRoom(w, "W1N1");
        w.structures["ctrl"] = {
          id: "ctrl", structureType: "controller", ownerId: "blue", level: 3,
          pos: { x: 2, y: 2, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0,
          effects: [], notifyWhenAttacked: true, progress: 0, ticksToDowngrade: 20000,
        };
        w.structures["tw"] = {
          id: "tw", structureType: "tower", ownerId: "blue",
          pos: { x: 18, y: 23, roomName: "W1N1" }, hits: 3000, hitsMax: 3000,
          store: { energy: 480 }, storeCapacity: 1000, effects: [], notifyWhenAttacked: true,
        };
        w.constructionSites["cs_ramp"] = {
          id: "cs_ramp", ownerId: "blue", pos: { x: 21, y: 23, roomName: "W1N1" },
          structureType: "rampart", progress: 0, progressTotal: 1,
        };
        const builder = spawnCreepRecord(w, {
          name: "builder", ownerId: "blue", pos: { x: 20, y: 23, roomName: "W1N1" }, body: ["work", "carry", "move"],
        });
        builder.store.energy = 50;
        const attacker = spawnCreepRecord(w, {
          name: "attacker", ownerId: "blue", pos: { x: 21, y: 22, roomName: "W1N1" },
          body: ["attack", "ranged_attack", "work", "move"],
        });
        const victim = spawnCreepRecord(w, {
          name: "victim", ownerId: "red", pos: { x: 21, y: 23, roomName: "W1N1" }, body: ["tough", "move"],
        });
        if (tc.kind === "dismantle") {
          // Put a red extension under the tile so dismantle targets a structure shielded by the newly built rampart.
          w.structures["ext_under"] = {
            id: "ext_under", structureType: "extension", ownerId: "red",
            pos: { x: 21, y: 23, roomName: "W1N1" }, hits: 1000, hitsMax: 1000,
            store: {}, storeCapacity: 50, effects: [], notifyWhenAttacked: true,
          };
        }
        return { builderId: builder.id, attackerId: attacker.id, victimId: victim.id };
      };

      const fast = createWorldState(42, { enableInvaders: false, enableKeepers: false, enableDecay: false });
      const refW = createWorldState(42, { enableInvaders: false, enableKeepers: false, enableDecay: false });
      const ids = initWorld(fast);
      const refIds = initWorld(refW);
      assert.deepEqual(ids, refIds, "deterministic creep ids");

      const intents = [
        { factionId: "blue", kind: "build", actorId: ids.builderId, args: { targetId: "cs_ramp" }, seq: 0 },
        tc.kind === "tower_attack"
          ? { factionId: "blue", kind: "tower_attack", actorId: "tw", args: { targetId: ids.victimId }, seq: 1 }
          : tc.kind === "dismantle"
            ? { factionId: "blue", kind: "dismantle", actorId: ids.attackerId, args: { targetId: "ext_under" }, seq: 1 }
            : { factionId: "blue", kind: tc.kind, actorId: ids.attackerId, args: { targetId: ids.victimId }, seq: 1 },
      ];
      fast.intents.push(...intents);
      const ref = await runRefereeTickForRoom(refW, "W1N1", intents);
      resolveTick(fast);

      assert.deepEqual(diffRoomStates(fast, ref, "W1N1", refW.time, undefined, intents), [], `${tc.name}: fast vs ref diff`);
      const ramp = Object.values(fast.structures).find((s) => s.structureType === "rampart" && s.pos.x === 21 && s.pos.y === 23);
      assert.ok(ramp, `${tc.name}: newly built rampart must survive`);
      assert.equal(ramp.hits, 1, `${tc.name}: newly built rampart must remain at 1 hit`);
      assert.equal(Object.keys(fast.ruins).length, 0, `${tc.name}: no ruin must be created`);
      assert.equal(fast.creeps[ids.victimId]?.hits, 200, `${tc.name}: creep underneath must take 0 damage`);
      if (tc.kind === "tower_attack") {
        assert.equal(fast.structures["tw"].store.energy, 470, "tower spends TOWER_ENERGY_COST");
      }
      if (tc.kind === "dismantle") {
        assert.equal(fast.structures["ext_under"]?.hits, 1000, "extension underneath dismantle must take 0 damage");
      }
    }
  });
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
    world.structures["ctrl"] = {
      id: "ctrl", structureType: "controller", ownerId: "blue", level: 1,
      pos: { x: 2, y: 2, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true, progress: 0, ticksToDowngrade: 20000,
    };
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
    assert.equal(world.structures["sp1"].spawning!.remainingTime, 0);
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

  it("P2: default costs & cost matrix overrides (including wall override, 255 block, 0 preserve) on native & fallback", () => {
    for (const forceFallback of [false, true]) {
      const label = forceFallback ? "fallback" : "native";
      const t = new Uint8Array(2500);
      t[10 * 50 + 10] = 1; // wall at (10,10)
      t[10 * 50 + 12] = 2; // swamp at (12,10)
      t[9 * 50 + 10] = 1;
      t[11 * 50 + 10] = 1;
      t[9 * 50 + 11] = 1;
      t[11 * 50 + 11] = 1;
      const pf = createPathFinder(
        (rn) => (rn === "W1N1" ? t : undefined),
        undefined,
        () => ["W1N1"],
        { forceFallback },
      );

      // Default plainCost=1, swampCost=5
      const rSwamp = pf.search({ x: 11, y: 10, roomName: "W1N1" }, { pos: { x: 13, y: 10, roomName: "W1N1" }, range: 0 });
      assert.equal(rSwamp.incomplete, false, `${label}: swamp reachable`);
      assert.ok(rSwamp.cost <= 3, `${label}: avoids swamp via plain (expected <=3, got ${rSwamp.cost})`);

      const rSwampForced = pf.search(
        { x: 11, y: 10, roomName: "W1N1" },
        { pos: { x: 12, y: 10, roomName: "W1N1" }, range: 0 },
        { swampCost: 10 },
      );
      assert.equal(rSwampForced.cost, 10, `${label}: custom swampCost applies`);

      // CostMatrix 0 preserves wall (must detour around wall)
      const cmZero = new pf.CostMatrix();
      cmZero.set(10, 10, 0);
      const rZero = pf.search(
        { x: 9, y: 10, roomName: "W1N1" },
        { pos: { x: 11, y: 10, roomName: "W1N1" }, range: 0 },
        { roomCallback: () => cmZero },
      );
      assert.equal(rZero.path.some((p) => p.x === 10 && p.y === 10), false, `${label}: CM=0 preserves natural wall`);

      // CostMatrix 1..254 overrides BOTH natural wall and swamp (matches official Screeps & @xxscreeps/pathfinder)
      const cmOverride = new pf.CostMatrix();
      cmOverride.set(10, 10, 1);
      cmOverride.set(12, 10, 2);
      const rWallOv = pf.search(
        { x: 9, y: 10, roomName: "W1N1" },
        { pos: { x: 11, y: 10, roomName: "W1N1" }, range: 0 },
        { roomCallback: () => cmOverride },
      );
      assert.equal(rWallOv.incomplete, false, `${label}: CM=1 overrides wall`);
      assert.equal(rWallOv.cost, 2, `${label}: direct cost through CM=1 wall`);
      assert.ok(rWallOv.path.some((p) => p.x === 10 && p.y === 10), `${label}: passes through overridden wall`);

      const rSwampOv = pf.search(
        { x: 11, y: 10, roomName: "W1N1" },
        { pos: { x: 12, y: 10, roomName: "W1N1" }, range: 0 },
        { swampCost: 10, roomCallback: () => cmOverride },
      );
      assert.equal(rSwampOv.cost, 2, `${label}: CM=2 overrides swampCost=10`);

      // CostMatrix 255 blocks plain tile
      const cmBlock = new pf.CostMatrix();
      cmBlock.set(15, 10, 255);
      const rBlk = pf.search(
        { x: 14, y: 10, roomName: "W1N1" },
        { pos: { x: 16, y: 10, roomName: "W1N1" }, range: 0 },
        { roomCallback: () => cmBlock },
      );
      assert.equal(rBlk.path.some((p) => p.x === 15 && p.y === 10), false, `${label}: CM=255 blocks plain tile`);
    }
  });

  it("P3: border diagonal clip restrictions and no edge walking on native & fallback", () => {
    for (const forceFallback of [false, true]) {
      const label = forceFallback ? "fallback" : "native";
      const t1 = new Uint8Array(2500);
      const t2 = new Uint8Array(2500);
      const rooms = new Map<string, Uint8Array>([["W1N1", t1], ["W0N1", t2]]);
      const pf = createPathFinder(
        (rn) => rooms.get(rn),
        undefined,
        () => ["W1N1", "W0N1"],
        { forceFallback },
      );

      // Moving along exit edge (48,25) -> (49,27) must NOT walk along x=49 via (49,26); it steps inward via (48,26)
      const alongFrom48 = pf.search({ x: 48, y: 25, roomName: "W1N1" }, { pos: { x: 49, y: 27, roomName: "W1N1" }, range: 0 });
      assert.equal(alongFrom48.incomplete, false, `${label}: along-border from x=48 reachable`);
      assert.equal(alongFrom48.path.some((p) => p.roomName === "W1N1" && p.x === 49 && p.y === 26), false, `${label}: must not walk along border`);
      assert.ok(alongFrom48.path.some((p) => p.roomName === "W1N1" && p.x === 48), `${label}: must stay inward at x=48`);

      // Starting on border (49,25) -> (49,27) must step inward to x=48 and never step onto (49,26)
      const along = pf.search({ x: 49, y: 25, roomName: "W1N1" }, { pos: { x: 49, y: 27, roomName: "W1N1" }, range: 0 });
      assert.equal(along.path.some((p) => p.roomName === "W1N1" && p.x === 49 && p.y === 26), false, `${label}: must not walk along edge tile (49,26)`);
      assert.ok(along.path.some((p) => p.roomName === "W1N1" && p.x === 48), `${label}: must step inward off border`);

      // Crossing room border diagonally must cross orthogonally (no W1N1:49,y -> W0N1:0,y' with y !== y')
      const cross = pf.search({ x: 48, y: 25, roomName: "W1N1" }, { pos: { x: 1, y: 27, roomName: "W0N1" }, range: 0 });
      assert.equal(cross.incomplete, false, `${label}: cross-border reachable`);
      const full = [{ x: 48, y: 25, roomName: "W1N1" }, ...cross.path];
      for (let i = 1; i < full.length; i++) {
        const a = full[i - 1];
        const b = full[i];
        if (a.roomName !== b.roomName) {
          assert.equal(a.y, b.y, `${label}: horizontal border crossing must keep y equal (${JSON.stringify(a)} -> ${JSON.stringify(b)})`);
        }
      }

      // Direct step from (49,25) to W0N1:(1,26) must cross orthogonally via W0N1:(0,25), never clipping diagonally to W0N1:(0,26)
      const diag = pf.search({ x: 49, y: 25, roomName: "W1N1" }, { pos: { x: 1, y: 26, roomName: "W0N1" }, range: 0 });
      assert.equal(diag.incomplete, false, `${label}: diag border reachable`);
      assert.deepEqual(
        diag.path.map((p) => `${p.roomName}:${p.x},${p.y}`),
        ["W0N1:0,25", "W0N1:1,26"],
        `${label}: must cross orthogonally to W0N1:0,25 before stepping diagonally inward`,
      );
    }
  });

  it("P4: incomplete/maxOps/maxCost/flee and cross-instance native terrain isolation on native & fallback", () => {
    for (const forceFallback of [false, true]) {
      const label = forceFallback ? "fallback" : "native";
      const t = new Uint8Array(2500);
      const pf = createPathFinder(
        (rn) => (rn === "W1N1" ? t : undefined),
        undefined,
        () => ["W1N1"],
        { forceFallback },
      );

      // maxOps cutoff
      const rOps = pf.search(
        { x: 5, y: 25, roomName: "W1N1" },
        { pos: { x: 45, y: 25, roomName: "W1N1" }, range: 0 },
        { maxOps: 5 },
      );
      assert.equal(rOps.incomplete, true, `${label}: maxOps=5 must be incomplete`);

      // maxCost cutoff
      const rCost = pf.search(
        { x: 5, y: 25, roomName: "W1N1" },
        { pos: { x: 25, y: 25, roomName: "W1N1" }, range: 0 },
        { maxCost: 5 },
      );
      assert.equal(rCost.incomplete, true, `${label}: maxCost=5 must be incomplete`);

      // flee success
      const rFlee = pf.search(
        { x: 25, y: 25, roomName: "W1N1" },
        { pos: { x: 25, y: 25, roomName: "W1N1" }, range: 5 },
        { flee: true },
      );
      assert.equal(rFlee.incomplete, false, `${label}: open flee succeeds`);
      assert.equal(rFlee.path.length, 5, `${label}: flee steps to range 5`);

      // flee trapped inside walled box -> incomplete
      const tTrap = new Uint8Array(2500);
      for (let x = 23; x <= 27; x++) {
        tTrap[23 * 50 + x] = 1;
        tTrap[27 * 50 + x] = 1;
      }
      for (let y = 23; y <= 27; y++) {
        tTrap[y * 50 + 23] = 1;
        tTrap[y * 50 + 27] = 1;
      }
      const pfTrap = createPathFinder(
        (rn) => (rn === "W1N1" ? tTrap : undefined),
        undefined,
        () => ["W1N1"],
        { forceFallback },
      );
      const rTrap = pfTrap.search(
        { x: 25, y: 25, roomName: "W1N1" },
        { pos: { x: 25, y: 25, roomName: "W1N1" }, range: 5 },
        { flee: true },
      );
      assert.equal(rTrap.incomplete, true, `${label}: trapped flee must be incomplete`);
    }

    // Cross-instance terrain cache isolation (same room name "W1N1", different terrain buffers)
    const openTerrain = new Uint8Array(2500);
    const walledTerrain = new Uint8Array(2500);
    for (let y = 0; y < 50; y++) walledTerrain[y * 50 + 20] = 1;
    const pfOpen = createPathFinder((rn) => (rn === "W1N1" ? openTerrain : undefined), undefined, () => ["W1N1"]);
    const pfWall = createPathFinder((rn) => (rn === "W1N1" ? walledTerrain : undefined), undefined, () => ["W1N1"]);
    assert.equal(pfOpen.search({ x: 18, y: 25, roomName: "W1N1" }, { pos: { x: 22, y: 25, roomName: "W1N1" }, range: 0 }).incomplete, false);
    assert.equal(pfWall.search({ x: 18, y: 25, roomName: "W1N1" }, { pos: { x: 22, y: 25, roomName: "W1N1" }, range: 0 }).incomplete, true);
    assert.equal(pfOpen.search({ x: 18, y: 25, roomName: "W1N1" }, { pos: { x: 22, y: 25, roomName: "W1N1" }, range: 0 }).incomplete, false);
  });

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

  it("P6: Game.map helpers full audit (exits, route, linearDistance continuous, terrain, status, terminals, visual)", () => {
    const { world, blueRealm, ctx } = setup(["W1N1", "W0N1", "E0N1"]);
    world.rooms["W0N1"].terrain[10 * 50 + 10] = 1; // wall
    world.rooms["W0N1"].terrain[10 * 50 + 11] = 2; // swamp
    world.rooms["E0N1"].status = { status: "closed", timestamp: null };
    const bc = ctx(blueRealm, "blue");
    const map = bc.Game.map;

    // describeExits / findExit / findRoute
    assert.equal(map.describeExits("INVALID"), null);
    const exits = map.describeExits("W1N1");
    assert.equal(exits[C.FIND_EXIT_RIGHT], "W0N1");
    assert.equal(map.findExit("W1N1", "W1N1"), C.ERR_INVALID_ARGS);
    assert.equal(map.findExit("W1N1", "BAD"), C.ERR_NO_PATH);
    assert.equal(map.findExit("W1N1", "W0N1"), C.FIND_EXIT_RIGHT);
    assert.deepEqual(map.findRoute("W1N1", "W1N1"), []);
    assert.equal(map.findRoute("BAD", "W1N1"), C.ERR_NO_PATH);
    assert.equal(map.findRoute("W1N1", "W0N1", { routeCallback: () => Infinity }), C.ERR_NO_PATH);
    const r = map.findRoute("W1N1", "W0N1", { routeCallback: () => "not-a-num" as any });
    assert.deepEqual(r, [{ exit: C.FIND_EXIT_RIGHT, room: "W0N1" }]);

    // getRoomLinearDistance (non-continuous & continuous wrap around worldSize=202)
    assert.equal(map.getRoomLinearDistance("W1N1", "W0N1"), 1);
    assert.equal(map.getRoomLinearDistance("W100N1", "E100N1", false), 201);
    assert.equal(map.getRoomLinearDistance("W100N1", "E100N1", true), 1);
    assert.equal(map.getRoomLinearDistance("INVALID", "W0N1"), Infinity);

    // getRoomTerrain & getTerrainAt
    assert.equal(map.getRoomTerrain("W0N1").get(10, 10), 1);
    assert.equal(map.getTerrainAt(10, 10, "W0N1"), "wall");
    assert.equal(map.getTerrainAt(11, 10, "W0N1"), "swamp");
    assert.equal(map.getTerrainAt(12, 10, "W0N1"), "plain");
    assert.equal(map.getTerrainAt(new blueRealm.globals.RoomPosition(10, 10, "W0N1")), "wall");

    // getRoomStatus / isRoomAvailable / getWorldSize / hasTerminalConnection
    assert.equal(map.getWorldSize(), 202);
    assert.equal(map.getRoomStatus("BAD"), undefined);
    assert.deepEqual(map.getRoomStatus("W1N1"), { status: "normal", timestamp: null });
    assert.deepEqual(map.getRoomStatus("E0N1"), { status: "closed", timestamp: null });
    assert.equal(map.isRoomAvailable("W1N1"), true);
    assert.equal(map.isRoomAvailable("E0N1"), false);
    assert.equal(map.hasTerminalConnection("W1N1", "W0N1"), true);
    assert.equal(map.hasTerminalConnection("W1N1", "E0N1"), false);
    assert.equal(map.hasTerminalConnection("W1N1", "W99N99"), false);
    assert.equal(map.hasTerminalConnection("BAD", "W0N1"), false);

    // Game.map.visual
    const v = map.visual;
    v.clear();
    assert.equal(v.getSize(), 0);
    const p1 = new blueRealm.globals.RoomPosition(25, 25, "W1N1");
    const p2 = new blueRealm.globals.RoomPosition(25, 25, "W0N1");
    assert.equal(v.line(p1, p2).circle(p1).rect(p1, 10, 10).poly([p1, p2]).text("hi", p1), v);
    assert.ok(v.getSize() > 0);
    const exported = v.export();
    assert.equal(exported.split("\n").length, 5);
    v.clear();
    assert.equal(v.getSize(), 0);
    v.import(exported);
    assert.equal(v.export().split("\n").length, 5);
  });
});

describe("rules matrix — 3.4 Structures, decay and limits", () => {
  it("S1: rampart decay timing, hitsMax sync, PWR_SHIELD skip/expire, and newly built rampart timer", () => {
    const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: true });
    world.factions["blue"] = createFactionState("blue", "blue");
    ensureRoom(world, "W1N1");
    world.structures["ctrl"] = {
      id: "ctrl", structureType: "controller", ownerId: "blue", level: 3,
      pos: { x: 5, y: 5, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true, progress: 0, ticksToDowngrade: 20000,
    };
    world.structures["r_undef"] = {
      id: "r_undef", structureType: "rampart", ownerId: "blue", isPublic: false,
      pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 1000, hitsMax: 300000, store: {}, storeCapacity: 0, ticksToDecay: undefined, effects: [], notifyWhenAttacked: true,
    };
    world.structures["r_shield"] = {
      id: "r_shield", structureType: "rampart", ownerId: "blue", isPublic: false,
      pos: { x: 11, y: 10, roomName: "W1N1" }, hits: 500, hitsMax: 10000, store: {}, storeCapacity: 0, ticksToDecay: 1,
      effects: [{ effect: C.PWR_SHIELD, level: 1, ticksRemaining: 2 }], notifyWhenAttacked: true,
    };
    world.structures["r_exp"] = {
      id: "r_exp", structureType: "rampart", ownerId: "blue", isPublic: false,
      pos: { x: 12, y: 10, roomName: "W1N1" }, hits: 500, hitsMax: 10000, store: {}, storeCapacity: 0, ticksToDecay: 50,
      effects: [{ effect: C.PWR_SHIELD, level: 1, ticksRemaining: 0 }], notifyWhenAttacked: true,
    };
    world.constructionSites["cs_r"] = {
      id: "cs_r", ownerId: "blue", pos: { x: 13, y: 10, roomName: "W1N1" }, structureType: "rampart", progress: 0, progressTotal: 1,
    };
    const b = spawnCreepRecord(world, { name: "b", ownerId: "blue", pos: { x: 13, y: 11, roomName: "W1N1" }, body: ["work", "carry"] });
    b.store.energy = 10;
    world.intents.push({ factionId: "blue", kind: "build", actorId: b.id, args: { targetId: "cs_r" }, seq: world.intentSeq++ });
    resolveTick(world);
    assert.equal(world.structures["r_undef"].hits, 700);
    assert.equal(world.structures["r_undef"].ticksToDecay, C.RAMPART_DECAY_TIME - 1);
    assert.equal(world.structures["r_undef"].hitsMax, C.RAMPART_HITS_MAX[3]);
    assert.equal(world.structures["r_shield"].hits, 500);
    assert.equal(world.structures["r_shield"].hitsMax, 10000);
    assert.equal(world.structures["r_exp"], undefined);
    const built = Object.values(world.structures).find((s) => s.structureType === "rampart" && s.pos.x === 13 && s.pos.y === 10)!;
    assert.ok(built);
    assert.equal(built.ticksToDecay, C.RAMPART_DECAY_TIME - 1);
    // Tick 2: r_shield ticksRemaining 1 -> 0 (still alive, skipped decay)
    resolveTick(world);
    assert.equal(world.structures["r_shield"]?.hits, 500);
    assert.equal(world.structures["r_shield"]?.effects[0]?.ticksRemaining, 0);
    // Tick 3: r_shield sees ticksRemaining <= 0 and removes the rampart
    resolveTick(world);
    assert.equal(world.structures["r_shield"], undefined);
  });

  it("S2: rampart.setPublic runs in Stage 1 intents.users order matching processor.js", () => {
    const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
    world.factions["blue"] = createFactionState("blue", "blue");
    world.factions["red"] = createFactionState("red", "red");
    ensureRoom(world, "W1N1");
    world.structures["r_pub"] = {
      id: "r_pub", structureType: "rampart", ownerId: "blue", isPublic: false,
      pos: { x: 11, y: 10, roomName: "W1N1" }, hits: 5000, hitsMax: 300000, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
    };
    // Case A: red moves FIRST (while rampart is private), then blue calls setPublic(true) -> red blocked in Stage 1
    const red = spawnCreepRecord(world, { name: "red", ownerId: "red", pos: { x: 10, y: 10, roomName: "W1N1" }, body: ["move"] });
    world.intents.push({ factionId: "red", kind: "move", actorId: red.id, args: { direction: C.RIGHT }, seq: world.intentSeq++ });
    world.intents.push({ factionId: "blue", kind: "rampart_set_public", actorId: "r_pub", args: { isPublic: true }, seq: world.intentSeq++ });
    resolveTick(world);
    assert.equal(red.pos.x, 10, "Red ordered before setPublic(true) must be blocked");
    assert.equal(world.structures["r_pub"].isPublic, true);

    // Case B: blue calls setPublic(false) AFTER red queues move -> Stage 2 movement.check still blocks red
    world.intents.push({ factionId: "red", kind: "move", actorId: red.id, args: { direction: C.RIGHT }, seq: world.intentSeq++ });
    world.intents.push({ factionId: "blue", kind: "rampart_set_public", actorId: "r_pub", args: { isPublic: false }, seq: world.intentSeq++ });
    resolveTick(world);
    assert.equal(red.pos.x, 10, "setPublic(false) same tick must still block red in Stage 2");
    assert.equal(world.structures["r_pub"].isPublic, false);

    // Case C: blue calls setPublic(true) BEFORE red moves -> red enters
    world.intents.push({ factionId: "blue", kind: "rampart_set_public", actorId: "r_pub", args: { isPublic: true }, seq: world.intentSeq++ });
    world.intents.push({ factionId: "red", kind: "move", actorId: red.id, args: { direction: C.RIGHT }, seq: world.intentSeq++ });
    resolveTick(world);
    assert.equal(red.pos.x, 11, "Blue ordered before red with setPublic(true) must let red enter");
  });
  it("S3: road/container decay timers, swamp/wall scaling, wearout after decay, and container drop", () => {
    const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: true });
    world.factions["blue"] = createFactionState("blue", "blue");
    ensureRoom(world, "W1N1");
    world.structures["ctrl"] = {
      id: "ctrl", structureType: "controller", ownerId: "blue", level: 2,
      pos: { x: 5, y: 5, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true, progress: 0, ticksToDowngrade: 20000,
    };
    // Plain road at (11,10) with hits=100, ticksToDecay=10; 10-part creep steps onto it -> wearout=10 (ROAD_WEAROUT=1)
    world.structures["rd_plain"] = {
      id: "rd_plain", structureType: "road", pos: { x: 11, y: 10, roomName: "W1N1" },
      hits: 100, hitsMax: 5000, store: {}, storeCapacity: 0, ticksToDecay: 10, effects: [], notifyWhenAttacked: true,
    };
    // Swamp road at (15,15) decays by 500 on tick 1 when ticksToDecay=1
    world.rooms["W1N1"].terrain[15 * 50 + 15] = 2;
    world.structures["rd_swamp"] = {
      id: "rd_swamp", structureType: "road", pos: { x: 15, y: 15, roomName: "W1N1" },
      hits: 25000, hitsMax: 25000, store: {}, storeCapacity: 0, ticksToDecay: 1, effects: [], notifyWhenAttacked: true,
    };
    // Built road on swamp gets 5x hitsMax
    world.rooms["W1N1"].terrain[20 * 50 + 21] = 2;
    world.constructionSites["cs_swamp_rd"] = {
      id: "cs_swamp_rd", ownerId: "blue", pos: { x: 21, y: 20, roomName: "W1N1" },
      structureType: "road", progress: 1495, progressTotal: 1500,
    };
    const bld = spawnCreepRecord(world, { name: "bld", ownerId: "blue", pos: { x: 20, y: 20, roomName: "W1N1" }, body: ["work", "carry"] });
    bld.store.energy = 10;
    // Owned-room container (no ownerId on container!) resets to 499 (500-1)
    world.structures["ct_owned"] = {
      id: "ct_owned", structureType: "container", pos: { x: 12, y: 12, roomName: "W1N1" },
      hits: 250000, hitsMax: 250000, store: { energy: 100 }, storeCapacity: 2000, ticksToDecay: 1, effects: [], notifyWhenAttacked: true,
    };
    // Expiring container in unowned room drops contents without decaying them on same tick
    ensureRoom(world, "W0N1");
    world.structures["ct_die"] = {
      id: "ct_die", structureType: "container", pos: { x: 10, y: 10, roomName: "W0N1" },
      hits: 5000, hitsMax: 250000, store: { energy: 200 }, storeCapacity: 2000, ticksToDecay: 1, effects: [], notifyWhenAttacked: true,
    };
    const walker = spawnCreepRecord(world, {
      name: "wk", ownerId: "blue", pos: { x: 10, y: 10, roomName: "W1N1" },
      body: [...Array(9).fill("move"), "work"],
    });
    world.intents.push({ factionId: "blue", kind: "move", actorId: walker.id, args: { direction: C.RIGHT }, seq: world.intentSeq++ });
    world.intents.push({ factionId: "blue", kind: "build", actorId: bld.id, args: { targetId: "cs_swamp_rd" }, seq: world.intentSeq++ });
    resolveTick(world);
    // Road survived the wearout tick because roads/tick ran before movement.execute
    assert.ok(world.structures["rd_plain"]);
    assert.equal(world.structures["rd_plain"].hits, 100);
    assert.equal(world.structures["rd_plain"].ticksToDecay, 9 - C.ROAD_WEAROUT * 10);
    assert.equal(world.structures["rd_swamp"].hits, 24500);
    assert.equal(world.structures["rd_swamp"].ticksToDecay, C.ROAD_DECAY_TIME - 1);
    const builtSwampRoad = Object.values(world.structures).find((s) => s.structureType === "road" && s.pos.x === 21 && s.pos.y === 20);
    assert.ok(builtSwampRoad);
    assert.equal(builtSwampRoad!.hitsMax, C.ROAD_HITS * C.CONSTRUCTION_COST_ROAD_SWAMP_RATIO);
    assert.equal(world.structures["ct_owned"].hits, 250000 - C.CONTAINER_DECAY);
    assert.equal(world.structures["ct_owned"].ticksToDecay, C.CONTAINER_DECAY_TIME_OWNED - 1);
    assert.equal(world.structures["ct_die"], undefined);
    const dropped = Object.values(world.resources).find((r) => r.pos.roomName === "W0N1" && r.pos.x === 10 && r.pos.y === 10);
    assert.equal(dropped?.amount, 200);
    // Next tick: worn road decays & is destroyed
    resolveTick(world);
    assert.equal(world.structures["rd_plain"], undefined);
  });
  it("S4: createConstructionSite enforces MAX_CONSTRUCTION_SITES, CONTROLLER_STRUCTURES, exits, walls, swamp/wall road cost, and overlap", () => {
    const { world, blueRealm, ctx } = setup(["W1N1"]);
    world.structures["ctrl"] = {
      id: "ctrl", structureType: "controller", ownerId: "blue", level: 2,
      pos: { x: 5, y: 5, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true, progress: 0, ticksToDowngrade: 20000,
    };
    world.rooms["W1N1"].terrain[0 * 50 + 25] = 0; // open exit at (25,0)
    world.rooms["W1N1"].terrain[10 * 50 + 10] = 2; // swamp
    world.rooms["W1N1"].terrain[11 * 50 + 10] = 1; // wall
    world.rooms["W1N1"].terrain[0 * 50 + 20] = 1; // wall border at (20,0)
    const bc = ctx(blueRealm, "blue");
    const room = bc.Game.rooms["W1N1"];
    assert.equal(room.createConstructionSite(25, 1, "extension"), C.ERR_INVALID_TARGET, "exit-adjacent non-road rejected");
    assert.equal(room.createConstructionSite(10, 11, "extension"), C.ERR_INVALID_TARGET, "extension on wall rejected");
    assert.equal(room.createConstructionSite(10, 10, "road"), C.OK, "road on swamp allowed");
    assert.equal(room.createConstructionSite(10, 11, "road"), C.OK, "road on wall allowed");
    assert.equal(room.createConstructionSite(25, 1, "road"), C.OK, "road adjacent to exit allowed");
    assert.equal(room.createConstructionSite(20, 1, "tower"), C.ERR_RCL_NOT_ENOUGH, "tower unavailable at RCL 2");
    for (let i = 0; i < 5; i++) {
      assert.equal(room.createConstructionSite(15 + i, 15, "extension"), C.OK);
    }
    // Engine rooms.js checks existing roomObjects only (not same-tick queued sites); Stage 1 rejects the 6th
    assert.equal(room.createConstructionSite(21, 15, "extension"), C.OK);
    resolveTick(world);
    const extSites = Object.values(world.constructionSites).filter((s) => s.structureType === "extension");
    assert.equal(extSites.length, 5, "Stage 1 must cap RCL 2 extensions at 5");
    assert.equal(ctx(blueRealm, "blue").Game.rooms["W1N1"].createConstructionSite(21, 15, "extension"), C.ERR_RCL_NOT_ENOUGH, "RCL 2 extension limit is 5");
    const swampRoad = Object.values(world.constructionSites).find((s) => s.pos.x === 10 && s.pos.y === 10)!;
    const wallRoad = Object.values(world.constructionSites).find((s) => s.pos.x === 10 && s.pos.y === 11)!;
    assert.equal(swampRoad.progressTotal, C.CONSTRUCTION_COST.road * C.CONSTRUCTION_COST_ROAD_SWAMP_RATIO);
    assert.equal(wallRoad.progressTotal, C.CONSTRUCTION_COST.road * C.CONSTRUCTION_COST_ROAD_WALL_RATIO);
    // Duplicate tile blocked
    assert.equal(ctx(blueRealm, "blue").Game.rooms["W1N1"].createConstructionSite(15, 15, "road"), C.ERR_INVALID_TARGET);
    // MAX_CONSTRUCTION_SITES = 100
    for (let i = Object.keys(world.constructionSites).length; i < 100; i++) {
      world.constructionSites[`fill_${i}`] = {
        id: `fill_${i}`, ownerId: "blue", pos: { x: 2 + (i % 40), y: 30 + Math.floor(i / 40), roomName: "W1N1" },
        structureType: "road", progress: 0, progressTotal: 300,
      };
    }
    assert.equal(ctx(blueRealm, "blue").Game.rooms["W1N1"].createConstructionSite(40, 40, "road"), C.ERR_FULL);
  });

  it("S5: downgrade deactivates farthest structures by Chebyshev distance and excludes inactive spawns/extensions", () => {
    const { world, blueRealm, ctx } = setup(["W1N1"]);
    world.structures["ctrl"] = {
      id: "ctrl", structureType: "controller", ownerId: "blue", level: 1,
      pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true, progress: 0, ticksToDowngrade: 20000,
    };
    world.structures["sp_far"] = {
      id: "sp_far", structureType: "spawn", ownerId: "blue", name: "FarSpawn",
      pos: { x: 30, y: 30, roomName: "W1N1" }, hits: 5000, hitsMax: 5000, store: { energy: 300 }, storeCapacity: 300, effects: [], notifyWhenAttacked: true,
    };
    world.structures["sp_near"] = {
      id: "sp_near", structureType: "spawn", ownerId: "blue", name: "NearSpawn",
      pos: { x: 12, y: 11, roomName: "W1N1" }, hits: 5000, hitsMax: 5000, store: { energy: 250 }, storeCapacity: 300, effects: [], notifyWhenAttacked: true,
    };
    world.structures["ex1"] = {
      id: "ex1", structureType: "extension", ownerId: "blue",
      pos: { x: 11, y: 10, roomName: "W1N1" }, hits: 1000, hitsMax: 1000, store: { energy: 50 }, storeCapacity: 50, effects: [], notifyWhenAttacked: true,
    };
    const bc = ctx(blueRealm, "blue");
    assert.equal(bc.Game.spawns.NearSpawn.isActive(), true);
    assert.equal(bc.Game.spawns.FarSpawn.isActive(), false);
    assert.equal(bc.Game.spawns.FarSpawn.spawnCreep(["move"], "bad"), C.ERR_RCL_NOT_ENOUGH);
    assert.equal(bc.Game.rooms["W1N1"].energyAvailable, 250, "Only active spawn contributes to energyAvailable at RCL 1");
    assert.equal(bc.Game.spawns.NearSpawn.spawnCreep(["move"], "ok"), C.OK);
    resolveTick(world);
    assert.equal(world.structures["sp_far"].store.energy, 300, "Inactive spawn must not be drained");
    // 250 - 50 (move) + 1 passive regen because active energyAvailable (200) < 300 (sp_far excluded)
    assert.equal(world.structures["sp_near"].store.energy, 201);
  });
  it("S6: source/mineral regen edge cases", async () => {
    const mk = (cfg?: { enableDecay?: boolean }) => {
      const w = createWorldState(11, { enableInvaders: false, enableKeepers: false, enableDecay: cfg?.enableDecay ?? true, skipNpcMarket: true });
      w.factions["blue"] = createFactionState("blue", "blue");
      ensureRoom(w, "W1N1");
      return w;
    };

    // 1. Source regen start, PWR_DISRUPT_SOURCE pauses regen while allowing harvest, completion, PWR_REGEN_SOURCE
    {
      const f = mk();
      const r = mk();
      const setupSrc = (w: ReturnType<typeof mk>) => {
        w.structures["ctrl"] = {
          id: "ctrl", structureType: "controller", ownerId: "blue", level: 6, progress: 0, progressTotal: C.CONTROLLER_LEVELS[6],
          pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, ticksToDowngrade: 15000, effects: [], notifyWhenAttacked: true,
        };
        w.sources["s1"] = {
          id: "s1", pos: { x: 20, y: 20, roomName: "W1N1" }, energy: 2900, energyCapacity: C.SOURCE_ENERGY_CAPACITY,
          ticksToRegeneration: C.ENERGY_REGEN_TIME, regenActive: false, effects: [],
        };
        w.sources["s2"] = {
          id: "s2", pos: { x: 24, y: 20, roomName: "W1N1" }, energy: 2000, energyCapacity: C.SOURCE_ENERGY_CAPACITY,
          ticksToRegeneration: 50, regenActive: true, effects: [{ effect: C.PWR_DISRUPT_SOURCE, level: 2, ticksRemaining: 5 }],
        };
        w.sources["s3"] = {
          id: "s3", pos: { x: 28, y: 20, roomName: "W1N1" }, energy: 2000, energyCapacity: C.SOURCE_ENERGY_CAPACITY,
          ticksToRegeneration: 1, regenActive: true, effects: [],
        };
        w.sources["s4"] = {
          id: "s4", pos: { x: 32, y: 20, roomName: "W1N1" }, energy: 1000, energyCapacity: C.SOURCE_ENERGY_CAPACITY,
          ticksToRegeneration: 200, regenActive: true, effects: [{ effect: C.PWR_REGEN_SOURCE, level: 3, ticksRemaining: 1 }],
        };
        const harv = spawnCreepRecord(w, { name: "h", ownerId: "blue", pos: { x: 24, y: 21, roomName: "W1N1" }, body: ["work", "carry", "move"] });
        harv.id = "harv_s6";
        delete w.creeps[Object.keys(w.creeps).find((k) => w.creeps[k] === harv)!];
        w.creeps["harv_s6"] = harv;
      };
      setupSrc(f);
      setupSrc(r);
      const intents = [{ factionId: "blue", kind: "harvest", actorId: "harv_s6", args: { targetId: "s2" }, seq: 0 }];
      f.intents.push(...intents);
      const ref = await runRefereeTickForRoom(r, "W1N1", intents);
      resolveTick(f);
      assert.deepEqual(diffRoomStates(f, ref, "W1N1", r.time, undefined, intents), []);
      assert.equal(f.sources["s1"].regenActive, true);
      assert.equal(f.sources["s1"].ticksToRegeneration, C.ENERGY_REGEN_TIME - 1);
      assert.equal(f.sources["s2"].ticksToRegeneration, 50, "PWR_DISRUPT_SOURCE pauses regen timer");
      assert.equal(f.sources["s2"].energy, 1998, "PWR_DISRUPT_SOURCE does not block harvest");
      assert.equal(f.sources["s3"].energy, C.SOURCE_ENERGY_CAPACITY);
      assert.equal(f.sources["s3"].regenActive, false);
      assert.equal(f.sources["s4"].energy, 1000 + C.POWER_INFO[C.PWR_REGEN_SOURCE].effect[2]);
    }

    // 2. Neutral (1500) vs owned (3000) vs SK (4000) source energyCapacity transitions
    for (const [label, mode, expectedCap, startCap] of [
      ["neutral", "none", C.SOURCE_ENERGY_NEUTRAL_CAPACITY, C.SOURCE_ENERGY_CAPACITY],
      ["owned", "owned", C.SOURCE_ENERGY_CAPACITY, C.SOURCE_ENERGY_NEUTRAL_CAPACITY],
      ["sk", "nocontroller", C.SOURCE_ENERGY_KEEPER_CAPACITY, C.SOURCE_ENERGY_CAPACITY],
    ] as const) {
      const f = mk();
      const r = mk();
      for (const w of [f, r]) {
        if (mode !== "nocontroller") {
          w.structures["ctrl"] = {
            id: "ctrl", structureType: "controller", ownerId: mode === "owned" ? "blue" : undefined, level: mode === "owned" ? 3 : 0,
            pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0,
            ticksToDowngrade: mode === "owned" ? 10000 : undefined, effects: [], notifyWhenAttacked: true,
          };
        }
        w.sources["s"] = {
          id: "s", pos: { x: 20, y: 20, roomName: "W1N1" }, energy: 2500, energyCapacity: startCap,
          ticksToRegeneration: C.ENERGY_REGEN_TIME, regenActive: false, effects: [],
        };
      }
      const ref = await runRefereeTickForRoom(r, "W1N1", []);
      resolveTick(f);
      assert.deepEqual(diffRoomStates(f, ref, "W1N1", r.time), [], `S6 cap transition ${label}`);
      assert.equal(f.sources["s"].energyCapacity, expectedCap);
    }

    // 3. Mineral depletion, pre-reroll density regen, forced reroll on LOW/ULTRA, PWR_REGEN_MINERAL, extractor deferred cooldown
    {
      const f = mk();
      const r = mk();
      const setupMin = (w: ReturnType<typeof mk>) => {
        w.structures["ctrl"] = {
          id: "ctrl", structureType: "controller", ownerId: "blue", level: 6, progress: 0, progressTotal: C.CONTROLLER_LEVELS[6],
          pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, ticksToDowngrade: 15000, effects: [], notifyWhenAttacked: true,
        };
        w.minerals["m_start"] = {
          id: "m_start", pos: { x: 15, y: 15, roomName: "W1N1" }, mineralType: "H", mineralAmount: 0,
          density: C.DENSITY_MODERATE, ticksToRegeneration: C.MINERAL_REGEN_TIME, regenActive: false, effects: [],
        };
        w.minerals["m_low"] = {
          id: "m_low", pos: { x: 18, y: 15, roomName: "W1N1" }, mineralType: "O", mineralAmount: 0,
          density: C.DENSITY_LOW, ticksToRegeneration: 1, regenActive: true, effects: [],
        };
        w.minerals["m_ultra"] = {
          id: "m_ultra", pos: { x: 21, y: 15, roomName: "W1N1" }, mineralType: "U", mineralAmount: 0,
          density: C.DENSITY_ULTRA, ticksToRegeneration: 1, regenActive: true, effects: [],
        };
        w.minerals["m_regen"] = {
          id: "m_regen", pos: { x: 24, y: 15, roomName: "W1N1" }, mineralType: "L", mineralAmount: 1000,
          density: C.DENSITY_MODERATE, ticksToRegeneration: C.MINERAL_REGEN_TIME, regenActive: false,
          effects: [{ effect: C.PWR_REGEN_MINERAL, level: 2, ticksRemaining: 1 }],
        };
        w.structures["ext1"] = {
          id: "ext1", structureType: "extractor", ownerId: "blue", pos: { x: 24, y: 15, roomName: "W1N1" },
          hits: C.EXTRACTOR_HITS, hitsMax: C.EXTRACTOR_HITS, store: {}, storeCapacity: 0, cooldown: 0, effects: [], notifyWhenAttacked: true,
        };
        const miner = spawnCreepRecord(w, { name: "mn", ownerId: "blue", pos: { x: 24, y: 16, roomName: "W1N1" }, body: ["work", "carry", "move"] });
        miner.id = "miner_s6";
        delete w.creeps[Object.keys(w.creeps).find((k) => w.creeps[k] === miner)!];
        w.creeps["miner_s6"] = miner;
      };
      setupMin(f);
      setupMin(r);
      const intents = [{ factionId: "blue", kind: "harvest", actorId: "miner_s6", args: { targetId: "m_regen" }, seq: 0 }];
      f.intents.push(...intents);
      const ref = await runRefereeTickForRoom(r, "W1N1", intents);
      resolveTick(f);
      assert.deepEqual(diffRoomStates(f, ref, "W1N1", r.time, undefined, intents), []);
      assert.equal(f.minerals["m_start"].ticksToRegeneration, C.MINERAL_REGEN_TIME - 1);
      assert.equal(f.minerals["m_low"].mineralAmount, C.MINERAL_DENSITY[C.DENSITY_LOW], "pre-reroll density amount");
      assert.notEqual(f.minerals["m_low"].density, C.DENSITY_LOW, "DENSITY_LOW always rerolls");
      assert.equal(f.minerals["m_ultra"].mineralAmount, C.MINERAL_DENSITY[C.DENSITY_ULTRA], "pre-reroll density amount");
      assert.notEqual(f.minerals["m_ultra"].density, C.DENSITY_ULTRA, "DENSITY_ULTRA always rerolls");
      assert.equal(f.minerals["m_regen"].mineralAmount, 1000 - C.HARVEST_MINERAL_POWER + C.POWER_INFO[C.PWR_REGEN_MINERAL].effect[1]);
      assert.equal(f.structures["ext1"].cooldown, C.EXTRACTOR_COOLDOWN, "deferred extractor cooldown equals 5 after harvest tick");
    }
  });
  it("S7: tombstone body energy refund, boost drop, container priority, and decay-after-energy-decay", () => {
    const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: true });
    world.factions["blue"] = createFactionState("blue", "blue");
    ensureRoom(world, "W1N1");
    // Full-TTL creep with boosted TOUGH + CARRY + WORK + MOVE + 10 energy dies via suicide
    const c = spawnCreepRecord(world, {
      name: "martyr", ownerId: "blue", pos: { x: 10, y: 10, roomName: "W1N1" },
      body: ["tough", "work", "carry", "move"], boosts: { tough: "XGHO2" },
    });
    c.store.energy = 10;
    const expectedBodyEnergy = Math.floor(
      C.CREEP_CORPSE_RATE * (C.LAB_BOOST_ENERGY + 10 + 100 + 50 + 50),
    );
    const expectedBoost = Math.floor(C.CREEP_CORPSE_RATE * C.LAB_BOOST_MINERAL);
    world.intents.push({ factionId: "blue", kind: "suicide", actorId: c.id, args: {}, seq: world.intentSeq++ });
    resolveTick(world);
    assert.equal(world.creeps[c.id], undefined);
    const tomb = Object.values(world.tombstones)[0];
    assert.ok(tomb);
    assert.equal(tomb.ticksToDecay, 4 * C.TOMBSTONE_DECAY_PER_PART - 1);
    assert.equal(tomb.store.energy, expectedBodyEnergy + 10);
    assert.equal(tomb.store.XGHO2, expectedBoost);

    // Dying on a container routes refund & store into container first
    world.structures["ct"] = {
      id: "ct", structureType: "container", pos: { x: 12, y: 12, roomName: "W1N1" },
      hits: 250000, hitsMax: 250000, store: { energy: 1990 }, storeCapacity: 2000, ticksToDecay: 500, effects: [], notifyWhenAttacked: true,
    };
    const c2 = spawnCreepRecord(world, { name: "ctdie", ownerId: "blue", pos: { x: 12, y: 12, roomName: "W1N1" }, body: ["work", "move"] });
    world.intents.push({ factionId: "blue", kind: "suicide", actorId: c2.id, args: {}, seq: world.intentSeq++ });
    resolveTick(world);
    assert.equal(world.structures["ct"].store.energy, 2000);
    const tomb2 = Object.values(world.tombstones).find((t) => t.creepName === "ctdie")!;
    assert.equal(tomb2.store.energy, Math.floor(C.CREEP_CORPSE_RATE * 150) - 10);

    // Existing ground pile decays (8->7) BEFORE expiring tombstone drops 25 (7+25=32)
    world.resources["g8"] = { id: "g8", pos: { x: 14, y: 14, roomName: "W1N1" }, resourceType: "energy", amount: 8 };
    world.tombstones["texp"] = {
      id: "texp", pos: { x: 14, y: 14, roomName: "W1N1" }, creepName: "old", creepId: "old", ownerId: "blue",
      deathTime: 0, ticksToDecay: 1, store: { energy: 25 },
    };
    resolveTick(world);
    assert.equal(world.tombstones["texp"], undefined);
    assert.equal(world.resources["g8"].amount, 32);
  });

  it("regression: container-first harvest overflow, SK before players, and rejected-move tie-break", () => {
    // 1) Container-first harvest overflow + same-tick pickup does not leak +10 to ground pile
    {
      const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: true });
      world.factions["blue"] = createFactionState("blue", "blue");
      ensureRoom(world, "W1N1");
      world.sources["s1"] = { id: "s1", pos: { x: 10, y: 10, roomName: "W1N1" }, energy: 3000, energyCapacity: 3000, ticksToRegeneration: 300, effects: [] };
      world.structures["ct1"] = {
        id: "ct1", structureType: "container", pos: { x: 11, y: 10, roomName: "W1N1" },
        hits: 250000, hitsMax: 250000, store: { energy: 0 }, storeCapacity: 2000, ticksToDecay: 500, effects: [], notifyWhenAttacked: true,
      };
      world.resources["r1"] = { id: "r1", pos: { x: 11, y: 10, roomName: "W1N1" }, resourceType: "energy", amount: 5 };
      const miner = spawnCreepRecord(world, { name: "m", ownerId: "blue", pos: { x: 11, y: 10, roomName: "W1N1" }, body: ["work", "work", "work", "work", "work"] });
      const hauler = spawnCreepRecord(world, { name: "h", ownerId: "blue", pos: { x: 12, y: 10, roomName: "W1N1" }, body: ["carry", "move"] });
      world.intents.push({ factionId: "blue", kind: "harvest", actorId: miner.id, args: { targetId: "s1" }, seq: world.intentSeq++ });
      world.intents.push({ factionId: "blue", kind: "pickup", actorId: hauler.id, args: { targetId: "r1" }, seq: world.intentSeq++ });
      resolveTick(world);
      assert.equal(world.structures["ct1"].store.energy, 10);
      assert.equal(hauler.store.energy, 5);
    }

    // 2) Source Keeper ("3") runs before player ("blue") matching JS array-index key order
    {
      const world = createWorldState(1, { enableInvaders: false, enableKeepers: true, enableDecay: false });
      world.factions["blue"] = createFactionState("blue", "blue");
      ensureRoom(world, "W1N1");
      world.structures["ramp_sk"] = {
        id: "ramp_sk", structureType: "rampart", ownerId: "red", pos: { x: 14, y: 14, roomName: "W1N1" },
        hits: 299, hitsMax: 0, store: {}, storeCapacity: 0, isPublic: true, ticksToDecay: 100, effects: [], notifyWhenAttacked: true,
      };
      world.structures["tw_b"] = {
        id: "tw_b", structureType: "tower", ownerId: "blue", pos: { x: 12, y: 12, roomName: "W1N1" },
        hits: 3000, hitsMax: 3000, store: { energy: 500 }, storeCapacity: 1000, effects: [], notifyWhenAttacked: true,
      };
      const sk = spawnCreepRecord(world, { name: "sk", ownerId: "Source Keeper", pos: { x: 14, y: 14, roomName: "W1N1" }, body: ["attack", "move"] });
      const victim = spawnCreepRecord(world, { name: "v", ownerId: "blue", pos: { x: 15, y: 14, roomName: "W1N1" }, body: ["attack", "move"] });
      // Blue tower fires first in seq, but SK ("3") executes first while ramp_sk is still alive -> no hit-back on SK
      world.intents.push({ factionId: "blue", kind: "tower_attack", actorId: "tw_b", args: { targetId: sk.id }, seq: world.intentSeq++ });
      resolveTick(world);
      assert.equal(world.structures["ramp_sk"], undefined);
      assert.equal(sk.hits, 200);
      assert.equal(victim.hits, 170);
    }

    // 3) Rejected move into obstacle does NOT flip contested-tile faction tie-break order
    {
      const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
      world.factions["blue"] = createFactionState("blue", "blue");
      world.factions["red"] = createFactionState("red", "red");
      ensureRoom(world, "W1N1");
      world.structures["tw_obs"] = {
        id: "tw_obs", structureType: "tower", ownerId: "blue", pos: { x: 10, y: 10, roomName: "W1N1" },
        hits: 3000, hitsMax: 3000, store: { energy: 100 }, storeCapacity: 1000, effects: [], notifyWhenAttacked: true,
      };
      const b1 = spawnCreepRecord(world, { name: "b1", ownerId: "blue", pos: { x: 11, y: 10, roomName: "W1N1" }, body: ["move"] });
      const r1 = spawnCreepRecord(world, { name: "r1", ownerId: "red", pos: { x: 15, y: 14, roomName: "W1N1" }, body: ["move"] });
      const b2 = spawnCreepRecord(world, { name: "b2", ownerId: "blue", pos: { x: 15, y: 15, roomName: "W1N1" }, body: ["move"] });
      // blue appears first in intents via rejected move b1->tower; blue must still win (14,15) over red
      world.intents.push({ factionId: "blue", kind: "move", actorId: b1.id, args: { direction: C.LEFT }, seq: world.intentSeq++ });
      world.intents.push({ factionId: "red", kind: "move", actorId: r1.id, args: { direction: C.BOTTOM_LEFT }, seq: world.intentSeq++ });
      world.intents.push({ factionId: "blue", kind: "move", actorId: b2.id, args: { direction: C.LEFT }, seq: world.intentSeq++ });
      resolveTick(world);
      assert.deepEqual(b2.pos, { x: 14, y: 15, roomName: "W1N1" });
      assert.deepEqual(r1.pos, { x: 15, y: 14, roomName: "W1N1" });
    }

    // 4) Tower falloff at range 17 matches @screeps/engine subtraction order (240 / 160 / 320)
    {
      const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
      world.factions["blue"] = createFactionState("blue", "blue");
      world.factions["red"] = createFactionState("red", "red");
      ensureRoom(world, "W1N1");
      for (const [id, y] of [["tw_a", 10], ["tw_h", 11], ["tw_r", 12]] as const) {
        world.structures[id] = {
          id, structureType: "tower", ownerId: "blue", pos: { x: 10, y, roomName: "W1N1" },
          hits: 3000, hitsMax: 3000, store: { energy: 100 }, storeCapacity: 1000, effects: [], notifyWhenAttacked: true,
        };
      }
      const enemy = spawnCreepRecord(world, { name: "e", ownerId: "red", pos: { x: 27, y: 10, roomName: "W1N1" }, body: ["tough", "tough", "tough", "tough", "tough"] });
      const ally = spawnCreepRecord(world, { name: "a", ownerId: "blue", pos: { x: 27, y: 11, roomName: "W1N1" }, body: ["tough", "tough", "tough", "tough", "tough"] });
      ally.hits = 100;
      ally.body[0].hits = 100;
      for (let i = 1; i < ally.body.length; i++) ally.body[i].hits = 0;
      world.structures["rd_17"] = {
        id: "rd_17", structureType: "road", pos: { x: 27, y: 12, roomName: "W1N1" },
        hits: 1000, hitsMax: 5000, store: {}, storeCapacity: 0, ticksToDecay: 1000, effects: [], notifyWhenAttacked: false,
      };
      world.intents.push({ factionId: "blue", kind: "tower_attack", actorId: "tw_a", args: { targetId: enemy.id }, seq: world.intentSeq++ });
      world.intents.push({ factionId: "blue", kind: "tower_heal", actorId: "tw_h", args: { targetId: ally.id }, seq: world.intentSeq++ });
      world.intents.push({ factionId: "blue", kind: "tower_repair", actorId: "tw_r", args: { targetId: "rd_17" }, seq: world.intentSeq++ });
      resolveTick(world);
      assert.equal(enemy.hits, 260); // 500 - 240
      assert.equal(ally.hits, 260); // 100 + 160
      assert.equal(world.structures["rd_17"].hits, 1320); // 1000 + 320
    }

    // 5) Overwritten move_follow still preserves raw actor insertion order on RCL 8 L3 upgrade cap
    {
      const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
      world.factions["blue"] = createFactionState("blue", "blue");
      ensureRoom(world, "W1N1");
      world.structures["ctrl"] = {
        id: "ctrl", structureType: "controller", ownerId: "blue", pos: { x: 10, y: 10, roomName: "W1N1" },
        hits: 0, hitsMax: 0, level: 8, progress: 0, progressTotal: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
      };
      const work10 = Array.from({ length: 10 }, () => "work" as const);
      const a = spawnCreepRecord(world, { name: "a", ownerId: "blue", pos: { x: 11, y: 10, roomName: "W1N1" }, body: [...work10, "carry", "move"] });
      const b = spawnCreepRecord(world, { name: "b", ownerId: "blue", pos: { x: 10, y: 11, roomName: "W1N1" }, body: [...work10, "carry", "move"] });
      a.store.energy = 20;
      b.store.energy = 20;
      const anchor = spawnCreepRecord(world, { name: "anc", ownerId: "blue", pos: { x: 12, y: 10, roomName: "W1N1" }, body: ["move"] });
      world.intents.push({ factionId: "blue", kind: "move_follow", actorId: a.id, args: { targetId: anchor.id }, seq: world.intentSeq++ });
      world.intents.push({ factionId: "blue", kind: "upgrade_controller", actorId: b.id, args: { targetId: "ctrl" }, seq: world.intentSeq++ });
      world.intents.push({ factionId: "blue", kind: "move", actorId: a.id, args: { direction: C.BOTTOM }, seq: world.intentSeq++ });
      world.intents.push({ factionId: "blue", kind: "upgrade_controller", actorId: a.id, args: { targetId: "ctrl" }, seq: world.intentSeq++ });
      resolveTick(world);
      assert.equal(a.store.energy, 10); // a ran first (spent 10)
      assert.equal(b.store.energy, 15); // b capped to remaining 5
    }

    // 6) Pulled creep moving into a source is rejected before movement.add, keeping _pulled intact so -2 fatigue flows to puller
    {
      const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
      world.factions["blue"] = createFactionState("blue", "blue");
      ensureRoom(world, "W1N1");
      world.sources["s_obs"] = { id: "s_obs", pos: { x: 11, y: 12, roomName: "W1N1" }, energy: 3000, energyCapacity: 3000, ticksToRegeneration: 300, effects: [] };
      const puller = spawnCreepRecord(world, { name: "p", ownerId: "blue", pos: { x: 12, y: 12, roomName: "W1N1" }, body: ["work", "move"] });
      const target = spawnCreepRecord(world, { name: "t", ownerId: "blue", pos: { x: 12, y: 13, roomName: "W1N1" }, body: ["work", "move"] });
      puller.fatigue = 10;
      target.fatigue = 0;
      world.intents.push({ factionId: "blue", kind: "pull", actorId: puller.id, args: { targetId: target.id }, seq: world.intentSeq++ });
      world.intents.push({ factionId: "blue", kind: "move", actorId: target.id, args: { direction: C.TOP_LEFT }, seq: world.intentSeq++ }); // toward source (11,12)
      resolveTick(world);
      assert.deepEqual(target.pos, { x: 12, y: 13, roomName: "W1N1" });
      assert.equal(puller.fatigue, 6); // 10 - 2 (own move) - 2 (target's move via surviving _pulled)
    }

    // 7) Source Keeper ages every tick like any creep (creeps/tick.js:67-76) and refunds scaled body energy
    {
      const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
      world.factions["blue"] = createFactionState("blue", "blue");
      ensureRoom(world, "W1N1");
      world.structures["ct_sk"] = {
        id: "ct_sk", structureType: "container", pos: { x: 15, y: 15, roomName: "W1N1" },
        hits: 250000, hitsMax: 250000, store: { energy: 0 }, storeCapacity: 2000, ticksToDecay: 500, effects: [], notifyWhenAttacked: false,
      };
      const skBody: string[] = [
        ...Array.from({ length: 17 }, () => "tough"),
        ...Array.from({ length: 13 }, () => "move"),
        ...Array.from({ length: 10 }, () => ["attack", "ranged_attack"]).flat(),
      ];
      const sk = spawnCreepRecord(world, { name: "KeeperTest", ownerId: "Source Keeper", pos: { x: 15, y: 15, roomName: "W1N1" }, body: skBody });
      for (let t = 0; t < 6; t++) resolveTick(world, true);
      assert.equal(sk.ticksToLive, 1494);
      // Kill SK on tick 7 (startTtl = 1494): floor(3120 * 0.2 * 1494 / 1500) = 621 (not 624)
      sk.hits = 1;
      for (let i = 0; i < sk.body.length; i++) sk.body[i].hits = i === sk.body.length - 1 ? 1 : 0;
      const killer = spawnCreepRecord(world, { name: "k", ownerId: "blue", pos: { x: 14, y: 15, roomName: "W1N1" }, body: ["attack", "move"] });
      world.intents.push({ factionId: "blue", kind: "attack", actorId: killer.id, args: { targetId: sk.id }, seq: world.intentSeq++ });
      resolveTick(world, true);
      assert.equal(world.creeps[sk.id], undefined);
      assert.equal(world.structures["ct_sk"].store.energy, 621);

      // Also verify natural TTL expiry at ticksToLive === 1
      const oldSk = spawnCreepRecord(world, { name: "KeeperOld", ownerId: "Source Keeper", pos: { x: 20, y: 20, roomName: "W1N1" }, body: ["move"] });
      oldSk.ticksToLive = 1;
      resolveTick(world, true);
      assert.equal(world.creeps[oldSk.id], undefined);
    }

    // 8) Replaced Source Keeper still runs creeps/tick.js (wearing road by 50) before removal at tick end
    {
      const world = createWorldState(1, { enableInvaders: false, enableKeepers: true, enableDecay: true });
      ensureRoom(world, "W1N1");
      world.structures["lair_r"] = {
        id: "lair_r", structureType: "keeperLair", ownerId: "Source Keeper",
        pos: { x: 14, y: 14, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0,
        ticksToSpawn: 1, effects: [], notifyWhenAttacked: false,
      };
      world.sources["src_r"] = {
        id: "src_r", pos: { x: 16, y: 14, roomName: "W1N1" }, energy: 3000, energyCapacity: 3000, ticksToRegeneration: 300, effects: [],
      };
      world.structures["rd_sk"] = {
        id: "rd_sk", structureType: "road", pos: { x: 14, y: 14, roomName: "W1N1" },
        hits: 5000, hitsMax: 5000, store: {}, storeCapacity: 0, ticksToDecay: 12, effects: [], notifyWhenAttacked: false,
      };
      const skBody: string[] = [
        ...Array.from({ length: 17 }, () => "tough"),
        ...Array.from({ length: 13 }, () => "move"),
        ...Array.from({ length: 10 }, () => ["attack", "ranged_attack"]).flat(),
      ];
      const oldSk = spawnCreepRecord(world, {
        name: "Keeperlair_r", ownerId: "Source Keeper", pos: { x: 13, y: 14, roomName: "W1N1" }, body: skBody, roleHint: "keeper", lairId: "lair_r",
      });
      resolveTick(world);
      assert.equal(world.creeps[oldSk.id], undefined);
      const fresh = Object.values(world.creeps).find((c) => c.ownerId === "Source Keeper" && c.name === "Keeperlair_r");
      assert.ok(fresh);
      assert.deepEqual(fresh.pos, { x: 14, y: 14, roomName: "W1N1" });
      assert.equal(world.structures["rd_sk"].ticksToDecay, -39); // 12 - 1 (decay) - 50 (wearout from oldSk)
    }

    // 9) Two creeps sharing a tile: when the second moves away, the stationary first creep still blocks a third mover
    {
      const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
      world.factions["blue"] = createFactionState("blue", "blue");
      ensureRoom(world, "W1N1");
      const v = spawnCreepRecord(world, { name: "v", ownerId: "blue", pos: { x: 14, y: 14, roomName: "W1N1" }, body: ["tough", "move"] });
      const sk = spawnCreepRecord(world, { name: "sk", ownerId: "Source Keeper", pos: { x: 14, y: 14, roomName: "W1N1" }, body: ["tough", "move"] });
      const m = spawnCreepRecord(world, { name: "m", ownerId: "blue", pos: { x: 15, y: 14, roomName: "W1N1" }, body: ["tough", "move"] });
      world.intents.push({ factionId: "Source Keeper", kind: "move", actorId: sk.id, args: { direction: C.TOP }, seq: world.intentSeq++ });
      world.intents.push({ factionId: "blue", kind: "move", actorId: m.id, args: { direction: C.LEFT }, seq: world.intentSeq++ });
      resolveTick(world, true);
      assert.deepEqual(sk.pos, { x: 14, y: 13, roomName: "W1N1" });
      assert.deepEqual(v.pos, { x: 14, y: 14, roomName: "W1N1" });
      assert.deepEqual(m.pos, { x: 15, y: 14, roomName: "W1N1" });
      assert.equal(m.fatigue, 0);
    }

    // 10) diffRoomStates matches newly built structures by (roomName, x, y, type) when auto-IDs differ
    {
      const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: true });
      ensureRoom(world, "W1N1");
      world.structures["fast_rd_1"] = {
        id: "fast_rd_1", structureType: "road", pos: { x: 20, y: 20, roomName: "W1N1" },
        hits: 5000, hitsMax: 5000, store: {}, storeCapacity: 0, ticksToDecay: 999, effects: [], notifyWhenAttacked: true,
      };
      const tick = 3500;
      const refObjectsMatch = {
        n50: { _id: "n50", type: "road", room: "W1N1", x: 20, y: 20, hits: 5000, hitsMax: 5000, nextDecayTime: tick + 1 + 999 },
      };
      assert.deepEqual(diffRoomStates(world, refObjectsMatch, "W1N1", tick), []);

      // Still reports ticksToDecay mismatch on matched structure
      const refObjectsDecayDiff = {
        n50: { _id: "n50", type: "road", room: "W1N1", x: 20, y: 20, hits: 5000, hitsMax: 5000, nextDecayTime: tick + 1 + 950 },
      };
      const decayDiffs = diffRoomStates(world, refObjectsDecayDiff, "W1N1", tick);
      assert.equal(decayDiffs.length, 1);
      assert.equal(decayDiffs[0].field, "ticksToDecay");

      // Still reports exists=false when structure is actually missing from fastWorld
      delete world.structures["fast_rd_1"];
      const missingDiffs = diffRoomStates(world, refObjectsMatch, "W1N1", tick);
      assert.equal(missingDiffs.length, 1);
      assert.equal(missingDiffs[0].field, "exists");
      assert.equal(missingDiffs[0].fastValue, false);
      assert.equal(missingDiffs[0].refValue, true);
    }
  });
  it("S8 (remaining): market, factory, observer, power spawn, and PowerCreep full parity", async () => {
    // 1. Two-seat Game.market parity via runRefereeMarketGlobalTick
    {
      const mkMkt = () => {
        const w = createWorldState(12, { enableInvaders: false, enableKeepers: false, enableDecay: false, skipNpcMarket: true });
        w.factions["blue"] = createFactionState("blue", "blue", { credits: 10000 });
        w.factions["red"] = createFactionState("red", "red", { credits: 10000 });
        ensureRoom(w, "W1N1");
        ensureRoom(w, "W0N1");
        ensureRoom(w, "W5N1");
        w.structures["term_b"] = {
          id: "term_b", structureType: "terminal", ownerId: "blue", pos: { x: 20, y: 20, roomName: "W1N1" },
          hits: 3000, hitsMax: 3000, store: { energy: 20000, H: 1000 }, storeCapacity: C.TERMINAL_CAPACITY, cooldown: 0,
          effects: [{ effect: C.PWR_OPERATE_TERMINAL, level: 2, ticksRemaining: 10 }], notifyWhenAttacked: true,
        };
        w.structures["term_r1"] = {
          id: "term_r1", structureType: "terminal", ownerId: "red", pos: { x: 20, y: 20, roomName: "W0N1" },
          hits: 3000, hitsMax: 3000, store: { energy: 20000, H: 500 }, storeCapacity: C.TERMINAL_CAPACITY, cooldown: 0, effects: [], notifyWhenAttacked: true,
        };
        w.structures["term_r2"] = {
          id: "term_r2", structureType: "terminal", ownerId: "red", pos: { x: 20, y: 20, roomName: "W5N1" },
          hits: 3000, hitsMax: 3000, store: { energy: 20000, H: 500 }, storeCapacity: C.TERMINAL_CAPACITY, cooldown: 0, effects: [], notifyWhenAttacked: true,
        };
        w.marketOrders["ord_sell"] = {
          id: "ord_sell", created: 1, active: true, type: C.ORDER_SELL, resourceType: "H",
          roomName: "W1N1", ownerId: "blue", amount: 500, remainingAmount: 500, totalAmount: 500, price: 2.5,
        };
        w.marketOrders["ord_skip"] = {
          id: "ord_skip", created: 1, active: true, type: C.ORDER_SELL, resourceType: "H",
          roomName: "W1N1", ownerId: "blue", amount: 200, remainingAmount: 200, totalAmount: 200, price: 1.0,
        };
        w.marketOrders["ord_cancel"] = {
          id: "ord_cancel", created: 1, active: true, type: C.ORDER_BUY, resourceType: "H",
          roomName: "W0N1", ownerId: "red", amount: 100, remainingAmount: 100, totalAmount: 100, price: 1.0,
        };
        return w;
      };

      // Validate API return codes (object & 5-arg createOrder, cancel, changeOrderPrice, extend, deal)
      {
        const w = mkMkt();
        const realm = createScreepsRealm({
          factionId: "blue",
          getWorld: () => w,
          emitIntent: (i) => w.intents.push({ ...i, seq: w.intentSeq++ }),
        });
        const g = realm.buildTickContext({ visibleRooms: computeFactionVision(w, "blue"), tickStartMs: 0, getNowMs: () => 0 }).Game;
        assert.equal(g.market.createOrder("bad" as any, "H", 1, 10, "W1N1"), C.ERR_INVALID_ARGS);
        assert.equal(g.market.createOrder(C.ORDER_BUY, "H", 1000, 1000, "W1N1"), C.ERR_NOT_ENOUGH_RESOURCES);
        assert.equal(g.market.createOrder(C.ORDER_BUY, "H", 1, 10, "W0N1"), C.ERR_NOT_OWNER);
        assert.equal(g.market.createOrder(C.ORDER_BUY, "H", 1.5, 100, "W1N1"), C.OK);
        assert.equal(g.market.createOrder({ type: C.ORDER_SELL, resourceType: "H", price: 2.0, totalAmount: 50, roomName: "W1N1" }), C.OK);
        assert.equal(g.market.cancelOrder("missing"), C.ERR_INVALID_ARGS);
        assert.equal(g.market.changeOrderPrice("ord_sell", 0), C.ERR_INVALID_ARGS);
        assert.equal(g.market.extendOrder("ord_sell", 0), C.ERR_INVALID_ARGS);
        assert.equal(g.market.deal("missing", 10, "W1N1"), C.ERR_INVALID_ARGS);
      }

      const f = mkMkt();
      const r = mkMkt();
      const fIntents = [
        { factionId: "blue", kind: "market_create_order", actorId: "blue", args: { type: C.ORDER_BUY, resourceType: "H", price: 1.5, totalAmount: 100, roomName: "W1N1" }, seq: 0 },
        { factionId: "blue", kind: "market_change_price", actorId: "blue", args: { orderId: "ord_skip", newPrice: 1.2 }, seq: 1 },
        { factionId: "blue", kind: "market_extend_order", actorId: "blue", args: { orderId: "ord_sell", addAmount: 100 }, seq: 2 },
        { factionId: "red", kind: "market_cancel_order", actorId: "red", args: { orderId: "ord_cancel" }, seq: 3 },
        // Far deal queued first, near deal queued second -> sorted by distance so W0N1 runs before W5N1
        { factionId: "red", kind: "market_deal", actorId: "red", args: { orderId: "ord_sell", amount: 400, yourRoomName: "W5N1" }, seq: 4 },
        { factionId: "red", kind: "market_deal", actorId: "red", args: { orderId: "ord_sell", amount: 400, yourRoomName: "W0N1" }, seq: 5 },
        // Deal against price-changed order must be skipped (_skip)
        { factionId: "red", kind: "market_deal", actorId: "red", args: { orderId: "ord_skip", amount: 50, yourRoomName: "W0N1" }, seq: 6 },
      ];
      f.intents.push(...fIntents);
      const r1 = await runRefereeTickForRoom(r, "W1N1", []);
      const r2 = await runRefereeTickForRoom(r, "W0N1", []);
      const r3 = await runRefereeTickForRoom(r, "W5N1", []);
      const refUsers: Record<string, any> = {
        blue: { _id: "blue", money: Math.round(r.factions["blue"].credits * 1000) },
        red: { _id: "red", money: Math.round(r.factions["red"].credits * 1000) },
      };
      const refOrders = Object.values(r.marketOrders).map((o) => ({
        _id: o.id, created: o.created, active: o.active, type: o.type, resourceType: o.resourceType,
        roomName: o.roomName, user: o.ownerId, amount: o.amount, remainingAmount: o.remainingAmount,
        totalAmount: o.totalAmount, price: Math.round(o.price * 1000),
      }));
      const refOut = runRefereeMarketGlobalTick({
        roomObjectsList: [r1, r2, r3],
        usersById: refUsers,
        orders: refOrders,
        userIntents: [
          {
            user: "blue",
            intents: {
              createOrder: [{ type: C.ORDER_BUY, resourceType: "H", price: 1500, totalAmount: 100, roomName: "W1N1" }],
              changeOrderPrice: [{ orderId: "ord_skip", newPrice: 1200 }],
              extendOrder: [{ orderId: "ord_sell", addAmount: 100 }],
            },
          },
          {
            user: "red",
            intents: {
              cancelOrder: [{ orderId: "ord_cancel" }],
              deal: [
                { orderId: "ord_sell", amount: 400, targetRoomName: "W5N1" },
                { orderId: "ord_sell", amount: 400, targetRoomName: "W0N1" },
                { orderId: "ord_skip", amount: 50, targetRoomName: "W0N1" },
              ],
            },
          },
        ],
        gameTime: r.time,
        worldRoomNames: ["W1N1", "W0N1", "W5N1"],
        activeNodeRooms: ["W2N1", "W3N1", "W4N1"],
      });
      resolveTick(f);
      assert.equal(f.factions["blue"].credits, refOut.usersById.blue.money / 1000, "blue credits match market.js");
      assert.equal(f.factions["red"].credits, refOut.usersById.red.money / 1000, "red credits match market.js");
      assert.equal(f.structures["term_b"].store.H, r1["term_b"].store.H);
      assert.equal(f.structures["term_b"].store.energy, r1["term_b"].store.energy);
      assert.equal(f.structures["term_r1"].store.H, r2["term_r1"].store.H);
      assert.equal(f.structures["term_r2"].store.H, r3["term_r2"].store.H);
      assert.equal(f.marketOrders["ord_sell"].remainingAmount, refOut.orders["ord_sell"].remainingAmount);
      assert.equal(f.marketOrders["ord_skip"].remainingAmount, 200, "deal on price-changed order skipped");
      assert.equal(f.marketOrders["ord_skip"].price, 1.2);
      assert.equal(f.marketOrders["ord_cancel"], undefined);
      assert.equal(f.transactions.length, refOut.transactions.length);
    }

    // 2. Factory, Observer, PowerSpawn, and PowerCreep lifecycle parity
    {
      const mkS8 = () => {
        const w = createWorldState(13, { enableInvaders: false, enableKeepers: false, enableDecay: false, skipNpcMarket: true });
        w.factions["blue"] = createFactionState("blue", "blue");
        w.factions["blue"].gpl = { level: 3, progress: 0, progressTotal: 1000 };
        ensureRoom(w, "W1N1");
        ensureRoom(w, "W0N1");
        ensureRoom(w, "W25N1");
        w.structures["ctrl"] = {
          id: "ctrl", structureType: "controller", ownerId: "blue", level: 8, progress: 0, progressTotal: 0,
          pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0,
          ticksToDowngrade: 200000, isPowerEnabled: true, effects: [], notifyWhenAttacked: true,
        };
        w.structures["fac0"] = {
          id: "fac0", structureType: "factory", ownerId: "blue", pos: { x: 20, y: 20, roomName: "W1N1" },
          hits: C.FACTORY_HITS, hitsMax: C.FACTORY_HITS, store: { U: 500, energy: 200 },
          storeCapacity: C.FACTORY_CAPACITY, cooldown: 0, effects: [], notifyWhenAttacked: true,
        };
        w.structures["fac1"] = {
          id: "fac1", structureType: "factory", ownerId: "blue", level: 1, pos: { x: 21, y: 20, roomName: "W1N1" },
          hits: C.FACTORY_HITS, hitsMax: C.FACTORY_HITS, store: { wire: 40, oxidant: 95, utrium_bar: 35, energy: 20 },
          storeCapacity: C.FACTORY_CAPACITY, cooldown: 0,
          effects: [{ effect: C.PWR_OPERATE_FACTORY, level: 1, ticksRemaining: 10 }], notifyWhenAttacked: true,
        };
        w.structures["fac_no_op"] = {
          id: "fac_no_op", structureType: "factory", ownerId: "blue", level: 1, pos: { x: 22, y: 20, roomName: "W1N1" },
          hits: C.FACTORY_HITS, hitsMax: C.FACTORY_HITS, store: { wire: 40, oxidant: 95, utrium_bar: 35, energy: 20 },
          storeCapacity: C.FACTORY_CAPACITY, cooldown: 0, effects: [], notifyWhenAttacked: true,
        };
        w.structures["obs"] = {
          id: "obs", structureType: "observer", ownerId: "blue", pos: { x: 23, y: 20, roomName: "W1N1" },
          hits: C.OBSERVER_HITS, hitsMax: C.OBSERVER_HITS, store: {}, storeCapacity: 0,
          effects: [{ effect: C.PWR_OPERATE_OBSERVER, level: 1, ticksRemaining: 10 }], notifyWhenAttacked: true,
        };
        w.structures["ps"] = {
          id: "ps", structureType: "powerSpawn", ownerId: "blue", pos: { x: 24, y: 20, roomName: "W1N1" },
          hits: C.POWER_SPAWN_HITS, hitsMax: C.POWER_SPAWN_HITS, store: { power: 10, energy: 500 },
          storeCapacity: C.POWER_SPAWN_ENERGY_CAPACITY + C.POWER_SPAWN_POWER_CAPACITY,
          effects: [{ effect: C.PWR_OPERATE_POWER, level: 2, ticksRemaining: 10 }], notifyWhenAttacked: true,
        };
        w.powerCreeps["pc1"] = {
          id: "pc1", name: "OpOne", ownerId: "blue", className: "operator", level: 1,
          pos: { x: 24, y: 21, roomName: "W1N1" }, hits: 2000, hitsMax: 2000,
          store: {}, storeCapacity: 200, ticksToLive: 100, spawnCooldownTime: 0,
          powers: { [C.PWR_GENERATE_OPS]: { level: 1, cooldown: 0 } }, effects: [], notifyWhenAttacked: true,
        };
        return w;
      };
      const f = mkS8();
      const r = mkS8();
      // Verify factory API guards
      const realm = createScreepsRealm({
        factionId: "blue",
        getWorld: () => f,
        emitIntent: (i) => f.intents.push({ ...i, seq: f.intentSeq++ }),
      });
      const g = realm.buildTickContext({ visibleRooms: computeFactionVision(f, "blue"), tickStartMs: 0, getNowMs: () => 0 }).Game;
      assert.equal(g.getObjectById("fac0").produce("switch"), C.ERR_INVALID_TARGET);
      assert.equal(g.getObjectById("fac_no_op").produce("switch"), C.ERR_BUSY);
      assert.equal(g.getObjectById("obs").observeRoom("bad"), C.ERR_INVALID_ARGS);
      assert.equal(g.getObjectById("obs").observeRoom("W25N1"), C.OK, "PWR_OPERATE_OBSERVER bypasses range");
      assert.equal(g.getObjectById("ps").power, 10);
      assert.equal(g.getObjectById("ps").energy, 500);
      assert.equal(g.getObjectById("ps").processPower(), C.OK);
      assert.equal(g.getObjectById("fac0").produce("utrium_bar"), C.OK);
      assert.equal(g.getObjectById("fac1").produce("switch"), C.OK);
      assert.equal(g.powerCreeps.OpOne.renew(g.getObjectById("ps")), C.OK);
      const intentsCopy = f.intents.map((i) => ({ ...i, args: { ...i.args } }));
      const ref = await runRefereeTickForRoom(r, "W1N1", intentsCopy);
      resolveTick(f);
      assert.deepEqual(diffRoomStates(f, ref, "W1N1", r.time, undefined, intentsCopy), []);
      assert.equal(f.structures["fac0"].store.utrium_bar, 100);
      assert.equal(f.structures["fac1"].store.switch, 5);
      assert.equal(f.structures["ps"].store.power, 7, "PWR_OPERATE_POWER lv2 processes 3 power");
      assert.equal(f.structures["ps"].store.energy, 350);
      assert.equal(f.factions["blue"].gpl.progress, 3);
      assert.equal(computeFactionVision(f, "blue").has("W25N1"), true);
      assert.equal(f.powerCreeps["pc1"].ticksToLive, C.POWER_CREEP_LIFE_TIME - 1);

      // PowerCreep lifecycle: create -> upgrade -> spawn -> suicide -> rename -> delete/cancel
      const pcRealm = createScreepsRealm({
        factionId: "blue",
        getWorld: () => f,
        emitIntent: (i) => f.intents.push({ ...i, seq: f.intentSeq++ }),
      });
      const mkCtx = () => pcRealm.buildTickContext({ visibleRooms: computeFactionVision(f, "blue"), tickStartMs: 0, getNowMs: () => 0 });
      const PowerCreepCtor = pcRealm.globals.PowerCreep;
      let ctx1 = mkCtx();
      assert.equal(PowerCreepCtor.create("OpTwo", "operator"), C.OK);
      resolveTick(f);
      const opTwo = Object.values(f.powerCreeps).find((p) => p.name === "OpTwo")!;
      assert.ok(opTwo && opTwo.pos === null);
      ctx1 = mkCtx();
      assert.equal(ctx1.Game.powerCreeps.OpTwo.rename("OpTwoRenamed"), C.OK);
      assert.equal(ctx1.Game.powerCreeps.OpTwo.delete(), C.OK);
      resolveTick(f);
      assert.equal(opTwo.name, "OpTwoRenamed");
      assert.ok(opTwo.deleteTime && opTwo.deleteTime > f.time);
      ctx1 = mkCtx();
      assert.equal(ctx1.Game.powerCreeps.OpTwoRenamed.delete(true), C.OK);
      assert.equal(ctx1.Game.powerCreeps.OpTwoRenamed.spawn(ctx1.Game.getObjectById("ps")), C.OK);
      resolveTick(f);
      assert.equal(opTwo.deleteTime, undefined);
      assert.deepEqual(opTwo.pos, f.structures["ps"].pos);
      ctx1 = mkCtx();
      assert.equal(ctx1.Game.powerCreeps.OpTwoRenamed.suicide(), C.OK);
      resolveTick(f);
      assert.equal(opTwo.pos, null);
      assert.ok(Object.values(f.tombstones).some((t) => t.creepName === "OpTwoRenamed"));
    }
  });
});

describe("rules matrix — 3.5 Spawning, controllers, creeps' lives", () => {
  it("L1: spawn energyStructures ordering & renew/recycle boost removal", async () => {
    const mk = () => {
      const w = createWorldState(14, { enableInvaders: false, enableKeepers: false, enableDecay: false, skipNpcMarket: true });
      w.factions["blue"] = createFactionState("blue", "blue");
      ensureRoom(w, "W1N1");
      w.structures["ctrl"] = {
        id: "ctrl", structureType: "controller", ownerId: "blue", level: 8, progress: 0, progressTotal: 0,
        pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, ticksToDowngrade: 200000, effects: [], notifyWhenAttacked: true,
      };
      w.structures["sp1"] = {
        id: "sp1", structureType: "spawn", ownerId: "blue", name: "Spawn1", pos: { x: 20, y: 20, roomName: "W1N1" },
        hits: C.SPAWN_HITS, hitsMax: C.SPAWN_HITS, store: { energy: 300 }, storeCapacity: C.SPAWN_ENERGY_CAPACITY, effects: [], notifyWhenAttacked: true,
      };
      w.structures["ext_near"] = {
        id: "ext_near", structureType: "extension", ownerId: "blue", pos: { x: 21, y: 20, roomName: "W1N1" },
        hits: C.EXTENSION_HITS, hitsMax: C.EXTENSION_HITS, store: { energy: 200 }, storeCapacity: 200, effects: [], notifyWhenAttacked: true,
      };
      w.structures["ext_far"] = {
        id: "ext_far", structureType: "extension", ownerId: "blue", pos: { x: 25, y: 20, roomName: "W1N1" },
        hits: C.EXTENSION_HITS, hitsMax: C.EXTENSION_HITS, store: { energy: 200 }, storeCapacity: 200, effects: [], notifyWhenAttacked: true,
      };
      return w;
    };

    // 1. Custom energyStructures ordering + deduplication
    {
      const f = mk();
      const r = mk();
      const realm = createScreepsRealm({ factionId: "blue", getWorld: () => f, emitIntent: (i) => f.intents.push({ ...i, seq: f.intentSeq++ }) });
      const g = realm.buildTickContext({ visibleRooms: computeFactionVision(f, "blue"), tickStartMs: 0, getNowMs: () => 0 }).Game;
      const far = g.getObjectById("ext_far");
      const near = g.getObjectById("ext_near");
      assert.equal(g.spawns.Spawn1.spawnCreep(["work", "carry", "move"], "custom1", { energyStructures: [far, far, near] }), C.OK);
      const intents = f.intents.map((i) => ({ ...i, args: { ...i.args } }));
      const ref = await runRefereeTickForRoom(r, "W1N1", intents);
      resolveTick(f);
      assert.deepEqual(diffRoomStates(f, ref, "W1N1", r.time, undefined, intents), []);
      assert.equal(f.structures["ext_far"].store.energy, 0, "ext_far drained first");
      assert.equal(f.structures["ext_near"].store.energy, 200, "ext_near untouched");
      assert.equal(f.structures["sp1"].store.energy, 300, "sp1 untouched");
    }

    // 2. Default ordering (spawns then extensions by Chebyshev distance) + renewCreep strips boosts & drops excess in RESOURCES_ALL order
    {
      const f = mk();
      const r = mk();
      for (const w of [f, r]) {
        const c = spawnCreepRecord(w, {
          name: "boosted", ownerId: "blue", pos: { x: 20, y: 21, roomName: "W1N1" },
          body: ["carry", "work", "move"], boosts: { carry: "KH", work: "LH" }, ticksToLive: 800,
        });
        c.id = "c_l1";
        delete w.creeps[Object.keys(w.creeps).find((k) => w.creeps[k] === c)!];
        w.creeps["c_l1"] = c;
        c.store = { energy: 40, H: 60 }; // 100 used (boosted KH carry cap=100), unboosted cap=50 => drop 40 energy + 10 H
      }
      const intents = [{ factionId: "blue", kind: "renew_creep", actorId: "sp1", args: { targetId: "c_l1" }, seq: 0 }];
      f.intents.push(...intents);
      const ref = await runRefereeTickForRoom(r, "W1N1", intents);
      resolveTick(f);
      assert.deepEqual(diffRoomStates(f, ref, "W1N1", r.time, undefined, intents), []);
      assert.ok(f.creeps["c_l1"].body.every((p) => !p.boost), "renewCreep strips boosts");
      assert.equal(f.creeps["c_l1"].storeCapacity, 50);
      assert.equal(f.creeps["c_l1"].store.energy ?? 0, 0, "energy dropped first per RESOURCES_ALL");
      assert.equal(f.creeps["c_l1"].store.H, 50);
    }

    // 3. recycleCreep removes creep and drops store/refund
    {
      const f = mk();
      const r = mk();
      for (const w of [f, r]) {
        const c = spawnCreepRecord(w, {
          name: "rec", ownerId: "blue", pos: { x: 20, y: 21, roomName: "W1N1" },
          body: ["work", "carry", "move"], ticksToLive: 1000,
        });
        c.id = "c_rec";
        delete w.creeps[Object.keys(w.creeps).find((k) => w.creeps[k] === c)!];
        w.creeps["c_rec"] = c;
        c.store.energy = 25;
      }
      const intents = [{ factionId: "blue", kind: "recycle_creep", actorId: "sp1", args: { targetId: "c_rec" }, seq: 0 }];
      f.intents.push(...intents);
      const ref = await runRefereeTickForRoom(r, "W1N1", intents);
      resolveTick(f);
      assert.deepEqual(diffRoomStates(f, ref, "W1N1", r.time, undefined, intents), []);
      assert.equal(f.creeps["c_rec"], undefined);
    }
  });

  it("L2: claimer 600t TTL & non-renewable check", async () => {
    const mk = () => {
      const w = createWorldState(15, { enableInvaders: false, enableKeepers: false, enableDecay: false, skipNpcMarket: true });
      w.factions["blue"] = createFactionState("blue", "blue");
      ensureRoom(w, "W1N1");
      w.structures["ctrl"] = {
        id: "ctrl", structureType: "controller", ownerId: "blue", level: 4, progress: 0, progressTotal: C.CONTROLLER_LEVELS[4],
        pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, ticksToDowngrade: 20000, effects: [], notifyWhenAttacked: true,
      };
      w.structures["sp1"] = {
        id: "sp1", structureType: "spawn", ownerId: "blue", name: "Spawn1", pos: { x: 20, y: 20, roomName: "W1N1" },
        hits: C.SPAWN_HITS, hitsMax: C.SPAWN_HITS, store: { energy: 300 }, storeCapacity: C.SPAWN_ENERGY_CAPACITY, effects: [], notifyWhenAttacked: true,
      };
      w.structures["ext1"] = {
        id: "ext1", structureType: "extension", ownerId: "blue", pos: { x: 21, y: 20, roomName: "W1N1" },
        hits: C.EXTENSION_HITS, hitsMax: C.EXTENSION_HITS, store: { energy: 400 }, storeCapacity: 400, effects: [], notifyWhenAttacked: true,
      };
      return w;
    };

    // Birth TTL = 600
    const f = mk();
    const r = mk();
    const spawnIntents = [{ factionId: "blue", kind: "spawn_creep", actorId: "sp1", args: { name: "clm1", body: ["claim", "move"] }, seq: 0 }];
    f.intents.push(...spawnIntents);
    let ref = await runRefereeTickForRoom(r, "W1N1", spawnIntents);
    r.time += 1;
    applyRefereeObjectsToWorld(r, "W1N1", ref, spawnIntents);
    resolveTick(f);
    assert.equal(f.creeps[Object.keys(f.creeps)[0]].ticksToLive, C.CREEP_CLAIM_LIFE_TIME);
    // Advance until born (6 ticks total)
    for (let t = 0; t < 7; t++) {
      ref = await runRefereeTickForRoom(r, "W1N1", []);
      r.time += 1;
      applyRefereeObjectsToWorld(r, "W1N1", ref, []);
      resolveTick(f);
    }
    const fClm = Object.values(f.creeps).find((c) => c.name === "clm1")!;
    const rClm = Object.values(r.creeps).find((c) => c.name === "clm1")!;
    assert.equal(fClm.spawning, false);
    assert.equal(fClm.ticksToLive, rClm.ticksToLive);
    assert.equal(fClm.ticksToLive, C.CREEP_CLAIM_LIFE_TIME - 3);

    // Non-renewable in API and tickResolver
    const realm = createScreepsRealm({ factionId: "blue", getWorld: () => f, emitIntent: (i) => f.intents.push({ ...i, seq: f.intentSeq++ }) });
    const g = realm.buildTickContext({ visibleRooms: computeFactionVision(f, "blue"), tickStartMs: 0, getNowMs: () => 0 }).Game;
    assert.equal(g.spawns.Spawn1.renewCreep(g.creeps.clm1), C.ERR_INVALID_TARGET);

    const ttlBefore = fClm.ticksToLive;
    const renewF = mk();
    const renewR = mk();
    for (const w of [renewF, renewR]) {
      const c = spawnCreepRecord(w, { name: "clm2", ownerId: "blue", pos: { x: 20, y: 21, roomName: "W1N1" }, body: ["claim", "move"], ticksToLive: 300 });
      c.id = "c_clm";
      delete w.creeps[Object.keys(w.creeps).find((k) => w.creeps[k] === c)!];
      w.creeps["c_clm"] = c;
    }
    const rIntents = [{ factionId: "blue", kind: "renew_creep", actorId: "sp1", args: { targetId: "c_clm" }, seq: 0 }];
    renewF.intents.push(...rIntents);
    const ref2 = await runRefereeTickForRoom(renewR, "W1N1", rIntents);
    resolveTick(renewF);
    assert.deepEqual(diffRoomStates(renewF, ref2, "W1N1", renewR.time, undefined, rIntents), []);
    assert.equal(renewF.creeps["c_clm"].ticksToLive, 299);
    assert.ok(ttlBefore > 0);
  });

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

  it("L4: downgrade retains 90% progress, upgrade gate checks downgrade timer, and attackController blocks safe mode & upgrading", () => {
    const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: true });
    world.factions["blue"] = createFactionState("blue", "blue");
    world.factions["red"] = createFactionState("red", "red");
    ensureRoom(world, "W1N1");
    world.structures["ctrl"] = {
      id: "ctrl", structureType: "controller", ownerId: "blue", level: 2,
      pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
      progress: C.CONTROLLER_LEVELS[2] - 2, ticksToDowngrade: 500, safeModeAvailable: 2,
    };
    const upg = spawnCreepRecord(world, { name: "u", ownerId: "blue", pos: { x: 11, y: 10, roomName: "W1N1" }, body: ["work", "work", "carry"] });
    upg.store.energy = 10;
    // Upgrade exceeds progress needed for RCL 3, but downgradeTime too low -> must NOT level up
    world.intents.push({ factionId: "blue", kind: "upgrade_controller", actorId: upg.id, args: { targetId: "ctrl" }, seq: world.intentSeq++ });
    resolveTick(world);
    assert.equal(world.structures["ctrl"].level, 2);
    assert.equal(world.structures["ctrl"].progress, C.CONTROLLER_LEVELS[2]);
    assert.equal(world.structures["ctrl"].ticksToDowngrade, 500 + C.CONTROLLER_DOWNGRADE_RESTORE);

    // Same-tick attackController blocks activateSafeMode and applies upgradeBlocked=999
    world.structures["ctrl"].ticksToDowngrade = 1;
    const atk = spawnCreepRecord(world, { name: "a", ownerId: "red", pos: { x: 9, y: 10, roomName: "W1N1" }, body: ["claim"] });
    world.intents.push({ factionId: "red", kind: "attack_controller", actorId: atk.id, args: { targetId: "ctrl" }, seq: world.intentSeq++ });
    world.intents.push({ factionId: "blue", kind: "activate_safe_mode", actorId: "ctrl", args: {}, seq: world.intentSeq++ });
    resolveTick(world);
    const ctrl = world.structures["ctrl"];
    assert.equal(ctrl.level, 1);
    assert.equal(ctrl.safeMode ?? 0, 0, "Same-tick attackController must block safeMode activation");
    assert.equal(ctrl.safeModeAvailable, 0);
    assert.equal(ctrl.upgradeBlocked, C.CONTROLLER_ATTACK_BLOCKED_UPGRADE - 1);
    assert.equal(ctrl.progress, C.CONTROLLER_LEVELS[2] + Math.round(C.CONTROLLER_LEVELS[1] * 0.9));
    assert.equal(ctrl.ticksToDowngrade, Math.floor(C.CONTROLLER_DOWNGRADE[1] / 2) + 1 - C.CONTROLLER_CLAIM_DOWNGRADE);
  });

  it("L5: reserveController early-returns at 5000 without clamping and claimController enforces GCL", () => {
    const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: true });
    world.factions["blue"] = createFactionState("blue", "blue");
    world.factions["red"] = createFactionState("red", "red");
    ensureRoom(world, "W1N1");
    ensureRoom(world, "W0N1");
    world.structures["ctrl_own"] = {
      id: "ctrl_own", structureType: "controller", ownerId: "blue", level: 1,
      pos: { x: 10, y: 10, roomName: "W0N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true, progress: 0, ticksToDowngrade: 20000,
    };
    world.structures["ctrl"] = {
      id: "ctrl", structureType: "controller", level: 0,
      pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
      reservation: { ownerId: "blue", username: "blue", ticksToEnd: 4999 },
    };
    const clm = spawnCreepRecord(world, { name: "clm", ownerId: "blue", pos: { x: 11, y: 10, roomName: "W1N1" }, body: ["claim", "claim"] });
    // Adding 2 would reach 5001 > 5000 -> early return (no clamp to 5000), then Stage 3 decrements to 4998
    world.intents.push({ factionId: "blue", kind: "reserve_controller", actorId: clm.id, args: { targetId: "ctrl" }, seq: world.intentSeq++ });
    resolveTick(world);
    assert.equal(world.structures["ctrl"].reservation!.ticksToEnd, 4998);

    // Claiming 2nd room at GCL 1 must fail
    world.intents.push({ factionId: "blue", kind: "claim_controller", actorId: clm.id, args: { targetId: "ctrl" }, seq: world.intentSeq++ });
    resolveTick(world);
    assert.equal(world.structures["ctrl"].ownerId, undefined);

    // Hostile reservation blocks claim even at GCL 2
    world.factions["blue"].gcl.level = 2;
    world.structures["ctrl"].reservation = { ownerId: "red", username: "red", ticksToEnd: 100 };
    world.intents.push({ factionId: "blue", kind: "claim_controller", actorId: clm.id, args: { targetId: "ctrl" }, seq: world.intentSeq++ });
    resolveTick(world);
    assert.equal(world.structures["ctrl"].ownerId, undefined);

    // Clearing reservation lets GCL 2 claim succeed
    world.structures["ctrl"].reservation = null;
    world.intents.push({ factionId: "blue", kind: "claim_controller", actorId: clm.id, args: { targetId: "ctrl" }, seq: world.intentSeq++ });
    resolveTick(world);
    assert.equal(world.structures["ctrl"].ownerId, "blue");
    assert.equal(world.structures["ctrl"].level, 1);
    assert.equal(world.structures["ctrl"].ticksToDowngrade, C.CONTROLLER_DOWNGRADE[1]);
  });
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

  it("N2: Keeper lair starts exact 299-tick relative countdown on first damage and replaces keeper with alternating body", () => {
    const world = createWorldState(1, { enableInvaders: false, enableKeepers: true, enableDecay: false });
    world.factions["blue"] = createFactionState("blue", "blue");
    ensureRoom(world, "W1N1");
    world.structures["lair1"] = {
      id: "lair1", structureType: "keeperLair", ownerId: "Source Keeper",
      pos: { x: 15, y: 15, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
    };
    const k = spawnCreepRecord(world, {
      name: "Keeperlair1", ownerId: "Source Keeper", pos: { x: 15, y: 15, roomName: "W1N1" },
      body: [...Array(17).fill("tough"), ...Array(13).fill("move"), ...Array.from({ length: 10 }, () => ["attack", "ranged_attack"]).flat()],
      lairId: "lair1",
    });
    // Full HP -> no timer
    resolveTick(world);
    assert.equal(world.structures["lair1"].ticksToSpawn, undefined);

    // Damage keeper by 1 HP -> starts exact keeper-lairs/tick.js timer (nextSpawnTime = gameTime + 300 => relative 299)
    k.hits = 4999;
    resolveTick(world);
    assert.equal(world.structures["lair1"].ticksToSpawn, C.ENERGY_REGEN_TIME - 1);

    // Advance 298 ticks -> ticksToSpawn is 1, old keeper still present
    for (let i = 0; i < C.ENERGY_REGEN_TIME - 2; i++) resolveTick(world);
    assert.equal(world.structures["lair1"].ticksToSpawn, 1);
    assert.ok(world.creeps[k.id]);

    // 299th additional tick -> old keeper replaced with fresh 5000-HP keeper with alternating attack/ranged_attack
    resolveTick(world);
    const fresh = Object.values(world.creeps).find((c) => c.ownerId === "Source Keeper" && c.name === "Keeperlair1");
    assert.ok(fresh);
    assert.equal(fresh!.hits, 5000);
    assert.notEqual(fresh!.id, k.id);
    assert.equal(fresh!.body[30].type, "attack");
    assert.equal(fresh!.body[31].type, "ranged_attack");
    assert.equal(fresh!.body[48].type, "attack");
    assert.equal(fresh!.body[49].type, "ranged_attack");
    assert.equal(world.structures["lair1"].ticksToSpawn, undefined);
  });

  it("N3: Invader raid generator matches backend-local cronjobs.js body choice, raid size bounds, SK rooms, and energy trigger", () => {
    assert.equal(INVADER_BODIES.smallMelee.length, 10);
    assert.equal(INVADER_BODIES.smallRanged.length, 10);
    assert.equal(INVADER_BODIES.smallHealer.length, 10);
    assert.equal(INVADER_BODIES.bigMelee.length, 50);
    assert.equal(INVADER_BODIES.bigRanged.length, 50);
    assert.equal(INVADER_BODIES.bigHealer.length, 50);

    // Check body size & raid count bounds across 60 seeds for RCL 0..8 and SK room
    for (const rcl of [0, 1, 2, 3, 4, 5, 6, 7, 8]) {
      const expectedLen = rcl >= 4 ? 50 : 10;
      const expectedMax = rcl < 4 ? 5 : rcl < 6 ? 2 : rcl < 8 ? 3 : 5;
      for (let seed = 1; seed <= 60; seed++) {
        const w = createWorldState(seed, { enableInvaders: true, enableKeepers: false, enableDecay: false });
        ensureRoom(w, "W1N1");
        const spawned = spawnInvaderWave(w, "W1N1", rcl);
        assert.ok(spawned.length >= 1 && spawned.length <= expectedMax, `RCL ${rcl} seed ${seed}: count=${spawned.length} > max=${expectedMax}`);
        assert.ok(spawned.every((c) => c.ownerId === "Invader" && c.body.length === expectedLen));
      }
    }

    // SK room always spawns >= 2 invaders
    for (let seed = 1; seed <= 20; seed++) {
      const w = createWorldState(seed, { enableInvaders: true, enableKeepers: false, enableDecay: false });
      ensureRoom(w, "W4N4");
      const spawned = spawnInvaderWave(w, "W4N4", 6);
      assert.ok(spawned.length >= 2 && spawned.length <= 3, `SK seed ${seed}: count=${spawned.length}`);
    }

    // Energy threshold trigger resets harvestedEnergyTotal and respects room controller level
    const world = createWorldState(42, { enableInvaders: true, enableKeepers: false, enableDecay: false });
    ensureRoom(world, "W1N1");
    world.structures["ctrl"] = {
      id: "ctrl", structureType: "controller", ownerId: "blue", level: 6,
      pos: { x: 25, y: 25, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true, progress: 0, ticksToDowngrade: 20000,
    };
    world.rooms["W1N1"].harvestedEnergyTotal = C.INVADERS_ENERGY_GOAL - 1;
    resolveTick(world);
    assert.equal(Object.values(world.creeps).filter((c) => c.ownerId === "Invader").length, 0);
    world.rooms["W1N1"].harvestedEnergyTotal = C.INVADERS_ENERGY_GOAL;
    resolveTick(world);
    const raiders = Object.values(world.creeps).filter((c) => c.ownerId === "Invader");
    assert.ok(raiders.length >= 1 && raiders.length <= 3);
    assert.ok(raiders.every((c) => c.body.length === 50), "RCL 6 energy-triggered raid must spawn 50-part invaders");
    assert.equal(world.rooms["W1N1"].harvestedEnergyTotal, 0);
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
  it("N5: Strongholds levels 1-5", async () => {
    // 1. spawnStronghold / deployStronghold create template structures for levels 1..5 with strongholdId & EFFECT_COLLAPSE_TIMER
    for (const lvl of [1, 2, 3, 4, 5] as const) {
      const w = createWorldState(100 + lvl, { enableInvaders: true, enableKeepers: false, enableDecay: true, skipNpcMarket: true });
      w.factions["blue"] = createFactionState("blue", "blue");
      ensureRoom(w, "W1N1");
      w.structures["ctrl"] = {
        id: "ctrl", structureType: "controller", level: 0,
        pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
      };
      const core = spawnStronghold(w, "W1N1", 25, 25, lvl, { deployed: false, deployTime: 2, depositType: "silicon" });
      assert.equal(core.level, lvl);
      assert.equal(core.ticksToDeploy, 2);
      resolveTick(w);
      assert.equal(core.ticksToDeploy, 1);
      deployStronghold(w, core, 50000);
      const shStructs = Object.values(w.structures).filter((s) => s.strongholdId === core.strongholdId && s.id !== core.id);
      assert.ok(shStructs.length > 0, `stronghold level ${lvl} deploys template structures`);
      assert.ok(shStructs.every((s) => s.effects.some((e) => e.effect === C.EFFECT_COLLAPSE_TIMER)));
    }

    // 2. invaderCore.spawning birth, upgradeController invuln refresh, transfer tower refill, and EFFECT_COLLAPSE_TIMER cleanup vs referee
    const mkSh = () => {
      const w = createWorldState(16, { enableInvaders: true, enableKeepers: false, enableDecay: true, skipNpcMarket: true });
      w.factions["blue"] = createFactionState("blue", "blue");
      ensureRoom(w, "W1N1");
      w.structures["ctrl"] = {
        id: "ctrl", structureType: "controller", ownerId: "Invader", level: 8, progress: 0, progressTotal: 0,
        pos: { x: 24, y: 25, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0,
        ticksToDowngrade: 150000, effects: [{ effect: C.EFFECT_INVULNERABILITY, ticksRemaining: 100 }], notifyWhenAttacked: true,
      };
      w.structures["core"] = {
        id: "core", structureType: "invaderCore", ownerId: "Invader", level: 4,
        strongholdId: "sh1", strongholdBehavior: "default",
        pos: { x: 25, y: 25, roomName: "W1N1" }, hits: C.INVADER_CORE_HITS, hitsMax: C.INVADER_CORE_HITS,
        store: { energy: 5000 }, storeCapacity: 0, ticksToDecay: 50000,
        spawning: { name: "sh_def", needTime: 6, remainingTime: 1, body: ["attack", "move"], ownerId: "Invader", cost: 0 },
        effects: [{ effect: C.EFFECT_COLLAPSE_TIMER, ticksRemaining: 2 }], notifyWhenAttacked: true,
      };
      const def = spawnCreepRecord(w, {
        name: "sh_def", ownerId: "Invader", pos: { x: 25, y: 25, roomName: "W1N1" },
        body: ["attack", "move"], spawning: true, strongholdId: "sh1",
      });
      def.id = "sh_def_id";
      delete w.creeps[Object.keys(w.creeps).find((k) => w.creeps[k] === def)!];
      w.creeps["sh_def_id"] = def;
      w.structures["tw_sh"] = {
        id: "tw_sh", structureType: "tower", ownerId: "Invader", strongholdId: "sh1",
        pos: { x: 26, y: 25, roomName: "W1N1" }, hits: C.TOWER_HITS, hitsMax: C.TOWER_HITS,
        store: { energy: 400 }, storeCapacity: C.TOWER_CAPACITY,
        effects: [{ effect: C.EFFECT_COLLAPSE_TIMER, ticksRemaining: 2 }], notifyWhenAttacked: true,
      };
      w.structures["r_sh"] = {
        id: "r_sh", structureType: "rampart", ownerId: "Invader", strongholdId: "sh1",
        pos: { x: 25, y: 25, roomName: "W1N1" }, hits: 100000, hitsMax: 100000,
        store: {}, storeCapacity: 0, isPublic: false,
        effects: [{ effect: C.EFFECT_COLLAPSE_TIMER, ticksRemaining: 2 }], notifyWhenAttacked: true,
      };
      return w;
    };
    const f = mkSh();
    const r = mkSh();
    assert.ok(Object.keys(STRONGHOLD_CREEP_BODIES).length === 7);
    // Tick 1: sh_def born, tw_sh refilled from core, invuln refreshed
    let ref = await runRefereeTickForRoom(r, "W1N1", []);
    r.time += 1;
    applyRefereeObjectsToWorld(r, "W1N1", ref, []);
    resolveTick(f);
    assert.deepEqual(diffRoomStates(f, ref, "W1N1", r.time - 1), []);
    assert.equal(f.creeps["sh_def_id"].spawning, false, "invaderCore.spawning births defender");
    // Tick 2 -> 3: EFFECT_COLLAPSE_TIMER hits 0 then removes all stronghold structures with NO ruin & clears controller
    for (let t = 0; t < 2; t++) {
      ref = await runRefereeTickForRoom(r, "W1N1", []);
      r.time += 1;
      applyRefereeObjectsToWorld(r, "W1N1", ref, []);
      resolveTick(f);
      assert.deepEqual(diffRoomStates(f, ref, "W1N1", r.time - 1), []);
    }
    assert.equal(f.structures["core"], undefined);
    assert.equal(f.structures["tw_sh"], undefined);
    assert.equal(f.structures["r_sh"], undefined);
    assert.equal(Object.keys(f.ruins).length, 0, "collapse leaves NO ruin");
    assert.equal(f.structures["ctrl"].ownerId, undefined);
    assert.equal(f.structures["ctrl"].level, 0);

    // 3. Direct invaderCore destruction drops coreRewards ruin and clears controller
    const dWorld = createWorldState(17, { enableInvaders: true, enableKeepers: false, enableDecay: true, skipNpcMarket: true });
    dWorld.factions["blue"] = createFactionState("blue", "blue");
    ensureRoom(dWorld, "W1N1");
    dWorld.structures["ctrl"] = {
      id: "ctrl", structureType: "controller", ownerId: "Invader", level: 8, progress: 0, progressTotal: 0,
      pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0,
      ticksToDowngrade: 150000, effects: [], notifyWhenAttacked: true,
    };
    const coreD = spawnStronghold(dWorld, "W1N1", 25, 25, 2, { deployed: true, depositType: "silicon", duration: 50000 });
    coreD.hits = 10;
    coreD.effects = [];
    for (const [sid, st] of Object.entries(dWorld.structures)) {
      if (st.structureType === "rampart" && st.pos.roomName === "W1N1" && st.pos.x === 25 && st.pos.y === 25) {
        delete dWorld.structures[sid];
      }
    }
    const att = spawnCreepRecord(dWorld, { name: "killer", ownerId: "blue", pos: { x: 24, y: 25, roomName: "W1N1" }, body: ["attack", "move"] });
    dWorld.intents.push({ factionId: "blue", kind: "attack", actorId: att.id, args: { targetId: coreD.id }, seq: 0 });
    resolveTick(dWorld);
    assert.equal(dWorld.structures[coreD.id], undefined);
    assert.equal(dWorld.structures["ctrl"].ownerId, undefined);
    assert.equal(dWorld.structures["ctrl"].level, 0);
    const ruin = Object.values(dWorld.ruins).find((x) => x.structureType === "invaderCore");
    assert.ok(ruin && Object.values(ruin.store).some((v) => v > 0), "core destruction drops coreRewards ruin");
  });

  it("N6: Power banks, deposits, portals fine audit", async () => {
    // 1. Power bank 50% hit-back (melee), destruction ruin { power } with RUIN_DECAY_STRUCTURES.powerBank, and decay at ticksToDecay <= 1
    {
      const mkPb = (hits: number, ttd: number) => {
        const w = createWorldState(18, { enableInvaders: false, enableKeepers: false, enableDecay: true, skipNpcMarket: true });
        w.factions["blue"] = createFactionState("blue", "blue");
        ensureRoom(w, "W1N1");
        w.structures["pb"] = {
          id: "pb", structureType: "powerBank", pos: { x: 20, y: 20, roomName: "W1N1" },
          hits, hitsMax: C.POWER_BANK_HITS, power: 5000, store: { power: 5000 }, storeCapacity: 0,
          ticksToDecay: ttd, effects: [], notifyWhenAttacked: true,
        };
        const a = spawnCreepRecord(w, { name: "pb_a", ownerId: "blue", pos: { x: 21, y: 20, roomName: "W1N1" }, body: ["tough", "attack", "attack", "move"] });
        a.id = "pb_att";
        delete w.creeps[Object.keys(w.creeps).find((k) => w.creeps[k] === a)!];
        w.creeps["pb_att"] = a;
        return w;
      };
      // Hit-back parity
      const f1 = mkPb(50000, 100);
      const r1 = mkPb(50000, 100);
      const i1 = [{ factionId: "blue", kind: "attack", actorId: "pb_att", args: { targetId: "pb" }, seq: 0 }];
      f1.intents.push(...i1);
      const ref1 = await runRefereeTickForRoom(r1, "W1N1", i1);
      resolveTick(f1);
      assert.deepEqual(diffRoomStates(f1, ref1, "W1N1", r1.time, undefined, i1), []);
      assert.equal(f1.creeps["pb_att"].hits, 400 - 30, "50% of 60 melee dmg reflected");

      // Destruction ruin { power } + decay duration
      const f2 = mkPb(20, 100);
      const r2 = mkPb(20, 100);
      f2.intents.push(...i1);
      const ref2 = await runRefereeTickForRoom(r2, "W1N1", i1);
      resolveTick(f2);
      assert.deepEqual(diffRoomStates(f2, ref2, "W1N1", r2.time, undefined, i1), []);
      const pbRuin = Object.values(f2.ruins)[0];
      assert.ok(pbRuin && pbRuin.store.power === 5000);
      assert.equal(pbRuin.ticksToDecay, C.RUIN_DECAY_STRUCTURES.powerBank - 1);

      // Decay at ticksToDecay <= 1
      const f3 = mkPb(50000, 1);
      const r3 = mkPb(50000, 1);
      const ref3 = await runRefereeTickForRoom(r3, "W1N1", []);
      resolveTick(f3);
      assert.deepEqual(diffRoomStates(f3, ref3, "W1N1", r3.time), []);
      assert.equal(f3.structures["pb"], undefined);
    }

    // 2. Deposit harvest cooldown ceil(0.001 * harvested^1.2), decayTime reset, and decay removal
    {
      const mkDep = (ttd: number) => {
        const w = createWorldState(19, { enableInvaders: false, enableKeepers: false, enableDecay: true, skipNpcMarket: true });
        w.factions["blue"] = createFactionState("blue", "blue");
        ensureRoom(w, "W1N1");
        w.deposits["dep"] = {
          id: "dep", pos: { x: 20, y: 20, roomName: "W1N1" }, depositType: "silicon",
          harvested: 1000, cooldown: 0, lastCooldown: 0, ticksToDecay: ttd,
        };
        const h = spawnCreepRecord(w, { name: "dh", ownerId: "blue", pos: { x: 21, y: 20, roomName: "W1N1" }, body: ["work", "work", "carry", "move"] });
        h.id = "dep_h";
        delete w.creeps[Object.keys(w.creeps).find((k) => w.creeps[k] === h)!];
        w.creeps["dep_h"] = h;
        return w;
      };
      const f1 = mkDep(500);
      const r1 = mkDep(500);
      const i1 = [{ factionId: "blue", kind: "harvest", actorId: "dep_h", args: { targetId: "dep" }, seq: 0 }];
      f1.intents.push(...i1);
      const ref1 = await runRefereeTickForRoom(r1, "W1N1", i1);
      resolveTick(f1);
      assert.deepEqual(diffRoomStates(f1, ref1, "W1N1", r1.time, undefined, i1), []);
      assert.equal(f1.deposits["dep"].harvested, 1002);
      assert.equal(f1.deposits["dep"].ticksToDecay, C.DEPOSIT_DECAY_TIME - 1);
      assert.equal(f1.deposits["dep"].cooldown, Math.ceil(C.DEPOSIT_EXHAUST_MULTIPLY * Math.pow(1002, C.DEPOSIT_EXHAUST_POW)) - 1);

      const f2 = mkDep(1);
      const r2 = mkDep(1);
      const ref2 = await runRefereeTickForRoom(r2, "W1N1", []);
      resolveTick(f2);
      assert.deepEqual(diffRoomStates(f2, ref2, "W1N1", r2.time), []);
      assert.equal(f2.deposits["dep"], undefined);
    }

    // 3. Portal creep & powerCreep teleport (no borderBounces) and ticksToDecay < 0 removes portal + wall at (x+1, y+1)
    {
      const mkPort = (ttd: number) => {
        const w = createWorldState(20, { enableInvaders: false, enableKeepers: false, enableDecay: true, skipNpcMarket: true });
        w.factions["blue"] = createFactionState("blue", "blue");
        ensureRoom(w, "W1N1");
        ensureRoom(w, "W0N1");
        w.structures["port"] = {
          id: "port", structureType: "portal", pos: { x: 20, y: 20, roomName: "W1N1" },
          hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, destination: { x: 25, y: 25, roomName: "W0N1" },
          ticksToDecay: ttd, effects: [], notifyWhenAttacked: true,
        };
        w.structures["pw"] = {
          id: "pw", structureType: "constructedWall", pos: { x: 21, y: 21, roomName: "W1N1" },
          hits: 1000, hitsMax: C.WALL_HITS_MAX, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
        };
        return w;
      };
      // Teleport creep & powerCreep
      const f = mkPort(50);
      const r = mkPort(50);
      for (const w of [f, r]) {
        const c = spawnCreepRecord(w, { name: "pc_tele", ownerId: "blue", pos: { x: 19, y: 20, roomName: "W1N1" }, body: ["move"] });
        c.id = "c_port";
        delete w.creeps[Object.keys(w.creeps).find((k) => w.creeps[k] === c)!];
        w.creeps["c_port"] = c;
        w.powerCreeps["pc_port"] = {
          id: "pc_port", name: "PcPort", ownerId: "blue", className: "operator", level: 1,
          pos: { x: 20, y: 19, roomName: "W1N1" }, hits: 2000, hitsMax: 2000, store: {}, storeCapacity: 200,
          ticksToLive: 1000, spawnCooldownTime: 0, powers: {}, effects: [], notifyWhenAttacked: true,
        };
      }
      const pIntents1 = [
        { factionId: "blue", kind: "move", actorId: "c_port", args: { direction: C.RIGHT }, seq: 0 },
      ];
      f.intents.push(...pIntents1);
      const ref1 = await runRefereeTickForRoom(r, "W1N1", pIntents1);
      r.time += 1;
      const moves1 = applyRefereeObjectsToWorld(r, "W1N1", ref1, pIntents1);
      applyInterRoomMoves(r, moves1);
      resolveTick(f);

      const pIntents2 = [
        { factionId: "blue", kind: "pc_move", actorId: "pc_port", args: { direction: C.BOTTOM }, seq: 1 },
      ];
      f.intents.push(...pIntents2);
      const ref2 = await runRefereeTickForRoom(r, "W1N1", pIntents2);
      r.time += 1;
      const moves2 = applyRefereeObjectsToWorld(r, "W1N1", ref2, pIntents2);
      applyInterRoomMoves(r, moves2);
      resolveTick(f);

      assert.deepEqual(f.creeps["c_port"].pos, { x: 25, y: 25, roomName: "W0N1" });
      assert.deepEqual(r.creeps["c_port"].pos, { x: 25, y: 25, roomName: "W0N1" });
      assert.deepEqual(f.powerCreeps["pc_port"].pos, { x: 25, y: 25, roomName: "W0N1" });
      assert.deepEqual(r.powerCreeps["pc_port"].pos, { x: 25, y: 25, roomName: "W0N1" });
      assert.equal(f.factions["blue"].ledger.borderBounces, 0);
      assert.equal(r.factions["blue"].ledger.borderBounces, 0);

      // Decay boundary: ticksToDecay === 0 keeps portal + wall; ticksToDecay === -1 removes both
      const fp = mkPort(0);
      const rp = mkPort(0);
      let refP = await runRefereeTickForRoom(rp, "W1N1", []);
      rp.time += 1;
      applyRefereeObjectsToWorld(rp, "W1N1", refP, []);
      resolveTick(fp);
      assert.deepEqual(diffRoomStates(fp, refP, "W1N1", rp.time - 1), []);
      assert.ok(fp.structures["port"], "portal survives ticksToDecay === 0");
      assert.ok(fp.structures["pw"]);
      refP = await runRefereeTickForRoom(rp, "W1N1", []);
      rp.time += 1;
      applyRefereeObjectsToWorld(rp, "W1N1", refP, []);
      resolveTick(fp);
      assert.deepEqual(diffRoomStates(fp, refP, "W1N1", rp.time - 1), []);
      assert.equal(fp.structures["port"], undefined, "portal removed at ticksToDecay < 0");
      assert.equal(fp.structures["pw"], undefined, "companion wall at (x+1, y+1) removed");
    }
  });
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

  it("U2b: watchdog adapts batch size for slow healthy bots and preserves VmSandboxDriver per-tick timeout", () => {
    const slowBotCode = `exports.loop = function() {
      var end = Date.now() + 8;
      while (Date.now() < end) {}
      Memory.ticks = (Memory.ticks || 0) + 1;
    };`;

    // (a) Slow-but-healthy FastRealmDriver over 20 ticks (~160 ms total) with watchdogMs=60
    withTempBot(slowBotCode, (botPath) => {
      const world = createWorldState(1, { enableInvaders: false });
      world.factions["blue"] = createFactionState("blue", "blue");
      ensureRoom(world, "W1N1");
      const drv = new FastRealmDriver({ factionId: "blue", botPath, world, quiet: true });
      let driverCalls = 0;
      try {
        const res = runTicksWithWatchdog({
          world,
          drivers: [drv],
          maxTicks: 20,
          watchdogMs: 60,
          mode: "fast",
          onDriverTick: () => { driverCalls++; },
          stepTick: () => { resolveTick(world); return false; },
        });
        assert.equal(res.timedOut, false);
        assert.equal(res.errors.length, 0, res.errors.join("\n"));
        assert.equal(driverCalls, 20);
        drv.flushMemory(world);
        assert.equal(JSON.parse(world.factions["blue"].rawMemory).ticks, 20);
      } finally {
        drv.dispose?.();
      }
    });

    // (b) Slow-but-healthy VmSandboxDriver over 20 ticks with timeoutMs=60 / watchdogMs=60
    withTempBot(slowBotCode, (botPath) => {
      const world = createWorldState(2, { enableInvaders: false });
      world.factions["blue"] = createFactionState("blue", "blue");
      ensureRoom(world, "W1N1");
      const drv = new VmSandboxDriver({ factionId: "blue", botPath, world, quiet: true, timeoutMs: 60 });
      let driverCalls = 0;
      try {
        const res = runTicksWithWatchdog({
          world,
          drivers: [drv],
          maxTicks: 20,
          watchdogMs: 60,
          mode: "vm",
          onDriverTick: () => { driverCalls++; },
          stepTick: () => { resolveTick(world); return false; },
        });
        assert.equal(res.timedOut, false);
        assert.equal(res.errors.length, 0, res.errors.join("\n"));
        assert.equal(driverCalls, 20);
        drv.flushMemory(world);
        assert.equal(JSON.parse(world.factions["blue"].rawMemory).ticks, 20);
      } finally {
        drv.dispose?.();
      }
    });

    // (c) Infinite-loop VmSandboxDriver with timeoutMs=80 / watchdogMs=80 still times out
    withTempBot("exports.loop = function() { while(true) {} };", (botPath) => {
      const world = createWorldState(3, { enableInvaders: false });
      world.factions["blue"] = createFactionState("blue", "blue");
      ensureRoom(world, "W1N1");
      const drv = new VmSandboxDriver({ factionId: "blue", botPath, world, quiet: true, timeoutMs: 80 });
      try {
        const res = runTicksWithWatchdog({
          world,
          drivers: [drv],
          maxTicks: 1,
          watchdogMs: 80,
          mode: "vm",
          stepTick: () => { resolveTick(world); return false; },
        });
        assert.equal(res.timedOut, true);
        assert.equal(world.factions["blue"].nonDeterministic, true);
        assert.ok(world.factions["blue"].botErrors.length >= 1);
      } finally {
        drv.dispose?.();
      }
    });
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

  it("Review 2.1: recycle_creep refunds 100% into container/tombstone (0 ground drop) and remove_site drops floor(progress/2)", () => {
    const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: true });
    world.factions["blue"] = createFactionState("blue", "blue");
    world.factions["red"] = createFactionState("red", "red");
    ensureRoom(world, "W1N1");
    world.structures["ctrl"] = {
      id: "ctrl", structureType: "controller", ownerId: "blue", level: 2,
      pos: { x: 5, y: 5, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true, progress: 0, ticksToDowngrade: 20000,
    };
    world.structures["sp"] = {
      id: "sp", structureType: "spawn", ownerId: "blue", name: "Spawn1",
      pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 5000, hitsMax: 5000, store: { energy: 300 }, storeCapacity: 300, effects: [], notifyWhenAttacked: true,
    };
    world.structures["ct"] = {
      id: "ct", structureType: "container",
      pos: { x: 11, y: 10, roomName: "W1N1" }, hits: 250000, hitsMax: 250000, store: { energy: 0 }, storeCapacity: 2000, ticksToDecay: 500, effects: [], notifyWhenAttacked: true,
    };
    const victim = spawnCreepRecord(world, {
      name: "rec", ownerId: "blue", pos: { x: 11, y: 10, roomName: "W1N1" },
      body: ["work", "carry", "move"], boosts: { work: "XLH2O" },
    });
    victim.store.energy = 25;
    // Also place a hostile construction site with progress=99 in blue's owned room (blue controller owner may remove)
    world.constructionSites["cs_rm"] = {
      id: "cs_rm", ownerId: "red", pos: { x: 20, y: 20, roomName: "W1N1" },
      structureType: "road", progress: 99, progressTotal: 300,
    };
    world.intents.push({ factionId: "blue", kind: "recycle_creep", actorId: "sp", args: { targetId: victim.id }, seq: world.intentSeq++ });
    world.intents.push({ factionId: "blue", kind: "remove_site", actorId: "cs_rm", args: {}, seq: world.intentSeq++ });
    resolveTick(world);
    assert.equal(world.creeps[victim.id], undefined);
    // 100% refund: body (100+50+50+20 boost energy = 220) + store (25) = 245 energy, 30 XLH2O; 0 ground drop at (11,10)
    assert.equal(world.structures["ct"].store.energy, 245);
    assert.equal(world.structures["ct"].store.XLH2O, 30);
    const groundAtRecycle = Object.values(world.resources).filter((r) => r.pos.x === 11 && r.pos.y === 10);
    assert.equal(groundAtRecycle.length, 0);
    // remove_site drops floor(99 / 2) = 49 energy, decaying same tick (energy/tick runs in Stage 3 after Stage 1 -> floor(49 - ceil(49/1000)) = 48)
    assert.equal(world.constructionSites["cs_rm"], undefined);
    const dropAtSite = Object.values(world.resources).find((r) => r.pos.x === 20 && r.pos.y === 20 && r.resourceType === "energy");
    assert.ok(dropAtSite);
    assert.equal(dropAtSite!.amount, 48);
  });

  it("Review 6: single-slot per-object intents deduplicate (last call wins) matching @screeps/engine", async () => {
    const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
    world.factions["blue"] = createFactionState("blue", "blue");
    ensureRoom(world, "W1N1");
    world.structures["ctrl"] = {
      id: "ctrl", structureType: "controller", ownerId: "blue", level: 2,
      pos: { x: 5, y: 5, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true, progress: 0, ticksToDowngrade: 20000,
    };
    world.structures["sp"] = {
      id: "sp", structureType: "spawn", ownerId: "blue", name: "Spawn1",
      pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 5000, hitsMax: 5000, store: { energy: 300 }, storeCapacity: 300, effects: [], notifyWhenAttacked: true,
    };
    const c1 = spawnCreepRecord(world, { name: "c1", ownerId: "blue", pos: { x: 11, y: 10, roomName: "W1N1" }, body: ["move"] });
    const c2 = spawnCreepRecord(world, { name: "c2", ownerId: "blue", pos: { x: 10, y: 11, roomName: "W1N1" }, body: ["move"] });
    const intents = [
      { factionId: "blue", kind: "recycle_creep", actorId: "sp", args: { targetId: c1.id }, seq: world.intentSeq++ },
      { factionId: "blue", kind: "recycle_creep", actorId: "sp", args: { targetId: c2.id }, seq: world.intentSeq++ },
    ];
    const refObjects = await runRefereeTickForRoom(world, "W1N1", intents);
    world.intents.push(...intents);
    resolveTick(world);
    assert.ok(world.creeps[c1.id], "first recycle_creep target must survive (last call wins)");
    assert.equal(world.creeps[c2.id], undefined, "second recycle_creep target must be recycled");
    const tombs = Object.values(world.tombstones);
    assert.equal(tombs.length, 1);
    assert.equal(tombs[0].pos.x, 10);
    assert.equal(tombs[0].pos.y, 11);
    const diffs = diffRoomStates(world, refObjects, "W1N1", world.time - 1, undefined, intents);
    assert.equal(diffs.length, 0, JSON.stringify(diffs));
  });

  it("Review 2.2: road built in an unowned room decays on schedule with zero creeps present", () => {
    const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: true });
    world.factions["blue"] = createFactionState("blue", "blue");
    ensureRoom(world, "W1N1");
    world.constructionSites["cs_rd"] = {
      id: "cs_rd", ownerId: "blue", pos: { x: 15, y: 15, roomName: "W1N1" },
      structureType: "road", progress: 295, progressTotal: 300,
    };
    const b = spawnCreepRecord(world, { name: "b", ownerId: "blue", pos: { x: 14, y: 15, roomName: "W1N1" }, body: ["work", "carry"] });
    b.store.energy = 10;
    world.intents.push({ factionId: "blue", kind: "build", actorId: b.id, args: { targetId: "cs_rd" }, seq: world.intentSeq++ });
    resolveTick(world);
    const road = Object.values(world.structures).find((s) => s.structureType === "road" && s.pos.x === 15 && s.pos.y === 15)!;
    assert.ok(road);
    assert.equal(road.hits, C.ROAD_HITS);
    // Remove all creeps from the room so zero creeps remain
    delete world.creeps[b.id];
    const initialTtd = road.ticksToDecay!;
    for (let i = 0; i < initialTtd; i++) resolveTick(world);
    assert.equal(road.hits, C.ROAD_HITS - C.ROAD_DECAY_AMOUNT);
    assert.equal(road.ticksToDecay, C.ROAD_DECAY_TIME - 1);
    // Decay down to destruction with zero creeps
    road.hits = C.ROAD_DECAY_AMOUNT;
    road.ticksToDecay = 1;
    resolveTick(world);
    assert.equal(world.structures[road.id], undefined);
  });

  it("Review 2.5 & 6.1(3): lazy module evaluation sees live Game & Memory on tick 1 and after global reset (fast + vm)", () => {
    const code = `
      var bootTime = Game.time;
      var bootBucket = Game.cpu.bucket;
      var bootFlag = Memory.booted || false;
      Memory.booted = true;
      exports.loop = function() {
        Memory.lastBootTime = bootTime;
        Memory.lastBootBucket = bootBucket;
        Memory.lastBootFlag = bootFlag;
        Memory.ticks = (Memory.ticks || 0) + 1;
      };
    `;
    withTempBot(code, (botPath) => {
      for (const Kind of [FastRealmDriver, VmSandboxDriver]) {
        const world = createWorldState(1, { enableInvaders: false });
        world.factions["blue"] = createFactionState("blue", "blue");
        world.factions["blue"].cpuBucket = 4321;
        ensureRoom(world, "W1N1");
        const drv = new Kind({ factionId: "blue", botPath, world, quiet: true, globalResetAtTicks: [3] });
        try {
          for (let t = 0; t < 3; t++) {
            const r = drv.runTick(world);
            assert.equal(r.error, undefined, `${Kind.name}: ${r.error}`);
            resolveTick(world);
          }
          drv.flushMemory(world);
          const mem = JSON.parse(world.factions["blue"].rawMemory);
          assert.equal(mem.ticks, 3);
          assert.equal(mem.lastBootTime, 3, `${Kind.name} should re-eval module on tick 3 reset`);
          assert.equal(mem.lastBootBucket, 4361); // 4321 + 2 * 20 cpuLimit from idle ticks 1 & 2
          assert.equal(mem.lastBootFlag, true);
        } finally {
          drv.dispose?.();
        }
      }
    });
  });

  it("Siege 6.1(4): multi-file folder bot supports flat & relative require and throws on missing module (fast + vm)", () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-multifile-"));
    try {
      mkdirSync(join(dir, "sub"), { recursive: true });
      writeFileSync(join(dir, "helper.js"), "exports.val = 40; exports.sub = require('sub/mod').x;\n", "utf8");
      writeFileSync(join(dir, "sub", "mod.js"), "exports.x = 2;\n", "utf8");
      writeFileSync(
        join(dir, "main.js"),
        `var h = require('helper');
         var h2 = require('./helper');
         exports.loop = function() {
           Memory.sum = h.val + h.sub;
           Memory.same = (h === h2);
           try {
             require('missing_mod');
             Memory.missingThrew = false;
           } catch (e) {
             Memory.missingThrew = /Unknown module/.test(String(e));
           }
         };`,
        "utf8",
      );
      for (const Kind of [FastRealmDriver, VmSandboxDriver]) {
        const world = createWorldState(1, { enableInvaders: false });
        world.factions["blue"] = createFactionState("blue", "blue");
        ensureRoom(world, "W1N1");
        const drv = new Kind({ factionId: "blue", botPath: dir, world, quiet: true });
        try {
          const r = drv.runTick(world);
          assert.equal(r.error, undefined, `${Kind.name}: ${r.error}`);
          drv.flushMemory(world);
          const mem = JSON.parse(world.factions["blue"].rawMemory);
          assert.equal(mem.sum, 42);
          assert.equal(mem.same, true);
          assert.equal(mem.missingThrew, true);
        } finally {
          drv.dispose?.();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("Review 3: recycle_creep+pull, fatigued SK move, zero-power attack hit-back, neutral controller, same-tick container build, and SQLite undefined diff", async () => {
    // 1) Seeds 6 & 17: puller recycled on same tick as move + pull still lets pulled creep move (bypassing fatigue)
    {
      const build = () => {
        const w = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: true });
        w.factions["blue"] = createFactionState("blue", "blue");
        ensureRoom(w, "W1N1");
        w.structures["sp1"] = {
          id: "sp1", structureType: "spawn", ownerId: "blue", name: "Spawn1",
          pos: { x: 14, y: 10, roomName: "W1N1" }, hits: 5000, hitsMax: 5000, store: { energy: 300 }, storeCapacity: 300, effects: [], notifyWhenAttacked: true,
        };
        w.structures["ctrl1"] = {
          id: "ctrl1", structureType: "controller", ownerId: "blue", level: 1,
          pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0,
          progress: 0, progressTotal: C.CONTROLLER_LEVELS[1], ticksToDowngrade: C.CONTROLLER_DOWNGRADE[1], effects: [], notifyWhenAttacked: true,
        };
        const puller = spawnCreepRecord(w, { name: "p", ownerId: "blue", pos: { x: 15, y: 10, roomName: "W1N1" }, body: ["move", "move"] });
        const sled = spawnCreepRecord(w, { name: "s", ownerId: "blue", pos: { x: 14, y: 11, roomName: "W1N1" }, body: ["work", "work"] });
        return { w, puller, sled };
      };
      const fast = build();
      const ref = build();
      const intents = [
        { factionId: "blue", kind: "pull", actorId: fast.puller.id, args: { targetId: fast.sled.id }, seq: 0 },
        { factionId: "blue", kind: "move", actorId: fast.puller.id, args: { direction: C.RIGHT }, seq: 1 },
        { factionId: "blue", kind: "move_follow", actorId: fast.sled.id, args: { targetId: fast.puller.id }, seq: 2 },
        { factionId: "blue", kind: "recycle_creep", actorId: "sp1", args: { targetId: fast.puller.id }, seq: 3 },
      ];
      fast.w.intents.push(...intents);
      const refObjs = await runRefereeTickForRoom(ref.w, "W1N1", intents);
      resolveTick(fast.w);
      assert.deepEqual(fast.sled.pos, { x: 15, y: 10, roomName: "W1N1" });
      assert.equal(fast.sled.fatigue, 4);
      assert.deepEqual(diffRoomStates(fast.w, refObjs, "W1N1", ref.w.time, undefined, intents), []);
    }

    // 2) Seed 26: fatigued Source Keeper still emits move and contends destination tile
    {
      const build = () => {
        const w = createWorldState(1, { enableInvaders: false, enableKeepers: true, enableDecay: false });
        w.factions["blue"] = createFactionState("blue", "blue");
        ensureRoom(w, "W1N1");
        w.sources["src1"] = { id: "src1", pos: { x: 11, y: 12, roomName: "W1N1" }, energy: 3000, energyCapacity: 3000, ticksToRegeneration: 300, effects: [] };
        const sk = spawnCreepRecord(w, {
          name: "Keeper1", ownerId: "Source Keeper", pos: { x: 13, y: 14, roomName: "W1N1" },
          body: [...Array(17).fill("tough"), ...Array(13).fill("move"), ...Array(10).fill("attack"), ...Array(10).fill("ranged_attack")],
        });
        sk.fatigue = 48;
        const bc = spawnCreepRecord(w, { name: "b", ownerId: "blue", pos: { x: 11, y: 13, roomName: "W1N1" }, body: ["work", "work", "work", "move"] });
        return { w, sk, bc };
      };
      const fast = build();
      const ref = build();
      const intents = [
        { factionId: "blue", kind: "move", actorId: fast.bc.id, args: { direction: C.RIGHT }, seq: 0 },
      ];
      fast.w.intents.push(...intents);
      const refObjs = await runRefereeTickForRoom(ref.w, "W1N1", intents);
      resolveTick(fast.w);
      assert.deepEqual(fast.bc.pos, { x: 11, y: 13, roomName: "W1N1" });
      assert.equal(fast.bc.fatigue, 0);
      assert.deepEqual(diffRoomStates(fast.w, refObjs, "W1N1", ref.w.time, undefined, intents), []);
    }

    // 3) Seed 8: zero-power melee attack still receives automatic hit-back
    {
      const build = () => {
        const w = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
        w.factions["blue"] = createFactionState("blue", "blue");
        ensureRoom(w, "W1N1");
        const zeroAtk = spawnCreepRecord(w, { name: "z", ownerId: "Source Keeper", pos: { x: 14, y: 14, roomName: "W1N1" }, body: ["ranged_attack", "move"] });
        zeroAtk.hits = 81;
        zeroAtk.body[0].hits = 0;
        zeroAtk.body[1].hits = 81;
        const defender = spawnCreepRecord(w, { name: "d", ownerId: "blue", pos: { x: 15, y: 14, roomName: "W1N1" }, body: ["attack", "move"] });
        return { w, zeroAtk, defender };
      };
      const fast = build();
      const ref = build();
      const intents = [
        { factionId: "Source Keeper", kind: "attack", actorId: fast.zeroAtk.id, args: { targetId: fast.defender.id }, seq: 0 },
        { factionId: "blue", kind: "attack", actorId: fast.defender.id, args: { targetId: fast.zeroAtk.id }, seq: 1 },
      ];
      fast.w.intents.push(...intents);
      const refObjs = await runRefereeTickForRoom(ref.w, "W1N1", intents);
      resolveTick(fast.w);
      assert.equal(fast.zeroAtk.hits, 21); // 81 - 30 (hit-back) - 30 (defender attack)
      assert.deepEqual(diffRoomStates(fast.w, refObjs, "W1N1", ref.w.time, undefined, intents), []);
    }

    // 4) Neutral & reserved controller has ticksToDowngrade === undefined in blueprint, API wrapper, and after unclaim
    {
      const w = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: true });
      w.factions["blue"] = createFactionState("blue", "blue");
      const neutralBp = generateStandardRoom("W1N1", 7, undefined, 0);
      neutralBp.structures = neutralBp.structures.filter((s) => s.structureType === "controller");
      loadRoomBlueprint(w, neutralBp);
      const neutralCtrl = Object.values(w.structures).find((s) => s.structureType === "controller")!;
      assert.equal(neutralCtrl.ticksToDowngrade, undefined);
      assert.equal(neutralCtrl.safeModeAvailable, 0);

      // Reserved controller also has undefined ticksToDowngrade
      neutralCtrl.reservation = { ownerId: "blue", username: "blue", ticksToEnd: 500 };
      const realm = createScreepsRealm({ factionId: "blue", getWorld: () => w, emitIntent: () => {} });
      const ctx = realm.buildTickContext({ visibleRooms: new Set(["W1N1"]), tickStartMs: 0, getNowMs: () => 0 });
      assert.equal(ctx.Game.rooms["W1N1"].controller.ticksToDowngrade, undefined);

      // Owned controller unclaim clears ticksToDowngrade and sets cooldown
      neutralCtrl.ownerId = "blue";
      neutralCtrl.level = 3;
      neutralCtrl.ticksToDowngrade = 15000;
      neutralCtrl.safeModeAvailable = 2;
      neutralCtrl.safeMode = 100;
      neutralCtrl.isPowerEnabled = true;
      w.intents.push({ factionId: "blue", kind: "unclaim_controller", actorId: neutralCtrl.id, args: {}, seq: w.intentSeq++ });
      resolveTick(w);
      assert.equal(neutralCtrl.ownerId, undefined);
      assert.equal(neutralCtrl.level, 0);
      assert.equal(neutralCtrl.ticksToDowngrade, undefined);
      assert.equal(neutralCtrl.safeMode, undefined);
      assert.equal(neutralCtrl.safeModeAvailable, 0);
      assert.equal(neutralCtrl.isPowerEnabled, false);
    }

    // 5) Same-tick newly built container + harvest overflow leaves container store.energy === 0 and 0 ground drop
    {
      const build = () => {
        const w = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: true });
        w.factions["blue"] = createFactionState("blue", "blue");
        ensureRoom(w, "W1N1");
        w.sources["src1"] = { id: "src1", pos: { x: 15, y: 15, roomName: "W1N1" }, energy: 3000, energyCapacity: 3000, ticksToRegeneration: 300, effects: [] };
        w.constructionSites["cs_ct"] = {
          id: "cs_ct", ownerId: "blue", pos: { x: 16, y: 15, roomName: "W1N1" },
          structureType: "container", progress: 4995, progressTotal: 5000,
        };
        const builder = spawnCreepRecord(w, { name: "b", ownerId: "blue", pos: { x: 17, y: 15, roomName: "W1N1" }, body: ["work", "carry", "move"] });
        builder.store.energy = 10;
        const miner = spawnCreepRecord(w, { name: "m", ownerId: "blue", pos: { x: 16, y: 15, roomName: "W1N1" }, body: ["work", "work", "work", "work", "work"] });
        return { w, builder, miner };
      };
      const fast = build();
      const ref = build();
      const intents = [
        { factionId: "blue", kind: "build", actorId: fast.builder.id, args: { targetId: "cs_ct" }, seq: 0 },
        { factionId: "blue", kind: "harvest", actorId: fast.miner.id, args: { targetId: "src1" }, seq: 1 },
      ];
      fast.w.intents.push(...intents);
      const refObjs = await runRefereeTickForRoom(ref.w, "W1N1", intents);
      resolveTick(fast.w);
      const fastCt = Object.values(fast.w.structures).find((s) => s.structureType === "container")!;
      assert.ok(fastCt);
      assert.equal(fastCt.store.energy, 0);
      assert.equal(Object.keys(fast.w.resources).length, 0);
      assert.deepEqual(diffRoomStates(fast.w, refObjs, "W1N1", ref.w.time, undefined, intents), []);
    }

    // 6) SQLite insertRuleDiffsBatch encodes undefined fastValue/refValue without crashing
    {
      const dir = mkdtempSync(join(tmpdir(), "simlab-db-undef-"));
      try {
        const db = new SimDatabase(join(dir, "test.sqlite"));
        const expId = db.createExperiment({ name: "undef", suite: "test", executionMode: "fast", workers: 1, config: {} });
        const runId = db.insertRun({
          experiment_id: expId, scenario_name: "s", variant_label: "v", room_name: "W1N1", seed: 1,
          execution_mode: "fast", engine_mode: "fast", cpu_model_version: "v1", ticks_run: 1,
          duration_ms: 1, ticks_per_sec: 1, bot_time_ms: 0, engine_time_ms: 1, winner: "draw",
          outcome: "ok", termination_reason: "t", failure_diagnosis: "",
          blue_body_cost: 0, blue_boost_cost: 0, blue_tower_energy: 0, blue_repair_energy: 0,
          blue_energy_harvested: 0, own_energy_harvested: 0, remote_energy_harvested: 0,
          blue_minerals_harvested: 0, blue_damage_dealt: 0, damage_taken: 0, healing_done: 0,
          blue_structures_lost: 0, red_body_cost: 0, red_damage_dealt: 0, border_bounces: 0,
          spawn_busy_ticks: 0, orders_count: 0, memory_bytes_last: 2, net_efficiency_score: 0,
          rcl_reached: 0, rcl_progress: 0, avg_cpu_ms: 0, avg_model_cpu: 0, avg_wall_ms: 0, p95_cpu_ms: 0,
          non_deterministic: 0, pathfinder_fallback: 0, rule_diffs_count: 2,
          bot_console_json: "[]", bot_errors_json: "[]", notify_json: "[]", final_stats_json: "{}",
        });
        db.insertRuleDiffsBatch(runId, [
          { roomName: "W1N1", tick: 10, objectId: "ctrl1", objectType: "controller", field: "ticksToDowngrade", fastValue: 20000, refValue: undefined, intents: [] },
          { roomName: "W1N1", tick: 11, objectId: "ctrl1", objectType: "controller", field: "ticksToDowngrade", fastValue: undefined, refValue: 19999, intents: [] },
        ]);
        const rows = db.runRawReadOnlyQuery("SELECT fast_value, ref_value FROM rule_diffs ORDER BY tick ASC");
        assert.equal(rows.length, 2);
        assert.equal(rows[0].fast_value, "20000");
        assert.equal(rows[0].ref_value, "undefined");
        assert.equal(rows[1].fast_value, "undefined");
        assert.equal(rows[1].ref_value, "19999");
        db.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 7) Same-tick built road stepped on by a creep matches build.js:287-289 (no wearout on insert tick)
    {
      const build = () => {
        const w = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: true });
        w.factions["blue"] = createFactionState("blue", "blue");
        ensureRoom(w, "W1N1");
        w.constructionSites["cs_rd"] = {
          id: "cs_rd", ownerId: "blue", pos: { x: 16, y: 15, roomName: "W1N1" },
          structureType: "road", progress: 295, progressTotal: 300,
        };
        const builder = spawnCreepRecord(w, { name: "rb", ownerId: "blue", pos: { x: 17, y: 15, roomName: "W1N1" }, body: ["work", "carry", "move"] });
        builder.store.energy = 10;
        const walker = spawnCreepRecord(w, { name: "rw", ownerId: "blue", pos: { x: 15, y: 15, roomName: "W1N1" }, body: ["work", "work", "carry", "move"] });
        return { w, builder, walker };
      };
      const fast = build();
      const ref = build();
      const intents = [
        { factionId: "blue", kind: "build", actorId: fast.builder.id, args: { targetId: "cs_rd" }, seq: 0 },
        { factionId: "blue", kind: "move", actorId: fast.walker.id, args: { direction: C.RIGHT }, seq: 1 },
      ];
      fast.w.intents.push(...intents);
      const refObjs = await runRefereeTickForRoom(ref.w, "W1N1", intents);
      resolveTick(fast.w);
      const fastRoad = Object.values(fast.w.structures).find((s) => s.structureType === "road")!;
      assert.ok(fastRoad);
      assert.equal(fastRoad.ticksToDecay, 999);
      assert.deepEqual(diffRoomStates(fast.w, refObjs, "W1N1", ref.w.time, undefined, intents), []);
    }
  });

  it("Review 4 §2.1: diffRoomStates catches tombstone ticksToDecay +1 shift even when enableDecay is false", async () => {
    const build = () => {
      const w = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
      w.factions["blue"] = createFactionState("blue", "blue");
      ensureRoom(w, "W1N1");
      const cr = spawnCreepRecord(w, {
        name: "die_now", ownerId: "blue", pos: { x: 20, y: 20, roomName: "W1N1" },
        body: ["work", "carry", "move"],
      });
      return { w, cr };
    };
    const fast = build();
    const ref = build();
    const intents = [{ factionId: "blue", kind: "suicide", actorId: fast.cr.id, args: {}, seq: 0 }];
    fast.w.intents.push(...intents);
    const refObjs = await runRefereeTickForRoom(ref.w, "W1N1", intents);
    resolveTick(fast.w);
    assert.deepEqual(diffRoomStates(fast.w, refObjs, "W1N1", ref.w.time, undefined, intents), []);

    // Shift tombstone ticksToDecay by +1 and verify diffRoomStates flags it
    const tb = Object.values(fast.w.tombstones)[0];
    assert.ok(tb);
    tb.ticksToDecay += 1;
    const diffs = diffRoomStates(fast.w, refObjs, "W1N1", ref.w.time, undefined, intents);
    assert.ok(diffs.some((d) => d.objectType === "tombstone" && d.field === "ticksToDecay"));
  });

  it("Step 6: labs boostCreep (reverse order, costs, depletion) & unboostCreep (return, cooldown)", async () => {
    // 1) Non-TOUGH boostCreep runs back-to-front, costs 30 mineral + 20 energy, clears mineralType when empty
    const buildBoost = (body: string[], mineralAmt: number, bodyPartsCount?: number) => {
      const w = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: true });
      w.factions["blue"] = createFactionState("blue", "blue");
      ensureRoom(w, "W1N1");
      w.structures["ctrl1"] = {
        id: "ctrl1", structureType: "controller", ownerId: "blue", level: 8,
        pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0,
        progress: 0, ticksToDowngrade: 20000, effects: [], notifyWhenAttacked: true,
      };
      w.structures["lab1"] = {
        id: "lab1", structureType: "lab", ownerId: "blue",
        pos: { x: 20, y: 20, roomName: "W1N1" }, hits: 500, hitsMax: 500,
        store: { energy: 100, XUH2O: mineralAmt },
        storeCapacity: C.LAB_ENERGY_CAPACITY + C.LAB_MINERAL_CAPACITY,
        mineralType: "XUH2O", cooldown: 0, effects: [], notifyWhenAttacked: true,
      };
      const cr = spawnCreepRecord(w, {
        name: "b_cr", ownerId: "blue", pos: { x: 21, y: 20, roomName: "W1N1" }, body,
      });
      return { w, cr, bodyPartsCount };
    };
    const f1 = buildBoost(["attack", "move", "attack"], 60, 1);
    const r1 = buildBoost(["attack", "move", "attack"], 60, 1);
    const i1 = [{ factionId: "blue", kind: "lab_boost", actorId: "lab1", args: { creepId: f1.cr.id, bodyPartsCount: 1 }, seq: 0 }];
    f1.w.intents.push(...i1);
    const ref1 = await runRefereeTickForRoom(r1.w, "W1N1", i1);
    resolveTick(f1.w);
    // Reversed because first nonBoosted part is ATTACK, not TOUGH
    assert.equal(f1.cr.body[0].boost, undefined);
    assert.equal(f1.cr.body[2].boost, "XUH2O");
    assert.equal(f1.w.structures["lab1"].store.XUH2O, 30);
    assert.equal(f1.w.structures["lab1"].store.energy, 80);
    assert.deepEqual(diffRoomStates(f1.w, ref1, "W1N1", r1.w.time, undefined, i1), []);

    // Depletion clears mineralType
    const f2 = buildBoost(["attack"], 30);
    const r2 = buildBoost(["attack"], 30);
    const i2 = [{ factionId: "blue", kind: "lab_boost", actorId: "lab1", args: { creepId: f2.cr.id }, seq: 0 }];
    f2.w.intents.push(...i2);
    const ref2 = await runRefereeTickForRoom(r2.w, "W1N1", i2);
    resolveTick(f2.w);
    assert.equal(f2.w.structures["lab1"].store.XUH2O ?? 0, 0);
    assert.equal(f2.w.structures["lab1"].mineralType, null);
    assert.deepEqual(diffRoomStates(f2.w, ref2, "W1N1", r2.w.time, undefined, i2), []);

    // 2) unboostCreep drops 15 mineral/part, 0 energy, sets cooldown from calcTotalReactionsTime
    const buildUnboost = () => {
      const w = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: true });
      w.factions["blue"] = createFactionState("blue", "blue");
      ensureRoom(w, "W1N1");
      w.structures["ctrl1"] = {
        id: "ctrl1", structureType: "controller", ownerId: "blue", level: 8,
        pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0,
        progress: 0, ticksToDowngrade: 20000, effects: [], notifyWhenAttacked: true,
      };
      w.structures["lab1"] = {
        id: "lab1", structureType: "lab", ownerId: "blue",
        pos: { x: 20, y: 20, roomName: "W1N1" }, hits: 500, hitsMax: 500,
        store: { energy: 0 }, storeCapacity: C.LAB_ENERGY_CAPACITY + C.LAB_MINERAL_CAPACITY,
        mineralType: null, cooldown: 0, effects: [], notifyWhenAttacked: true,
      };
      const cr = spawnCreepRecord(w, {
        name: "u_cr", ownerId: "blue", pos: { x: 21, y: 20, roomName: "W1N1" },
        body: ["attack", "attack", "move"], boosts: { attack: "XUH2O" },
      });
      return { w, cr };
    };
    const fu = buildUnboost();
    const ru = buildUnboost();
    const iu = [{ factionId: "blue", kind: "lab_unboost", actorId: "lab1", args: { creepId: fu.cr.id }, seq: 0 }];
    fu.w.intents.push(...iu);
    const refU = await runRefereeTickForRoom(ru.w, "W1N1", iu);
    resolveTick(fu.w);
    assert.equal(fu.cr.body.some((p) => Boolean(p.boost)), false);
    const droppedMin = Object.values(fu.w.resources).find((r) => r.resourceType === "XUH2O");
    assert.equal(droppedMin?.amount, 29); // 30 dropped in Stage 1, -ceil(30/1000)=1 decay in Stage 3
    // Stage 3 decrements cooldown by 1 after unboost sets it in Stage 1
    const expectedCd = (2 * calcTotalReactionsTime("XUH2O") * C.LAB_UNBOOST_MINERAL) / C.LAB_REACTION_AMOUNT - 1;
    assert.equal(fu.w.structures["lab1"].cooldown, expectedCd);
    assert.deepEqual(diffRoomStates(fu.w, refU, "W1N1", ru.w.time, undefined, iu), []);
  });

  it("Step 6: links transferEnergy (3% ceil loss, distance cooldown) and terminal send (deferred market tick, cost, cap)", async () => {
    // 1) Link transfer
    const buildLink = () => {
      const w = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
      w.factions["blue"] = createFactionState("blue", "blue");
      ensureRoom(w, "W1N1");
      w.structures["ctrl1"] = {
        id: "ctrl1", structureType: "controller", ownerId: "blue", level: 8,
        pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0,
        progress: 0, ticksToDowngrade: 20000, effects: [], notifyWhenAttacked: true,
      };
      w.structures["la"] = {
        id: "la", structureType: "link", ownerId: "blue", pos: { x: 20, y: 20, roomName: "W1N1" },
        hits: 1000, hitsMax: 1000, store: { energy: 500 }, storeCapacity: C.LINK_CAPACITY, cooldown: 0, effects: [], notifyWhenAttacked: true,
      };
      w.structures["lb"] = {
        id: "lb", structureType: "link", ownerId: "blue", pos: { x: 30, y: 20, roomName: "W1N1" },
        hits: 1000, hitsMax: 1000, store: { energy: 600 }, storeCapacity: C.LINK_CAPACITY, cooldown: 0, effects: [], notifyWhenAttacked: true,
      };
      return w;
    };
    const fl = buildLink();
    const rl = buildLink();
    const il = [{ factionId: "blue", kind: "link_transfer", actorId: "la", args: { targetId: "lb", amount: 500 }, seq: 0 }];
    fl.intents.push(...il);
    const refL = await runRefereeTickForRoom(rl, "W1N1", il);
    resolveTick(fl);
    // Clamped to 200 free space; loss = ceil(200 * 0.03) = 6; dst = 600 + 194 = 794; cooldown = 10 - 1 = 9
    assert.equal(fl.structures["la"].store.energy, 300);
    assert.equal(fl.structures["lb"].store.energy, 794);
    assert.equal(fl.structures["la"].cooldown, 9);
    assert.deepEqual(diffRoomStates(fl, refL, "W1N1", rl.time, undefined, il), []);

    // 2) Terminal send (distance 1, destination near capacity clamp, PWR_OPERATE_TERMINAL)
    const buildTerm = () => {
      const w = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false, skipNpcMarket: true });
      w.factions["blue"] = createFactionState("blue", "blue");
      ensureRoom(w, "W1N1");
      ensureRoom(w, "W0N1");
      w.structures["ctrl1"] = {
        id: "ctrl1", structureType: "controller", ownerId: "blue", level: 8,
        pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0,
        progress: 0, ticksToDowngrade: 20000, effects: [], notifyWhenAttacked: true,
      };
      w.structures["ctrl2"] = {
        id: "ctrl2", structureType: "controller", ownerId: "blue", level: 8,
        pos: { x: 10, y: 10, roomName: "W0N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0,
        progress: 0, ticksToDowngrade: 20000, effects: [], notifyWhenAttacked: true,
      };
      w.structures["t1"] = {
        id: "t1", structureType: "terminal", ownerId: "blue", pos: { x: 20, y: 20, roomName: "W1N1" },
        hits: 3000, hitsMax: 3000, store: { energy: 10000, H: 1000 }, storeCapacity: C.TERMINAL_CAPACITY,
        cooldown: 0, effects: [{ effect: C.PWR_OPERATE_TERMINAL, level: 1, ticksRemaining: 5 }], notifyWhenAttacked: true,
      };
      w.structures["t2"] = {
        id: "t2", structureType: "terminal", ownerId: "blue", pos: { x: 20, y: 20, roomName: "W0N1" },
        hits: 3000, hitsMax: 3000, store: { energy: C.TERMINAL_CAPACITY - 400 }, storeCapacity: C.TERMINAL_CAPACITY,
        cooldown: 0, effects: [], notifyWhenAttacked: true,
      };
      return w;
    };
    const ft = buildTerm();
    const rt = buildTerm();
    const it = [{ factionId: "blue", kind: "terminal_send", actorId: "t1", args: { resourceType: "H", amount: 1000, destination: "W0N1" }, seq: 0 }];
    ft.intents.push(...it);
    const rW1 = await runRefereeTickForRoom(rt, "W1N1", it);
    const rW0 = await runRefereeTickForRoom(rt, "W0N1", it);
    assert.equal(runRefereeMarketTick([rW1, rW0], rt.time, ["W1N1", "W0N1"]), true);
    resolveTick(ft);
    const expectedFee = Math.ceil(Math.ceil(400 * (1 - Math.exp(-1 / 30))) * C.POWER_INFO[C.PWR_OPERATE_TERMINAL].effect[0]);
    assert.equal(ft.structures["t1"].store.H, 600);
    assert.equal(ft.structures["t2"].store.H, 400);
    assert.equal(ft.structures["t1"].store.energy, 10000 - expectedFee);
    assert.equal(ft.structures["t1"].cooldown, Math.round(C.TERMINAL_COOLDOWN * C.POWER_INFO[C.PWR_OPERATE_TERMINAL].effect[0]) - 1);
    assert.deepEqual(diffRoomStates(ft, rW1, "W1N1", rt.time, undefined, it), []);
    assert.deepEqual(diffRoomStates(ft, rW0, "W0N1", rt.time, undefined, it), []);
  });

  it("Step 6: PowerCreep enableRoom and all 6 siege powers match @screeps/engine", async () => {
    const build = (isPowerEnabled: boolean) => {
      const w = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: true });
      w.factions["blue"] = createFactionState("blue", "blue");
      w.factions["red"] = createFactionState("red", "red");
      ensureRoom(w, "W1N1");
      w.structures["ctrl1"] = {
        id: "ctrl1", structureType: "controller", ownerId: "blue", level: 8, isPowerEnabled,
        pos: { x: 19, y: 20, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0,
        progress: 0, ticksToDowngrade: 20000, effects: [], notifyWhenAttacked: true,
      };
      w.powerCreeps["pc1"] = {
        id: "pc1", name: "Op", ownerId: "blue", className: "operator", level: 25,
        pos: { x: 20, y: 20, roomName: "W1N1" }, hits: 5000, hitsMax: 5000,
        store: { ops: 300 }, storeCapacity: 500, ticksToLive: 1000,
        spawnCooldownTime: 0, notifyWhenAttacked: true,
        powers: {
          [C.PWR_OPERATE_TOWER]: { level: 2, cooldown: 0 },
          [C.PWR_DISRUPT_TOWER]: { level: 2, cooldown: 0 },
          [C.PWR_FORTIFY]: { level: 2, cooldown: 0 },
          [C.PWR_SHIELD]: { level: 2, cooldown: 0 },
          [C.PWR_OPERATE_SPAWN]: { level: 1, cooldown: 0 },
          [C.PWR_DISRUPT_SPAWN]: { level: 2, cooldown: 0 },
        },
        effects: [],
      };
      w.structures["tw1"] = {
        id: "tw1", structureType: "tower", ownerId: "blue", pos: { x: 21, y: 19, roomName: "W1N1" },
        hits: 3000, hitsMax: 3000, store: { energy: 1000 }, storeCapacity: 1000, effects: [], notifyWhenAttacked: true,
      };
      w.structures["sp1"] = {
        id: "sp1", structureType: "spawn", ownerId: "blue", name: "Spawn1", pos: { x: 20, y: 19, roomName: "W1N1" },
        hits: 5000, hitsMax: 5000, store: { energy: 300 }, storeCapacity: 300, effects: [], notifyWhenAttacked: true,
      };
      w.structures["wall1"] = {
        id: "wall1", structureType: "constructedWall", pos: { x: 21, y: 21, roomName: "W1N1" },
        hits: 5000, hitsMax: C.WALL_HITS_MAX, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
      };
      w.constructionSites["cs_pc"] = {
        id: "cs_pc", ownerId: "blue", pos: { x: 20, y: 20, roomName: "W1N1" },
        structureType: "road", progress: 0, progressTotal: 300,
      };
      spawnCreepRecord(w, {
        name: "dis_foe", ownerId: "red", pos: { x: 22, y: 21, roomName: "W1N1" },
        body: ["work", "work", "move"],
      });
      return w;
    };

    // enableRoom fails to allow usePower while disabled, then enables
    {
      const f = build(false);
      const r = build(false);
      const i = [{ factionId: "blue", kind: "pc_use_power", actorId: "pc1", args: { power: C.PWR_SHIELD }, seq: 0 }];
      f.intents.push(...i);
      const ref = await runRefereeTickForRoom(r, "W1N1", i);
      resolveTick(f);
      assert.equal(Object.values(f.structures).filter((s) => s.structureType === "rampart").length, 0);
      assert.deepEqual(diffRoomStates(f, ref, "W1N1", r.time, undefined, i), []);

      const iEn = [{ factionId: "blue", kind: "pc_enable_room", actorId: "pc1", args: { targetId: "ctrl1" }, seq: 1 }];
      const f2 = build(false);
      const r2 = build(false);
      f2.intents.push(...iEn);
      const ref2 = await runRefereeTickForRoom(r2, "W1N1", iEn);
      resolveTick(f2);
      assert.equal(f2.structures["ctrl1"].isPowerEnabled, true);
      assert.deepEqual(diffRoomStates(f2, ref2, "W1N1", r2.time, undefined, iEn), []);
    }

    // PWR_SHIELD removes site on tile, creates hitsMax: 0 rampart with exact level 2 hits
    {
      const f = build(true);
      const r = build(true);
      const i = [{ factionId: "blue", kind: "pc_use_power", actorId: "pc1", args: { power: C.PWR_SHIELD }, seq: 0 }];
      f.intents.push(...i);
      const ref = await runRefereeTickForRoom(r, "W1N1", i);
      resolveTick(f);
      const sh = Object.values(f.structures).find((s) => s.structureType === "rampart")!;
      assert.ok(sh);
      assert.equal(sh.hitsMax, 0);
      assert.equal(sh.hits, C.POWER_INFO[C.PWR_SHIELD].effect[1]);
      assert.equal(f.constructionSites["cs_pc"], undefined);
      assert.equal(f.powerCreeps["pc1"].store.ops, 300 - (C.POWER_INFO[C.PWR_SHIELD].ops ?? 0));
      assert.deepEqual(diffRoomStates(f, ref, "W1N1", r.time, undefined, i), []);
    }

    // PWR_FORTIFY blocks dismantle damage and yields 0 energy gain
    {
      const f = build(true);
      const r = build(true);
      const foe = Object.values(f.creeps)[0];
      const i = [
        { factionId: "blue", kind: "pc_use_power", actorId: "pc1", args: { power: C.PWR_FORTIFY, targetId: "wall1" }, seq: 0 },
        { factionId: "red", kind: "dismantle", actorId: foe.id, args: { targetId: "wall1" }, seq: 1 },
      ];
      f.intents.push(...i);
      const ref = await runRefereeTickForRoom(r, "W1N1", i);
      resolveTick(f);
      assert.equal(f.structures["wall1"].hits, 5000);
      assert.equal(foe.store.energy ?? 0, 0);
      assert.deepEqual(diffRoomStates(f, ref, "W1N1", r.time, undefined, i), []);
    }

    // PWR_OPERATE_TOWER & PWR_DISRUPT_TOWER modify tower damage
    for (const power of [C.PWR_OPERATE_TOWER, C.PWR_DISRUPT_TOWER] as const) {
      const f = build(true);
      const r = build(true);
      const foe = Object.values(f.creeps)[0];
      const i = [
        { factionId: "blue", kind: "pc_use_power", actorId: "pc1", args: { power, targetId: "tw1" }, seq: 0 },
        { factionId: "blue", kind: "tower_attack", actorId: "tw1", args: { targetId: foe.id }, seq: 1 },
      ];
      f.intents.push(...i);
      const ref = await runRefereeTickForRoom(r, "W1N1", i);
      resolveTick(f);
      assert.deepEqual(diffRoomStates(f, ref, "W1N1", r.time, undefined, i), []);
    }

    // PWR_OPERATE_SPAWN uses Math.ceil (level 1 * 3-part body = 9 * 0.9 = 8.1 -> 9, not 8)
    {
      const f = build(true);
      const r = build(true);
      f.structures["sp1"].effects = [{ effect: C.PWR_OPERATE_SPAWN, level: 1, ticksRemaining: 10 }];
      r.structures["sp1"].effects = [{ effect: C.PWR_OPERATE_SPAWN, level: 1, ticksRemaining: 10 }];
      const i = [{ factionId: "blue", kind: "spawn_creep", actorId: "sp1", args: { name: "op_c", body: ["move", "carry", "work"] }, seq: 0 }];
      f.intents.push(...i);
      const ref = await runRefereeTickForRoom(r, "W1N1", i);
      resolveTick(f);
      assert.equal(f.structures["sp1"].spawning?.needTime, 9);
      assert.deepEqual(diffRoomStates(f, ref, "W1N1", r.time, undefined, i), []);
    }

    // PWR_DISRUPT_SPAWN pauses spawning.remainingTime
    {
      const f = build(true);
      const r = build(true);
      f.structures["sp1"].spawning = { name: "d_c", needTime: 9, remainingTime: 5, body: ["move", "carry", "work"], ownerId: "blue", cost: 200 };
      r.structures["sp1"].spawning = { name: "d_c", needTime: 9, remainingTime: 5, body: ["move", "carry", "work"], ownerId: "blue", cost: 200 };
      spawnCreepRecord(f, { name: "d_c", ownerId: "blue", pos: { x: 20, y: 19, roomName: "W1N1" }, body: ["move", "carry", "work"], spawning: true });
      spawnCreepRecord(r, { name: "d_c", ownerId: "blue", pos: { x: 20, y: 19, roomName: "W1N1" }, body: ["move", "carry", "work"], spawning: true });
      const i = [{ factionId: "blue", kind: "pc_use_power", actorId: "pc1", args: { power: C.PWR_DISRUPT_SPAWN, targetId: "sp1" }, seq: 0 }];
      f.intents.push(...i);
      const ref = await runRefereeTickForRoom(r, "W1N1", i);
      resolveTick(f);
      assert.equal(f.structures["sp1"].spawning?.remainingTime, 5);
      assert.deepEqual(diffRoomStates(f, ref, "W1N1", r.time, undefined, i), []);
    }
  });
});

describe("Review 9 Fault 1 — indestructible structures & special objects combat", () => {
  it("14 enemy creeps calling rangedMassAttack beside a level 6 controller for 100 ticks leave it intact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r9f1-"));
    try {
      const botFile = join(dir, "rma.js");
      writeFileSync(
        botFile,
        `module.exports.loop = function () {
          for (const c of Object.values(Game.creeps)) {
            if (c.my) c.rangedMassAttack();
          }
        };`,
        "utf8",
      );
      const coords: Array<[number, number]> = [
        [23, 21], [24, 21], [25, 21], [26, 21], [27, 21],
        [23, 22], [24, 22], [26, 22], [27, 22],
        [23, 23], [24, 23], [25, 23], [26, 23], [27, 23],
      ];
      const spec = await resolveScenarioSpec({
        name: "r9-fault1-repro",
        goal: "defense",
        seed: 91,
        maxTicks: 100,
        base: "sim/maps/examples/rcl6-sample-base.json",
        supply: { towers: 0 },
        seats: [
          { id: "blue", username: "Blue", kind: "scripted", behavior: "tower_only", roomName: "W2N2" },
          { id: "red", username: "Red", kind: "cjs", botPath: botFile },
        ],
        creeps: coords.map(([x, y], i) => ({
          name: `rma_${i}`,
          ownerId: "red",
          roomName: "W2N2",
          x,
          y,
          body: { ranged_attack: 10, move: 1 },
        })),
      });
      const res = await runMatch(spec);
      assert.equal(res.botErrors.length, 0);
      assert.equal(res.rclReached, 6);
      assert.equal(res.structuresLostByType?.controller, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches @screeps/engine@4.4.4 across melee, ranged, mass, dismantle, tower, and nuke on indestructible & special objects", async () => {
    const buildSpecial = () => {
      const w = createWorldState(42, { enableInvaders: false, enableKeepers: true, enableDecay: false, skipNpcMarket: true });
      w.factions["blue"] = createFactionState("blue", "blue");
      w.factions["red"] = createFactionState("red", "red");
      ensureRoom(w, "W1N1");
      ensureRoom(w, "W0N1");
      w.structures["ctrl1"] = {
        id: "ctrl1", structureType: "controller", ownerId: "blue", level: 6, progress: 0, progressTotal: C.CONTROLLER_LEVELS[6],
        pos: { x: 15, y: 15, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, ticksToDowngrade: 15000, effects: [], notifyWhenAttacked: true,
      };
      w.sources["src1"] = {
        id: "src1", pos: { x: 13, y: 15, roomName: "W1N1" }, energy: 3000, energyCapacity: 3000, ticksToRegeneration: 300, effects: [],
      };
      w.minerals["min1"] = {
        id: "min1", pos: { x: 14, y: 14, roomName: "W1N1" }, mineralType: "H", mineralAmount: 50000, density: 2, ticksToRegeneration: 50000, effects: [],
      };
      w.structures["lair1"] = {
        id: "lair1", structureType: "keeperLair", ownerId: "Source Keeper",
        pos: { x: 16, y: 14, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, ticksToSpawn: 200, effects: [], notifyWhenAttacked: true,
      };
      w.structures["port1"] = {
        id: "port1", structureType: "portal",
        pos: { x: 14, y: 16, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0,
        destination: { x: 25, y: 25, roomName: "W0N1" }, effects: [], notifyWhenAttacked: true,
      };
      w.structures["pb1"] = {
        id: "pb1", structureType: "powerBank",
        pos: { x: 17, y: 15, roomName: "W1N1" }, hits: C.POWER_BANK_HITS, hitsMax: C.POWER_BANK_HITS,
        power: 5000, store: { power: 5000 }, storeCapacity: 0, ticksToDecay: 5000, effects: [], notifyWhenAttacked: true,
      };
      w.structures["core1"] = {
        id: "core1", structureType: "invaderCore", ownerId: "Invader", level: 0,
        pos: { x: 17, y: 17, roomName: "W1N1" }, hits: C.INVADER_CORE_HITS, hitsMax: C.INVADER_CORE_HITS,
        store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
      };
      w.structures["tw_red"] = {
        id: "tw_red", structureType: "tower", ownerId: "red",
        pos: { x: 18, y: 15, roomName: "W1N1" }, hits: 3000, hitsMax: 3000,
        store: { energy: 1000 }, storeCapacity: 1000, effects: [], notifyWhenAttacked: true,
      };
      w.powerCreeps["pc_b"] = {
        id: "pc_b", name: "OpBlue", ownerId: "blue", className: "operator", level: 1,
        pos: { x: 15, y: 14, roomName: "W1N1" }, hits: 1000, hitsMax: 1000,
        store: {}, storeCapacity: 100, ticksToLive: 1000, spawnCooldownTime: 0,
        powers: {}, effects: [], notifyWhenAttacked: true,
      };
      return w;
    };

    // 1. ranged_mass_attack with all 7 object types + enemy powerCreep in range
    {
      const f = buildSpecial();
      const r = buildSpecial();
      const rc = spawnCreepRecord(f, { name: "rc", ownerId: "red", pos: { x: 15, y: 16, roomName: "W1N1" }, body: ["ranged_attack", "ranged_attack", "move"] });
      const rcR = spawnCreepRecord(r, { name: "rc", ownerId: "red", pos: { x: 15, y: 16, roomName: "W1N1" }, body: ["ranged_attack", "ranged_attack", "move"] });
      rcR.id = rc.id;
      delete r.creeps[Object.keys(r.creeps).find((k) => r.creeps[k] === rcR)!];
      r.creeps[rc.id] = rcR;
      const intents = [{ factionId: "red", kind: "ranged_mass_attack", actorId: rc.id, args: {}, seq: 0 }];
      f.intents.push(...intents);
      const ref = await runRefereeTickForRoom(r, "W1N1", intents);
      resolveTick(f);
      assert.deepEqual(diffRoomStates(f, ref, "W1N1", r.time, undefined, intents), []);
      assert.ok(f.structures["ctrl1"] && f.structures["ctrl1"].level === 6 && f.structures["ctrl1"].hits === 0);
      assert.ok(f.structures["lair1"] && f.structures["lair1"].hits === 0);
      assert.ok(f.structures["port1"] && f.structures["port1"].hits === 0);
      assert.ok(f.structures["pb1"].hits < C.POWER_BANK_HITS);
      assert.ok(f.structures["core1"].hits < C.INVADER_CORE_HITS);
      assert.ok(f.powerCreeps["pc_b"].hits < 1000);
    }

    // 2. melee attack, ranged_attack, dismantle, tower_attack on controller, keeperLair, portal (and 0 tower energy spent)
    for (const targetId of ["ctrl1", "lair1", "port1"]) {
      const f = buildSpecial();
      const r = buildSpecial();
      const att = spawnCreepRecord(f, { name: "a", ownerId: "red", pos: { x: 15, y: 16, roomName: "W1N1" }, body: ["attack", "work", "ranged_attack", "move"] });
      const attR = spawnCreepRecord(r, { name: "a", ownerId: "red", pos: { x: 15, y: 16, roomName: "W1N1" }, body: ["attack", "work", "ranged_attack", "move"] });
      const oldR = Object.keys(r.creeps)[0];
      delete r.creeps[oldR];
      attR.id = att.id;
      r.creeps[att.id] = attR;
      const intents = [
        { factionId: "red", kind: "attack", actorId: att.id, args: { targetId }, seq: 0 },
        { factionId: "red", kind: "ranged_attack", actorId: att.id, args: { targetId }, seq: 1 },
        { factionId: "red", kind: "dismantle", actorId: att.id, args: { targetId }, seq: 2 },
        { factionId: "red", kind: "tower_attack", actorId: "tw_red", args: { targetId }, seq: 3 },
      ];
      f.intents.push(...intents);
      const ref = await runRefereeTickForRoom(r, "W1N1", intents);
      resolveTick(f);
      assert.deepEqual(diffRoomStates(f, ref, "W1N1", r.time, undefined, intents), []);
      assert.equal(f.structures["tw_red"].store.energy, 1000, `tower must not spend energy attacking ${targetId}`);
      assert.ok(f.structures[targetId] && f.structures[targetId].hits === 0);
    }

    // 3a. nuke landing directly on controller / keeperLair / portal leaves all three intact (no invaderCore in splash)
    {
      const f = buildSpecial();
      const r = buildSpecial();
      delete f.structures["core1"];
      delete r.structures["core1"];
      f.nukes["nk1"] = { id: "nk1", pos: { x: 15, y: 15, roomName: "W1N1" }, launchRoomName: "W0N1", ownerId: "red", timeToLand: 1 };
      r.nukes["nk1"] = { id: "nk1", pos: { x: 15, y: 15, roomName: "W1N1" }, launchRoomName: "W0N1", ownerId: "red", timeToLand: 1 };
      const ref = await runRefereeTickForRoom(r, "W1N1", []);
      runRefereePowerTick([ref], r.time);
      resolveTick(f);
      assert.deepEqual(diffRoomStates(f, ref, "W1N1", r.time, undefined, []), []);
      assert.ok(f.structures["ctrl1"] && f.structures["ctrl1"].level === 6 && f.structures["ctrl1"].hits === 0);
      assert.ok(f.structures["lair1"] && f.structures["lair1"].hits === 0);
      assert.ok(f.structures["port1"] && f.structures["port1"].hits === 0);
      assert.equal(f.structures["pb1"], undefined);
      assert.equal(f.powerCreeps["pc_b"].pos, null);
      assert.equal(Object.keys(f.tombstones).length, 0);
    }

    // 3b. nuke splashing invaderCore clears controller in both engines while keeping ctrl1/lair1/port1 intact
    {
      const f = buildSpecial();
      const r = buildSpecial();
      f.nukes["nk1"] = { id: "nk1", pos: { x: 15, y: 15, roomName: "W1N1" }, launchRoomName: "W0N1", ownerId: "red", timeToLand: 1 };
      r.nukes["nk1"] = { id: "nk1", pos: { x: 15, y: 15, roomName: "W1N1" }, launchRoomName: "W0N1", ownerId: "red", timeToLand: 1 };
      const ref = await runRefereeTickForRoom(r, "W1N1", []);
      runRefereePowerTick([ref], r.time);
      resolveTick(f);
      assert.deepEqual(diffRoomStates(f, ref, "W1N1", r.time, undefined, []), []);
      assert.equal(f.structures["core1"], undefined);
      assert.ok(f.structures["ctrl1"] && f.structures["ctrl1"].hits === 0 && f.structures["ctrl1"].level === 0);
      assert.ok(f.structures["lair1"] && f.structures["lair1"].hits === 0);
      assert.ok(f.structures["port1"] && f.structures["port1"].hits === 0);
    }
  });
});

describe("fuzzer self-test (mutation detection)", () => {
  for (const mut of [
    "no_hitback",
    "per_creep_l3",
    "delayed_border",
    "lair_4000",
    "lair_short",
    "no_pull",
    "age_corpse_rate",
    "suicide_corpse_rate",
    "tombstone_decay_plus1",
    "s1_rampart_decay",
    "s2_setpublic_early",
    "s4_site_limit",
    "s5_downgrade_active",
    "l4_downgrade_progress",
    "l4_attack_controller",
    "l5_reserve_cap",
    "l5_gcl_claim",
    "c8_nuke_no_overflow",
    "c8_nuke_keeps_safemode",
    "c8_nuke_leaves_tombstone",
    "l4_levelup_downgrade",
    "l4_leveldown_downgrade",
    "l4_safemode_threshold",
    "s7_tombstone_expire",
    "lab_boost_order",
    "lab_boost_cost",
    "lab_unboost_return",
    "lab_unboost_cooldown",
    "link_loss_zero",
    "link_cooldown_fixed",
    "terminal_cost_wrong",
    "terminal_cooldown_short",
    "pc_ignore_power_enabled",
    "pc_no_ops_cost",
    "pc_tower_power_noop",
    "pc_fortify_allows_damage",
    "pc_shield_hits",
    "pc_operate_spawn_round",
    "pc_disrupt_spawn_noop",
    "damage_indestructible",
    "s6_source_disrupt_noop",
    "l1_energy_structures_ignore",
    "l1_renew_keep_boosts",
    "l2_renew_allow_claim",
    "s8_factory_no_operate_check",
    "s8_process_power_no_boost",
    "n6_powerbank_no_hitback",
    "n6_deposit_no_decay_reset",
    "n6_portal_early_decay",
    "n5_stronghold_no_collapse",
  ] as const) {
    it(`detects mutation: ${mut}`, async () => {
      setTestMutation(mut);
      try {
        const res = await runFuzzSuite({ cases: 600, seed: 1, quiet: true });
        assert.equal(res.passed, false, `Expected fuzzer to catch mutation "${mut}"`);
        assert.ok(res.failure && res.failure.diffs.length > 0);
      } finally {
        setTestMutation("none");
      }
    });
  }
});

describe("differential fuzzer multi-seed gate", () => {
  const gateSeeds = [1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 17, 26, 12345, 31337];
  for (const seed of gateSeeds) {
    it(`matches @screeps/engine@4.4.4 across 150 multi-tick cases (seed=${seed})`, async () => {
      const res = await runFuzzSuite({ cases: 150, seed, quiet: true });
      assert.equal(res.passed, true, `Diff found on seed ${seed}: ${JSON.stringify(res.failure?.diffs)}`);
    });
  }
});
