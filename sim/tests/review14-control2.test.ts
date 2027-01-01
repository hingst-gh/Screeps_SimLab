import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { simTickToDate, simTickToEpochMs } from "../engine/worldState.ts";
import { runMatch } from "../runner/matchRunner.ts";
import { loadScenarioFile } from "../scenarios/loader.ts";
import { generateStandardRoom } from "../maps/mapGenerator.ts";
import { createDeterministicDateConstructor } from "../runtime/botDrivers.ts";

describe("Review 14 Control 2 — F1, F2, F4", () => {
  it("F1: controller sign.datetime is derived deterministically from simulated tick and passes run --repeat 2", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "simlab-r14-f1-"));
    try {
      const botPath = join(tmp, "signer.js");
      writeFileSync(
        botPath,
        `module.exports.loop = function() {
          const c = Game.creeps.signer;
          const room = Game.rooms.W2N2;
          if (c && room && room.controller && !room.controller.sign) {
            c.signController(room.controller, "deterministic sign");
          }
          if (room && room.controller && room.controller.sign) {
            Memory.signIso = room.controller.sign.datetime instanceof Date
              ? room.controller.sign.datetime.toISOString()
              : String(room.controller.sign.datetime);
            Memory.signTick = room.controller.sign.time;
          }
        };`,
        "utf8",
      );
      const bp = generateStandardRoom("W2N2", 42, "blue", 2);
      const ctrl = bp.structures.find((s) => s.structureType === "controller")!;
      const scenPath = join(tmp, "scen.json");
      const snapPath = join(tmp, "state.json");
      writeFileSync(
        scenPath,
        JSON.stringify({
          name: "f1-sign",
          maxTicks: 4,
          seed: 42,
          executionMode: "vm",
          rooms: [bp],
          seats: [{ id: "blue", roomName: "W2N2", botPath }],
          creeps: [
            {
              name: "signer",
              ownerId: "blue",
              roomName: "W2N2",
              x: Math.min(48, Math.max(1, ctrl.x + 1)),
              y: ctrl.y,
              body: ["move"],
            },
          ],
          saveState: { path: snapPath },
        }),
        "utf8",
      );

      const dbPath = join(tmp, "sim.sqlite");
      const cli = spawnSync(
        process.execPath,
        ["--no-warnings", "sim/cli.ts", "run", scenPath, "--repeat", "2", "--workers", "1", "--db", dbPath, "--json"],
        { encoding: "utf8" },
      );
      assert.equal(cli.status, 0, cli.stderr || cli.stdout);
      const out = JSON.parse(cli.stdout);
      assert.equal(out.repeatCheck.passed, true);
      const saved = JSON.parse(readFileSync(join(tmp, "state.repeat1.json"), "utf8"));
      const mem = JSON.parse(saved.factions.blue.rawMemory);
      assert.equal(new Date(mem.signIso).toISOString(), simTickToDate(mem.signTick).toISOString());
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("F2: createDeterministicDateConstructor preserves Date behavior and deterministicClock fixes Date, heap stats, and getUsed across fast/vm/wall/isolated", async () => {
    const fixedMs = simTickToEpochMs(123);
    const DetDate = createDeterministicDateConstructor(() => fixedMs);
    assert.equal(DetDate.now(), fixedMs);
    assert.equal(new DetDate().getTime(), fixedMs);
    assert.equal(new DetDate() instanceof Date, true);
    assert.equal(new DetDate("2026-01-01T00:00:00.000Z").toISOString(), "2026-01-01T00:00:00.000Z");
    assert.equal(DetDate(), new Date(fixedMs).toUTCString());
    assert.equal(DetDate.UTC(2025, 0, 1), Date.UTC(2025, 0, 1));

    const tmp = mkdtempSync(join(tmpdir(), "simlab-r14-f2-"));
    try {
      const botPath = join(tmp, "clockbot.js");
      writeFileSync(
        botPath,
        `module.exports.loop = function() {
          const u1 = Game.cpu.getUsed();
          const u2 = Game.cpu.getUsed();
          const heap = Game.cpu.getHeapStatistics();
          Memory.now = Date.now();
          Memory.iso = new Date().toISOString();
          Memory.str = Date();
          Memory.isDate = new Date() instanceof Date;
          Memory.heapUsed = heap.used_heap_size;
          Memory.u1 = u1;
          Memory.u2 = u2;
          // Small spin so wall clock differs across ticks/runs when deterministicClock is off
          let s = 0;
          for (let i = 0; i < 50000; i++) s += i;
          Memory.spin = s;
        };`,
        "utf8",
      );
      const bp = generateStandardRoom("W2N2", 9, "blue", 1);
      const scenPath = join(tmp, "scen.json");
      writeFileSync(
        scenPath,
        JSON.stringify({
          name: "f2-clock",
          maxTicks: 3,
          seed: 9,
          executionMode: "vm",
          cpuMode: "wall",
          rooms: [bp],
          seats: [{ id: "blue", roomName: "W2N2", botPath }],
        }),
        "utf8",
      );

      // 1. Without deterministicClock: --repeat 2 must fail AND report differing state paths (<= 10) in JSON and text.
      const db1 = join(tmp, "db1.sqlite");
      const failJson = spawnSync(
        process.execPath,
        ["--no-warnings", "sim/cli.ts", "run", scenPath, "--repeat", "2", "--workers", "1", "--db", db1, "--json"],
        { encoding: "utf8" },
      );
      assert.equal(failJson.status, 1);
      const parsedFail = JSON.parse(failJson.stdout);
      assert.equal(parsedFail.repeatCheck.passed, false);
      const diffPaths = parsedFail.repeatCheck.scenarios[0].diffPaths;
      assert.ok(Array.isArray(diffPaths) && diffPaths.length > 0 && diffPaths.length <= 10);
      assert.equal(
        diffPaths.some((d: any) => d.path === "/factions/blue/rawMemory/now"),
        true,
        `Expected /factions/blue/rawMemory/now in ${JSON.stringify(diffPaths)}`,
      );
      // stateHashPayload must NOT leak into summary.topRuns
      assert.equal(parsedFail.topRuns[0].stateHashPayload, undefined);

      const failText = spawnSync(
        process.execPath,
        ["--no-warnings", "sim/cli.ts", "run", scenPath, "--repeat", "2", "--workers", "1", "--db", db1],
        { encoding: "utf8" },
      );
      assert.equal(failText.status, 1);
      assert.match(failText.stdout, /First \d+ differing state path\(s\)/);
      assert.match(failText.stdout, /\/factions\/blue\/rawMemory\/now/);

      // 2. With --deterministic-clock --deterministic-cpu-step 0.05: passes in fast and vm (and wall mode)!
      for (const mode of ["fast", "vm"] as const) {
        const dbDet = join(tmp, `det-${mode}.sqlite`);
        const beforeNow = Date.now();
        const passCli = spawnSync(
          process.execPath,
          [
            "--no-warnings",
            "sim/cli.ts",
            "run",
            scenPath,
            "--mode",
            mode,
            "--deterministic-clock",
            "--deterministic-cpu-step",
            "0.05",
            "--repeat",
            "2",
            "--workers",
            "1",
            "--db",
            dbDet,
            "--save-state",
            join(tmp, `det-${mode}.json`),
            "--json",
          ],
          { encoding: "utf8" },
        );
        const afterNow = Date.now();
        assert.ok(afterNow >= beforeNow && afterNow > simTickToEpochMs(1000), "host Date must remain real wall clock");
        assert.equal(passCli.status, 0, passCli.stderr || passCli.stdout);
        const out = JSON.parse(passCli.stdout);
        assert.equal(out.repeatCheck.passed, true);
        const saved = JSON.parse(readFileSync(join(tmp, `det-${mode}.repeat1.json`), "utf8"));
        const mem = JSON.parse(saved.factions.blue.rawMemory);
        assert.equal(mem.now, simTickToEpochMs(3));
        assert.equal(mem.iso, simTickToDate(3).toISOString());
        assert.equal(mem.str, simTickToDate(3).toUTCString());
        assert.equal(mem.isDate, true);
        assert.equal(mem.u1, 0.05);
        assert.equal(mem.u2, 0.1);
      }

      // 3. In-process FastRealmDriver leaves host Date untouched after runMatch finishes.
      const [fastSpec] = await loadScenarioFile(scenPath);
      fastSpec.executionMode = "fast";
      fastSpec.deterministicClock = true;
      fastSpec.deterministicCpuStep = 0.05;
      const beforeInProc = Date.now();
      const fastRes = await runMatch(fastSpec);
      const afterInProc = Date.now();
      assert.equal(fastRes.botErrors.length, 0);
      assert.ok(
        afterInProc >= beforeInProc && afterInProc > simTickToEpochMs(1000),
        "host Date.now() must remain real wall time after in-process FastRealmDriver",
      );

      // 4. IsolatedSeatDriver honors deterministicClock & deterministicCpuStep (unsafe-opponents allowed for temp fixture)
      const [isoSpec] = await loadScenarioFile(scenPath);
      isoSpec.deterministicClock = true;
      isoSpec.deterministicCpuStep = 0.05;
      isoSpec.unsafeOpponents = true;
      isoSpec.factions = [{ ...isoSpec.factions[0], isOpponent: true }];
      isoSpec.saveState = { path: join(tmp, "iso1.json") };
      const r1 = await runMatch(isoSpec);
      isoSpec.saveState = { path: join(tmp, "iso2.json") };
      const r2 = await runMatch(isoSpec);
      assert.equal(r1.botErrors.length, 0);
      assert.equal(r1.stateHash, r2.stateHash);
      const isoMem = JSON.parse(JSON.parse(readFileSync(join(tmp, "iso1.json"), "utf8")).factions.blue.rawMemory);
      assert.equal(isoMem.now, simTickToEpochMs(3));
      assert.equal(isoMem.u2, 0.1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("F4: --save-state-clean / omitLedger produces byte-identical snapshots, optional ledgerPath, and clean fromState resume", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "simlab-r14-f4-"));
    try {
      const botPath = join(tmp, "simple.js");
      writeFileSync(botPath, `module.exports.loop = function() { Memory.tick = Game.time; };`, "utf8");
      const bp = generateStandardRoom("W2N2", 15, "blue", 1);
      const scenPath = join(tmp, "scen.json");
      const stateBase = join(tmp, "clean.json");
      const ledgerPath = join(tmp, "clean.ledger.json");
      writeFileSync(
        scenPath,
        JSON.stringify({
          name: "f4-clean",
          maxTicks: 4,
          seed: 15,
          executionMode: "vm",
          rooms: [bp],
          seats: [{ id: "blue", roomName: "W2N2", botPath }],
          saveState: { path: stateBase, omitLedger: true, ledgerPath },
        }),
        "utf8",
      );

      const dbPath = join(tmp, "f4.sqlite");
      const cli = spawnSync(
        process.execPath,
        ["--no-warnings", "sim/cli.ts", "run", scenPath, "--repeat", "2", "--workers", "1", "--db", dbPath, "--json"],
        { encoding: "utf8" },
      );
      assert.equal(cli.status, 0, cli.stderr || cli.stdout);
      const b1 = readFileSync(join(tmp, "clean.repeat1.json"));
      const b2 = readFileSync(join(tmp, "clean.repeat2.json"));
      assert.equal(b1.length, b2.length, "clean saved states must have identical byte length");
      assert.equal(
        b1.every((byte, idx) => byte === b2[idx]),
        true,
        "clean saved states must be byte-for-byte identical",
      );
      const parsedState = JSON.parse(b1.toString("utf8"));
      assert.equal("ledger" in parsedState.factions.blue, false);

      const ledgerData = JSON.parse(readFileSync(ledgerPath, "utf8"));
      assert.equal(ledgerData.version, 1);
      assert.ok(ledgerData.ledgers.blue && typeof ledgerData.ledgers.blue.jsCpuTotalMs === "number");

      // Resuming fromState on a ledger-omitted snapshot works cleanly with fresh empty ledger.
      const [resumeSpec] = await loadScenarioFile(scenPath);
      resumeSpec.fromState = join(tmp, "clean.repeat1.json");
      resumeSpec.saveState = undefined;
      resumeSpec.maxTicks = 2;
      const resumed = await runMatch(resumeSpec);
      assert.equal(resumed.botErrors.length, 0);
      assert.equal(resumed.ticksRun, 2);

      // CLI --save-state-clean omits ledger even when scenario JSON doesn't specify omitLedger
      const cliCleanPath = join(tmp, "flag-clean.json");
      const cliClean = spawnSync(
        process.execPath,
        ["--no-warnings", "sim/cli.ts", "run", scenPath, "--save-state", cliCleanPath, "--save-state-clean", "--db", dbPath, "--json"],
        { encoding: "utf8" },
      );
      assert.equal(cliClean.status, 0, cliClean.stderr || cliClean.stdout);
      const parsedFlagClean = JSON.parse(readFileSync(cliCleanPath, "utf8"));
      assert.equal("ledger" in parsedFlagClean.factions.blue, false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
