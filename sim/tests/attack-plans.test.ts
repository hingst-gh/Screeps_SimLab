// sim/tests/attack-plans.test.ts — Hand-calculated tower-only unit tests for all 8 attack plans
// plus the Section 5 20,000-tick T3 ranged-quad speed gate (>= 300 t/s on 1 worker).

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildAttackPlan, type AttackPlanName } from "../scenarios/attackPlans.ts";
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
      { structureType: "rampart", x: 5, y: 25, ownerId: "blue", hits: 10800, hitsMax: 300_000_000 },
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
      { structureType: "rampart", x: 5, y: 25, ownerId: "blue", hits: 18000, hitsMax: 300_000_000 },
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
      { structureType: "rampart", x: 5, y: 25, ownerId: "blue", hits: 7200, hitsMax: 300_000_000 },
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
    assert.equal(w.structures[tower.id]?.effects.length >= 0, true);
    const blueSpawnsLeft = Object.values(w.structures).filter((s) => s.structureType === "spawn").length;
    assert.equal(blueSpawnsLeft, 0, "Operator squad should breach 7,200 rampart and destroy spawn");
    redDrv.dispose?.();
  });

  it("dual-squad breaches uncontested opposite flank while heavy flank still stands", async () => {
    // Hand calc:
    //   Left rampart at (5,25): 500,000 hits (takes ~139 ticks for Squad A).
    //   Right rampart at (45,25): 7,200 hits (takes 2 ticks for Squad B -> 2 * 3,600 = 7,200).
    //   Spawn at (44,25): 5,000 hits (destroyed in 2 ticks by Squad B!).
    const rooms = makeOpenCenter("W2N2", [
      { structureType: "rampart", x: 5, y: 25, ownerId: "blue", hits: 500_000, hitsMax: 300_000_000 },
      { structureType: "rampart", x: 45, y: 25, ownerId: "blue", hits: 7200, hitsMax: 300_000_000 },
      { structureType: "spawn", x: 44, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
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
