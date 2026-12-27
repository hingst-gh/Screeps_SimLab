// sim/tests/mechanics.test.ts — Verifies combat, towers, ramparts, economy, labs,
// factory, terminal/market, links, nuker, PowerCreeps, Source Keepers, and PowerBanks.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createFactionState,
  createWorldState,
  ensureRoom,
  spawnCreepRecord,
} from "../engine/worldState.ts";
import { createScreepsRealm } from "../engine/apiFactory.ts";
import { computeFactionVision, resolveTick } from "../engine/tickResolver.ts";
import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";

function setupBase() {
  const world = createWorldState(7, { enableInvaders: false, enableDecay: false, nukeLandTime: 2 });
  world.factions["blue"] = createFactionState("blue", "BlueBot", { credits: 50_000 });
  world.factions["red"] = createFactionState("red", "RedBot", { credits: 50_000 });
  ensureRoom(world, "W1N1");
  ensureRoom(world, "W0N1");
  const blueRealm = createScreepsRealm({
    factionId: "blue",
    getWorld: () => world,
    emitIntent: (i) => world.intents.push({ ...i, seq: world.intentSeq++ }),
  });
  const redRealm = createScreepsRealm({
    factionId: "red",
    getWorld: () => world,
    emitIntent: (i) => world.intents.push({ ...i, seq: world.intentSeq++ }),
  });
  const getCtx = (realm: typeof blueRealm, fid: string) =>
    realm.buildTickContext({
      memory: {},
      visibleRooms: computeFactionVision(world, fid),
      tickStartMs: 0,
      getNowMs: () => 0,
    });
  return { world, blueRealm, redRealm, getCtx };
}

describe("mechanics", () => {
  it("handles simultaneous combat, XGHO2 tough mitigation, rampart shielding, and tower falloff", () => {
    const { world, blueRealm, redRealm, getCtx } = setupBase();

    // Two opposing melee creeps trade hits simultaneously
    const b1 = spawnCreepRecord(world, { name: "b1", ownerId: "blue", pos: { x: 10, y: 10, roomName: "W1N1" }, body: ["attack", "move"] });
    const r1 = spawnCreepRecord(world, {
      name: "r1",
      ownerId: "red",
      pos: { x: 11, y: 10, roomName: "W1N1" },
      body: ["tough", "attack", "move"],
      boosts: { tough: "XGHO2" },
    });
    // Rampart shields b2 at (20,20)
    const b2 = spawnCreepRecord(world, { name: "b2", ownerId: "blue", pos: { x: 20, y: 20, roomName: "W1N1" }, body: ["move"] });
    world.structures["ramp1"] = {
      id: "ramp1", structureType: "rampart", ownerId: "blue",
      pos: { x: 20, y: 20, roomName: "W1N1" }, hits: 1000, hitsMax: 100000, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
    };
    const r2 = spawnCreepRecord(world, { name: "r2", ownerId: "red", pos: { x: 21, y: 20, roomName: "W1N1" }, body: ["attack", "move"] });

    // Tower falloff tests at range 5 (600) and range 20 (150); requires RCL 3+ controller for tower.isActive()
    world.structures["ctrl1"] = {
      id: "ctrl1", structureType: "controller", ownerId: "blue", level: 3,
      pos: { x: 1, y: 1, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true, progress: 0, ticksToDowngrade: 20000,
    };
    world.structures["tw1"] = {
      id: "tw1", structureType: "tower", ownerId: "blue",
      pos: { x: 5, y: 30, roomName: "W1N1" }, hits: 3000, hitsMax: 3000, store: { energy: 1000 }, storeCapacity: 1000, effects: [], notifyWhenAttacked: true,
    };
    const rClose = spawnCreepRecord(world, {
      name: "rClose", ownerId: "red", pos: { x: 10, y: 30, roomName: "W1N1" },
      body: Array(10).fill("tough"),
    });
    const rFar = spawnCreepRecord(world, {
      name: "rFar", ownerId: "red", pos: { x: 25, y: 30, roomName: "W1N1" },
      body: Array(10).fill("tough"),
    });

    const bCtx = getCtx(blueRealm, "blue");
    const rCtx = getCtx(redRealm, "red");
    assert.equal(bCtx.Game.creeps.b1.attack(bCtx.Game.getObjectById(r1.id)), C.OK);
    assert.equal(rCtx.Game.creeps.r1.attack(rCtx.Game.getObjectById(b1.id)), C.OK);
    assert.equal(rCtx.Game.creeps.r2.attack(rCtx.Game.getObjectById(b2.id)), C.OK);
    assert.equal(bCtx.Game.getObjectById("tw1").attack(bCtx.Game.getObjectById(rClose.id)), C.OK);
    resolveTick(world);

    assert.equal(b1.hits, 140); // 200 - 30 (r1 attack) - 30 (r1 automatic hit-back)
    assert.equal(r1.hits, 282); // 300 - (30 * 0.3 = 9 from b1 attack) - (30 * 0.3 = 9 from b1 automatic hit-back)
    assert.equal(b2.hits, 100); // shielded by rampart
    assert.equal(world.structures["ramp1"].hits, 970);
    assert.equal(rClose.hits, 400); // 1000 - 600 at range 5

    // Now fire at range 20 -> 150 dmg
    const bCtx2 = getCtx(blueRealm, "blue");
    bCtx2.Game.getObjectById("tw1").attack(bCtx2.Game.getObjectById(rFar.id));
    resolveTick(world);
    assert.equal(rFar.hits, 850); // 1000 - 150 at range 20
  });

  it("supports harvesting, building, upgrading RCL 1 -> 2, and enumerable Store keys", () => {
    const { world, blueRealm, getCtx } = setupBase();
    world.structures["ctrl1"] = {
      id: "ctrl1", structureType: "controller", ownerId: "blue",
      pos: { x: 25, y: 25, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
      level: 1, progress: 199, progressTotal: 200, ticksToDowngrade: 20000, safeModeAvailable: 0,
    };
    world.sources["src1"] = {
      id: "src1", pos: { x: 20, y: 20, roomName: "W1N1" }, energy: 3000, energyCapacity: 3000, ticksToRegeneration: 300, effects: [],
    };
    const worker = spawnCreepRecord(world, { name: "w1", ownerId: "blue", pos: { x: 24, y: 25, roomName: "W1N1" }, body: ["work", "carry", "move"] });
    worker.store.energy = 50;

    // Verify Store iteration does not leak methods
    const ctx = getCtx(blueRealm, "blue");
    const keys = Object.keys(ctx.Game.creeps.w1.store);
    assert.deepEqual(keys, ["energy"]);
    assert.equal(ctx.Game.creeps.w1.store.getUsedCapacity("energy"), 50);

    // Upgrade pushes RCL 1 -> 2
    assert.equal(ctx.Game.creeps.w1.upgradeController(ctx.Game.rooms["W1N1"].controller), C.OK);
    resolveTick(world);
    assert.equal(world.structures["ctrl1"].level, 2);
    assert.equal(world.structures["ctrl1"].safeModeAvailable, 1);

    // Harvest source
    worker.pos.x = 21;
    worker.pos.y = 20;
    worker.store.energy = 0;
    const ctx2 = getCtx(blueRealm, "blue");
    assert.equal(ctx2.Game.creeps.w1.harvest(ctx2.Game.getObjectById("src1")), C.OK);
    resolveTick(world);
    assert.equal(worker.store.energy, 2);
    assert.equal(world.sources["src1"].energy, 2998);
  });

  it("supports labs, factory, link 3% loss, terminal/market, nuker, PowerCreep, Source Keepers, and PowerBank hit-back", () => {
    const { world, blueRealm, getCtx } = setupBase();
    world.structures["ctrl1"] = {
      id: "ctrl1", structureType: "controller", ownerId: "blue", isPowerEnabled: true,
      pos: { x: 5, y: 5, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true, level: 8,
    };
    world.structures["sp1"] = {
      id: "sp1", structureType: "spawn", ownerId: "blue", name: "Spawn1",
      pos: { x: 10, y: 10, roomName: "W1N1" }, hits: 5000, hitsMax: 5000, store: { energy: 300 }, storeCapacity: 300, effects: [], notifyWhenAttacked: true,
    };
    world.structures["lab1"] = {
      id: "lab1", structureType: "lab", ownerId: "blue", pos: { x: 12, y: 10, roomName: "W1N1" },
      hits: 500, hitsMax: 500, store: { energy: 2000, H: 100 }, storeCapacity: 5000, mineralType: "H", cooldown: 0, effects: [], notifyWhenAttacked: true,
    };
    world.structures["lab2"] = {
      id: "lab2", structureType: "lab", ownerId: "blue", pos: { x: 12, y: 11, roomName: "W1N1" },
      hits: 500, hitsMax: 500, store: { energy: 2000, O: 100 }, storeCapacity: 5000, mineralType: "O", cooldown: 0, effects: [], notifyWhenAttacked: true,
    };
    world.structures["labOut"] = {
      id: "labOut", structureType: "lab", ownerId: "blue", pos: { x: 13, y: 10, roomName: "W1N1" },
      hits: 500, hitsMax: 500, store: { energy: 2000 }, storeCapacity: 5000, cooldown: 0, effects: [], notifyWhenAttacked: true,
    };
    world.structures["fac1"] = {
      id: "fac1", structureType: "factory", ownerId: "blue", pos: { x: 15, y: 10, roomName: "W1N1" },
      hits: 1000, hitsMax: 1000, store: { energy: 1000 }, storeCapacity: 50000, level: 0, cooldown: 0, effects: [], notifyWhenAttacked: true,
    };
    world.structures["lnk1"] = {
      id: "lnk1", structureType: "link", ownerId: "blue", pos: { x: 10, y: 20, roomName: "W1N1" },
      hits: 1000, hitsMax: 1000, store: { energy: 800 }, storeCapacity: 800, cooldown: 0, effects: [], notifyWhenAttacked: true,
    };
    world.structures["lnk2"] = {
      id: "lnk2", structureType: "link", ownerId: "blue", pos: { x: 20, y: 20, roomName: "W1N1" },
      hits: 1000, hitsMax: 1000, store: { energy: 0 }, storeCapacity: 800, cooldown: 0, effects: [], notifyWhenAttacked: true,
    };
    world.structures["term1"] = {
      id: "term1", structureType: "terminal", ownerId: "blue", pos: { x: 10, y: 25, roomName: "W1N1" },
      hits: 3000, hitsMax: 3000, store: { energy: 10000 }, storeCapacity: 300000, cooldown: 0, effects: [], notifyWhenAttacked: true,
    };
    world.structures["nuker1"] = {
      id: "nuker1", structureType: "nuker", ownerId: "blue", pos: { x: 10, y: 30, roomName: "W1N1" },
      hits: 1000, hitsMax: 1000, store: { energy: 300000, G: 5000 }, storeCapacity: 305000, cooldown: 0, effects: [], notifyWhenAttacked: true,
    };
    world.structures["pb1"] = {
      id: "pb1", structureType: "powerBank", pos: { x: 30, y: 30, roomName: "W1N1" },
      hits: 100, hitsMax: 2000000, store: {}, storeCapacity: 0, power: 2500, ticksToDecay: 5000, effects: [], notifyWhenAttacked: true,
    };
    const pbAttacker = spawnCreepRecord(world, {
      name: "pbAtk", ownerId: "blue", pos: { x: 31, y: 30, roomName: "W1N1" },
      body: ["attack", "attack", "attack", "attack", "move"],
    });
    // PowerCreep
    world.powerCreeps["pc1"] = {
      id: "pc1", name: "Op1", ownerId: "blue", className: "operator", level: 2,
      pos: { x: 10, y: 11, roomName: "W1N1" }, hits: 2000, hitsMax: 2000, store: { ops: 200 }, storeCapacity: 300,
      ticksToLive: 5000, spawnCooldownTime: 0,
      powers: { [C.PWR_GENERATE_OPS]: { level: 1, cooldown: 0 }, [C.PWR_OPERATE_SPAWN]: { level: 1, cooldown: 0 } },
      notifyWhenAttacked: true, effects: [],
    };
    // Keeper lair with 1 tick left to spawn
    world.structures["lair1"] = {
      id: "lair1", structureType: "keeperLair", ownerId: "Source Keeper",
      pos: { x: 40, y: 40, roomName: "W1N1" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0,
      ticksToSpawn: 1, effects: [], notifyWhenAttacked: true,
    };

    const ctx = getCtx(blueRealm, "blue");
    assert.equal(ctx.Game.getObjectById("labOut").runReaction(ctx.Game.getObjectById("lab1"), ctx.Game.getObjectById("lab2")), C.OK);
    assert.equal(ctx.Game.getObjectById("fac1").produce("battery"), C.OK);
    assert.equal(ctx.Game.getObjectById("lnk1").transferEnergy(ctx.Game.getObjectById("lnk2"), 100), C.OK);
    assert.equal(ctx.Game.getObjectById("nuker1").launchNuke(new blueRealm.globals.RoomPosition(40, 40, "W1N1")), C.OK);
    assert.equal(ctx.Game.powerCreeps.Op1.usePower(C.PWR_OPERATE_SPAWN, ctx.Game.spawns.Spawn1), C.OK);
    assert.equal(ctx.Game.creeps.pbAtk.attack(ctx.Game.getObjectById("pb1")), C.OK);

    // Market deal buying 100 H from seeded NPC sell order
    const hSell = ctx.Game.market.getAllOrders({ type: "sell", resourceType: "H" })[0];
    assert.ok(hSell);
    ctx.Game.market.deal(hSell.id, 100, "W1N1");

    resolveTick(world);

    assert.equal(world.structures["labOut"].store.OH, 5);
    assert.equal(world.structures["fac1"].store.battery, 50);
    assert.equal(world.structures["lnk2"].store.energy, 97); // 3% loss
    assert.equal(world.structures["term1"].store.H, 100);
    assert.equal(world.structures["sp1"].effects[0]?.effect, C.PWR_OPERATE_SPAWN);
    assert.equal(world.structures["pb1"], undefined); // destroyed
    const pbRuin = Object.values(world.ruins).find((r) => r.structureType === "powerBank");
    assert.equal(pbRuin?.store.power, 2500);
    assert.equal(pbAttacker.hits, 500 - 60); // 4*30 = 120 dmg, 50% hit-back = 60

    // Source Keeper spawned from lair
    const sk = Object.values(world.creeps).find((c) => c.ownerId === "Source Keeper");
    assert.ok(sk);
    assert.equal(sk.body.length, 50);

    // Nuke lands on tick +1 (nukeLandTime=2), kills SK, stays with timeToLand=0 for 1 tick (nukes/tick.js:80)
    resolveTick(world);
    assert.equal(Object.values(world.nukes).length, 1);
    assert.equal(Object.values(world.nukes)[0].timeToLand, 0);
    assert.equal(Object.values(world.creeps).filter((c) => c.ownerId === "Source Keeper").length, 0);
    // Removed on the tick after impact
    resolveTick(world);
    assert.equal(Object.values(world.nukes).length, 0);
  });

  it("applies automatic melee hit-back and suppresses hit-back when target is under a rampart", () => {
    const { world, blueRealm, getCtx } = setupBase();
    const attacker = spawnCreepRecord(world, {
      name: "atk1",
      ownerId: "blue",
      pos: { x: 10, y: 10, roomName: "W1N1" },
      body: ["attack", "move"],
    });
    const passiveDefender = spawnCreepRecord(world, {
      name: "def1",
      ownerId: "red",
      pos: { x: 11, y: 10, roomName: "W1N1" },
      body: ["attack", "attack", "move"],
    });

    // Attack passiveDefender (who issues NO attack intent) -> attacker takes 2 * 30 = 60 hit-back
    const ctx1 = getCtx(blueRealm, "blue");
    assert.equal(ctx1.Game.creeps.atk1.attack(ctx1.Game.getObjectById(passiveDefender.id)), C.OK);
    resolveTick(world);
    assert.equal(passiveDefender.hits, 270);
    assert.equal(attacker.hits, 140);
    const hbEvent = world.rooms["W1N1"].eventLog.find(
      (e) => e.event === C.EVENT_ATTACK && e.objectId === passiveDefender.id && e.data.attackType === C.EVENT_ATTACK_TYPE_HIT_BACK,
    );
    assert.ok(hbEvent, "Expected EVENT_ATTACK_TYPE_HIT_BACK event");
    assert.equal(hbEvent.data.damage, 60);

    // Place rampart over passiveDefender -> attacker hits rampart and takes NO hit-back
    world.structures["rShield"] = {
      id: "rShield", structureType: "rampart", ownerId: "red",
      pos: { x: 11, y: 10, roomName: "W1N1" }, hits: 1000, hitsMax: 100000, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
    };
    const ctx2 = getCtx(blueRealm, "blue");
    assert.equal(ctx2.Game.creeps.atk1.attack(ctx2.Game.getObjectById(passiveDefender.id)), C.OK);
    resolveTick(world);
    assert.equal(world.structures["rShield"].hits, 970);
    assert.equal(attacker.hits, 140); // unchanged — no hit-back through rampart
  });

  it("bounces creeps stuck on room border tiles back and forth like real Screeps", () => {
    const { world, blueRealm, getCtx } = setupBase();
    const walker = spawnCreepRecord(world, {
      name: "border1",
      ownerId: "blue",
      pos: { x: 48, y: 25, roomName: "W1N1" },
      body: ["move"],
    });

    // Tick 1: move RIGHT onto (49,25) in W1N1 -> transitions immediately to (0,25) in W0N1 (creeps/tick.js:31-58)
    const ctx1 = getCtx(blueRealm, "blue");
    assert.equal(ctx1.Game.creeps.border1.move(C.RIGHT), C.OK);
    resolveTick(world);
    assert.deepEqual(walker.pos, { x: 0, y: 25, roomName: "W0N1" });

    // Tick 2: do NOTHING on border tile (0,25) -> automatically bounces back to (49,25) in W1N1 (M2)
    getCtx(blueRealm, "blue");
    resolveTick(world);
    assert.deepEqual(walker.pos, { x: 49, y: 25, roomName: "W1N1" });

    // Tick 3: step LEFT off border -> moves to (48,25) and stays in W1N1
    const ctx3 = getCtx(blueRealm, "blue");
    assert.equal(ctx3.Game.creeps.border1.move(C.LEFT), C.OK);
    resolveTick(world);
    assert.deepEqual(walker.pos, { x: 48, y: 25, roomName: "W1N1" });

    // Tick 4: stay idle off border -> remains at (48,25) in W1N1
    getCtx(blueRealm, "blue");
    resolveTick(world);
    assert.deepEqual(walker.pos, { x: 48, y: 25, roomName: "W1N1" });
  });

  it("charges 0.2 Game CPU per billable intent and 0 for say()", () => {
    const { world, blueRealm } = setupBase();
    for (let i = 0; i < 5; i++) {
      spawnCreepRecord(world, {
        name: `cpu_${i}`,
        ownerId: "blue",
        pos: { x: 10 + i * 2, y: 10, roomName: "W1N1" },
        body: ["move"],
      });
    }
    const ctx = blueRealm.buildTickContext({
      memory: {},
      visibleRooms: computeFactionVision(world, "blue"),
      tickStartMs: 100,
      getNowMs: () => 100, // 0ms JS time to isolate intent CPU
    });
    for (let i = 0; i < 5; i++) {
      assert.equal(ctx.Game.creeps[`cpu_${i}`].move(C.RIGHT), C.OK);
    }
    // say() must be free
    assert.equal(ctx.Game.creeps.cpu_0.say("hi"), C.OK);

    const used = ctx.Game.cpu.getUsed();
    assert.ok(Math.abs(used - 1.0) < 1e-9, `Expected Game.cpu.getUsed() === 1.0, got ${used}`);
    const stats = ctx.getTickIntentStats();
    assert.equal(stats.intentCount, 5);
    assert.ok(Math.abs(stats.intentCpu - 1.0) < 1e-9);
  });
});
