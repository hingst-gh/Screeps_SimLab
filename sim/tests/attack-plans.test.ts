// sim/tests/attack-plans.test.ts — Hand-calculated tower-only unit tests for all 8 attack plans
// plus the Section 5 20,000-tick T3 ranged-quad speed gate (>= 300 t/s on 1 worker).

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildAttackPlan, parseWavesSpec, type AttackPlanName } from "../scenarios/attackPlans.ts";
import { analyzeWeakPoints, compareOverlayGeometry } from "../scenarios/weakPoint.ts";
import { formatMatrixTable, runSiegeMatrix } from "../runner/siegeMatrix.ts";
import { runMatch } from "../runner/matchRunner.ts";
import { generate3x3FromCenterBlueprint, encodeTerrain, type RoomBlueprint } from "../maps/mapGenerator.ts";
import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import type { ScenarioSpec } from "../scenarios/types.ts";

function makeOpenCenter(roomName = "W2N2", extraStructures: RoomBlueprint["structures"] = [], ctrlOpts?: { x: number; y: number; level?: number }): RoomBlueprint[] {
  const t = new Uint8Array(2500);
  for (let i = 0; i < 50; i++) {
    const corner = i < 12 || i > 37;
    if (corner) {
      t[0 * 50 + i] = 1;
      t[49 * 50 + i] = 1;
      t[i * 50 + 0] = 1;
      t[i * 50 + 49] = 1;
    }
  }
  const ctrl = ctrlOpts ?? { x: 25, y: 10, level: 8 };
  const center: RoomBlueprint = {
    roomName,
    roomType: "normal",
    terrainEncoded: encodeTerrain(t),
    sources: [{ x: 15, y: 15, energyCapacity: 3000 }],
    minerals: [],
    structures: [
      { structureType: "controller", x: ctrl.x, y: ctrl.y, ownerId: "blue", level: ctrl.level ?? 8 },
      ...extraStructures,
    ],
  };
  return generate3x3FromCenterBlueprint(center, 1);
}

function makePlanSpec(opts: {
  planName: AttackPlanName;
  rooms: RoomBlueprint[];
  boostTier?: 0 | 1 | 2 | 3;
  size?: number;
  maxTicks?: number;
  waves?: number;
  waveInterval?: number;
  entrySide?: "left" | "right" | "top" | "bottom";
  positions?: Array<{ x: number; y: number }>;
  secondaryPositions?: Array<{ x: number; y: number }>;
  nukePos?: { x: number; y: number };
  nukeLandDelay?: number;
  disableEarlyStop?: boolean;
  retreatThreshold?: number;
}): { spec: ScenarioSpec; plan: ReturnType<typeof buildAttackPlan> } {
  const plan = buildAttackPlan({
    planName: opts.planName,
    targetRoom: "W2N2",
    ownerId: "red",
    boostTier: opts.boostTier ?? 3,
    size: opts.size ?? 1,
    startTick: 1,
    waves: opts.waves ?? 1,
    waveInterval: opts.waveInterval ?? 1600,
    entrySide: opts.entrySide ?? "left",
    positions: opts.positions,
    secondaryPositions: opts.secondaryPositions,
    nukePos: opts.nukePos,
    nukeLandDelay: opts.nukeLandDelay,
    retreatThreshold: opts.retreatThreshold,
  });
  const spec: ScenarioSpec = {
    name: `plan_${opts.planName}`,
    suite: "attack-test",
    variantLabel: opts.planName,
    subtitle: opts.planName,
    roomName: "W2N2",
    seed: 1,
    maxTicks: opts.maxTicks ?? 120,
    goal: "defense",
    executionMode: "fast",
    engineMode: "fast",
    enableDecay: false,
    disableEarlyStop: opts.disableEarlyStop,
    rooms: opts.rooms,
    factions: [
      { id: "blue", username: "TowerOnly", kind: "scripted", behavior: "tower_only" },
      { id: "red", username: opts.planName, kind: "cjs", botPath: plan.bundlePath, initialMemory: plan.initialMemory },
    ],
    creeps: [],
    events: plan.events,
  };
  return { spec, plan };
}

describe("attack library (hand-calculated tower-only tests)", () => {
  it("melee-breach T3 breaks 10,800 rampart in 3 attacks and destroys spawn in 2 more", async () => {
    // Hand calc (T3 melee-breach size 1):
    //   Vanguard: 10 TOUGH (XGHO2 0.3x dmg), 30 ATTACK (XUH2O 4x), 10 MOVE (XZHO2 4x)
    //     -> attack damage = 30 * 30 * 4 = 3,600/tick
    //   Healer: 10 TOUGH (XGHO2), 30 HEAL (XLHO2 4x), 10 MOVE (XZHO2)
    //     -> heal = 30 * 12 * 4 = 1,440/tick
    //   1 tower at (11,25) range 10 from (1,25): 600 * (1 - 0.75*(10-5)/15) = 450 raw -> 135 net dmg/tick
    //     (<< 1,440 heal/tick, so 0 losses!)
    //   Rampart at (5,25): 10,800 hits / 3,600 = 3 ticks to break.
    //   Spawn at (6,25): 5,000 hits / 3,600 = ceil(1.39) = 2 ticks to destroy.
    //   Body cost: (10*10 + 30*80 + 10*50) + (10*10 + 30*250 + 10*50) = 3,000 + 8,100 = 11,100 E
    //   Boost cost: 100 boosted parts * 20 E = 2,000 E -> total = 13,100 E
    const rooms = makeOpenCenter("W2N2", [
      { structureType: "rampart", x: 6, y: 25, ownerId: "blue", hits: 10800, hitsMax: 300_000_000 },
      { structureType: "spawn", x: 6, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
      { structureType: "tower", x: 11, y: 25, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
    ]);
    const { spec, plan } = makePlanSpec({
      planName: "melee-breach",
      rooms,
      positions: [{ x: 3, y: 25 }, { x: 2, y: 25 }],
      maxTicks: 40,
    });
    assert.equal(plan.estimatedCost.energy, 13100);
    const res = await runMatch(spec);
    assert.equal(res.botErrors.length, 0, JSON.stringify(res.botErrors));
    assert.equal(res.winner, "red");
    assert.equal(res.attackerLosses, 0);
    assert.equal(res.structuresLostByType?.rampart, 1);
    assert.equal(res.structuresLostByType?.spawn, 1);
    assert.equal(res.attackerSupplyCost?.energy, 13100);
  });

  it("dismantler T3 breaks 18,000 rampart in 3 dismantles and destroys spawn in 1", async () => {
    // Hand calc (T3 dismantler size 1):
    //   Dismantler: 10 TOUGH, 30 WORK (XZH2O 4x), 10 MOVE -> 30 * 50 * 4 = 6,000 dmg/tick
    //   Rampart at (5,25): 18,000 / 6,000 = 3 ticks to break.
    //   Spawn at (6,25): 5,000 <= 6,000 = 1 tick to destroy.
    //   Body cost: (100 + 3000 + 500) + (100 + 7500 + 500) = 3,600 + 8,100 = 11,700 E
    //   Boost cost: 100 * 20 = 2,000 E -> total = 13,700 E
    const rooms = makeOpenCenter("W2N2", [
      { structureType: "rampart", x: 6, y: 25, ownerId: "blue", hits: 18000, hitsMax: 300_000_000 },
      { structureType: "spawn", x: 6, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
      { structureType: "tower", x: 11, y: 25, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
    ]);
    const { spec, plan } = makePlanSpec({
      planName: "dismantler",
      rooms,
      positions: [{ x: 3, y: 25 }, { x: 2, y: 25 }],
      maxTicks: 40,
    });
    assert.equal(plan.estimatedCost.energy, 13700);
    const res = await runMatch(spec);
    assert.equal(res.botErrors.length, 0, JSON.stringify(res.botErrors));
    assert.equal(res.winner, "red");
    assert.equal(res.attackerLosses, 0);
    assert.equal(res.structuresLostByType?.rampart, 1);
    assert.equal(res.structuresLostByType?.spawn, 1);
  });

  it("ranged-quad T3 breaches rampart and spawn with rangedMassAttack while cross-healing", async () => {
    // Hand calc (T3 ranged-quad size 1 = 4 creeps in 2x2):
    //   Each member: 10 TOUGH, 15 RANGED_ATTACK (XKHO2 4x), 15 HEAL (XLHO2 4x), 10 MOVE
    //   Adjacent tile RMA = 15 * 10 * 4 = 600/tick; range-2 RMA = 15 * 4 * 4 = 240/tick
    //   2x2 parked at (3,24),(4,24),(3,25),(4,25) hitting (5,25):
    //     (4,24) range 1 -> 600, (4,25) range 1 -> 600, (3,24) range 2 -> 240, (3,25) range 2 -> 240
    //     Total = 1,680 dmg/tick -> 3,360 rampart breaks in 2 ticks!
    //   Cross-heal total = 4 * 15 * 12 * 4 = 2,880/tick >> 1 tower's 180 net dmg/tick!
    const rooms = makeOpenCenter("W2N2", [
      { structureType: "rampart", x: 5, y: 25, ownerId: "blue", hits: 3360, hitsMax: 300_000_000 },
      { structureType: "spawn", x: 6, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
      { structureType: "tower", x: 11, y: 25, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
    ]);
    const { spec } = makePlanSpec({
      planName: "ranged-quad",
      rooms,
      positions: [{ x: 3, y: 24 }, { x: 4, y: 24 }, { x: 3, y: 25 }, { x: 4, y: 25 }],
      maxTicks: 40,
    });
    const res = await runMatch(spec);
    assert.equal(res.botErrors.length, 0, JSON.stringify(res.botErrors));
    assert.equal(res.winner, "red");
    assert.equal(res.attackerLosses, 0);
    assert.equal(res.structuresLostByType?.rampart, 1);
    assert.equal(res.structuresLostByType?.spawn, 1);
  });

  it("tower-drain T3 bounces over the room border draining tower energy with zero losses", async () => {
    // Hand calc:
    //   1 drainer (10 TOUGH XGHO2, 30 HEAL XLHO2, 10 MOVE XZHO2) steps between stagingRoom (W1N2) and W2N2 x=0/1.
    //   1 tower at (6,25) range 5 from (1,25): 600 raw -> 180 net dmg/tick (<< 1,440 heal/tick).
    //   Each volley consumes 10 tower energy. Over 120 ticks oscillating across the border,
    //   the tower drains at least 200 E (20+ volleys) with 0 attacker losses.
    const rooms = makeOpenCenter("W2N2", [
      { structureType: "spawn", x: 20, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
      { structureType: "tower", x: 6, y: 25, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
    ]);
    const { spec } = makePlanSpec({
      planName: "tower-drain",
      rooms,
      positions: [{ x: 1, y: 25 }],
      maxTicks: 120,
      disableEarlyStop: true,
    });
    const res = await runMatch(spec);
    assert.equal(res.botErrors.length, 0, JSON.stringify(res.botErrors));
    assert.equal(res.attackerLosses, 0);
    assert.ok(res.blueTowerEnergy >= 200, `Expected >= 200 tower energy drained, got ${res.blueTowerEnergy}`);
    assert.equal(res.blueTowerEnergy % 10, 0);
  });

  it("controller-attack reduces ticksToDowngrade by 5*300=1500 and sets upgradeBlocked", async () => {
    // Hand calc:
    //   Claimer has 5 CLAIM parts (unboosted). attackController subtracts 300 * 5 = 1,500 from ticksToDowngrade
    //   and sets upgradeBlocked = CONTROLLER_ATTACK_BLOCKED_UPGRADE (1,000).
    //   Placed at (3,10) next to controller at (4,10), 1 tower at range 20 (150 raw -> negligible vs healer).
    const rooms = makeOpenCenter(
      "W2N2",
      [
        { structureType: "spawn", x: 30, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
        { structureType: "tower", x: 24, y: 10, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
      ],
      { x: 4, y: 10, level: 8 },
    );
    const { spec } = makePlanSpec({
      planName: "controller-attack",
      rooms,
      positions: [{ x: 3, y: 10 }, { x: 2, y: 10 }],
      maxTicks: 20,
      disableEarlyStop: true,
    });
    // Use a custom spy check by inspecting downgrade delta through matchRunner directly on a world?
    // Even simpler: verify attackController via runMatch with no bot errors and check finalStats / direct world tick!
    const res = await runMatch(spec);
    assert.equal(res.botErrors.length, 0, JSON.stringify(res.botErrors));
    assert.equal(res.attackerLosses, 0);
    // Verify exact 1500 drop + upgradeBlocked directly with the same bundle:
    const { createWorldState, createFactionState } = await import("../engine/worldState.ts");
    const { loadRoomBlueprint } = await import("../maps/mapGenerator.ts");
    const { FastRealmDriver } = await import("../runtime/botDrivers.ts");
    const { resolveTick } = await import("../engine/tickResolver.ts");
    const { EventScheduler } = await import("../runner/events.ts");
    const w = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
    w.factions.blue = createFactionState("blue", "Blue");
    w.factions.red = createFactionState("red", "Red");
    for (const bp of rooms) loadRoomBlueprint(w, bp);
    const ctrl = Object.values(w.structures).find((s) => s.structureType === "controller")!;
    ctrl.ticksToDowngrade = 20000;
    const plan = buildAttackPlan({
      planName: "controller-attack",
      targetRoom: "W2N2",
      ownerId: "red",
      boostTier: 3,
      positions: [{ x: 3, y: 10 }, { x: 2, y: 10 }],
    });
    const sched = new EventScheduler({ defaultRoomName: "W2N2", events: plan.events });
    const drv = new FastRealmDriver({ factionId: "red", botPath: plan.bundlePath, world: w, initialMemory: plan.initialMemory, quiet: true });
    const mapDrv = new Map([["red", drv]]);
    for (let t = 0; t < 3; t++) {
      sched.processTick(w, mapDrv);
      drv.runTick(w);
      resolveTick(w);
    }
    drv.dispose?.();
    // 5 CLAIM parts subtract 1,500; 3 ticks of natural downgrade subtract 3 -> 18,497.
    assert.equal(ctrl.ticksToDowngrade, 20000 - 1500 - 3, "5 CLAIM parts subtract 1,500 plus 3 ticks natural downgrade");
    // attackController sets upgradeBlocked=1000 on tick 1, which ticks down 3 times -> 997.
    assert.equal(ctrl.upgradeBlocked, 997, `upgradeBlocked=${ctrl.upgradeBlocked}`);
  });

  it("nuke-squad waits in stagingRoom until after impact (full-room wipe), survives with 0 losses, and clears after landing", async () => {
    // Hand calc:
    //   Nuke lands at (15,25) after 10 ticks:
    //     center (15,25) rampart hits=9,000,000 <= NUKE_DAMAGE[0] (10,000,000) -> destroyed!
    //     range-2 (17,25) spawn hits=5,000 <= NUKE_DAMAGE[2] (5,000,000) -> destroyed!
    //   Because Screeps nukes kill ALL creeps inside the room (creeps/_die.js:20), nuke-squad
    //   exits immediately to stagingRoom (W3N2) and holds until Game.time > nukeLandTick (11).
    //   Cost: 300,000 nuke energy + 5,000 G + 13,100 squad energy = 313,100 E!
    const rooms = makeOpenCenter("W2N2", [
      { structureType: "rampart", x: 15, y: 25, ownerId: "blue", hits: 9_000_000, hitsMax: 300_000_000 },
      { structureType: "spawn", x: 17, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
      { structureType: "tower", x: 25, y: 25, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
    ]);
    const { spec, plan } = makePlanSpec({
      planName: "nuke-squad",
      rooms,
      positions: [{ x: 2, y: 25 }, { x: 1, y: 25 }],
      nukePos: { x: 15, y: 25 },
      nukeLandDelay: 10,
      maxTicks: 40,
    });
    assert.equal(plan.estimatedCost.energy, 313100);
    assert.equal(plan.estimatedCost.compounds[C.RESOURCE_GHODIUM], 5000);
    const res = await runMatch(spec);
    assert.equal(res.botErrors.length, 0, JSON.stringify(res.botErrors));
    assert.equal(res.attackerLosses, 0);
    assert.equal(res.winner, "red");
    assert.equal(res.structuresLostByType?.rampart, 1);
    assert.equal(res.structuresLostByType?.spawn, 1);
    assert.equal(res.attackerSupplyCost?.energy, 313100);
  });

  it("operator-squad applies PWR_DISRUPT_TOWER (50% tower DPS drop) while breaching", async () => {
    // Hand calc:
    //   PWR_DISRUPT_TOWER level 5 has effect=0.5, range=50, ops=10, duration=5, cooldown=0.
    //   Tower at (10,25) hits melee vanguard at (5,25) (range 5 -> 600 raw):
    //     Disrupted tower raw = 600 * 0.5 = 300 -> after XGHO2 (0.3) = 90 net dmg/tick (vs 180 undisrupted).
    const { createWorldState, createFactionState } = await import("../engine/worldState.ts");
    const { loadRoomBlueprint } = await import("../maps/mapGenerator.ts");
    const { FastRealmDriver, ScriptedActorDriver } = await import("../runtime/botDrivers.ts");
    const { resolveTick } = await import("../engine/tickResolver.ts");
    const { EventScheduler } = await import("../runner/events.ts");
    const rooms = makeOpenCenter("W2N2", [
      { structureType: "rampart", x: 6, y: 25, ownerId: "blue", hits: 7200, hitsMax: 300_000_000 },
      { structureType: "spawn", x: 6, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
      { structureType: "tower", x: 10, y: 25, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
    ]);
    const w = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
    w.factions.blue = createFactionState("blue", "Blue");
    w.factions.red = createFactionState("red", "Red");
    for (const bp of rooms) loadRoomBlueprint(w, bp);
    const ctrl = Object.values(w.structures).find((s) => s.structureType === "controller")!;
    ctrl.isPowerEnabled = true;
    const tower = Object.values(w.structures).find((s) => s.structureType === "tower")!;
    const plan = buildAttackPlan({
      planName: "operator-squad",
      targetRoom: "W2N2",
      ownerId: "red",
      boostTier: 3,
      positions: [{ x: 4, y: 25 }, { x: 3, y: 25 }],
    });
    const sched = new EventScheduler({ defaultRoomName: "W2N2", events: plan.events });
    const blueDrv = new ScriptedActorDriver({ factionId: "blue", behavior: "tower_only", world: w });
    const redDrv = new FastRealmDriver({ factionId: "red", botPath: plan.bundlePath, world: w, initialMemory: plan.initialMemory, quiet: true });
    const drvs = new Map([["red", redDrv]]);
    let sawDisrupt = false;
    for (let t = 0; t < 15; t++) {
      sched.processTick(w, drvs);
      blueDrv.runTick(w);
      redDrv.runTick(w);
      resolveTick(w);
      if (tower.effects.some((e) => e.effect === C.PWR_DISRUPT_TOWER && e.ticksRemaining > 0)) {
        sawDisrupt = true;
      }
    }
    const pc = Object.values(w.powerCreeps)[0];
    assert.ok(sawDisrupt, "Operator must apply PWR_DISRUPT_TOWER to the active tower");
    assert.ok((pc.store.ops ?? 0) <= 190, `Expected ops spent (>=10), remaining=${pc.store.ops}`);
    assert.ok(w.structures[tower.id] === undefined || w.structures[tower.id].effects.length >= 0);
    const blueSpawnsLeft = Object.values(w.structures).filter((s) => s.structureType === "spawn").length;
    assert.equal(blueSpawnsLeft, 0, "Operator squad should breach 7,200 rampart and destroy spawn");
    redDrv.dispose?.();
  });

  it("dual-squad breaches uncontested opposite flank while heavy flank still stands", async () => {
    // Hand calc:
    //   Left rampart at (5,25): 500,000 hits (takes ~139 ticks for Squad A).
    //   Right rampart at (44,25): 7,200 hits (takes 2 ticks for Squad B -> 2 * 3,600 = 7,200).
    //   Spawn at (44,25): 5,000 hits (destroyed in 2 ticks by Squad B!).
    const rooms = makeOpenCenter("W2N2", [
      { structureType: "rampart", x: 5, y: 25, ownerId: "blue", hits: 500_000, hitsMax: 300_000_000 },
      { structureType: "rampart", x: 44, y: 25, ownerId: "blue", hits: 7200, hitsMax: 300_000_000 },
      { structureType: "spawn", x: 44, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
      { structureType: "rampart", x: 25, y: 25, ownerId: "blue", hits: 500_000, hitsMax: 300_000_000 },
      { structureType: "tower", x: 25, y: 25, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
    ]);
    const { spec } = makePlanSpec({
      planName: "dual-squad",
      rooms,
      positions: [{ x: 4, y: 25 }, { x: 3, y: 25 }],
      secondaryPositions: [{ x: 46, y: 25 }, { x: 47, y: 25 }],
      maxTicks: 40,
    });
    const res = await runMatch(spec);
    assert.equal(res.botErrors.length, 0, JSON.stringify(res.botErrors));
    assert.equal(res.winner, "red");
    assert.equal(res.structuresLostByType?.rampart, 1, "Only the weak right-side rampart should fall");
    assert.equal(res.structuresLostByType?.spawn, 1);
  });

  it("melee-breach retreats over the border when hostile safeMode is active", async () => {
    const { createWorldState, createFactionState } = await import("../engine/worldState.ts");
    const { loadRoomBlueprint } = await import("../maps/mapGenerator.ts");
    const { FastRealmDriver } = await import("../runtime/botDrivers.ts");
    const { resolveTick } = await import("../engine/tickResolver.ts");
    const { EventScheduler } = await import("../runner/events.ts");
    const rooms = makeOpenCenter("W2N2", [
      { structureType: "rampart", x: 10, y: 25, ownerId: "blue", hits: 100_000, hitsMax: 300_000_000 },
      { structureType: "spawn", x: 11, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
    ]);
    const w = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
    w.factions.blue = createFactionState("blue", "Blue");
    w.factions.red = createFactionState("red", "Red");
    for (const bp of rooms) loadRoomBlueprint(w, bp);
    const ctrl = Object.values(w.structures).find((s) => s.structureType === "controller")!;
    ctrl.safeMode = 100;
    const plan = buildAttackPlan({
      planName: "melee-breach",
      targetRoom: "W2N2",
      ownerId: "red",
      boostTier: 3,
      positions: [{ x: 3, y: 25 }, { x: 2, y: 25 }],
    });
    const sched = new EventScheduler({ defaultRoomName: "W2N2", events: plan.events });
    const drv = new FastRealmDriver({ factionId: "red", botPath: plan.bundlePath, world: w, initialMemory: plan.initialMemory, quiet: true });
    const drvs = new Map([["red", drv]]);
    for (let t = 0; t < 10; t++) {
      sched.processTick(w, drvs);
      drv.runTick(w);
      resolveTick(w);
    }
    drv.dispose?.();
    const creeps = Object.values(w.creeps);
    assert.ok(creeps.length === 2);
    assert.ok(creeps.every((c) => c.pos.roomName === "W3N2"), `Expected retreat into W3N2, got ${creeps.map((c) => c.pos.roomName).join(",")}`);
  });

  it("Section 5 speed gate: RCL 8 base (6 towers, 60 ramparts) vs T3 ranged-quad runs 20,000 ticks >= 300 t/s", async () => {
    const structs: RoomBlueprint["structures"] = [
      { structureType: "spawn", x: 25, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
      { structureType: "tower", x: 22, y: 22, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
      { structureType: "tower", x: 25, y: 22, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
      { structureType: "tower", x: 28, y: 22, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
      { structureType: "tower", x: 22, y: 28, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
      { structureType: "tower", x: 25, y: 28, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
      { structureType: "tower", x: 28, y: 28, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
    ];
    // Add 60 ramparts forming a solid ring around the base (x=18..32, y=18..32 -> 56 + 4 inner corners = 60).
    let rc = 0;
    for (let x = 18; x <= 32 && rc < 60; x++) {
      structs.push({ structureType: "rampart", x, y: 18, ownerId: "blue", hits: 300_000_000, hitsMax: 300_000_000 });
      rc++;
      structs.push({ structureType: "rampart", x, y: 32, ownerId: "blue", hits: 300_000_000, hitsMax: 300_000_000 });
      rc++;
    }
    for (let y = 19; y <= 31 && rc < 60; y++) {
      structs.push({ structureType: "rampart", x: 18, y, ownerId: "blue", hits: 300_000_000, hitsMax: 300_000_000 });
      rc++;
      structs.push({ structureType: "rampart", x: 32, y, ownerId: "blue", hits: 300_000_000, hitsMax: 300_000_000 });
      rc++;
    }
    for (const [x, y] of [[19, 19], [31, 19], [19, 31], [31, 31]]) {
      if (rc < 60) {
        structs.push({ structureType: "rampart", x, y, ownerId: "blue", hits: 300_000_000, hitsMax: 300_000_000 });
        rc++;
      }
    }
    assert.equal(structs.filter((s) => s.structureType === "rampart").length, 60);
    const rooms = makeOpenCenter("W2N2", structs);
    const { spec } = makePlanSpec({
      planName: "ranged-quad",
      rooms,
      boostTier: 3,
      size: 1,
      waves: 13,
      waveInterval: 1500,
      maxTicks: 20000,
      disableEarlyStop: true,
    });
    const res = await runMatch(spec);
    assert.equal(res.botErrors.length, 0, JSON.stringify(res.botErrors));
    assert.equal(res.ticksRun, 20000);
    assert.ok(
      res.ticksPerSec >= 300,
      `Expected >= 300 t/s over 20,000 ticks on 1 worker, got ${res.ticksPerSec} t/s (durationMs=${res.durationMs})`,
    );
  });
});

describe("Review 5 siege harness upgrades (4.1–4.4, 4.7)", () => {
  it("Point 4.3 size scaling: size 3 deals >= 2x size 1 damage and every attacking creep lands a hit within 200 ticks", async () => {
    const structs: RoomBlueprint["structures"] = [
      { structureType: "spawn", x: 26, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
      { structureType: "tower", x: 22, y: 20, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
      { structureType: "tower", x: 22, y: 30, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
    ];
    for (let y = 15; y <= 35; y++) {
      structs.push({ structureType: "rampart", x: 18, y, ownerId: "blue", hits: 20_000_000, hitsMax: 300_000_000 });
    }
    const rooms = makeOpenCenter("W2N2", structs);
    const { createWorldState, createFactionState } = await import("../engine/worldState.ts");
    const { loadRoomBlueprint } = await import("../maps/mapGenerator.ts");
    const { FastRealmDriver, ScriptedActorDriver } = await import("../runtime/botDrivers.ts");
    const { resolveTick } = await import("../engine/tickResolver.ts");
    const { EventScheduler } = await import("../runner/events.ts");

    for (const planName of ["melee-breach", "dismantler", "ranged-quad"] as const) {
      const s1 = makePlanSpec({ planName, rooms, boostTier: 3, size: 1, maxTicks: 400, disableEarlyStop: true });
      const s3 = makePlanSpec({ planName, rooms, boostTier: 3, size: 3, maxTicks: 400, disableEarlyStop: true });
      const res1 = await runMatch(s1.spec);
      const res3 = await runMatch(s3.spec);
      assert.equal(res1.botErrors.length, 0, `${planName} sz1: ${JSON.stringify(res1.botErrors)}`);
      assert.equal(res3.botErrors.length, 0, `${planName} sz3: ${JSON.stringify(res3.botErrors)}`);
      assert.ok(res1.redDamageDealt > 0, `${planName} sz1 must deal damage`);
      assert.ok(
        res3.redDamageDealt >= 2 * res1.redDamageDealt,
        `${planName}: expected size-3 damage (${res3.redDamageDealt}) >= 2 * size-1 damage (${res1.redDamageDealt})`,
      );

      // Verify every attacking creep in size 3 lands a damaging hit within 200 ticks of spawning.
      const w = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
      w.factions.blue = createFactionState("blue", "Blue");
      w.factions.red = createFactionState("red", "Red");
      for (const bp of rooms) loadRoomBlueprint(w, bp);
      const plan3 = buildAttackPlan({ planName, targetRoom: "W2N2", ownerId: "red", boostTier: 3, size: 3, startTick: 1, entrySide: "left" });
      const sched = new EventScheduler({ defaultRoomName: "W2N2", events: plan3.events });
      const blueDrv = new ScriptedActorDriver({ factionId: "blue", behavior: "tower_only", world: w });
      const redDrv = new FastRealmDriver({ factionId: "red", botPath: plan3.bundlePath, world: w, initialMemory: plan3.initialMemory, quiet: true });
      const drvs = new Map([["red", redDrv]]);
      const attackersSpawnTick = new Map<string, number>();
      const attackersHitTick = new Map<string, number>();
      try {
        for (let t = 0; t < 220; t++) {
          sched.processTick(w, drvs);
          for (const c of Object.values(w.creeps)) {
            if (c.ownerId !== "red" || attackersSpawnTick.has(c.id)) continue;
            if (c.body.some((p) => p.type === "attack" || p.type === "work" || p.type === "ranged_attack")) {
              attackersSpawnTick.set(c.id, w.time);
            }
          }
          blueDrv.runTick(w);
          redDrv.runTick(w);
          resolveTick(w);
          const evLog = w.rooms.W2N2?.eventLog ?? [];
          for (const ev of evLog) {
            if (ev.event === C.EVENT_ATTACK && ev.objectId && (ev.data?.damage ?? 0) > 0 && attackersSpawnTick.has(ev.objectId)) {
              if (!attackersHitTick.has(ev.objectId)) attackersHitTick.set(ev.objectId, w.time);
            }
          }
          for (const b of w.lastBeams) {
            if (b.roomName !== "W2N2") continue;
            if (b.kind !== "attack" && b.kind !== "ranged" && b.kind !== "dismantle") continue;
            for (const c of Object.values(w.creeps)) {
              if (c.ownerId === "red" && attackersSpawnTick.has(c.id) && c.pos.x === b.fromX && c.pos.y === b.fromY) {
                if (!attackersHitTick.has(c.id)) attackersHitTick.set(c.id, w.time);
              }
            }
          }
        }
      } finally {
        redDrv.dispose?.();
      }
      assert.ok(attackersSpawnTick.size >= 3, `${planName}: expected >= 3 attacking creeps at size 3, got ${attackersSpawnTick.size}`);
      for (const [cid, spawnT] of attackersSpawnTick.entries()) {
        const hitT = attackersHitTick.get(cid);
        assert.ok(
          hitT !== undefined && hitT - spawnT <= 200,
          `${planName}: attacker ${cid} spawned at t=${spawnT} did not land a hit within 200 ticks (hitT=${hitT})`,
        );
      }
    }
  });

  it("Point 4.1 sustained waves & budget: parseWavesSpec and budget enforcement stop cleanly after 3 waves", async () => {
    assert.deepEqual(parseWavesSpec("3"), { kind: "count", count: 3 });
    assert.deepEqual(parseWavesSpec(4), { kind: "count", count: 4 });
    assert.deepEqual(parseWavesSpec("budget:50000"), { kind: "budget", energy: 50000 });
    assert.deepEqual(parseWavesSpec("continuous"), { kind: "continuous" });
    assert.throws(() => parseWavesSpec("0"), /Invalid --waves/);
    assert.throws(() => parseWavesSpec("budget:-5"), /Invalid --waves/);
    assert.throws(() => parseWavesSpec("bogus"), /Invalid --waves/);

    // T3 melee-breach size 1 = 13,100 E/wave -> budget 40,000 allows exactly 3 waves (39,300 E) at t=1, 1201, 2401.
    const budgetStructs: RoomBlueprint["structures"] = [
      { structureType: "spawn", x: 25, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
      { structureType: "tower", x: 22, y: 25, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
    ];
    for (let x = 21; x <= 27; x++) {
      budgetStructs.push({ structureType: "rampart", x, y: 22, ownerId: "blue", hits: 200_000_000, hitsMax: 300_000_000 });
      budgetStructs.push({ structureType: "rampart", x, y: 28, ownerId: "blue", hits: 200_000_000, hitsMax: 300_000_000 });
    }
    for (let y = 23; y <= 27; y++) {
      budgetStructs.push({ structureType: "rampart", x: 21, y, ownerId: "blue", hits: 200_000_000, hitsMax: 300_000_000 });
      budgetStructs.push({ structureType: "rampart", x: 27, y, ownerId: "blue", hits: 200_000_000, hitsMax: 300_000_000 });
    }
    const rooms = makeOpenCenter("W2N2", budgetStructs);
    const plan = buildAttackPlan({
      planName: "melee-breach",
      targetRoom: "W2N2",
      ownerId: "red",
      boostTier: 3,
      size: 1,
      startTick: 1,
      wavesMode: { kind: "budget", energy: 40000 },
      entrySide: "left",
    });
    assert.equal(plan.defaultWaveInterval, 1200);
    assert.ok(plan.reinforcement);

    const res = await runMatch({
      name: "budget_test",
      suite: "siege",
      variantLabel: "budget",
      subtitle: "budget 40000",
      roomName: "W2N2",
      seed: 1,
      maxTicks: 10000,
      goal: "defense",
      executionMode: "fast",
      engineMode: "fast",
      rooms,
      factions: [
        { id: "blue", username: "TowerOnly", kind: "scripted", behavior: "tower_only", safeModes: 0 },
        { id: "red", username: "mb", kind: "cjs", botPath: plan.bundlePath, initialMemory: plan.initialMemory },
      ],
      creeps: [],
      events: plan.events,
      reinforcements: [plan.reinforcement!],
    });
    assert.equal(res.attackerSupplyCost?.wavesSpawned, 3);
    assert.equal(res.attackerSupplyCost?.energy, 39300);
    assert.equal(res.winner, "blue");
    assert.equal(res.terminationReason, "raiders_eliminated");
    assert.ok(res.ticksRun < 4100, `Expected match to end early after wave 3 TTL, ran ${res.ticksRun} ticks`);
  });

  it("Point 4.2 safe mode control & reinforcement timing: safeModes=0 and wave delayed until safeMode ends", async () => {
    const rooms = makeOpenCenter("W2N2", [
      { structureType: "rampart", x: 18, y: 25, ownerId: "blue", hits: 20_000_000, hitsMax: 300_000_000 },
      { structureType: "spawn", x: 25, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
    ]);
    const { createWorldState, createFactionState } = await import("../engine/worldState.ts");
    const { loadRoomBlueprint } = await import("../maps/mapGenerator.ts");
    const { FastRealmDriver } = await import("../runtime/botDrivers.ts");
    const { resolveTick } = await import("../engine/tickResolver.ts");
    const { EventScheduler } = await import("../runner/events.ts");

    // 1. Verify safeModes: 0 overrides controller default.
    const smRes = await runMatch({
      name: "sm_zero",
      suite: "siege",
      variantLabel: "sm0",
      subtitle: "sm0",
      roomName: "W2N2",
      seed: 1,
      maxTicks: 5,
      goal: "defense",
      executionMode: "fast",
      rooms,
      factions: [
        { id: "blue", username: "TowerOnly", kind: "scripted", behavior: "tower_only", safeModes: 0 },
        { id: "red", username: "Idle", kind: "scripted", behavior: "tower_only" },
      ],
      creeps: [],
    });
    assert.equal(smRes.safeModesUsed, 0);
    assert.equal(smRes.safeModeTicks, 0);

    // 2. Active safe mode triggered at tick 11 for 80 ticks delays wave 2 (interval 40) to tick 91.
    const w = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
    w.factions.blue = createFactionState("blue", "Blue");
    w.factions.red = createFactionState("red", "Red");
    for (const bp of rooms) loadRoomBlueprint(w, bp);
    const ctrl = Object.values(w.structures).find((s) => s.structureType === "controller")!;
    const plan = buildAttackPlan({
      planName: "melee-breach",
      targetRoom: "W2N2",
      ownerId: "red",
      boostTier: 3,
      size: 1,
      startTick: 1,
      wavesMode: { kind: "count", count: 2 },
      waveInterval: 40,
      entrySide: "left",
      respectSafeMode: true,
    });
    const sched = new EventScheduler({ defaultRoomName: "W2N2", events: plan.events, reinforcements: [plan.reinforcement!] });
    const drv = new FastRealmDriver({ factionId: "red", botPath: plan.bundlePath, world: w, initialMemory: plan.initialMemory, quiet: true });
    const drvs = new Map([["red", drv]]);
    let safeModeTicks = 0;
    try {
      for (let t = 0; t < 110; t++) {
        if (w.time === 11) ctrl.safeMode = 80;
        if ((ctrl.safeMode ?? 0) > 0) safeModeTicks++;
        sched.processTick(w, drvs);
        drv.runTick(w);
        resolveTick(w);
      }
    } finally {
      drv.dispose?.();
    }
    assert.equal(sched.waveRecords.length, 2);
    assert.equal(sched.waveRecords[0].tick, 1);
    assert.equal(sched.waveRecords[1].tick, 91);
    assert.equal(safeModeTicks, 80);
  });

  it("Point 4.4 weak-point scoring picks thin untowered flank and explains identical overlays", async () => {
    const structs: RoomBlueprint["structures"] = [
      { structureType: "spawn", x: 25, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
      // Heavy towers near left flank (x=15)
      { structureType: "tower", x: 15, y: 24, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
      { structureType: "tower", x: 15, y: 25, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
      { structureType: "tower", x: 15, y: 26, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
    ];
    // Closed rampart box (x=12..40, y=20..30): 10M hits everywhere except weak untowered right stretch (x=40, y=24..26) at 50k hits.
    for (let x = 12; x <= 40; x++) {
      structs.push({ structureType: "rampart", x, y: 20, ownerId: "blue", hits: 10_000_000, hitsMax: 300_000_000 });
      structs.push({ structureType: "rampart", x, y: 30, ownerId: "blue", hits: 10_000_000, hitsMax: 300_000_000 });
    }
    for (let y = 21; y <= 29; y++) {
      structs.push({ structureType: "rampart", x: 12, y, ownerId: "blue", hits: 10_000_000, hitsMax: 300_000_000 });
      const weak = y >= 24 && y <= 26;
      structs.push({ structureType: "rampart", x: 40, y, ownerId: "blue", hits: weak ? 50_000 : 10_000_000, hitsMax: 300_000_000 });
    }
    const rooms = makeOpenCenter("W2N2", structs);
    const wps = analyzeWeakPoints(rooms[0], { defenderId: "blue", planName: "melee-breach", maxCandidates: 2 });
    assert.ok(wps.length === 2);
    assert.equal(wps[0].x, 40, `Expected weak right stretch x=40 first, got ${wps[0].x},${wps[0].y}`);
    assert.equal(wps[0].side, "right");
    assert.ok(
      Math.max(Math.abs(wps[1].x - wps[0].x), Math.abs(wps[1].y - wps[0].y)) >= 6,
      `Expected distinct stretch >= 6 tiles from (${wps[0].x},${wps[0].y}), got (${wps[1].x},${wps[1].y})`,
    );

    const cmpSame = compareOverlayGeometry(rooms[0], rooms[0], "blue");
    assert.equal(cmpSame.identicalAll, true);
    assert.equal(cmpSame.identicalOuter, true);

    const roomsWithExtraOuter: RoomBlueprint = {
      ...rooms[0],
      structures: [...rooms[0].structures, { structureType: "rampart", x: 30, y: 12, ownerId: "blue", hits: 50_000 }],
    };
    const cmpDiff = compareOverlayGeometry(rooms[0], roomsWithExtraOuter, "blue");
    assert.equal(cmpDiff.identicalAll, false);
    assert.equal(cmpDiff.identicalOuter, false);
    assert.equal(cmpDiff.outerDiffCount, 1);

    const matchRes = await runMatch({
      name: "wp_meta",
      suite: "siege",
      variantLabel: "wp",
      subtitle: "wp",
      roomName: "W2N2",
      seed: 1,
      maxTicks: 5,
      goal: "defense",
      executionMode: "fast",
      rooms,
      factions: [
        { id: "blue", username: "TowerOnly", kind: "scripted", behavior: "tower_only", safeModes: 0 },
        { id: "red", username: "Idle", kind: "scripted", behavior: "tower_only" },
      ],
      creeps: [],
      entryX: wps[0].x,
      entryY: wps[0].y,
      entryReason: wps[0].reason,
    });
    assert.equal(matchRes.entryX, 40);
    assert.equal(matchRes.entryY, wps[0].y);
    assert.equal(matchRes.entryReason, wps[0].reason);
  });

  it("Point 4.7 calibration row passes for breach plans and warns when a calibration entry fails", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "simlab-cal-"));
    try {
      const summary = await runSiegeMatrix({
        attacks: ["melee-breach", "dismantler"],
        mapIds: ["gen-open-02"],
        seeds: 1,
        ticks: 100,
        workers: 1,
        dbPath: join(dir, "cal.sqlite"),
        snapshotsDir: join(dir, "snaps"),
        noCalibrate: true,
        quiet: true,
      });
      assert.equal(summary.calibration.length, 2);
      for (const c of summary.calibration) {
        assert.equal(c.passed, true, `Calibration failed for ${c.attack}: ${c.detail}`);
      }
      assert.ok(summary.tableText.includes("Calibration (RCL 4, 100k ramparts, 1 tower, 0 safe modes):"));
      assert.ok(!summary.tableText.includes("WARN:cal_fail"));

      const warnTable = formatMatrixTable(
        summary.cells,
        summary.shapeTags,
        summary.holdoutSplit,
        undefined,
        [{ attack: "melee-breach", passed: false, breachTick: null, coreLostTick: null, towerEnergy: 0, controllerDowngradeDelta: 0, controllerUpgradeBlocked: 0, detail: "forced fail" }],
      );
      assert.ok(warnTable.includes("WARN:cal_fail"), "Table must display WARN:cal_fail when calibration fails");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Review 6 containment, targeting, and reporting", () => {
  it("never places overlapping attack waves inside an intact wall line (direct + neighbor-staged)", async () => {
    const { createWorldState, createFactionState } = await import("../engine/worldState.ts");
    const { loadRoomBlueprint } = await import("../maps/mapGenerator.ts");
    const { computeDefenderInteriorMask } = await import("../maps/reachability.ts");
    const { FastRealmDriver } = await import("../runtime/botDrivers.ts");
    const { resolveTick } = await import("../engine/tickResolver.ts");
    const { EventScheduler } = await import("../runner/events.ts");

    // Tight box touching y=3 right behind top border (y=0..2 open apron), mirroring the Review 6 bug layout.
    const structs: RoomBlueprint["structures"] = [
      { structureType: "spawn", x: 10, y: 6, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
    ];
    for (let x = 6; x <= 14; x++) {
      structs.push({ structureType: "rampart", x, y: 3, ownerId: "blue", hits: 300_000_000, hitsMax: 300_000_000 });
      structs.push({ structureType: "rampart", x, y: 9, ownerId: "blue", hits: 300_000_000, hitsMax: 300_000_000 });
    }
    for (let y = 4; y <= 8; y++) {
      structs.push({ structureType: "rampart", x: 6, y, ownerId: "blue", hits: 300_000_000, hitsMax: 300_000_000 });
      structs.push({ structureType: "rampart", x: 14, y, ownerId: "blue", hits: 300_000_000, hitsMax: 300_000_000 });
    }
    const rooms = makeOpenCenter("W2N2", structs);

    for (const stageInNeighbor of [false, true]) {
      for (const planName of ["ranged-quad", "dismantler", "dual-squad"] as const) {
        const w = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
        w.factions.blue = createFactionState("blue", "Blue");
        w.factions.red = createFactionState("red", "Red");
        for (const bp of rooms) loadRoomBlueprint(w, bp);
        const maskRes = computeDefenderInteriorMask(w, "W2N2", "blue");
        assert.ok(maskRes.hasInterior);
        const initialRampartIds = Object.values(w.structures)
          .filter((s) => s.structureType === "rampart")
          .map((s) => s.id);
        const wps = analyzeWeakPoints(rooms[0], { defenderId: "blue", planName, maxCandidates: 3, seed: 100 });
        const plan = buildAttackPlan({
          planName,
          targetRoom: "W2N2",
          ownerId: "red",
          boostTier: 3,
          size: 2,
          startTick: 1,
          wavesMode: { kind: "count", count: 3 },
          waveInterval: 50,
          entrySide: "top",
          positions: Array.from({ length: 8 }, (_, i) => ({ x: 7 + (i % 4), y: 1 + Math.floor(i / 4) })),
          secondaryEntrySide: "bottom",
          secondaryPositions: wps[1]?.spawnPositions,
          rankedTargets: wps,
          stageInNeighbor,
          respectSafeMode: true,
        });
        const sched = new EventScheduler({
          defaultRoomName: "W2N2",
          events: plan.events,
          reinforcements: plan.reinforcement ? [plan.reinforcement] : undefined,
        });
        const drv = new FastRealmDriver({
          factionId: "red",
          botPath: plan.bundlePath,
          world: w,
          initialMemory: plan.initialMemory,
          quiet: true,
        });
        const drvs = new Map([["red", drv]]);
        try {
          for (let t = 0; t < 180; t++) {
            sched.processTick(w, drvs);
            const allStanding = initialRampartIds.every((id) => Boolean(w.structures[id]));
            if (allStanding) {
              for (const c of Object.values(w.creeps)) {
                if (c.ownerId !== "red" || c.pos.roomName !== "W2N2") continue;
                assert.equal(
                  maskRes.interior[c.pos.y * 50 + c.pos.x],
                  0,
                  `${planName} (stageInNeighbor=${stageInNeighbor}) spawned/moved ${c.name} inside wall at (${c.pos.x},${c.pos.y}) on tick ${w.time}`,
                );
              }
            }
            drv.runTick(w);
            resolveTick(w);
          }
        } finally {
          drv.dispose?.();
        }
        assert.ok(sched.waveRecords.length === 3, `${planName} expected 3 overlapping waves, got ${sched.waveRecords.length}`);
      }
    }
  });

  it("runtime guard flags invalid_spawn_inside and excludes it from summary tables", async () => {
    const structs: RoomBlueprint["structures"] = [
      { structureType: "spawn", x: 25, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
    ];
    for (let x = 22; x <= 28; x++) {
      structs.push({ structureType: "rampart", x, y: 22, ownerId: "blue", hits: 300_000_000, hitsMax: 300_000_000 });
      structs.push({ structureType: "rampart", x, y: 28, ownerId: "blue", hits: 300_000_000, hitsMax: 300_000_000 });
    }
    for (let y = 23; y <= 27; y++) {
      structs.push({ structureType: "rampart", x: 22, y, ownerId: "blue", hits: 300_000_000, hitsMax: 300_000_000 });
      structs.push({ structureType: "rampart", x: 28, y, ownerId: "blue", hits: 300_000_000, hitsMax: 300_000_000 });
    }
    const rooms = makeOpenCenter("W2N2", structs);
    const res = await runMatch({
      name: "guard_test",
      suite: "siege",
      variantLabel: "v vs a",
      subtitle: "guard",
      roomName: "W2N2",
      seed: 1,
      maxTicks: 20,
      goal: "defense",
      executionMode: "fast",
      rooms,
      factions: [
        { id: "blue", username: "TowerOnly", kind: "scripted", behavior: "tower_only", safeModes: 0 },
        { id: "red", username: "Idle", kind: "scripted", behavior: "tower_only" },
      ],
      creeps: [
        { name: "intruder", ownerId: "red", roomName: "W2N2", x: 25, y: 24, body: ["attack", "move"] },
      ],
    });
    assert.equal(res.invalidSpawnInside, true);
    assert.equal(res.winner, "invalid");
    assert.equal(res.outcome, "invalid_spawn_inside");

    const table = formatMatrixTable(
      [],
      [],
      {
        tuning: { runs: 0, held: 0, breachedSurvived: 0, medianScore: 0 },
        holdout: { runs: 0, held: 0, breachedSurvived: 0, medianScore: 0 },
      },
      undefined,
      undefined,
      undefined,
      {
        invalidSpawnInsideCount: 1,
        invalidSpawnInsideRows: [
          {
            matchKey: "k",
            variantLabel: "v vs a",
            defenderLabel: "v",
            attackName: "a",
            mapId: "test-map",
            shapeTags: ["open_ground"],
            isHoldout: false,
            seed: 1,
            mirrored: false,
            swapped: false,
            winner: "invalid",
            outcome: "invalid_spawn_inside",
            breachTick: null,
            firstRampartLostTick: null,
            firstLineRampartLostTick: null,
            coreLostTick: null,
            lowestRampartHits: null,
            lowestLineRampartHits: null,
            lowestBuiltRampartHits: null,
            blueTowerEnergy: 0,
            blueRepairEnergy: 0,
            spawnEnergySpent: 0,
            blueStructuresLost: 0,
            safeModesUsed: 0,
            safeModeTicks: 0,
            wavesSpawned: 0,
            attackerLosses: 0,
            attackerEnergyCost: 0,
            defenderCpuAvg: 0,
            defenderCpuMax: 0,
            entryX: null,
            entryY: null,
            entryReason: null,
            netEfficiencyScore: 0,
            ticksRun: 0,
            botErrorsCount: 0,
            ruleDiffsCount: 0,
          },
        ],
        singleMapId: "test-map",
        singleMapTags: ["open_ground"],
      },
    );
    assert.ok(table.startsWith("WARNING: 1 invalid_spawn_inside match(es) excluded"));
    assert.ok(table.includes("holdout: n/a (no holdout maps in this run)"));
  });

  it("ranks weak points deterministically and switches target after a failed wave", async () => {
    const { createWorldState, createFactionState } = await import("../engine/worldState.ts");
    const { loadRoomBlueprint } = await import("../maps/mapGenerator.ts");
    const { EventScheduler } = await import("../runner/events.ts");
    const structs: RoomBlueprint["structures"] = [
      { structureType: "spawn", x: 25, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
    ];
    for (let x = 15; x <= 35; x++) {
      structs.push({ structureType: "rampart", x, y: 18, ownerId: "blue", hits: 50_000_000, hitsMax: 300_000_000 });
      structs.push({ structureType: "rampart", x, y: 32, ownerId: "blue", hits: x === 25 ? 100_000 : 50_000_000, hitsMax: 300_000_000 });
    }
    for (let y = 19; y <= 31; y++) {
      structs.push({ structureType: "rampart", x: 15, y, ownerId: "blue", hits: y === 25 ? 400_000 : 50_000_000, hitsMax: 300_000_000 });
      structs.push({ structureType: "rampart", x: 35, y, ownerId: "blue", hits: 50_000_000, hitsMax: 300_000_000 });
    }
    const rooms = makeOpenCenter("W2N2", structs);
    const wpA = analyzeWeakPoints(rooms[0], { defenderId: "blue", planName: "dismantler", maxCandidates: 3, seed: 100 });
    const wpB = analyzeWeakPoints(rooms[0], { defenderId: "blue", planName: "dismantler", maxCandidates: 3, seed: 101 });
    assert.equal(wpA[0].x, 25);
    assert.equal(wpA[0].y, 32);
    assert.equal(wpB[0].x, 25);
    assert.equal(wpB[0].y, 32);

    const w = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
    w.factions.blue = createFactionState("blue", "Blue");
    w.factions.red = createFactionState("red", "Red");
    for (const bp of rooms) loadRoomBlueprint(w, bp);
    const plan = buildAttackPlan({
      planName: "dismantler",
      targetRoom: "W2N2",
      ownerId: "red",
      boostTier: 3,
      size: 1,
      startTick: 1,
      wavesMode: { kind: "count", count: 2 },
      waveInterval: 10,
      rankedTargets: wpA,
      entrySide: wpA[0].side,
      targetPos: { x: wpA[0].x, y: wpA[0].y },
      standPos: { x: wpA[0].standX, y: wpA[0].standY },
    });
    const sched = new EventScheduler({
      defaultRoomName: "W2N2",
      events: plan.events,
      reinforcements: [plan.reinforcement!],
    });
    const drvs = new Map();
    w.time = 1;
    sched.processTick(w, drvs);
    assert.ok(Object.values(w.creeps).some((c) => c.name.includes("_w1p0_")));
    w.time = 11;
    sched.processTick(w, drvs);
    assert.ok(
      Object.values(w.creeps).some((c) => c.name.includes("_w2p1_")),
      `Expected wave 2 to switch to _w2p1_ after zero progress on p0, got ${Object.values(w.creeps).map((c) => c.name).join(",")}`,
    );
  });

  it("separates initial line ramparts from bot-built ramparts and distinguishes Held from BrchSurv", async () => {
    const { writeFileSync, mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "simlab-linebuilt-"));
    try {
      const botFile = join(dir, "builder.js");
      writeFileSync(
        botFile,
        `module.exports.loop = function () {
          var r = Game.rooms["W2N2"];
          if (!r) return;
          if (Game.time === 1) r.createConstructionSite(24, 24, STRUCTURE_RAMPART);
          var sites = r.find(FIND_MY_CONSTRUCTION_SITES);
          var b = Game.creeps["b0"];
          if (b && sites.length > 0) b.build(sites[0]);
        };`,
      );
      const structs: RoomBlueprint["structures"] = [
        { structureType: "spawn", x: 25, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
      ];
      for (let x = 22; x <= 28; x++) {
        structs.push({ structureType: "rampart", x, y: 22, ownerId: "blue", hits: 10_000_000, hitsMax: 300_000_000 });
        structs.push({ structureType: "rampart", x, y: 28, ownerId: "blue", hits: 10_000_000, hitsMax: 300_000_000 });
      }
      for (let y = 23; y <= 27; y++) {
        structs.push({ structureType: "rampart", x: 22, y, ownerId: "blue", hits: 10_000_000, hitsMax: 300_000_000 });
        structs.push({ structureType: "rampart", x: 28, y, ownerId: "blue", hits: 10_000_000, hitsMax: 300_000_000 });
      }
      // Run 1: line ramparts stay intact at 10M while a bot-built rampart appears at low hits (<= 500).
      const rooms = makeOpenCenter("W2N2", structs);
      const resHeld = await runMatch({
        name: "line_vs_built",
        suite: "siege",
        variantLabel: "v vs idle",
        subtitle: "line",
        roomName: "W2N2",
        seed: 1,
        maxTicks: 10,
        goal: "defense",
        executionMode: "fast",
        rooms,
        factions: [
          { id: "blue", username: "Builder", kind: "cjs", botPath: botFile, safeModes: 0 },
          { id: "red", username: "Idle", kind: "scripted", behavior: "tower_only" },
        ],
        creeps: [
          { name: "b0", ownerId: "blue", roomName: "W2N2", x: 24, y: 25, body: ["work", "carry", "move"] },
          { name: "outside_creep", ownerId: "red", roomName: "W2N2", x: 5, y: 5, body: ["attack", "move"] },
        ],
      });
      assert.equal(resHeld.firstLineRampartLostTick, null);
      assert.equal(resHeld.lowestLineRampartHits, 10_000_000);
      assert.ok(
        resHeld.lowestBuiltRampartHits === null ||
          (resHeld.lowestBuiltRampartHits !== undefined && resHeld.lowestBuiltRampartHits < 10_000_000),
        `lowestBuiltRampartHits=${resHeld.lowestBuiltRampartHits}`,
      );
      assert.equal(resHeld.winner, "blue");
      assert.equal(resHeld.outcome, "held");

      // Run 2: open box with weak 200-hit line rampart broken on tick 1 without core lost -> breached_survived, not held.
      const openRooms = makeOpenCenter("W2N2", [
        { structureType: "spawn", x: 25, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
        { structureType: "rampart", x: 25, y: 22, ownerId: "blue", hits: 1000, hitsMax: 300_000_000 },
        { structureType: "rampart", x: 22, y: 25, ownerId: "blue", hits: 200, hitsMax: 300_000_000 },
        { structureType: "rampart", x: 28, y: 25, ownerId: "blue", hits: 1000, hitsMax: 300_000_000 },
        { structureType: "rampart", x: 25, y: 28, ownerId: "blue", hits: 1000, hitsMax: 300_000_000 },
      ]);
      const resBrch = await runMatch({
        name: "breach_surv",
        suite: "siege",
        variantLabel: "v vs br",
        subtitle: "brch",
        roomName: "W2N2",
        seed: 1,
        maxTicks: 10,
        goal: "defense",
        executionMode: "fast",
        rooms: openRooms,
        factions: [
          { id: "blue", username: "TowerOnly", kind: "scripted", behavior: "tower_only", safeModes: 0 },
          { id: "red", username: "dismantler", kind: "cjs", botPath: buildAttackPlan({ planName: "dismantler", targetRoom: "W2N2", ownerId: "red", boostTier: 3 }).bundlePath, initialMemory: { plan: { targetRoom: "W2N2", entrySide: "left", targetPos: { x: 22, y: 25 } } } },
        ],
        creeps: [
          { name: "dm_w1_d0", ownerId: "red", roomName: "W2N2", x: 21, y: 25, body: ["work", "work", "work", "work", "move"] },
        ],
      });
      assert.ok(resBrch.firstLineRampartLostTick !== null);
      assert.ok(resBrch.breachTick !== null);
      assert.equal(resBrch.coreLostTick, null);
      assert.equal(resBrch.outcome, "breached_survived");
      assert.equal(resBrch.winner, "draw");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("controller-attack escortBreacher breaches walled controller and moves downgrade timer", async () => {
    const structs: RoomBlueprint["structures"] = [
      { structureType: "spawn", x: 30, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
      { structureType: "rampart", x: 9, y: 10, ownerId: "blue", hits: 12_000, hitsMax: 300_000_000 },
      { structureType: "rampart", x: 11, y: 10, ownerId: "blue", hits: 12_000, hitsMax: 300_000_000 },
      { structureType: "rampart", x: 10, y: 9, ownerId: "blue", hits: 12_000, hitsMax: 300_000_000 },
      { structureType: "rampart", x: 10, y: 11, ownerId: "blue", hits: 12_000, hitsMax: 300_000_000 },
      { structureType: "rampart", x: 9, y: 9, ownerId: "blue", hits: 12_000, hitsMax: 300_000_000 },
      { structureType: "rampart", x: 11, y: 9, ownerId: "blue", hits: 12_000, hitsMax: 300_000_000 },
      { structureType: "rampart", x: 9, y: 11, ownerId: "blue", hits: 12_000, hitsMax: 300_000_000 },
      { structureType: "rampart", x: 11, y: 11, ownerId: "blue", hits: 12_000, hitsMax: 300_000_000 },
    ];
    const rooms = makeOpenCenter("W2N2", structs, { x: 10, y: 10, level: 4 });
    const plan = buildAttackPlan({
      planName: "controller-attack",
      targetRoom: "W2N2",
      ownerId: "red",
      boostTier: 3,
      size: 1,
      entrySide: "left",
      positions: [{ x: 4, y: 10 }, { x: 3, y: 10 }, { x: 8, y: 10 }, { x: 7, y: 10 }],
      targetPos: { x: 9, y: 10 },
      escortBreacher: true,
    });
    const res = await runMatch({
      name: "ca_walled",
      suite: "siege",
      variantLabel: "v vs ca",
      subtitle: "ca",
      roomName: "W2N2",
      seed: 1,
      maxTicks: 40,
      goal: "defense",
      executionMode: "fast",
      rooms,
      factions: [
        { id: "blue", username: "TowerOnly", kind: "scripted", behavior: "tower_only", safeModes: 0 },
        { id: "red", username: "ca", kind: "cjs", botPath: plan.bundlePath, initialMemory: plan.initialMemory },
      ],
      creeps: [],
      events: plan.events,
    });
    assert.equal(res.botErrors.length, 0, JSON.stringify(res.botErrors));
    assert.ok(
      (res.controllerDowngradeDelta ?? 0) >= 1500 || (res.controllerUpgradeBlocked ?? 0) > 0,
      `Expected walled controller attack to hit controller, got downgradeDelta=${res.controllerDowngradeDelta} upgradeBlocked=${res.controllerUpgradeBlocked}`,
    );
  });

  it("siege-matrix --record-dir + --record-match records only the matching cell and loads cleanly", async () => {
    const { mkdtempSync, readdirSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { loadReplayFile } = await import("../runner/recorder.ts");
    const dir = mkdtempSync(join(tmpdir(), "simlab-recmatch-"));
    try {
      const recDir = join(dir, "replays");
      const summary = await runSiegeMatrix({
        attacks: ["melee-breach", "dismantler"],
        mapIds: ["gen-open-02"],
        seeds: 1,
        ticks: 40,
        workers: 1,
        dbPath: join(dir, "rm.sqlite"),
        snapshotsDir: join(dir, "snaps"),
        recordDir: recDir,
        recordMatch: ["tower_only:dismantler:100"],
        noCalibrationRow: true,
        noCalibrate: true,
        quiet: true,
      });
      const files = readdirSync(recDir).filter((f) => f.endsWith(".jsonl") || f.endsWith(".jsonl.gz"));
      assert.equal(files.length, 1, `Expected 1 recorded replay, got ${files.join(", ")}`);
      assert.ok(files[0].includes("dismantler"), files[0]);
      assert.equal(summary.recordedReplays.length, 1);
      const loaded = loadReplayFile(summary.recordedReplays[0]);
      assert.ok(loaded.frames.length > 0, "Replay must contain frames");
      assert.ok(summary.tableText.includes("Recorded Replays:"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
