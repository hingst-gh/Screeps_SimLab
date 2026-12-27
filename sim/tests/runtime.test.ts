// sim/tests/runtime.test.ts — Verifies fast mode and isolated multi-bot vm mode
// using inline temp bot bundles + sim/bots/raider-bot/main.js (no external bot path).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  createFactionState,
  createWorldState,
  ensureRoom,
  spawnCreepRecord,
} from "../engine/worldState.ts";
import { resolveTick } from "../engine/tickResolver.ts";
import {
  FastRealmDriver,
  VmSandboxDriver,
  resolveExecutionMode,
} from "../runtime/botDrivers.ts";

const RAIDER_BOT = resolve("sim/bots/raider-bot/main.js");

function withTempBot(code: string, fn: (botPath: string) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "simlab-rt-"));
  const p = join(dir, "main.js");
  writeFileSync(p, code, "utf8");
  const res = fn(p);
  if (res && typeof (res as any).finally === "function") {
    return (res as Promise<void>).finally(() => rmSync(dir, { recursive: true, force: true }));
  }
  rmSync(dir, { recursive: true, force: true });
}

function seedEconomyRoom(world: ReturnType<typeof createWorldState>, roomName: string, factionId: string) {
  ensureRoom(world, roomName);
  world.structures[`ctrl_${roomName}`] = {
    id: `ctrl_${roomName}`, structureType: "controller", ownerId: factionId,
    pos: { x: 25, y: 25, roomName }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
    level: 1, progress: 0, progressTotal: 200, ticksToDowngrade: 20000, safeModeAvailable: 1,
  };
  world.structures[`sp_${roomName}`] = {
    id: `sp_${roomName}`, structureType: "spawn", ownerId: factionId, name: `Spawn_${factionId}`,
    pos: { x: 15, y: 20, roomName }, hits: 5000, hitsMax: 5000, store: { energy: 300 }, storeCapacity: 300, effects: [], notifyWhenAttacked: true,
  };
  world.sources[`src1_${roomName}`] = {
    id: `src1_${roomName}`, pos: { x: 10, y: 15, roomName }, energy: 3000, energyCapacity: 3000, ticksToRegeneration: 300, effects: [],
  };
}

describe("dual-mode bot runtime", () => {
  it("resolves execution modes cleanly", () => {
    assert.equal(resolveExecutionMode("auto", 1), "fast");
    assert.equal(resolveExecutionMode("auto", 2), "vm");
    assert.equal(resolveExecutionMode("vm", 1), "vm");
    assert.throws(() => resolveExecutionMode("fast", 2), /at most 1 CommonJS bot/);
  });

  it("runs a real lodash 3.10.1 bot in fast mode with deterministic Math.random", () => {
    withTempBot(
      `var _ = require("lodash");
       Creep.prototype._customTag = "FAST_TAG";
       exports.loop = function() {
         var sp = Game.spawns[Object.keys(Game.spawns)[0]];
         if (sp && Object.keys(Game.creeps).length === 0) {
           sp.spawnCreep(["work", "carry", "move"], "w1");
         }
         Memory.sum = _.sum([1, 2, 3, 4]);
         Memory.rands = Memory.rands || [];
         Memory.rands.push(Math.random());
       };`,
      (botPath) => {
        const runOnce = () => {
          const world = createWorldState(42, { enableInvaders: false });
          world.factions["blue"] = createFactionState("blue", "BlueBot");
          seedEconomyRoom(world, "W1N1", "blue");
          const drv = new FastRealmDriver({ factionId: "blue", botPath, world, quiet: true });
          try {
            for (let t = 0; t < 15; t++) {
              const r = drv.runTick(world);
              assert.equal(r.error, undefined, r.error);
              resolveTick(world);
            }
            drv.flushMemory(world);
            return JSON.parse(world.factions["blue"].rawMemory);
          } finally {
            drv.dispose?.();
          }
        };
        const m1 = runOnce();
        const m2 = runOnce();
        assert.equal(m1.sum, 10);
        assert.deepEqual(m1.rands, m2.rands);
      },
    );
  });

  it("isolates Creep.prototype patches between two bots in vm mode", () => {
    withTempBot(
      `Creep.prototype._blueTag = "BLUE_ONLY";
       exports.loop = function() {
         Memory.ticks = (Memory.ticks || 0) + 1;
       };`,
      (blueBotPath) => {
        const world = createWorldState(99, { enableInvaders: false });
        world.factions["blue"] = createFactionState("blue", "BlueBot");
        world.factions["red"] = createFactionState("red", "RaiderBot");
        seedEconomyRoom(world, "W1N1", "blue");
        spawnCreepRecord(world, { name: "raider_0", ownerId: "red", pos: { x: 35, y: 20, roomName: "W1N1" }, body: ["attack", "move"] });

        const blue = new VmSandboxDriver({ factionId: "blue", botPath: blueBotPath, world, quiet: true });
        const red = new VmSandboxDriver({ factionId: "red", botPath: RAIDER_BOT, world, quiet: true });

        for (let t = 0; t < 20; t++) {
          assert.equal(blue.runTick(world).error, undefined);
          assert.equal(red.runTick(world).error, undefined);
          if (t === 0) {
            assert.equal(blue.inspectGlobal?.("Creep.prototype._blueTag"), "BLUE_ONLY");
            assert.equal(blue.inspectGlobal?.("Creep.prototype._raiderTag"), undefined);
            assert.equal(red.inspectGlobal?.("Creep.prototype._raiderTag"), "RAIDER_BOT_V1");
            assert.equal(red.inspectGlobal?.("Creep.prototype._blueTag"), undefined);
          }
          resolveTick(world);
        }
        blue.flushMemory(world);
        red.flushMemory(world);
        assert.equal(JSON.parse(world.factions["blue"].rawMemory).ticks, 20);
        assert.equal(JSON.parse(world.factions["red"].rawMemory).stats.ticks, 20);
      },
    );
  });
});
