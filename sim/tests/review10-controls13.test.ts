import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { importMapFromScreeps, sanitizeImportedMapMemory } from "../maps/mapImporter.ts";
import { runMatch } from "../runner/matchRunner.ts";
import { loadReplayFile } from "../runner/recorder.ts";
import { assertOpponentContainment, probeContainment } from "../runtime/containment.ts";
import { resolveScenarioSpec } from "../scenarios/loader.ts";
import { ensureOpponentCached } from "../tools/opponents.ts";

function runCli(args: string[]) {
  return spawnSync(process.execPath, ["--no-warnings", resolve("sim/cli.ts"), ...args], {
    encoding: "utf8",
    cwd: resolve("."),
    timeout: 60_000,
  });
}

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

describe("Review 10 Control 1 — seats[].bot opponent:<name>, cache safety, commit tracking, and isolation", () => {
  it("refuses in-repo non-ignored opponent cache, fast mode, and non-network-isolated hosts", () => {
    assert.throws(
      () =>
        ensureOpponentCached("Overmind", {
          cacheDir: resolve("sim/bad-opp-cache"),
          offline: true,
        }),
      /ignored|cache|repository/i,
    );
    assert.throws(
      () => assertOpponentContainment({ mode: "fast" }),
      /fast in-process mode/i,
    );
    assert.throws(
      () =>
        assertOpponentContainment({
          mode: "vm",
          platform: "linux",
          isContainer: false,
          hasNodePermission: true,
          unshareArgs: null,
          unsafeOpponents: false,
        }),
      /network isolation/i,
    );
  });

  it("fetches pinned opponent into cache, records commit in result & replay, scrubs env, and blocks network", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r10-c1-"));
    const secretVal = "TOP_SECRET_R10_TOKEN_XYZ";
    const prevSecret = process.env.R10_CONTROL1_SECRET_TOKEN;
    process.env.R10_CONTROL1_SECRET_TOKEN = secretVal;
    try {
      const oppCode = `
module.exports.loop = function () {
  if (Memory.probed) return;
  const out = { envLeak: false, netResult: "none" };
  try {
    const hostProc = (function(){}).constructor("return process")();
    if (hostProc && hostProc.env && hostProc.env.R10_CONTROL1_SECRET_TOKEN) out.envLeak = true;
    const net = hostProc && hostProc.getBuiltinModule && hostProc.getBuiltinModule("node:net");
    if (net) {
      out.netResult = "attempted";
      const sock = net.createConnection({ host: "1.1.1.1", port: 80 });
      sock.on("connect", () => { Memory.netConnected = true; sock.destroy(); });
      sock.on("error", (e) => { Memory.netError = String(e.code || e.message); });
    } else {
      out.netResult = "no-net-module";
    }
  } catch (e) {
    out.netResult = "blocked:" + String(e && e.code ? e.code : e.message);
  }
  Memory.probed = out;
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
              name: "fixture-opp",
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
      writeFileSync(blueBot, `module.exports.loop = function () {};`, "utf8");
      const recordPath = join(dir, "match.jsonl.gz");

      const probe = probeContainment();
      assert.equal(probe.networkIsolated, true, "test host must provide OS network isolation");

      const spec = await resolveScenarioSpec(
        {
          name: "r10-c1-opp",
          goal: "arena",
          maxTicks: 4,
          executionMode: "vm",
          record: recordPath,
          roomSpecs: [{ kind: "generated", roomName: "W2N2", seed: 7, ownerId: "blue", rcl: 1 }],
          seats: [
            { id: "blue", bot: blueBot, roomName: "W2N2" },
            { id: "red", bot: "opponent:fixture-opp", roomName: "W2N2" },
          ],
          events: [
            {
              tick: 3,
              kind: "console",
              seat: "red",
              console: "JSON.stringify({ probed: Memory.probed, netConnected: Boolean(Memory.netConnected), netError: Memory.netError ?? null })",
            },
          ],
        },
        {
          opponentManifestPath: manifestPath,
          opponentCacheDir: cacheDir,
          allowFileUrlForTest: true,
        },
      );

      assert.equal(spec.factions[0].kind, "cjs");
      assert.equal(spec.factions[0].username, "blue");
      assert.equal(spec.factions[1].isOpponent, true);
      assert.equal(spec.factions[1].opponentMeta?.commit, commit);

      const res = await runMatch(spec, { record: { path: recordPath, gzip: true } });
      assert.equal(res.botErrors.length, 0, JSON.stringify(res.botErrors));
      const probeEv = res.consoleResults?.find((c) => c.seat === "red");
      assert.ok(probeEv && probeEv.ok, JSON.stringify(probeEv));
      const probeOut = JSON.parse(String(probeEv.value));
      assert.equal(probeOut.probed?.envLeak, false, "host env var must not leak inside opponent process");
      assert.equal(probeOut.netConnected, false, "outbound network must be blocked inside opponent process");
      assert.equal(res.opponents?.red?.name, "fixture-opp");
      assert.equal(res.opponents?.red?.commit, commit);
      assert.ok(res.opponents?.red?.sha256 && res.opponents.red.sha256.length === 64);
      assert.equal(res.seatStats.red.opponent?.commit, commit);
      const parsedStats = JSON.parse(res.finalStatsJson);
      assert.equal(parsedStats.opponents?.red?.commit, commit);
      assert.ok(res.containmentLevel && res.containmentLevel.includes("unshare"));

      const dumped = JSON.stringify(res.botConsoleLogs) + JSON.stringify(res.botErrors) + res.finalStatsJson;
      assert.ok(!dumped.includes(secretVal), "host secret env var must never leak");

      const replay = loadReplayFile(res.recordPath!);
      const redSeat = replay.header.seats.find((s) => s.id === "red");
      assert.equal(redSeat?.opponentName, "fixture-opp");
      assert.equal(redSeat?.opponentCommit, commit);
    } finally {
      if (prevSecret === undefined) delete process.env.R10_CONTROL1_SECRET_TOKEN;
      else process.env.R10_CONTROL1_SECRET_TOKEN = prevSecret;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Review 10 Control 2 — import-map --with-memory sanitization and seats[].memoryFile", () => {
  it("filters unimported rooms/creeps, rewrites W1N1 without mangling W1N10, and never mutates input", async () => {
    const raw = {
      rooms: {
        W1N1: { remote: "W1N2", far: "W1N10" },
        W1N2: { home: "W1N1" },
        W9N9: { secret: "drop-me" },
      },
      creeps: {
        "harv_W1N1": { room: "W1N1", other: "W1N10" },
        "harv_W9N9": { room: "W9N9" },
      },
      empire: {
        targets: ["W1N1", "W1N10"],
        byRoom: { W1N1: "ok", W1N10: "keep-unchanged" },
      },
    };
    const snapshot = JSON.stringify(raw);
    const map = new Map([
      ["W1N1", "W11N11"],
      ["W1N2", "W11N12"],
    ]);

    const noCreeps = sanitizeImportedMapMemory(raw, map, { withCreeps: false });
    assert.equal(JSON.stringify(raw), snapshot, "input must not be mutated");
    assert.deepEqual(Object.keys(noCreeps.rooms).sort(), ["W11N11", "W11N12"]);
    assert.equal(noCreeps.rooms.W11N11.remote, "W11N12");
    assert.equal(noCreeps.rooms.W11N11.far, undefined, "unimported W1N10 must be dropped");
    assert.deepEqual(noCreeps.creeps, {});
    assert.deepEqual(noCreeps.empire.targets, ["W11N11"]);
    assert.deepEqual(noCreeps.empire.byRoom, { W11N11: "ok" });

    // Boundary safety when both W1N1 and W1N10 are imported in the grid
    const mapWith10 = new Map([
      ["W1N1", "W11N11"],
      ["W1N2", "W11N12"],
      ["W1N10", "W11N20"],
    ]);
    const with10 = sanitizeImportedMapMemory(raw, mapWith10, { withCreeps: false });
    assert.equal(with10.rooms.W11N11.far, "W11N20", "W1N1 must not corrupt W1N10");
    assert.deepEqual(with10.empire.targets, ["W11N11", "W11N20"]);
    assert.deepEqual(with10.empire.byRoom, { W11N11: "ok", W11N20: "keep-unchanged" });

    const withCreeps = sanitizeImportedMapMemory(raw, map, {
      withCreeps: true,
      importedCreepNames: new Set(["harv_W11N11"]),
    });
    assert.deepEqual(Object.keys(withCreeps.creeps), ["harv_W11N11"]);
    assert.equal(withCreeps.creeps.harv_W11N11.room, "W11N11");
    assert.equal(withCreeps.creeps.harv_W11N11.other, undefined);

    // End-to-end importMapFromScreeps withMemory: true
    const dir = mkdtempSync(join(tmpdir(), "simlab-r10-c2-"));
    const prevToken = process.env.SCREEPS_TOKEN;
    process.env.SCREEPS_TOKEN = "mock-token-r10-c2";
    try {
      const plain = "0".repeat(2500);
      const mockFetch = (async (url: unknown) => {
        const s = String(url);
        if (s.includes("/api/auth/me")) {
          return { ok: true, status: 200, text: async () => "", json: async () => ({ _id: "u_self" }) };
        }
        if (s.includes("/api/user/memory")) {
          return { ok: true, status: 200, text: async () => "", json: async () => ({ data: JSON.stringify(raw) }) };
        }
        if (s.includes("/api/game/room-terrain")) {
          return { ok: true, status: 200, text: async () => "", json: async () => ({ terrain: [{ terrain: plain }] }) };
        }
        if (s.includes("/api/game/room-objects")) {
          if (s.includes("room=W1N1")) {
            return {
              ok: true,
              status: 200,
              text: async () => "",
              json: async () => ({
                objects: [
                  { type: "controller", x: 10, y: 10, user: "u_self", level: 3 },
                  {
                    type: "creep",
                    name: "harv_W1N1",
                    x: 11,
                    y: 10,
                    user: "u_self",
                    body: [{ type: "work", hits: 100 }, { type: "move", hits: 100 }],
                    hits: 200,
                    hitsMax: 200,
                  },
                ],
              }),
            };
          }
          return { ok: true, status: 200, text: async () => "", json: async () => ({ objects: [] }) };
        }
        return { ok: false, status: 404, text: async () => "", json: async () => ({}) };
      }) as unknown as typeof fetch;

      const imp = await importMapFromScreeps({
        center: "W1N1",
        size: 1,
        shard: "shard3",
        neutralId: "imp-c2",
        outDir: join(dir, "imp-c2"),
        apiCacheDir: join(dir, "api-cache"),
        rateMs: 0,
        withMemory: true,
        withCreeps: true,
        fetchImpl: mockFetch,
      });
      assert.ok(imp.memoryPath);
      const published = JSON.parse(readFileSync(imp.memoryPath!, "utf8"));
      assert.deepEqual(Object.keys(published.rooms), [imp.manifest.center]);
      assert.ok(!JSON.stringify(published).includes("drop-me"));
      assert.ok(!JSON.stringify(published).includes('"W1N1"'));
      assert.ok(!JSON.stringify(published).includes("W1N10"), "unimported W1N10 must be stripped from published memory.json");
      assert.deepEqual(Object.keys(published.creeps), [`harv_${imp.manifest.center}`]);

      // Verify seats[].memoryFile loads and merges beneath inline initialMemory
      const memFile = join(dir, "seat-mem.json");
      writeFileSync(memFile, JSON.stringify({ fromFile: 1, shared: "file" }), "utf8");
      const botFile = join(dir, "mem-bot.js");
      writeFileSync(
        botFile,
        `module.exports.loop = function () { Memory.seen = { fromFile: Memory.fromFile, shared: Memory.shared, hasRooms: Boolean(Memory.rooms) }; };`,
        "utf8",
      );
      const spec = await resolveScenarioSpec(
        {
          name: "r10-c2-seat-mem",
          goal: "economy",
          maxTicks: 2,
          executionMode: "fast",
          roomSpecs: [{ kind: "map", mapId: imp.manifest.mapId, mapsDir: join(dir) }],
          seats: [{ id: "self", bot: botFile, roomName: imp.manifest.center, memoryFile: memFile, initialMemory: { shared: "inline" } }],
          events: [{ tick: 2, kind: "console", seat: "self", console: "JSON.stringify(Memory.seen)" }],
        } as any,
        { baseDir: dir },
      );
      assert.deepEqual(spec.factions[0].initialMemory, { fromFile: 1, shared: "inline" });
      assert.equal((spec.factions[0].initialMemory as any).rooms, undefined, "explicit memoryFile must suppress imported map memory auto-attach");
      const memRes = await runMatch(spec);
      assert.equal(memRes.botErrors.length, 0, JSON.stringify(memRes.botErrors));
      const seenEv = memRes.consoleResults?.find((c) => c.seat === "self");
      assert.ok(seenEv && seenEv.ok, JSON.stringify(seenEv));
      assert.deepEqual(JSON.parse(String(seenEv.value)), { fromFile: 1, shared: "inline", hasRooms: false });
    } finally {
      if (prevToken === undefined) delete process.env.SCREEPS_TOKEN;
      else process.env.SCREEPS_TOKEN = prevToken;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Review 10 Control 3 — seats[].cpu { limit, bucket } and mean/p95/worst stats", () => {
  it("validates cpu bounds/conflicts and records per-seat mean, p95, worst, bucket, and CLI JSON output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r10-c3-"));
    try {
      const botPath = join(dir, "cpu-bot.js");
      writeFileSync(
        botPath,
        `module.exports.loop = function () {
          if (!Memory.cpuInit) {
            Memory.cpuInit = { limit: Game.cpu.limit, bucket: Game.cpu.bucket, tickLimit: Game.cpu.tickLimit };
          }
          // Generate variable CPU work via harmless Memory serialization
          const x = Game.rooms.W2N2 ? Game.rooms.W2N2.find(FIND_STRUCTURES) : [];
          Memory.n = (Memory.n || 0) + x.length;
        };`,
        "utf8",
      );

      // Validation errors
      await assert.rejects(() =>
        resolveScenarioSpec({
          name: "bad-limit",
          seats: [{ id: "blue", bot: botPath, cpu: { limit: 0 } }],
        }),
      );
      await assert.rejects(() =>
        resolveScenarioSpec({
          name: "bad-bucket",
          seats: [{ id: "blue", bot: botPath, cpu: { bucket: 10001 } }],
        }),
      );
      await assert.rejects(() =>
        resolveScenarioSpec({
          name: "conflict-limit",
          seats: [{ id: "blue", bot: botPath, cpuLimit: 20, cpu: { limit: 30 } }],
        }),
      );
      await assert.rejects(() =>
        resolveScenarioSpec({
          name: "conflict-bot",
          seats: [{ id: "blue", bot: botPath, botPath: "other.js" }],
        }),
      );
      await assert.rejects(() =>
        resolveScenarioSpec({
          name: "conflict-mem",
          seats: [{ id: "blue", bot: botPath, memoryFile: "a.json", initialMemoryFile: "b.json" }],
        }),
      );

      const spec = await resolveScenarioSpec({
        name: "r10-c3-cpu",
        goal: "arena",
        maxTicks: 10,
        executionMode: "vm",
        cpuMode: "model",
        measures: [
          "worstCpuMs",
          "cpuBySeat.blue.p95",
          "seatStats.red.cpu.limit",
          "seatStats.blue.minBucket",
          "defenderCpu.p95",
        ],
        roomSpecs: [{ kind: "generated", roomName: "W2N2", seed: 5, ownerId: "blue", rcl: 1 }],
        seats: [
          { id: "blue", bot: botPath, roomName: "W2N2", cpu: { limit: 15, bucket: 4000 } },
          { id: "red", bot: botPath, roomName: "W2N2", cpu: { limit: 35, bucket: 8000 } },
        ],
      });

      const res = await runMatch(spec);
      assert.equal(res.botErrors.length, 0, JSON.stringify(res.botErrors));
      assert.equal(res.cpuBySeat.blue.limit, 15);
      assert.equal(res.cpuBySeat.blue.initialBucket, 4000);
      assert.equal(res.cpuBySeat.red.limit, 35);
      assert.equal(res.cpuBySeat.red.initialBucket, 8000);
      assert.ok(res.cpuBySeat.blue.finalBucket >= 4000, "bucket increases under low CPU usage");
      assert.ok(res.cpuBySeat.blue.worst >= res.cpuBySeat.blue.p95);
      assert.ok(res.cpuBySeat.blue.p95 >= 0);
      assert.deepEqual(res.seatStats.blue.cpu, res.cpuBySeat.blue);
      assert.equal(res.seatStats.blue.cpuLimit, 15);
      assert.equal(res.seatStats.blue.worstCpu, res.cpuBySeat.blue.worst);
      assert.equal(res.worstCpuMs, res.cpuBySeat.blue.worst);
      assert.equal(res.measuredValues?.worstCpuMs, res.worstCpuMs);
      assert.equal(res.measuredValues?.["cpuBySeat.blue.p95"], res.cpuBySeat.blue.p95);
      assert.equal(res.measuredValues?.["seatStats.red.cpu.limit"], 35);
      assert.equal(res.measuredValues?.["seatStats.blue.minBucket"], res.cpuBySeat.blue.minBucket);
      assert.equal(res.measuredValues?.["defenderCpu.p95"], res.defenderCpu?.p95);

      // Verify CLI --json topRuns[] surfaces p95CpuMs, worstCpuMs, and cpuBySeat
      const scenPath = join(dir, "scen.json");
      const dbPath = join(dir, "db.sqlite");
      writeFileSync(
        scenPath,
        JSON.stringify({
          name: "r10-c3-cli",
          goal: "economy",
          maxTicks: 5,
          executionMode: "fast",
          roomSpecs: [{ kind: "generated", roomName: "W2N2", seed: 5, ownerId: "blue", rcl: 1 }],
          seats: [{ id: "blue", bot: botPath, roomName: "W2N2", cpu: { limit: 12, bucket: 3000 } }],
        }),
        "utf8",
      );
      const proc = runCli(["run", scenPath, "--mode", "fast", "--json", "--db", dbPath]);
      assert.equal(proc.status, 0, proc.stderr);
      const json = JSON.parse(proc.stdout);
      const run0 = json.topRuns[0];
      assert.equal(run0.cpuBySeat?.blue?.limit, 12);
      assert.equal(run0.cpuBySeat?.blue?.initialBucket, 3000);
      assert.equal(typeof run0.p95CpuMs, "number");
      assert.equal(typeof run0.worstCpuMs, "number");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
