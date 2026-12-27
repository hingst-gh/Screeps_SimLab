// sim/tests/e2e.test.ts — End-to-end tests covering WorkerPool, SQLite, suites,
// --shadow differential checking, PNG/SVG snapshots, and live camera server.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { SimDatabase } from "../db/database.ts";
import { buildSuite } from "../scenarios/suites.ts";
import { runBatchWithPool } from "../runner/pool.ts";
import { startLiveCameraServer } from "../ui/liveServer.ts";
import { runMatch } from "../runner/matchRunner.ts";

const RAIDER_BOT = resolve("sim/bots/raider-bot/main.js");

function withTempBot<T>(code: string, fn: (botPath: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "simlab-e2e-"));
  const p = join(dir, "main.js");
  writeFileSync(p, code, "utf8");
  return fn(p).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("end-to-end Sim Lab", () => {
  it("runs defense-matrix & keeper-optimizer through WorkerPool into SQLite with PNG/SVG snapshots", async () => {
    const db = new SimDatabase(":memory:");
    const snapDir = resolve("sim/snapshots/test_e2e");
    try {
      const defExp = db.createExperiment({ name: "def-test", suite: "defense-matrix", executionMode: "auto", workers: 2, config: {} });
      const defScenarios = buildSuite("defense-matrix", { useScriptedBaseline: true, limit: 2, maxTicks: 40, seed: 10 });
      const defOut = await runBatchWithPool({
        experimentId: defExp,
        scenarios: defScenarios,
        workers: 2,
        db,
        snapshotEvery: 20,
        snapshotsDir: snapDir,
        quiet: true,
      });
      assert.equal(defOut.results.length, 2);
      assert.ok(defOut.results[0].snapshots.length >= 1);
      const pngPath = defOut.results[0].snapshots[0].pngPath;
      const svgPath = defOut.results[0].snapshots[0].svgPath;
      assert.ok(existsSync(pngPath));
      assert.ok(existsSync(svgPath));
      const pngBytes = readFileSync(pngPath);
      assert.deepEqual([pngBytes[0], pngBytes[1], pngBytes[2], pngBytes[3]], [137, 80, 78, 71]);
      assert.ok(readFileSync(svgPath, "utf8").includes("<svg"));

      const skExp = db.createExperiment({ name: "sk-test", suite: "keeper-optimizer", executionMode: "fast", workers: 2, config: {} });
      const skScenarios = buildSuite("keeper-optimizer", { useScriptedBaseline: true, limit: 2, maxTicks: 40, mode: "fast" });
      const skOut = await runBatchWithPool({ experimentId: skExp, scenarios: skScenarios, workers: 2, db, quiet: true });
      assert.equal(skOut.results.length, 2);

      const cmp = db.compareExperiments(defExp, skExp);
      assert.equal(cmp.a.metrics.runs, 2);
      assert.equal(cmp.b.metrics.runs, 2);
      assert.ok("avg_model_cpu" in cmp.delta);
      assert.ok("avg_border_bounces" in cmp.delta);

      assert.equal(db.runRawReadOnlyQuery("SELECT COUNT(*) AS cnt FROM runs")[0].cnt, 4);
      assert.throws(() => db.runRawReadOnlyQuery("DELETE FROM runs"), /read-only/);
    } finally {
      db.close();
    }
  });

  it("runs economy (3x3 multi-room fast) with --shadow 20 and arena (vm)", async () => {
    await withTempBot(
      `exports.loop = function() {
         var sp = Game.spawns[Object.keys(Game.spawns)[0]];
         if (sp && Object.keys(Game.creeps).length === 0) sp.spawnCreep(["work", "carry", "move"], "w1");
         for (var n in Game.creeps) {
           var c = Game.creeps[n];
           var src = c.room.find(FIND_SOURCES)[0];
           if (src && c.harvest(src) === ERR_NOT_IN_RANGE) c.moveTo(src);
         }
       };`,
      async (botPath) => {
        const econSpec = buildSuite("economy", { botPath, limit: 1, maxTicks: 60, mode: "fast", shadowEvery: 20 })[0];
        assert.equal(econSpec.rooms.length, 9, "economy must include 3x3 sector");
        const econ = await runMatch(econSpec);
        assert.equal(econ.executionMode, "fast");
        assert.equal(econ.botErrors.length, 0);
        assert.equal(econ.ruleDiffsCount, 0, JSON.stringify(econ.ruleDiffs));

        const arena = await runMatch(buildSuite("arena", { botPath, opponentPaths: [RAIDER_BOT], limit: 1, maxTicks: 30, mode: "vm" })[0]);
        assert.equal(arena.executionMode, "vm");
        assert.equal(arena.botErrors.length, 0);
      },
    );
  });

  it("serves Live Cameras HTML and /api/state on ephemeral port", async () => {
    const live = await startLiveCameraServer({ port: 0, workerCount: 2, totalRuns: 4 });
    try {
      const def = buildSuite("defense-matrix", { useScriptedBaseline: true, limit: 1, maxTicks: 5 })[0];
      await runMatch(def, { workerId: 1, onCameraFrame: (f) => live.pushFrame(f), liveFrameInterval: 1 });
      live.updateProgress(1, 4, 24);
      const html = await (await fetch(`${live.url}/`)).text();
      assert.ok(html.includes("Live cameras"));
      const state = await (await fetch(`${live.url}/api/state`)).json();
      assert.equal(state.progress.done, 1);
      assert.equal(state.frames["1"]?.roomName, def.roomName);
    } finally {
      await live.close();
    }
  });

  it("matches fast and reference engines across 500 ticks (spawn, harvest, transfer, upgrade, build, cross border)", async () => {
    const botCode = `
      exports.loop = function() {
        var sp = Game.spawns[Object.keys(Game.spawns)[0]];
        if (!sp) return;
        var home = sp.room;
        if (!Memory.sitePlaced) {
          home.createConstructionSite(sp.pos.x + 2, sp.pos.y, "road");
          Memory.sitePlaced = true;
        }
        var creeps = Object.keys(Game.creeps);
        if (!sp.spawning && creeps.length < 3) {
          if (creeps.length === 0) sp.spawnCreep(["work", "carry", "move"], "worker1");
          else if (creeps.length === 1) sp.spawnCreep(["work", "carry", "move"], "builder1");
          else sp.spawnCreep(["move"], "scout1");
        }
        var w = Game.creeps.worker1;
        if (w && !w.spawning) {
          if (w.store.getUsedCapacity("energy") === 0) Memory.wMode = "harvest";
          if (w.store.getFreeCapacity("energy") === 0) Memory.wMode = "deliver";
          if (Memory.wMode === "harvest") {
            var src = w.room.find(FIND_SOURCES)[0];
            if (src && w.harvest(src) === ERR_NOT_IN_RANGE) w.moveTo(src);
          } else {
            if (sp.store.getFreeCapacity("energy") > 0) {
              if (w.transfer(sp, "energy") === ERR_NOT_IN_RANGE) w.moveTo(sp);
            } else if (w.upgradeController(home.controller) === ERR_NOT_IN_RANGE) {
              w.moveTo(home.controller);
            }
          }
        }
        var b = Game.creeps.builder1;
        if (b && !b.spawning) {
          if (b.store.getUsedCapacity("energy") === 0) Memory.bMode = "harvest";
          if (b.store.getFreeCapacity("energy") === 0) Memory.bMode = "work";
          if (Memory.bMode === "harvest") {
            var src2 = b.room.find(FIND_SOURCES)[0];
            if (src2 && b.harvest(src2) === ERR_NOT_IN_RANGE) b.moveTo(src2);
          } else {
            var site = home.find(FIND_MY_CONSTRUCTION_SITES)[0];
            if (site) {
              if (b.build(site) === ERR_NOT_IN_RANGE) b.moveTo(site);
            } else if (b.upgradeController(home.controller) === ERR_NOT_IN_RANGE) {
              b.moveTo(home.controller);
            }
          }
        }
        var sc = Game.creeps.scout1;
        if (sc && !sc.spawning && !Memory.crossed) {
          if (sc.room.name !== "W6N5") {
            sc.moveTo(new RoomPosition(25, 25, "W6N5"));
          } else {
            sc.moveTo(new RoomPosition(25, 25, "W6N5"));
            if (sc.pos.x <= 40) Memory.crossed = true;
          }
        }
      };
    `;
    await withTempBot(botCode, async (botPath) => {
      const baseSpec = buildSuite("economy", { botPath, limit: 1, maxTicks: 500, seed: 700, mode: "fast" })[0];
      const fastRes = await runMatch({ ...baseSpec, engineMode: "fast" });
      const refRes = await runMatch({ ...baseSpec, engineMode: "reference" });

      assert.equal(fastRes.botErrors.length, 0, JSON.stringify(fastRes.botErrors));
      assert.equal(refRes.botErrors.length, 0, JSON.stringify(refRes.botErrors));
      assert.equal(refRes.rclReached, fastRes.rclReached, `RCL mismatch: ref=${refRes.rclReached} vs fast=${fastRes.rclReached}`);
      assert.ok(fastRes.blueEnergyHarvested > 200, `Expected meaningful harvest, got ${fastRes.blueEnergyHarvested}`);
      const energyRatio = Math.abs(refRes.blueEnergyHarvested - fastRes.blueEnergyHarvested) / fastRes.blueEnergyHarvested;
      assert.ok(
        energyRatio <= 0.05,
        `Harvested energy drift ${(energyRatio * 100).toFixed(2)}% > 5%: ref=${refRes.blueEnergyHarvested}, fast=${fastRes.blueEnergyHarvested}`,
      );
      assert.equal(refRes.rclProgress, fastRes.rclProgress, `RCL progress mismatch: ref=${refRes.rclProgress} vs fast=${fastRes.rclProgress}`);
    });
  });

  it("reports identical borderBounces and ordersCount in reference vs fast engine", async () => {
    const botCode = `
      exports.loop = function() {
        var sp = Game.spawns[Object.keys(Game.spawns)[0]];
        if (sp && !sp.spawning && Object.keys(Game.creeps).length === 0) {
          sp.spawnCreep(["move"], "bouncer");
        }
        var c = Game.creeps.bouncer;
        if (c && !c.spawning && c.room.name === "W5N5") {
          c.moveTo(new RoomPosition(25, 25, "W4N5"));
        }
      };
    `;
    await withTempBot(botCode, async (botPath) => {
      const baseSpec = buildSuite("economy", { botPath, limit: 1, maxTicks: 100, seed: 700, mode: "fast" })[0];
      const fastRes = await runMatch({ ...baseSpec, engineMode: "fast" });
      const refRes = await runMatch({ ...baseSpec, engineMode: "reference" });
      assert.ok(fastRes.borderBounces > 0, `Expected non-zero borderBounces, got ${fastRes.borderBounces}`);
      assert.equal(refRes.borderBounces, fastRes.borderBounces);
      assert.equal(refRes.ordersCount, fastRes.ordersCount);
    });
  });

  it("runs container miner + hauler + road upkeep economy bot with --shadow 25 and 0 diffs", async () => {
    const botCode = `
      exports.loop = function() {
        var sp = Game.spawns[Object.keys(Game.spawns)[0]];
        if (!sp) return;
        var room = sp.room;
        var src = room.find(FIND_SOURCES)[0];
        if (!Memory.setup && src) {
          room.createConstructionSite(src.pos.x, src.pos.y - 1, "container");
          room.createConstructionSite(sp.pos.x + 1, sp.pos.y, "road");
          Memory.setup = true;
        }
        if (!sp.spawning) {
          var names = Object.keys(Game.creeps);
          if (!Game.creeps.miner) sp.spawnCreep(["work", "work", "work", "work", "work", "move"], "miner");
          else if (!Game.creeps.hauler) sp.spawnCreep(["carry", "carry", "move", "move"], "hauler");
          else if (!Game.creeps.upgrader && names.length < 3) sp.spawnCreep(["work", "carry", "move"], "upgrader");
        }
        var ct = room.find(FIND_STRUCTURES, { filter: function(s) { return s.structureType === "container"; } })[0];
        var cs = room.find(FIND_MY_CONSTRUCTION_SITES)[0];
        var m = Game.creeps.miner;
        if (m && !m.spawning && src) {
          var tx = src.pos.x, ty = src.pos.y - 1;
          if (m.pos.x !== tx || m.pos.y !== ty) m.moveTo(tx, ty);
          else m.harvest(src);
        }
        var h = Game.creeps.hauler;
        if (h && !h.spawning) {
          if (h.store.getUsedCapacity("energy") === 0) {
            var drop = room.find(FIND_DROPPED_RESOURCES)[0];
            if (drop) { if (h.pickup(drop) === ERR_NOT_IN_RANGE) h.moveTo(drop); }
            else if (ct && ct.store.getUsedCapacity("energy") > 0) { if (h.withdraw(ct, "energy") === ERR_NOT_IN_RANGE) h.moveTo(ct); }
          } else {
            if (sp.store.getFreeCapacity("energy") > 0) { if (h.transfer(sp, "energy") === ERR_NOT_IN_RANGE) h.moveTo(sp); }
            else if (Game.creeps.upgrader && Game.creeps.upgrader.store.getFreeCapacity("energy") > 0) {
              if (h.transfer(Game.creeps.upgrader, "energy") === ERR_NOT_IN_RANGE) h.moveTo(Game.creeps.upgrader);
            }
          }
        }
        var u = Game.creeps.upgrader;
        if (u && !u.spawning) {
          if (u.store.getUsedCapacity("energy") === 0) {
            if (ct && ct.store.getUsedCapacity("energy") > 0) { if (u.withdraw(ct, "energy") === ERR_NOT_IN_RANGE) u.moveTo(ct); }
            else if (src && u.harvest(src) === ERR_NOT_IN_RANGE) u.moveTo(src);
          } else if (cs) {
            if (u.build(cs) === ERR_NOT_IN_RANGE) u.moveTo(cs);
          } else {
            var dmgRoad = room.find(FIND_STRUCTURES, { filter: function(s) { return s.structureType === "road" && s.hits < s.hitsMax; } })[0];
            if (dmgRoad) { if (u.repair(dmgRoad) === ERR_NOT_IN_RANGE) u.moveTo(dmgRoad); }
            else if (u.upgradeController(room.controller) === ERR_NOT_IN_RANGE) u.moveTo(room.controller);
          }
        }
      };
    `;
    await withTempBot(botCode, async (botPath) => {
      const spec = buildSuite("economy", { botPath, limit: 1, maxTicks: 600, seed: 700, mode: "fast", shadowEvery: 25 })[0];
      const res = await runMatch(spec);
      assert.equal(res.botErrors.length, 0, JSON.stringify(res.botErrors));
      assert.equal(res.ruleDiffsCount, 0, JSON.stringify(res.ruleDiffs.slice(0, 5)));
    });
  });

  it("deduplicates repeated shadow rule diffs while counting totals and exits non-zero on --fail-on-diff", async () => {
    const { setTestMutation } = await import("../engine/tickResolver.ts");
    const { spawnSync } = await import("node:child_process");
    await withTempBot(
      `exports.loop = function() {
         var sp = Game.spawns[Object.keys(Game.spawns)[0]];
         if (sp && !sp.spawning && !Memory.spawned) {
           if (sp.spawnCreep(["work", "carry", "move"], "m1") === OK) Memory.spawned = true;
         }
         var c = Game.creeps.m1;
         if (c && !c.spawning) c.suicide();
       };`,
      async (botPath) => {
        const spec = buildSuite("economy", { botPath, limit: 1, maxTicks: 60, seed: 700, mode: "fast", shadowEvery: 10 })[0];
        setTestMutation("tombstone_decay_plus1");
        let res;
        try {
          res = await runMatch(spec);
        } finally {
          setTestMutation("none");
        }
        assert.ok(res.ruleDiffsCount > 0, "Expected mutation to trigger shadow diffs");
        const parsedStats = JSON.parse(res.finalStatsJson);
        assert.equal(parsedStats.ruleDiffsTotalCount, res.ruleDiffsCount);
        assert.equal(parsedStats.ruleDiffsStoredCount, res.ruleDiffs.length);
        // Verify dedup: no two consecutive identical diffs for the same (roomName, objectId, field)
        const lastVal = new Map<string, string>();
        for (const d of res.ruleDiffs) {
          const k = `${d.roomName}|${d.objectId}|${d.field}`;
          const v = `${JSON.stringify(d.fastValue)}=>${JSON.stringify(d.refValue)}`;
          assert.notEqual(lastVal.get(k), v, `Duplicate consecutive shadow diff for ${k}: ${v}`);
          lastVal.set(k, v);
        }

        // Verify CLI --fail-on-diff exits with non-zero status when diffs occur
        const dir = mkdtempSync(join(tmpdir(), "simlab-cli-diff-"));
        try {
          const scenPath = join(dir, "scen.json");
          const dbPath = join(dir, "test.sqlite");
          writeFileSync(scenPath, JSON.stringify(spec), "utf8");
          const script = `
            import cp from "node:child_process";
            import { syncBuiltinESMExports } from "node:module";
            import { EventEmitter } from "node:events";
            import { setTestMutation } from ${JSON.stringify(resolve("sim/engine/tickResolver.ts"))};
            import { runMatch } from ${JSON.stringify(resolve("sim/runner/matchRunner.ts"))};
            setTestMutation("tombstone_decay_plus1");
            class InProcChild extends EventEmitter {
              constructor() { super(); this.connected = true; }
              send(msg) {
                if (msg.type === "run") {
                  runMatch(msg.spec, { workerId: 1, runIndex: msg.runIndex, totalRuns: msg.totalRuns, snapshotEvery: msg.snapshotEvery, snapshotsDir: msg.snapshotsDir })
                    .then((result) => this.emit("message", { type: "done", workerId: 1, jobId: msg.jobId, result }))
                    .catch((err) => this.emit("message", { type: "error", workerId: 1, jobId: msg.jobId, error: String(err) }));
                }
                return true;
              }
              kill() { this.connected = false; return true; }
            }
            cp.fork = () => new InProcChild();
            syncBuiltinESMExports();
            process.argv = [process.argv[0], ${JSON.stringify(resolve("sim/cli.ts"))}, "run", ${JSON.stringify(scenPath)}, "--workers", "1", "--shadow", "10", "--fail-on-diff", "--db", ${JSON.stringify(dbPath)}, "--json"];
            await import(${JSON.stringify(resolve("sim/cli.ts"))});
          `;
          const failRun = spawnSync(process.argv[0], ["--experimental-strip-types", "--input-type=module", "-e", script], { encoding: "utf8" });
          assert.equal(failRun.status, 1, `Expected exit 1 with --fail-on-diff, got ${failRun.status}: ${failRun.stderr}`);
          const failJson = JSON.parse(failRun.stdout);
          assert.ok(failJson.totalRuleDiffs > 0);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );
  });

  it("matches fast vs reference borderBounces across multi-room remote mining", async () => {
    const botCode = `
      exports.loop = function() {
        var sp = Game.spawns[Object.keys(Game.spawns)[0]];
        if (sp && !sp.spawning && Object.keys(Game.creeps).length === 0) {
          sp.spawnCreep(["work", "carry", "move", "move"], "rem1");
        }
        var c = Game.creeps.rem1;
        if (!c || c.spawning) return;
        if (c.store.getUsedCapacity("energy") === 0) {
          if (c.room.name !== "W4N5") {
            c.moveTo(new RoomPosition(25, 25, "W4N5"));
          } else {
            var src = c.room.find(FIND_SOURCES)[0];
            if (src && c.harvest(src) === ERR_NOT_IN_RANGE) c.moveTo(src);
          }
        } else {
          if (c.room.name !== "W5N5") {
            c.moveTo(new RoomPosition(25, 25, "W5N5"));
          } else if (sp && c.transfer(sp, "energy") === ERR_NOT_IN_RANGE) {
            c.moveTo(sp);
          }
        }
      };
    `;
    await withTempBot(botCode, async (botPath) => {
      const baseSpec = buildSuite("economy", { botPath, limit: 1, maxTicks: 220, seed: 700, mode: "fast" })[0];
      const fastRes = await runMatch({ ...baseSpec, engineMode: "fast" });
      const refRes = await runMatch({ ...baseSpec, engineMode: "reference" });
      assert.equal(fastRes.botErrors.length, 0);
      assert.equal(refRes.botErrors.length, 0);
      assert.equal(refRes.borderBounces, fastRes.borderBounces);
    });
  });
});

