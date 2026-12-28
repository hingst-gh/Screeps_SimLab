// sim/tests/review8-faults.test.ts — Regression tests for Review 8 Faults 1–8.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadSnapshotFile } from "../engine/snapshot.ts";
import { encodeTerrain, type RoomBlueprint } from "../maps/mapGenerator.ts";
import { runMatch } from "../runner/matchRunner.ts";
import { runMatrix } from "../runner/matrixRunner.ts";
import { loadReplayFile, reconstructFrameState } from "../runner/recorder.ts";
import { extractMeasures, resolveScenarioSpec } from "../scenarios/loader.ts";
import type { ScenarioSpec } from "../scenarios/types.ts";

function makeOpenBlueprint(
  roomName: string,
  structures: RoomBlueprint["structures"] = [],
  sources: RoomBlueprint["sources"] = [{ x: 10, y: 10, energyCapacity: 3000 }],
): RoomBlueprint {
  return {
    roomName,
    roomType: "normal",
    terrainEncoded: encodeTerrain(new Uint8Array(2500)),
    sources,
    minerals: [],
    structures,
  };
}

function runCli(args: string[], cwd = resolve(".")) {
  return spawnSync(process.execPath, ["--no-warnings", "sim/cli.ts", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
  });
}

describe("Review 8 Faults 1–8", () => {
  it("F1: rejects unknown CLI flags, scenario fields, and matrix keys with nearest suggestions", async () => {
    const imp = runCli(["import-room", "W1N1", "--out", "/tmp/unused"]);
    assert.notEqual(imp.status, 0);
    assert.match(imp.stderr, /--out/);
    assert.match(imp.stderr, /--out-dir/);

    const badRun = runCli(["run", "economy", "--tickz", "10"]);
    assert.notEqual(badRun.status, 0);
    assert.match(badRun.stderr, /--tickz/);
    assert.match(badRun.stderr, /--ticks/);

    await assert.rejects(
      () =>
        resolveScenarioSpec({
          name: "bad-creep",
          roomSpecs: [{ kind: "generated", roomName: "W2N2", seed: 1, ownerId: "blue", rcl: 1 }],
          seats: [{ id: "blue", username: "B", kind: "scripted", behavior: "tower_only", roomName: "W2N2" }],
          creeps: [
            { name: "c1", ownerId: "blue", roomName: "W2N2", x: 25, y: 25, body: ["move"], bogusField: 123 } as any,
          ],
        } as any),
      /creeps\[0\]\.bogusField/,
    );

    await assert.rejects(
      () =>
        resolveScenarioSpec({
          name: "bad-seat",
          roomSpecs: [{ kind: "generated", roomName: "W2N2", seed: 1, ownerId: "blue", rcl: 1 }],
          factions: [{ id: "blue", username: "B", kind: "cjs", botPth: "x.js" } as any],
        } as any),
      /factions\[0\]\.botPth.*botPath/,
    );

    await assert.rejects(
      () =>
        resolveScenarioSpec({
          name: "bad-top",
          maxTickz: 50,
          roomSpecs: [{ kind: "generated", roomName: "W2N2", seed: 1, ownerId: "blue", rcl: 1 }],
          seats: [{ id: "blue", username: "B", kind: "scripted", behavior: "tower_only", roomName: "W2N2" }],
        } as any),
      /maxTickz.*maxTicks/,
    );

    const dir = mkdtempSync(join(tmpdir(), "simlab-f1-"));
    try {
      const matPath = join(dir, "bad-matrix.json");
      writeFileSync(
        matPath,
        JSON.stringify({
          name: "bad-mat",
          bogusAxisKey: true,
          baseScenario: {
            name: "base",
            roomSpecs: [{ kind: "generated", roomName: "W2N2", seed: 1, ownerId: "blue", rcl: 1 }],
            seats: [{ id: "blue", username: "B", kind: "scripted", behavior: "tower_only", roomName: "W2N2" }],
          },
          axes: [{ name: "seed", path: "seed", values: [1] }],
        }),
        "utf8",
      );
      await assert.rejects(() => runMatrix(matPath, { dbPath: join(dir, "m.sqlite"), quiet: true }), /bogusAxisKey/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("F2: keeps fast-mode --json stdout valid, populates botConsoleBySeat + consoleResults.logs, and writes --console-out", () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-f2-"));
    try {
      const botFile = join(dir, "bot.js");
      writeFileSync(
        botFile,
        `module.exports.loop = function () {
          if (Game.time === 1) {
            console.log("bot-line");
            globalThis.console.log("global-line");
          }
        };`,
        "utf8",
      );
      const scenFile = join(dir, "scen.json");
      writeFileSync(
        scenFile,
        JSON.stringify({
          name: "f2-console",
          goal: "economy",
          maxTicks: 5,
          executionMode: "fast",
          roomSpecs: [{ kind: "generated", roomName: "W2N2", seed: 11, ownerId: "blue", rcl: 1 }],
          seats: [{ id: "blue", username: "Blue", kind: "cjs", botPath: botFile, roomName: "W2N2" }],
          events: [{ tick: 2, kind: "console", seat: "blue", console: 'console.log("from-event"); 42;' }],
        }),
        "utf8",
      );
      const dbFile = join(dir, "db.sqlite");
      const outTxt = join(dir, "console.txt");
      const outJson = join(dir, "console.json");

      const proc = runCli(["run", scenFile, "--mode", "fast", "--json", "--db", dbFile, "--console-out", outTxt]);
      assert.equal(proc.status, 0, proc.stderr);
      const parsed = JSON.parse(proc.stdout);
      const run0 = parsed.topRuns[0];
      const botTexts = (run0.botConsoleBySeat?.blue?.lines ?? []).map((l: any) => l.text);
      assert.ok(botTexts.some((t: string) => t.includes("bot-line")), `missing bot-line in ${JSON.stringify(botTexts)}`);
      assert.ok(botTexts.some((t: string) => t.includes("global-line")), `missing global-line in ${JSON.stringify(botTexts)}`);
      const evLogs = (run0.consoleResults?.[0]?.logs ?? []).map((l: any) => l.text);
      assert.ok(evLogs.some((t: string) => t.includes("from-event")), `missing from-event in ${JSON.stringify(evLogs)}`);
      assert.equal(run0.consoleResults?.[0]?.value, 42);

      const txt = readFileSync(outTxt, "utf8");
      assert.match(txt, /bot-line/);
      assert.match(txt, /global-line/);
      assert.match(txt, /from-event/);

      const proc2 = runCli(["run", scenFile, "--mode", "fast", "--json", "--db", dbFile, "--console-out", outJson]);
      assert.equal(proc2.status, 0, proc2.stderr);
      const cJson = JSON.parse(readFileSync(outJson, "utf8"));
      assert.ok(cJson.runs[0].botConsoleBySeat.blue.lines.some((l: any) => l.text.includes("bot-line")));
      assert.ok(cJson.runs[0].consoleResults[0].logs.some((l: any) => l.text.includes("from-event")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("F3: splits creep losses into killed, expired, and recycled while keeping totals", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-f3-"));
    try {
      const redBot = join(dir, "red.js");
      writeFileSync(
        redBot,
        `module.exports.loop = function () {
          const r = Game.creeps.recy_me;
          if (r && Game.time === 1) r.suicide();
        };`,
        "utf8",
      );
      const blueBot = join(dir, "blue.js");
      writeFileSync(
        blueBot,
        `module.exports.loop = function () {
          const room = Game.rooms.W2N2;
          if (!room) return;
          const towers = room.find(FIND_MY_STRUCTURES, { filter: { structureType: STRUCTURE_TOWER } });
          const target = room.find(FIND_HOSTILE_CREEPS).find((c) => c.name === "kill_me");
          if (towers[0] && target) towers[0].attack(target);
        };`,
        "utf8",
      );
      // Use direct world simulation via runMatch with 3 red creeps: killed by tower, expired via TTL, suicided by bot.
      const spec: ScenarioSpec = {
        name: "f3-losses",
        suite: "test",
        variantLabel: "f3",
        subtitle: "f3",
        roomName: "W2N2",
        seed: 19,
        maxTicks: 10,
        goal: "defense",
        executionMode: "vm",
        rooms: [
          makeOpenBlueprint("W2N2", [
            { structureType: "controller", x: 25, y: 12, ownerId: "blue", level: 4 },
            { structureType: "spawn", x: 25, y: 20, ownerId: "blue", name: "S1" },
            { structureType: "tower", x: 25, y: 25, ownerId: "blue", store: { energy: 1000 } },
          ]),
        ],
        factions: [
          { id: "blue", username: "Blue", kind: "cjs", botPath: blueBot, roomName: "W2N2" },
          { id: "red", username: "Red", kind: "cjs", botPath: redBot },
        ],
        creeps: [
          { name: "kill_me", ownerId: "red", roomName: "W2N2", x: 26, y: 25, body: ["move"] },
          { name: "recy_me", ownerId: "red", roomName: "W2N2", x: 40, y: 40, body: ["move"] },
          { name: "age_me", ownerId: "red", roomName: "W2N2", x: 42, y: 42, body: ["move"] },
        ],
        events: [
          {
            tick: 2,
            kind: "console",
            seat: "red",
            // Drop age_me TTL to 1 using a direct game API? Not exposed to bot; test TTL via engine directly below.
            console: "0",
          },
        ],
        endConditions: { maxTicks: 10, disableEarlyStop: true },
      };
      const res = await runMatch(spec);
      assert.equal(res.seatStats.red.creepsKilled, 1, JSON.stringify(res.seatStats.red));
      assert.equal(res.seatStats.red.creepsRecycled, 1, JSON.stringify(res.seatStats.red));

      // Also verify TTL=1 expiry directly on resolveTick alongside killed + recycled.
      const { createFactionState, createWorldState, spawnCreepRecord } = await import("../engine/worldState.ts");
      const { loadRoomBlueprint } = await import("../maps/mapGenerator.ts");
      const { resolveTick } = await import("../engine/tickResolver.ts");
      const w = createWorldState(7, { enableInvaders: false, enableKeepers: false, enableDecay: false });
      w.factions.blue = createFactionState("blue", "Blue");
      w.factions.red = createFactionState("red", "Red");
      loadRoomBlueprint(
        w,
        makeOpenBlueprint("W2N2", [{ structureType: "tower", x: 25, y: 25, ownerId: "blue", store: { energy: 500 } }]),
      );
      const cKill = spawnCreepRecord(w, { name: "k", ownerId: "red", pos: { x: 26, y: 25, roomName: "W2N2" }, body: ["move"] });
      const cExp = spawnCreepRecord(w, { name: "e", ownerId: "red", pos: { x: 35, y: 35, roomName: "W2N2" }, body: ["move"] });
      cExp.ticksToLive = 1;
      const cRec = spawnCreepRecord(w, { name: "r", ownerId: "red", pos: { x: 40, y: 40, roomName: "W2N2" }, body: ["move"] });
      const tower = Object.values(w.structures).find((s) => s.structureType === "tower")!;
      w.intents.push({ factionId: "blue", kind: "tower_attack", actorId: tower.id, args: { targetId: cKill.id }, seq: w.intentSeq++ });
      w.intents.push({ factionId: "red", kind: "suicide", actorId: cRec.id, args: {}, seq: w.intentSeq++ });
      resolveTick(w);
      const led = w.factions.red.ledger;
      assert.equal(led.creepsKilled, 1);
      assert.equal(led.creepsExpired, 1);
      assert.equal(led.creepsRecycled, 1);
      assert.equal(led.creepsLost, led.creepsKilled + led.creepsExpired + led.creepsRecycled);
      assert.equal(led.creepsLost, 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("F4: records full creep body once in creepDefs while frames keep live part counts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-f4-"));
    try {
      const blueBot = join(dir, "blue.js");
      writeFileSync(
        blueBot,
        `module.exports.loop = function () {
          const room = Game.rooms.W2N2;
          const towers = room ? room.find(FIND_MY_STRUCTURES, { filter: { structureType: STRUCTURE_TOWER } }) : [];
          const victim = room ? room.find(FIND_HOSTILE_CREEPS).find((c) => c.name === "builder_v") : null;
          if (towers[0] && victim && Game.time === 1) towers[0].attack(victim);
        };`,
        "utf8",
      );
      const recPath = join(dir, "f4.jsonl.gz");
      const spec: ScenarioSpec = {
        name: "f4-body",
        suite: "test",
        variantLabel: "f4",
        subtitle: "f4",
        roomName: "W2N2",
        seed: 23,
        maxTicks: 4,
        goal: "defense",
        executionMode: "fast",
        rooms: [
          makeOpenBlueprint("W2N2", [
            { structureType: "controller", x: 25, y: 12, ownerId: "blue", level: 4 },
            { structureType: "tower", x: 25, y: 25, ownerId: "blue", store: { energy: 1000 } },
          ]),
        ],
        factions: [
          { id: "blue", username: "Blue", kind: "cjs", botPath: blueBot, roomName: "W2N2" },
          { id: "red", username: "Red", kind: "scripted", behavior: "tower_only" },
        ],
        // 300 max hits: 100 work + 100 carry + 100 move. Tower at distance 15 deals ~300? Wait: at distance 1, 600 kills it!
        // Use 5 parts (500 hits): distance 15 tower deals 300 -> wait, use 4 parts (400 hits) at distance 15:
        // linear tower falloff: range 5 -> 600, range 20 -> 150. At range 15: 600 - 450*(10/15)=300 dmg -> 100 hits left (only last part alive)!
        creeps: [
          { name: "builder_v", ownerId: "red", roomName: "W2N2", x: 40, y: 25, body: ["work", "work", "carry", "move"] },
        ],
        endConditions: { maxTicks: 4, disableEarlyStop: true },
      };
      await runMatch(spec, { record: { path: recPath } });
      const loaded = loadReplayFile(recPath);
      const defs = Object.values(loaded.creepDefs);
      const vDef = defs.find((d) => d.name === "builder_v");
      assert.ok(vDef, "builder_v creepDef missing");
      assert.equal(vDef.fullBody.work, 2);
      assert.equal(loaded.frames.filter((f) => f.creepDefs?.some((d) => d.name === "builder_v")).length, 1);

      const frame0 = reconstructFrameState(loaded, 0);
      const c0 = frame0.creeps.find((c) => c.name === "builder_v");
      assert.ok(c0, "builder_v missing in frame 0");
      assert.equal(c0.fullBody?.work, 2);
      assert.equal(c0.body.work ?? 0, 0, `expected WORK parts destroyed, got ${JSON.stringify(c0.body)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("F5: splits tower energy spent into attack, heal, and repair matching total", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-f5-"));
    try {
      const botFile = join(dir, "tower.js");
      writeFileSync(
        botFile,
        `module.exports.loop = function () {
          const room = Game.rooms.W2N2;
          if (!room) return;
          const towers = room.find(FIND_MY_STRUCTURES, { filter: { structureType: STRUCTURE_TOWER } });
          if (!towers[0]) return;
          const enemy = room.find(FIND_HOSTILE_CREEPS).find((c) => c.name === "enemy");
          if (Game.time === 1 && enemy) towers[0].attack(enemy);
          if (Game.time === 2 && Game.creeps.ally) towers[0].heal(Game.creeps.ally);
          if (Game.time === 3) {
            const road = room.find(FIND_STRUCTURES, { filter: (s) => s.structureType === STRUCTURE_ROAD && s.hits < s.hitsMax })[0];
            if (road) towers[0].repair(road);
          }
        };`,
        "utf8",
      );
      const spec: ScenarioSpec = {
        name: "f5-tower",
        suite: "test",
        variantLabel: "f5",
        subtitle: "f5",
        roomName: "W2N2",
        seed: 29,
        maxTicks: 5,
        goal: "defense",
        executionMode: "fast",
        rooms: [
          makeOpenBlueprint("W2N2", [
            { structureType: "controller", x: 25, y: 12, ownerId: "blue", level: 4 },
            { structureType: "spawn", x: 25, y: 20, ownerId: "blue", name: "S1" },
            { structureType: "tower", x: 25, y: 25, ownerId: "blue", store: { energy: 1000 } },
            { structureType: "road", x: 26, y: 25, hits: 1000, hitsMax: 5000 },
          ]),
        ],
        factions: [
          { id: "blue", username: "Blue", kind: "cjs", botPath: botFile, roomName: "W2N2" },
          { id: "red", username: "Red", kind: "scripted", behavior: "tower_only" },
        ],
        creeps: [
          { name: "enemy", ownerId: "red", roomName: "W2N2", x: 30, y: 25, body: ["tough", "tough", "tough", "tough", "tough", "tough", "move"] },
          { name: "ally", ownerId: "blue", roomName: "W2N2", x: 24, y: 25, body: ["move", "move"] },
        ],
        endConditions: { maxTicks: 5, disableEarlyStop: true },
      };
      const res = await runMatch(spec);
      const bs = res.seatStats.blue;
      assert.equal(bs.towerAttackEnergy, 10);
      assert.equal(bs.towerHealEnergy, 10);
      assert.equal(bs.towerRepairEnergy, 10);
      assert.equal(bs.towerEnergySpent, bs.towerAttackEnergy + bs.towerHealEnergy + bs.towerRepairEnergy);
      assert.equal(res.blueTowerAttackEnergy, 10);
      assert.equal(res.blueTowerHealEnergy, 10);
      assert.equal(res.blueTowerRepairEnergy, 10);
      assert.equal(res.blueTowerEnergy, 30);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("F6: validates measures strictly, exposes measures CLI catalog, and supports per-seat metrics", async () => {
    const cliMeas = runCli(["measures", "--json"]);
    assert.equal(cliMeas.status, 0, cliMeas.stderr);
    const catalog = JSON.parse(cliMeas.stdout);
    assert.ok(Array.isArray(catalog.measures) && catalog.measures.length > 20);
    assert.ok(catalog.measures.some((m: any) => m.name === "stateHash" && m.description));
    assert.ok(catalog.seatFields.some((f: any) => f.name === "seatStats.<seat>.rclReached"));

    await assert.rejects(
      () =>
        resolveScenarioSpec({
          name: "bad-m",
          roomSpecs: [{ kind: "generated", roomName: "W2N2", seed: 1, ownerId: "blue", rcl: 1 }],
          seats: [{ id: "blue", username: "B", kind: "scripted", behavior: "tower_only", roomName: "W2N2" }],
          measures: ["noSuchMeasure"],
        }),
      /Unknown measure 'noSuchMeasure'/,
    );

    const badCli = runCli(["run", "economy", "--measures", "rclReached,", "--limit", "1", "--ticks", "1"]);
    assert.notEqual(badCli.status, 0);
    assert.match(badCli.stderr, /Empty measure name/);

    const dir = mkdtempSync(join(tmpdir(), "simlab-f6-"));
    try {
      const matPath = join(dir, "bad-m-mat.json");
      writeFileSync(
        matPath,
        JSON.stringify({
          name: "bad-m",
          baseScenario: {
            name: "base",
            roomSpecs: [{ kind: "generated", roomName: "W2N2", seed: 1, ownerId: "blue", rcl: 1 }],
            seats: [{ id: "blue", username: "B", kind: "scripted", behavior: "tower_only", roomName: "W2N2" }],
          },
          axes: [{ name: "seed", path: "seed", values: [1] }],
          measures: ["totallyUnknown"],
        }),
        "utf8",
      );
      await assert.rejects(() => runMatrix(matPath, { dbPath: join(dir, "m.sqlite"), quiet: true }), /Unknown measure 'totallyUnknown'/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const spec: ScenarioSpec = {
      name: "f6-seat",
      suite: "test",
      variantLabel: "f6",
      subtitle: "f6",
      roomName: "W2N2",
      seed: 12,
      maxTicks: 5,
      goal: "arena",
      executionMode: "fast",
      rooms: [
        makeOpenBlueprint("W2N2", [{ structureType: "controller", x: 25, y: 12, ownerId: "blue", level: 3 }]),
        makeOpenBlueprint("W3N2", [{ structureType: "controller", x: 25, y: 12, ownerId: "red", level: 5 }]),
      ],
      factions: [
        { id: "blue", username: "Blue", kind: "scripted", behavior: "tower_only", roomName: "W2N2" },
        { id: "red", username: "Red", kind: "scripted", behavior: "tower_only", roomName: "W3N2" },
      ],
      creeps: [],
      measures: [
        "seatStats.blue.rclReached",
        "seatStats.red.rclReached",
        "seatStats.red.energyHarvested",
        "seatStats.red.damageDealt",
        "seatStats.red.damageTaken",
      ],
    };
    const res = await runMatch(spec);
    assert.equal(res.measuredValues?.["seatStats.blue.rclReached"], 3);
    assert.equal(res.measuredValues?.["seatStats.red.rclReached"], 5);
    assert.equal(res.measuredValues?.["seatStats.red.energyHarvested"], 0);
    assert.equal(res.measuredValues?.["seatStats.red.damageDealt"], 0);
    assert.equal(res.measuredValues?.["seatStats.red.damageTaken"], 0);
    assert.throws(() => extractMeasures(res, ["seatStats.ghost.rclReached"]), /Unknown seat 'ghost'/);
    assert.throws(() => extractMeasures(res, [""]), /Empty measure name/);
  });

  it("F7: saveState + fromState reproduces exact stateHash of straight N+M run in fast and vm modes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-f7-"));
    try {
      const botFile = join(dir, "rng-bot.js");
      writeFileSync(
        botFile,
        `module.exports.loop = function () {
          if (Memory.vals === undefined) Memory.vals = [];
          Memory.vals.push(Math.floor(Math.random() * 100000));
          const room = Game.rooms.W2N2;
          const sp = room && room.find(FIND_MY_SPAWNS)[0];
          if (sp && !sp.spawning && Object.keys(Game.creeps).length === 0) {
            sp.spawnCreep([MOVE, WORK], "h1");
          }
        };`,
        "utf8",
      );

      for (const mode of ["fast", "vm"] as const) {
        const snapPath = join(dir, `snap-${mode}.json`);
        const base: ScenarioSpec = {
          name: `f7-${mode}`,
          suite: "test",
          variantLabel: mode,
          subtitle: mode,
          roomName: "W2N2",
          seed: 1337,
          maxTicks: 30,
          goal: "economy",
          executionMode: mode,
          rooms: [
            makeOpenBlueprint("W2N2", [
              { structureType: "controller", x: 25, y: 12, ownerId: "blue", level: 2 },
              { structureType: "spawn", x: 25, y: 20, ownerId: "blue", name: "S1", store: { energy: 300 } },
            ]),
          ],
          factions: [{ id: "blue", username: "Blue", kind: "cjs", botPath: botFile, roomName: "W2N2" }],
          creeps: [],
          measures: ["stateHash"],
        };
        const straight = await runMatch(base);
        const firstHalf = await runMatch({ ...base, maxTicks: 15, saveState: { path: snapPath } });
        const snap = loadSnapshotFile(snapPath);
        assert.notEqual(snap.rngState, snap.seed, `expected rngState to advance in ${mode} mode`);
        const secondHalf = await runMatch({ ...base, maxTicks: 15, fromState: snapPath });

        assert.equal(firstHalf.ticksRun + secondHalf.ticksRun, straight.ticksRun);
        assert.equal(secondHalf.stateHash, straight.stateHash, `stateHash mismatch in ${mode} mode`);
        assert.equal(secondHalf.measuredValues?.stateHash, straight.stateHash);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("F8: writes gzip replay honoring recordFrom, recordTo, recordEvery, and recordRooms", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-f8-"));
    try {
      const rawRecPath = join(dir, "window.jsonl");
      const spec = await resolveScenarioSpec({
        name: "f8-window",
        goal: "economy",
        seed: 55,
        maxTicks: 25,
        record: rawRecPath,
        recordFrom: 5,
        recordTo: 20,
        recordEvery: 5,
        recordRooms: ["W2N2"],
        roomSpecs: [
          { kind: "generated", roomName: "W2N2", seed: 55, ownerId: "blue", rcl: 1 },
          { kind: "generated", roomName: "W3N2", seed: 56, ownerId: "red", rcl: 1 },
        ],
        seats: [
          { id: "blue", username: "B", kind: "scripted", behavior: "tower_only", roomName: "W2N2" },
          { id: "red", username: "R", kind: "scripted", behavior: "tower_only", roomName: "W3N2" },
        ],
      });
      const res = await runMatch(spec);
      assert.ok(res.recordPath && res.recordPath.endsWith(".gz"), `expected .gz path, got ${res.recordPath}`);
      assert.ok(existsSync(res.recordPath));
      const bytes = readFileSync(res.recordPath);
      assert.equal(bytes[0], 0x1f);
      assert.equal(bytes[1], 0x8b);

      const loaded = loadReplayFile(res.recordPath);
      const ticks = loaded.frames.map((f) => f.tick);
      assert.deepEqual(ticks, [5, 10, 15, 20]);
      assert.deepEqual(loaded.header.rooms, ["W2N2"]);
      for (const f of loaded.frames) {
        assert.deepEqual(f.rooms, ["W2N2"]);
      }
      const reconstructed = reconstructFrameState(loaded, 1);
      assert.equal(reconstructed.tick, 10);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
