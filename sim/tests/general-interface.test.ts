// sim/tests/general-interface.test.ts — Tests for unified ScenarioSpec, docs/scenarios.md examples,
// --save-state / --from-state snapshots, live room importer, N-seat VM + opponent containment,
// stock presets / base safeModes, and the generic matrix runner.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { loadBaseStamp, loadRampartOverlay, applyBaseStampAndOverlays } from "../maps/baseStamp.ts";
import { generateStandardRoom } from "../maps/mapGenerator.ts";
import { loadMapPool } from "../maps/pool.ts";
import { importRoomFromScreeps } from "../maps/roomImporter.ts";
import { loadSnapshotFile } from "../engine/snapshot.ts";
import { parseStockFlag } from "../runner/events.ts";
import { runMatch } from "../runner/matchRunner.ts";
import { formatGenericMatrixTable, runMatrix } from "../runner/matrixRunner.ts";
import { loadScenarioFile, resolveScenarioSpec } from "../scenarios/loader.ts";
import { SimDatabase } from "../db/database.ts";

function extractJsonBlocksFromMarkdown(mdPath: string): Array<{ heading: string; json: any }> {
  const text = readFileSync(mdPath, "utf8");
  const lines = text.split(/\r?\n/);
  const out: Array<{ heading: string; json: any }> = [];
  let heading = "";
  let inJson = false;
  let buf: string[] = [];
  for (const line of lines) {
    if (!inJson && /^#{2,3}\s+/.test(line)) {
      heading = line.replace(/^#{2,3}\s+/, "").trim();
    } else if (!inJson && line.trim() === "```json") {
      inJson = true;
      buf = [];
    } else if (inJson && line.trim() === "```") {
      inJson = false;
      out.push({ heading, json: JSON.parse(buf.join("\n")) });
    } else if (inJson) {
      buf.push(line);
    }
  }
  return out;
}

describe("general interface (ScenarioSpec, snapshots, import-room, multi-seat, matrix)", () => {
  it("loads and runs all 5 worked examples from docs/scenarios.md", async () => {
    const blocks = extractJsonBlocksFromMarkdown(resolve("docs/scenarios.md"));
    const examples = blocks.filter((b) => /^[1-5]\.\s/.test(b.heading));
    assert.equal(examples.length, 5, `Expected 5 worked examples in docs/scenarios.md, got ${examples.length}`);

    for (const ex of examples) {
      const spec = await resolveScenarioSpec(ex.json, { baseDir: resolve(".") });
      // Cap ticks for fast unit test execution while still exercising all systems.
      spec.maxTicks = ex.heading.startsWith("4.") ? 60 : 50;
      const res = await runMatch(spec);
      assert.equal(res.botErrors.length, 0, `${ex.heading} botErrors: ${JSON.stringify(res.botErrors)}`);
      assert.equal(res.errors.length, 0, `${ex.heading} errors: ${JSON.stringify(res.errors)}`);
      assert.ok(res.ticksRun >= 1, `${ex.heading} expected ticksRun >= 1`);
      if (ex.json.measures && ex.json.measures.length > 0) {
        assert.ok(res.measuredValues, `${ex.heading} missing measuredValues`);
        for (const m of ex.json.measures) {
          assert.ok(m in res.measuredValues!, `${ex.heading} missing measure '${m}'`);
        }
      }
      if (ex.heading.startsWith("2.") || ex.heading.startsWith("4.")) {
        assert.ok(res.loadedStamp || spec.rooms.length > 0);
      }
      if (ex.heading.startsWith("3.")) {
        assert.equal(res.executionMode, "vm");
        assert.ok(res.seatStats.blue && res.seatStats.red);
      }
    }
  });

  it("supports --save-state / --from-state bit-identical continuation and branching", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-snap-"));
    try {
      const botFile = join(dir, "mem_bot.js");
      writeFileSync(
        botFile,
        `module.exports.loop = function () {
          Memory.counter = (Memory.counter || 0) + 1;
          Memory.rolls = Memory.rolls || [];
          Memory.rolls.push(Math.floor(Math.random() * 10000));
          var r = Game.rooms["W2N2"];
          if (!r) return;
          var sp = r.find(FIND_MY_SPAWNS)[0];
          if (sp && !sp.spawning && Object.keys(Game.creeps).length < 1 && r.energyAvailable >= 200) {
            sp.spawnCreep([WORK, CARRY, MOVE], "w1");
          }
          var c = Game.creeps["w1"];
          if (c && !c.spawning) {
            var src = r.find(FIND_SOURCES)[0];
            if (c.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
              if (c.harvest(src) === ERR_NOT_IN_RANGE) c.moveTo(src);
            } else {
              if (c.upgradeController(r.controller) === ERR_NOT_IN_RANGE) c.moveTo(r.controller);
            }
          }
        };`,
        "utf8",
      );

      const snapPath = join(dir, "tick30.json");
      const baseRooms = [generateStandardRoom("W2N2", 55, "blue", 1)];

      const continuous = await runMatch({
        name: "cont-60",
        suite: "custom",
        variantLabel: "cont-60",
        subtitle: "",
        roomName: "W2N2",
        seed: 55,
        maxTicks: 60,
        goal: "economy",
        executionMode: "fast",
        rooms: baseRooms,
        factions: [{ id: "blue", username: "Blue", kind: "cjs", botPath: botFile }],
        creeps: [],
        saveState: { path: snapPath, tick: 30 },
      });
      assert.equal(continuous.savedStatePath, snapPath);
      const snap = loadSnapshotFile(snapPath);
      assert.equal(snap.time, 31);
      const savedMem = JSON.parse(snap.factions.blue.rawMemory);
      assert.equal(savedMem.counter, 30);
      assert.equal(savedMem.rolls.length, 30);

      const resumed = await runMatch({
        name: "resume-30",
        suite: "custom",
        variantLabel: "resume-30",
        subtitle: "",
        roomName: "W2N2",
        seed: 55,
        maxTicks: 30,
        goal: "economy",
        executionMode: "fast",
        fromState: snapPath,
        rooms: [],
        factions: [{ id: "blue", username: "Blue", kind: "cjs", botPath: botFile }],
        creeps: [],
        saveState: { path: join(dir, "resumed-end.json") },
      });
      assert.equal(resumed.ticksRun, 30);
      assert.equal(resumed.botErrors.length, 0);
      assert.equal(resumed.rclProgress, continuous.rclProgress);
      assert.equal(resumed.blueEnergyHarvested, continuous.blueEnergyHarvested);
      const endSnap = loadSnapshotFile(join(dir, "resumed-end.json"));
      const endMem = JSON.parse(endSnap.factions.blue.rawMemory);
      assert.equal(endMem.counter, 60);
      assert.equal(endMem.rolls.length, 60);

      // Verify branching: add a brand-new red attacker seat onto the tick-30 economy snapshot.
      const branch = await runMatch({
        name: "branch-attack",
        suite: "custom",
        variantLabel: "branch-attack",
        subtitle: "",
        roomName: "W2N2",
        seed: 55,
        maxTicks: 20,
        goal: "defense",
        executionMode: "fast",
        fromState: snapPath,
        rooms: [],
        factions: [
          { id: "blue", username: "Blue", kind: "cjs", botPath: botFile },
          { id: "red", username: "Red", kind: "scripted", behavior: "raider_pack" },
        ],
        creeps: [],
        events: [
          {
            tick: 31,
            kind: "spawn_wave",
            ownerId: "red",
            roomName: "W2N2",
            edge: "left",
            creeps: [{ name: "raider1", body: ["attack", "attack", "move", "move"] }],
          },
        ],
      });
      assert.equal(branch.ticksRun, 20);
      assert.equal(branch.botErrors.length, 0);
      assert.equal(branch.attackerSupplyCost?.creepsSpawned, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("imports live rooms into base stamps via SCREEPS_TOKEN env var only, supports splitRamparts/neutralId/offline, and rejects --token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-import-"));
    const prevToken = process.env.SCREEPS_TOKEN;
    const secretVal = "test-secret-token-xyz-999";
    try {
      process.env.SCREEPS_TOKEN = secretVal;
      const seenHeaders: Array<Record<string, string>> = [];
      const terrain = "0".repeat(2500);
      const fakeFetch: typeof fetch = (async (input: any, init?: any) => {
        const url = String(input);
        const h: Record<string, string> = {};
        if (init?.headers) {
          for (const [k, v] of Object.entries(init.headers)) h[k] = String(v);
        }
        seenHeaders.push(h);
        if (url.includes("/api/game/room-terrain")) {
          return { ok: true, status: 200, json: async () => ({ terrain: [{ terrain }] }) } as any;
        }
        if (url.includes("/api/game/room-objects")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              objects: [
                { type: "source", x: 10, y: 10, energyCapacity: 3000 },
                { type: "mineral", x: 40, y: 10, mineralType: "U", mineralAmount: 35000, density: 2 },
                { type: "controller", x: 25, y: 20, level: 8, progress: 0, safeModeAvailable: 3, user: "u1" },
                { type: "spawn", x: 25, y: 25, user: "u1", name: "Spawn1", store: { energy: 300 } },
                { type: "storage", x: 24, y: 25, user: "u1", store: { energy: 450000 } },
                { type: "terminal", x: 26, y: 25, user: "u1", store: { energy: 80000, XUH2O: 5000 } },
                { type: "tower", x: 23, y: 24, user: "u1", store: { energy: 1000 } },
                { type: "lab", x: 25, y: 27, user: "u1", store: { energy: 2000, XUH2O: 3000 } },
                { type: "rampart", x: 24, y: 24, user: "u1", hits: 1000000, isPublic: false },
                { type: "constructedWall", x: 25, y: 24, hits: 2000000 },
              ],
            }),
          } as any;
        }
        return { ok: false, status: 404, json: async () => ({}) } as any;
      }) as typeof fetch;

      const cacheDir = join(dir, "cache");
      const outDir = join(dir, "out");
      const imported = await importRoomFromScreeps({
        roomName: "W9N9",
        shard: "shard3",
        cacheDir,
        outDir,
        neutralId: "imp-01",
        splitRamparts: true,
        overlayName: "imp-ov",
        fetchImpl: fakeFetch,
      });

      assert.equal(imported.fromCache, false);
      assert.ok(seenHeaders.length >= 2);
      assert.equal(seenHeaders[0]["X-Token"], secretVal);
      assert.equal(imported.baseStamp.room, "imp-01");
      assert.equal(imported.baseStamp.rcl, 8);
      assert.equal(imported.baseStamp.safeModes, 3);
      assert.equal(imported.stockSummary.storage?.energy, 450000);
      assert.equal(imported.stockSummary.terminal?.XUH2O, 5000);
      assert.equal(imported.rampartOverlay?.name, "imp-ov");
      assert.equal(imported.rampartOverlay?.structures.length, 2);

      // Token and real room name must never appear in exported base/overlay/terrain JSON.
      for (const fp of [imported.outBasePath!, imported.outTerrainPath!, imported.outRampartsPath!]) {
        const body = readFileSync(fp, "utf8");
        assert.ok(!body.includes(secretVal), `token leaked in ${fp}`);
        assert.ok(!body.includes("W9N9"), `real room name leaked in ${fp}`);
      }

      // Base stamp + overlay + terrain must load cleanly via applyBaseStampAndOverlays.
      const pool = loadMapPool("", outDir);
      const baseLoaded = loadBaseStamp(imported.outBasePath!);
      const ovLoaded = loadRampartOverlay(imported.outRampartsPath!);
      const applied = applyBaseStampAndOverlays(pool, baseLoaded, "blue", [ovLoaded]);
      assert.equal(applied.rcl, 8);
      assert.equal(applied.safeModes, 3);
      assert.equal(applied.appliedOverlayNames[0], "imp-ov");

      // Offline mode must read from cache without calling fetch.
      const offline = await importRoomFromScreeps({
        roomName: "W9N9",
        shard: "shard3",
        cacheDir,
        neutralId: "imp-01",
        splitRamparts: true,
        offline: true,
        fetchImpl: (() => { throw new Error("should not fetch in offline mode"); }) as unknown as typeof fetch,
      });
      assert.equal(offline.fromCache, true);
      assert.equal(offline.baseStamp.safeModes, 3);

      // CLI must refuse --token flag.
      assert.throws(() => {
        execFileSync(process.execPath, ["--no-warnings", "sim/cli.ts", "import-room", "W9N9", "--token", "bad"], {
          cwd: resolve("."),
          encoding: "utf8",
          stdio: "pipe",
        });
      }, /SCREEPS_TOKEN/);
    } finally {
      if (prevToken === undefined) delete process.env.SCREEPS_TOKEN;
      else process.env.SCREEPS_TOKEN = prevToken;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates 3 CJS seats in separate VMs and resolves opponent:<name> inside ScenarioSpec JSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-3seat-"));
    try {
      const botFile = join(dir, "seatbot.js");
      writeFileSync(
        botFile,
        `var myFirstTag = null;
        module.exports.loop = function () {
          if (myFirstTag === null) {
            myFirstTag = Memory.tag;
            globalThis.leakedTag = Memory.tag;
          }
          if (globalThis.leakedTag !== myFirstTag) {
            throw new Error("VM leak: " + globalThis.leakedTag + " !== " + myFirstTag);
          }
          Memory.seenTicks = (Memory.seenTicks || 0) + 1;
          Memory.sawOther = Memory.sawOther || (globalThis.leakedTag !== Memory.tag);
        };`,
        "utf8",
      );

      const res = await runMatch({
        name: "three-seat-iso",
        suite: "custom",
        variantLabel: "3seat",
        subtitle: "",
        roomName: "W1N1",
        seed: 7,
        maxTicks: 15,
        goal: "arena",
        executionMode: "vm",
        rooms: [
          generateStandardRoom("W1N1", 7, "s1", 2),
          generateStandardRoom("W2N1", 8, "s2", 2),
          generateStandardRoom("W3N1", 9, "s3", 2),
        ],
        factions: [
          { id: "s1", username: "S1", kind: "cjs", botPath: botFile, roomName: "W1N1", initialMemory: { tag: "alpha" } },
          { id: "s2", username: "S2", kind: "cjs", botPath: botFile, roomName: "W2N1", initialMemory: { tag: "beta" } },
          { id: "s3", username: "S3", kind: "cjs", botPath: botFile, roomName: "W3N1", initialMemory: { tag: "gamma" } },
        ],
        creeps: [],
      });
      assert.equal(res.executionMode, "vm");
      assert.equal(res.botErrors.length, 0, JSON.stringify(res.botErrors));
      assert.ok(res.seatStats.s1 && res.seatStats.s2 && res.seatStats.s3);

      // Verify opponent:<name> resolves from a ScenarioSpec JSON file via temp manifest & cache.
      const oppCacheDir = join(dir, "opp-cache");
      const oppCommit = "0000000000000000000000000000000000000001";
      const oppEntryDir = join(oppCacheDir, "test-opp", oppCommit);
      mkdirSync(oppEntryDir, { recursive: true });
      const oppBundle = join(oppEntryDir, "main.js");
      const oppCode = `module.exports.loop = function () { Memory.ok = true; };`;
      writeFileSync(oppBundle, oppCode, "utf8");
      const sha256 = createHash("sha256").update(readFileSync(oppBundle)).digest("hex");
      writeFileSync(
        join(oppEntryDir, "meta.json"),
        JSON.stringify({ name: "test-opp", commit: oppCommit, sha256, fetchedAt: new Date().toISOString() }),
        "utf8",
      );
      const manifestPath = join(dir, "opponents.json");
      writeFileSync(
        manifestPath,
        JSON.stringify({
          opponents: [
            {
              name: "test-opp",
              url: "https://example.invalid/test-opp.git",
              commit: oppCommit,
              licence: "MIT",
              bundlePath: "main.js",
              buildSteps: [],
              holdout: false,
              attacksOnItsOwn: false,
            },
          ],
        }),
        "utf8",
      );
      const scPath = join(dir, "opp-scenario.json");
      writeFileSync(
        scPath,
        JSON.stringify({
          name: "opp-json-test",
          roomSpecs: [{ kind: "generated", roomName: "W2N2", seed: 11, ownerId: "blue", rcl: 2 }],
          seats: [
            { id: "blue", username: "Blue", kind: "cjs", botPath: resolve("sim/bots/starter-eco/main.js"), roomName: "W2N2" },
            { id: "red", username: "Red", kind: "cjs", botPath: "opponent:test-opp", roomName: "W2N2" },
          ],
        }),
        "utf8",
      );
      const loaded = await loadScenarioFile(scPath, {
        offline: true,
        opponentManifestPath: manifestPath,
        opponentCacheDir: oppCacheDir,
      });
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0].factions[1].isOpponent, true);
      assert.equal(loaded[0].executionMode, "vm");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs generic matrix command for economy and siege presets with resume and emit-scenarios", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-matrix-"));
    try {
      const dbEco = join(dir, "eco.sqlite");
      const emitDir = join(dir, "emitted");
      const ecoCfg = {
        name: "eco-grid",
        baseScenario: {
          name: "eco-base",
          goal: "economy" as const,
          maxTicks: 25,
          roomSpecs: [{ kind: "generated" as const, roomName: "W2N2", seed: 42, ownerId: "blue", rcl: 1 }],
          seats: [{ id: "blue", username: "Blue", kind: "cjs" as const, botPath: resolve("sim/bots/starter-eco/main.js"), roomName: "W2N2" }],
        },
        axes: [
          { name: "rcl", path: "roomSpecs.0.rcl", values: [1, 3] },
          { name: "seed", path: "seed", values: [100, 101] },
        ],
        measures: ["ticksRun", "rclReached", "blueEnergyHarvested"],
      };
      const eco1 = await runMatrix(ecoCfg, { dbPath: dbEco, workers: 2, emitScenariosDir: emitDir, quiet: true });
      assert.equal(eco1.totalPlanned, 4);
      assert.equal(eco1.executed, 4);
      assert.equal(eco1.skippedResumed, 0);
      assert.equal(eco1.cells.length, 2);
      assert.equal(readdirSync(emitDir).filter((f) => f.endsWith(".json")).length, 4);
      assert.ok(eco1.tableText.includes("rclReached"));
      assert.ok(eco1.tableText.includes("blueEnergyHarvested"));

      const ecoResumed = await runMatrix(ecoCfg, { resumeDb: dbEco, workers: 1, quiet: true });
      assert.equal(ecoResumed.executed, 0);
      assert.equal(ecoResumed.skippedResumed, 4);
      assert.equal(ecoResumed.tableText, eco1.tableText);

      // Verify SQLite persistence contains all 4 rows.
      const db = new SimDatabase(dbEco);
      try {
        assert.equal(db.runRawReadOnlyQuery("SELECT COUNT(*) AS c FROM runs")[0].c, 4);
      } finally {
        db.close();
      }

      // Generic matrix over a siege base + ramparts + attacks axis.
      const siegeSummary = await runMatrix(
        {
          name: "siege-grid",
          baseScenario: {
            name: "siege-base",
            suite: "siege",
            goal: "defense",
            maxTicks: 40,
            base: resolve("sim/maps/examples/rcl6-sample-base.json"),
            ramparts: resolve("sim/maps/examples/rcl6-sample-ramparts.json"),
            stock: "rcl6-boosted",
            seats: [{ id: "blue", username: "TowerOnly", kind: "scripted", behavior: "tower_only", roomName: "W2N2" }],
            attackPlan: { planName: "melee-breach", boostTier: 2, size: 1, waves: { kind: "count", count: 1 } },
          },
          axes: [
            { name: "attack", path: "attackPlan.planName", values: ["melee-breach", "dismantler"] },
            { name: "seed", path: "seed", values: [100] },
          ],
          measures: ["outcome", "blueTowerEnergy", "breachTick"],
        },
        { dbPath: join(dir, "siege.sqlite"), workers: 2, quiet: true },
      );
      assert.equal(siegeSummary.executed, 2);
      assert.equal(siegeSummary.cells.length, 2);
      assert.equal(siegeSummary.totalBotErrors, 0);
      assert.equal(formatGenericMatrixTable(siegeSummary), siegeSummary.tableText);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports --stock presets with overrides and base-file safeModes precedence", () => {
    const t3 = parseStockFlag("rcl8-boosted,storage.energy=800000");
    assert.equal(t3.storage?.energy, 800000);
    assert.equal(t3.terminal?.XUH2O, 6000);
    assert.equal((t3.labs as Record<string, number>).XLH2O, 3000);
    assert.equal(t3.towers, "full");
    assert.equal(t3.income?.kind, "closed");

    assert.equal(parseStockFlag("rcl8").terminal?.XKHO2, 6000);
    assert.equal(parseStockFlag("rcl8-t3").terminal?.XGHO2, 6000);
    assert.equal(parseStockFlag("rcl8-t2").terminal?.UH2O, 6000);
    assert.equal(parseStockFlag("rcl8-t1").terminal?.LH, 6000);
    assert.equal(parseStockFlag("rcl8-unboosted").labs, undefined);
    assert.equal(parseStockFlag("rcl6-boosted").storage?.energy, 300_000);

    const sampleBase = loadBaseStamp("sim/maps/examples/rcl6-sample-base.json");
    assert.equal(sampleBase.safeModes, 2);
  });
});
