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
});
