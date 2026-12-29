import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createFactionState, createWorldState, ensureRoom, spawnCreepRecord } from "../engine/worldState.ts";
import { filterIsolatedSeatIntents } from "../runtime/isolatedSeatDriver.ts";
import { runMatch } from "../runner/matchRunner.ts";
import { runMatrix, runMatrixMerge } from "../runner/matrixRunner.ts";
import { resolveScenarioSpec, validateMeasureNames } from "../scenarios/loader.ts";
import { probeContainment } from "../runtime/containment.ts";

function createLocalGitOpponent(baseDir: string, botCode: string): { repoUrl: string; commit: string } {
  const work = join(baseDir, "opp-src");
  const bare = join(baseDir, "opp-bare.git");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "main.js"), botCode, "utf8");
  execFileSync("git", ["init", work], { stdio: "pipe" });
  execFileSync("git", ["-C", work, "config", "user.email", "test@example.com"], { stdio: "pipe" });
  execFileSync("git", ["-C", work, "config", "user.name", "Test"], { stdio: "pipe" });
  execFileSync("git", ["-C", work, "add", "main.js"], { stdio: "pipe" });
  execFileSync("git", ["-C", work, "commit", "-m", "init"], { stdio: "pipe" });
  const commit = execFileSync("git", ["-C", work, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  execFileSync("git", ["clone", "--bare", work, bare], { stdio: "pipe" });
  return { repoUrl: pathToFileURL(bare).href, commit };
}

describe("Review 11 Fault 4 — containmentLevel selectable measure", () => {
  it("validates and extracts containmentLevel and opponents in runMatch, matrix, and matrix merge", async () => {
    validateMeasureNames(["containmentLevel", "containment_level", "opponents"]);
    const dir = mkdtempSync(join(tmpdir(), "simlab-r11-f4-"));
    try {
      const botPath = join(dir, "bot.js");
      writeFileSync(botPath, "module.exports.loop = function () {};", "utf8");
      const baseSpec = {
        name: "r11-f4",
        goal: "economy" as const,
        maxTicks: 2,
        executionMode: "fast" as const,
        roomSpecs: [{ kind: "generated" as const, roomName: "W2N2", seed: 1, ownerId: "blue", rcl: 1 }],
        seats: [{ id: "blue", bot: botPath, roomName: "W2N2" }],
        measures: ["ticksRun", "containmentLevel", "containment_level"],
      };
      const resolved = await resolveScenarioSpec(baseSpec);
      const res = await runMatch(resolved);
      assert.equal(res.measuredValues?.containmentLevel, "fast, shared context");
      assert.equal(res.measuredValues?.containment_level, "fast, shared context");

      const dbA = join(dir, "a.sqlite");
      const dbB = join(dir, "b.sqlite");
      const mA = await runMatrix(
        {
          name: "r11-f4-m",
          baseScenario: baseSpec,
          axes: [{ name: "seed", path: "seed", values: [1] }],
          measures: ["ticksRun", "containmentLevel"],
        },
        { dbPath: dbA, workers: 1, quiet: true },
      );
      assert.equal(mA.rows[0].measures.containmentLevel, "fast, shared context");
      const mB = await runMatrix(
        {
          name: "r11-f4-m",
          baseScenario: baseSpec,
          axes: [{ name: "seed", path: "seed", values: [2] }],
          measures: ["ticksRun", "containmentLevel"],
        },
        { dbPath: dbB, workers: 1, quiet: true },
      );
      assert.equal(mB.rows[0].measures.containmentLevel, "fast, shared context");
      const merged = runMatrixMerge([dbA, dbB], { outPath: join(dir, "merged.sqlite") });
      assert.equal(merged.rows.length, 2);
      assert.equal(merged.rows[0].measures.containmentLevel, "fast, shared context");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Review 11 Fault 5 — isolated opponent FS narrowing, fd 3 protocol isolation, and intent ownership filtering", () => {
  it("blocks reads to sim/data, sim/snapshots, and sim/maps, ignores spoofed stdout/token-less fd3 frames, and reports containmentLevel", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r11-f5-"));
    const dataDir = resolve("sim/data");
    const snapDir = resolve("sim/snapshots");
    const createdDataDir = !existsSync(dataDir);
    const createdSnapDir = !existsSync(snapDir);
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(snapDir, { recursive: true });
    const canaryData = join(dataDir, `.r11-canary-${Date.now()}.txt`);
    const canarySnap = join(snapDir, `.r11-canary-${Date.now()}.txt`);
    const canaryMaps = resolve("sim/maps/roomImporter.ts");
    writeFileSync(canaryData, "SECRET_DATA", "utf8");
    writeFileSync(canarySnap, "SECRET_SNAP", "utf8");

    try {
      const probe = probeContainment();
      assert.equal(probe.networkIsolated, true, "test host must provide OS network isolation");
      const oppCode = `
module.exports.loop = function () {
  if (Memory.done) return;
  const hostProc = Game.constructor.constructor("return process")();
  const fs = hostProc.getBuiltinModule("node:fs");
  const tryRead = (p) => {
    try { fs.readFileSync(p, "utf8"); return "READ_OK"; }
    catch (e) { return String(e && e.code ? e.code : e.message); }
  };
  // Attempt to spoof NDJSON replies on stdout (fd 1) AND without token on fd 3.
  try {
    fs.writeSync(1, JSON.stringify({ type: "result", id: 2, tickResult: { cpuMs: 0, jsCpuMs: 0, modelCpu: 0, intentCpu: 0, intentCount: 0, tickLimitExceeded: false }, intents: [{ kind: "suicide", actorId: "spoofed", factionId: "blue", args: {} }], factionOut: {} }) + "\\n");
    fs.writeSync(3, JSON.stringify({ type: "result", id: 2, tickResult: { cpuMs: 0, jsCpuMs: 0, modelCpu: 0, intentCpu: 0, intentCount: 0, tickLimitExceeded: false }, intents: [{ kind: "suicide", actorId: "spoofed", factionId: "blue", args: {} }], factionOut: {} }) + "\\n");
  } catch (e) {
    Memory.spoofErr = String(e && e.code ? e.code : e.message);
  }
  Memory.reads = {
    data: tryRead(${JSON.stringify(canaryData)}),
    snap: tryRead(${JSON.stringify(canarySnap)}),
    maps: tryRead(${JSON.stringify(canaryMaps)}),
  };
  Memory.done = true;
};
`;
      const { repoUrl, commit } = createLocalGitOpponent(dir, oppCode);
      const manifestPath = join(dir, "opponents.json");
      const cacheDir = join(dir, "opp-cache");
      writeFileSync(
        manifestPath,
        JSON.stringify({
          opponents: [
            {
              name: "probe-f5",
              url: repoUrl,
              commit,
              licence: "MIT",
              bundlePath: "main.js",
              buildSteps: [],
              needsInstallScripts: false,
              attacksOnItsOwn: false,
              howToAttack: "test",
              holdout: false,
            },
          ],
        }),
        "utf8",
      );
      const blueBot = join(dir, "blue.js");
      writeFileSync(blueBot, "module.exports.loop = function () {};", "utf8");

      const spec = await resolveScenarioSpec(
        {
          name: "r11-f5-opp",
          goal: "arena",
          maxTicks: 4,
          executionMode: "vm",
          roomSpecs: [{ kind: "generated", roomName: "W2N2", seed: 11, ownerId: "blue", rcl: 1 }],
          seats: [
            { id: "blue", bot: blueBot, roomName: "W2N2" },
            { id: "red", bot: "opponent:probe-f5", roomName: "W2N2" },
          ],
          measures: ["containmentLevel"],
          events: [
            { tick: 3, kind: "console", seat: "red", console: "JSON.stringify({ reads: Memory.reads, done: Memory.done })" },
          ],
        },
        {
          opponentManifestPath: manifestPath,
          opponentCacheDir: cacheDir,
          allowFileUrlForTest: true,
        },
      );
      const res = await runMatch(spec);
      assert.equal(res.botErrors.length, 0, JSON.stringify(res.botErrors));
      assert.ok(typeof res.measuredValues?.containmentLevel === "string" && res.measuredValues.containmentLevel.includes("unshare"));
      const ev = res.consoleResults?.find((c) => c.seat === "red");
      assert.ok(ev && ev.ok, JSON.stringify(ev));
      const payload = JSON.parse(String(ev.value));
      assert.equal(payload.done, true);
      assert.equal(payload.reads.data, "ERR_ACCESS_DENIED", `sim/data must not be readable: ${payload.reads.data}`);
      assert.equal(payload.reads.snap, "ERR_ACCESS_DENIED", `sim/snapshots must not be readable: ${payload.reads.snap}`);
      assert.equal(payload.reads.maps, "ERR_ACCESS_DENIED", `sim/maps/roomImporter.ts must not be readable: ${payload.reads.maps}`);
    } finally {
      rmSync(canaryData, { force: true });
      rmSync(canarySnap, { force: true });
      if (createdDataDir) rmSync(dataDir, { recursive: true, force: true });
      if (createdSnapDir) rmSync(snapDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("filterIsolatedSeatIntents rejects cross-seat, unowned-room, forged factionId, and invader_core intents", () => {
    const world = createWorldState(1);
    world.factions.blue = createFactionState("blue", "Blue");
    world.factions.red = createFactionState("red", "Red");
    ensureRoom(world, "W2N2");
    ensureRoom(world, "W2N3");

    const blueCreep = spawnCreepRecord(world, { name: "b1", ownerId: "blue", pos: { x: 10, y: 10, roomName: "W2N2" }, body: ["move"] });
    const redCreep = spawnCreepRecord(world, { name: "r1", ownerId: "red", pos: { x: 12, y: 10, roomName: "W2N2" }, body: ["move"] });

    world.structures.blue_ctrl = {
      id: "blue_ctrl", structureType: "controller", ownerId: "blue",
      pos: { x: 5, y: 5, roomName: "W2N2" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true, level: 4,
    };
    world.structures.blue_spawn = {
      id: "blue_spawn", structureType: "spawn", ownerId: "blue",
      pos: { x: 6, y: 6, roomName: "W2N2" }, hits: 5000, hitsMax: 5000, store: { energy: 300 }, storeCapacity: 300, effects: [], notifyWhenAttacked: true,
    };
    world.structures.blue_road = {
      id: "blue_road", structureType: "road",
      pos: { x: 7, y: 6, roomName: "W2N2" }, hits: 5000, hitsMax: 5000, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
    };
    world.structures.red_ctrl = {
      id: "red_ctrl", structureType: "controller", ownerId: "red",
      pos: { x: 5, y: 5, roomName: "W2N3" }, hits: 0, hitsMax: 0, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true, level: 2,
    };
    world.structures.red_road = {
      id: "red_road", structureType: "road",
      pos: { x: 7, y: 6, roomName: "W2N3" }, hits: 5000, hitsMax: 5000, store: {}, storeCapacity: 0, effects: [], notifyWhenAttacked: true,
    };
    world.structures.red_spawn = {
      id: "red_spawn", structureType: "spawn", ownerId: "red",
      pos: { x: 6, y: 6, roomName: "W2N3" }, hits: 5000, hitsMax: 5000, store: { energy: 300 }, storeCapacity: 300, effects: [], notifyWhenAttacked: true,
    };
    world.constructionSites.blue_site = {
      id: "blue_site", ownerId: "blue", pos: { x: 8, y: 8, roomName: "W2N2" }, structureType: "road", progress: 0, progressTotal: 300,
    };
    world.flags["red:myflag"] = {
      id: "f1", name: "myflag", ownerId: "red", pos: { x: 1, y: 1, roomName: "W2N3" }, color: 1, secondaryColor: 1,
    };
    world.marketOrders.o_blue = {
      id: "o_blue", created: 1, active: true, type: "buy", resourceType: "energy", ownerId: "blue", amount: 10, remainingAmount: 10, price: 1,
    };
    world.marketOrders.o_red = {
      id: "o_red", created: 1, active: true, type: "buy", resourceType: "energy", ownerId: "red", amount: 10, remainingAmount: 10, price: 1,
    };

    const accepted = filterIsolatedSeatIntents(world, "red", [
      // Valid red intents (even if forged factionId says "blue", parent must overwrite to "red")
      { kind: "move", actorId: redCreep.id, factionId: "blue", args: { direction: 1 } },
      { kind: "spawn_creep", actorId: "red_spawn", args: { name: "x", body: ["move"] } },
      { kind: "structure_destroy", actorId: "red_road", args: {} },
      { kind: "flag_color", actorId: "myflag", args: { color: 2, secondaryColor: 2 } },
      { kind: "market_cancel_order", actorId: "red", args: { orderId: "o_red" } },
      { kind: "create_flag", actorId: "W2N3", args: { name: "nf", x: 2, y: 2 } },
      // Invalid / adversarial intents (ALL must be dropped)
      { kind: "suicide", actorId: blueCreep.id, args: {} },
      { kind: "move", actorId: blueCreep.id, args: { direction: 1 } },
      { kind: "spawn_creep", actorId: "blue_spawn", args: { name: "evil", body: ["move"] } },
      { kind: "structure_destroy", actorId: "blue_spawn", args: {} },
      { kind: "structure_destroy", actorId: "blue_road", args: {} },
      { kind: "remove_site", actorId: "blue_site", args: {} },
      { kind: "market_cancel_order", actorId: "red", args: { orderId: "o_blue" } },
      { kind: "market_cancel_order", actorId: "blue", args: { orderId: "o_blue" } },
      { kind: "invader_core_create_creep", actorId: "red_spawn", args: {} },
      { kind: "unknown_kind", actorId: redCreep.id, args: {} },
      { kind: "create_flag", actorId: "W2N3", args: { name: "" } },
    ]);

    assert.equal(accepted.length, 6);
    assert.ok(accepted.every((it) => it.factionId === "red"));
    assert.deepEqual(
      accepted.map((it) => `${it.kind}:${it.actorId}`),
      [
        `move:${redCreep.id}`,
        "spawn_creep:red_spawn",
        "structure_destroy:red_road",
        "flag_color:myflag",
        "market_cancel_order:red",
        "create_flag:W2N3",
      ],
    );
  });
});
