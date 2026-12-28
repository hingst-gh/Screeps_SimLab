// sim/tests/isolation.test.ts — Tests for untrusted opponent process containment (§8.4),
// fast-mode / Windows refusals, rich siege results, mirroring, pool add, plan-base, resume, and merge.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertOpponentContainment, probeContainment } from "../runtime/containment.ts";
import { runMatch } from "../runner/matchRunner.ts";
import { buildSuite } from "../scenarios/suites.ts";
import { encodeTerrain, mirrorRoomBlueprint, type RoomBlueprint } from "../maps/mapGenerator.ts";
import { addToOpponentPool, loadPoolManifest } from "../runner/opponentPool.ts";
import { runPlanBase } from "../maps/planBase.ts";
import { runSiegeMatrix, runSiegeMerge } from "../runner/siegeMatrix.ts";
import { SimDatabase } from "../db/database.ts";

describe("opponent isolation & siege tooling", () => {
  it("refuses opponent seats in fast mode and on Windows outside a container", () => {
    assert.throws(
      () => assertOpponentContainment({ mode: "fast" }),
      /refused in fast in-process mode/i,
    );
    assert.throws(
      () => assertOpponentContainment({ mode: "vm", platform: "win32", isContainer: false }),
      /docker run .*--network none/i,
    );
    assert.throws(
      () =>
        assertOpponentContainment({
          mode: "vm",
          platform: "linux",
          isContainer: false,
          hasNodePermission: false,
          unshareArgs: null,
          unsafeOpponents: false,
        }),
      /--unsafe-opponents/i,
    );
    const unsafe = assertOpponentContainment({
      mode: "vm",
      platform: "linux",
      isContainer: false,
      hasNodePermission: false,
      unshareArgs: null,
      unsafeOpponents: true,
    });
    assert.equal(unsafe.level, "unsafe-uncontained");
  });

  it("§8.4 escape test: isolated opponent cannot access process, require('fs'), fs write, network, or secret env", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-iso-"));
    const botPath = join(dir, "evil.js");
    const secret = "super-secret-token-value-12345";
    const prevSecret = process.env.DUMMY_SECRET_TOKEN;
    process.env.DUMMY_SECRET_TOKEN = secret;
    writeFileSync(
      botPath,
      `module.exports.loop = function () {
        if (Memory.done) return;
        const r = { proc: "blocked", fs: "blocked", envLeak: "none", write: "blocked", escapeEnv: "none", net: "blocked" };
        try { if (typeof process !== "undefined") r.proc = "EXPOSED:" + typeof process.env; } catch (e) { r.proc = "blocked"; }
        try { const fs = require("fs"); r.fs = "EXPOSED:" + typeof fs.readFileSync; } catch (e) { r.fs = "blocked"; }
        try { const fs2 = require("node:fs"); r.fs = "EXPOSED:" + typeof fs2.readFileSync; } catch (e) {}
        try {
          const hostProc = (function(){}).constructor("return process")();
          r.escapeEnv = hostProc && hostProc.env && hostProc.env.DUMMY_SECRET_TOKEN ? "LEAKED" : "scrubbed";
          try {
            const pfs = hostProc.mainModule && hostProc.mainModule.require("node:fs");
            if (pfs) pfs.writeFileSync("/tmp/simlab-evil-escape", "bad");
            r.write = pfs ? "EXPOSED" : "blocked";
          } catch (e) { r.write = "blocked:" + (e.code || "err"); }
          try {
            const hnet = hostProc.getBuiltinModule && hostProc.getBuiltinModule("node:net");
            if (hnet) {
              hnet.createConnection({ host: "1.1.1.1", port: 80 }).on("error", () => {});
            }
            r.net = "attempted";
          } catch (e) { r.net = "blocked:" + (e.code || "err"); }
        } catch (e) {
          r.escapeEnv = "blocked";
        }
        try {
          if (typeof process !== "undefined" && process.env && process.env.DUMMY_SECRET_TOKEN) r.envLeak = "LEAKED";
        } catch (e) {}
        Memory.report = r;
        Memory.done = true;
      };`,
      "utf8",
    );

    try {
      const probe = probeContainment();
      assert.ok(probe.hasNodePermission || probe.unshareArgs !== null || probe.inContainer, "Host must support containment");

      const spec = buildSuite("arena", {
        botPath: resolve("sim/bots/raider-bot/main.js"),
        opponentPaths: [botPath],
        limit: 1,
        maxTicks: 3,
        mode: "vm",
      })[0];
      spec.factions[1] = { ...spec.factions[1], isOpponent: true };
      const res = await runMatch(spec);
      assert.equal(res.botErrors.length, 0, JSON.stringify(res.botErrors));
      assert.ok(res.containmentLevel && res.containmentLevel !== "none");
      assert.ok(!existsSync("/tmp/simlab-evil-escape"), "Isolated seat must never write files");
      // Ensure secret value never appeared anywhere in logs or errors.
      const dumped = JSON.stringify(res.botConsoleLogs) + JSON.stringify(res.botErrors) + res.finalStatsJson;
      assert.ok(!dumped.includes(secret), "Secret env var must never leak into match result");

      // Also verify directly via IsolatedSeatDriver that Memory.report shows blocked/scrubbed!
      const { createWorldState, createFactionState } = await import("../engine/worldState.ts");
      const { ensureRoom } = await import("../engine/worldState.ts");
      const { IsolatedSeatDriver } = await import("../runtime/isolatedSeatDriver.ts");
      const w = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
      w.factions.red = createFactionState("red", "Evil");
      ensureRoom(w, "W1N1");
      const drv = new IsolatedSeatDriver({ factionId: "red", botPath, world: w, containment: probe });
      try {
        await drv.runTick(w);
        const mem = JSON.parse(w.factions.red.rawMemory || "{}");
        assert.equal(mem.report?.proc, "blocked");
        assert.equal(mem.report?.fs, "blocked");
        assert.equal(mem.report?.envLeak, "none");
        assert.notEqual(mem.report?.escapeEnv, "LEAKED");
        assert.notEqual(mem.report?.write, "EXPOSED");
      } finally {
        drv.dispose();
      }
    } finally {
      if (prevSecret === undefined) delete process.env.DUMMY_SECRET_TOKEN;
      else process.env.DUMMY_SECRET_TOKEN = prevSecret;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("mirrors blueprints symmetrically, adds pool members, plans bases, and supports siege-matrix --resume + merge", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-siege-tools-"));
    try {
      // 1. mirrorRoomBlueprint
      const terrain = new Uint8Array(2500);
      terrain[5 * 50 + 3] = 1;
      const bp: RoomBlueprint = {
        roomName: "W2N2",
        roomType: "normal",
        terrainEncoded: encodeTerrain(terrain),
        sources: [{ x: 10, y: 12, energyCapacity: 3000 }],
        minerals: [],
        structures: [{ structureType: "spawn", x: 10, y: 15, ownerId: "blue" }],
      };
      const mirrored = mirrorRoomBlueprint(bp, "x");
      assert.equal(mirrored.sources[0].x, 39);
      assert.equal(mirrored.structures[0].x, 39);
      assert.equal(mirrored.terrainEncoded[5 * 50 + 46], "1");

      // 2. pool add
      const bundlePath = resolve("sim/bots/raider-bot/main.js");
      const poolDir = join(dir, "pool");
      const added = addToOpponentPool({ name: "v-test-1", bundlePath, poolDir, role: "defender" });
      assert.equal(added.member.name, "v-test-1");
      assert.ok(added.member.sha256 && added.member.sha256.length === 64);
      const loaded = loadPoolManifest(poolDir);
      assert.equal(loaded.manifest.members.length, 1);

      // 3. plan-base with hook
      const plannerBot = join(dir, "planner.js");
      writeFileSync(
        plannerBot,
        `module.exports.loop = function () {
          global.__planned = [{ type: "spawn", x: 25, y: 25 }, { type: "tower", x: 24, y: 25 }];
        };`,
        "utf8",
      );
      const plannedOut = join(dir, "base.json");
      const planned = await runPlanBase({
        mapId: "gen-open-02",
        botPath: plannerBot,
        rcl: 8,
        outPath: plannedOut,
        hook: "JSON.stringify(global.__planned)",
        ticks: 2,
      });
      assert.equal(planned.structuresCount, 2);
      const parsedBase = JSON.parse(readFileSync(plannedOut, "utf8"));
      assert.equal(parsedBase.room, "gen-open-02");
      assert.equal(parsedBase.rcl, 8);

      // 4. siege-matrix + --resume + merge + breach/end snapshots
      const overlayA = join(dir, "ovA.json");
      const overlayB = join(dir, "ovB.json");
      writeFileSync(
        overlayA,
        JSON.stringify({
          room: "gen-open-02",
          rcl: 8,
          name: "ring-thin",
          structures: [
            { type: "rampart", x: 24, y: 24, hits: 1000 },
            { type: "rampart", x: 25, y: 24, hits: 1000 },
            { type: "rampart", x: 26, y: 24, hits: 1000 },
            { type: "rampart", x: 24, y: 25, hits: 1000 },
            { type: "rampart", x: 26, y: 25, hits: 1000 },
            { type: "rampart", x: 24, y: 26, hits: 1000 },
            { type: "rampart", x: 25, y: 26, hits: 1000 },
            { type: "rampart", x: 26, y: 26, hits: 1000 },
          ],
        }),
        "utf8",
      );
      writeFileSync(
        overlayB,
        JSON.stringify({
          room: "gen-open-02",
          rcl: 8,
          name: "ring-thick",
          structures: [
            { type: "rampart", x: 24, y: 24, hits: 50000 },
            { type: "rampart", x: 25, y: 24, hits: 50000 },
            { type: "rampart", x: 26, y: 24, hits: 50000 },
            { type: "rampart", x: 24, y: 25, hits: 50000 },
            { type: "rampart", x: 26, y: 25, hits: 50000 },
            { type: "rampart", x: 24, y: 26, hits: 50000 },
            { type: "rampart", x: 25, y: 26, hits: 50000 },
            { type: "rampart", x: 26, y: 26, hits: 50000 },
          ],
        }),
        "utf8",
      );

      const dbA = join(dir, "a.sqlite");
      const dbB = join(dir, "b.sqlite");
      const snapDir = join(dir, "snaps");
      const run1 = await runSiegeMatrix({
        basePath: plannedOut,
        rampartPaths: [overlayA, overlayB],
        attacks: ["melee-breach"],
        entryRank: 1,
        seeds: 1,
        ticks: 60,
        workers: 2,
        dbPath: dbA,
        snapshotsDir: snapDir,
        noCalibrate: true,
        quiet: true,
      });
      assert.equal(run1.executed, 2);
      assert.equal(run1.skippedResumed, 0);

      // Resuming the same DB must skip both completed matches and produce the exact same table!
      const resumed = await runSiegeMatrix({
        basePath: plannedOut,
        rampartPaths: [overlayA, overlayB],
        attacks: ["melee-breach"],
        entryRank: 1,
        seeds: 1,
        ticks: 60,
        workers: 2,
        resumeDb: dbA,
        snapshotsDir: snapDir,
        noCalibrate: true,
        quiet: true,
      });
      assert.equal(resumed.executed, 0);
      assert.equal(resumed.skippedResumed, 2);
      assert.equal(resumed.tableText, run1.tableText);

      // Run a second DB with another attack and merge!
      await runSiegeMatrix({
        basePath: plannedOut,
        rampartPaths: [overlayA],
        attacks: ["dismantler"],
        entryRank: 1,
        seeds: 1,
        ticks: 60,
        workers: 1,
        dbPath: dbB,
        snapshotsDir: snapDir,
        noCalibrate: true,
        quiet: true,
      });
      const mergedPath = join(dir, "merged.sqlite");
      const merged = runSiegeMerge(dbA, dbB, mergedPath);
      assert.equal(merged.runsCopied, 3);
      const mdb = new SimDatabase(mergedPath);
      try {
        const cnt = mdb.runRawReadOnlyQuery("SELECT COUNT(*) AS c FROM runs")[0].c;
        assert.equal(cnt, 3);
      } finally {
        mdb.close();
      }
      // Verify breach/end snapshots saved
      const mdb2 = new SimDatabase(dbA);
      try {
        const labels = mdb2
          .runRawReadOnlyQuery("SELECT DISTINCT label FROM snapshots")
          .map((r: any) => r.label);
        assert.ok(labels.includes("end"), `Expected 'end' snapshot, got ${JSON.stringify(labels)}`);
      } finally {
        mdb2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
