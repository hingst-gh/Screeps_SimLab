// sim/tests/selfplay-replay.test.ts — Tests for selfplay-findings-for-gemini.md (#1-#8)
// and phase2-review5-for-gemini.md section 5 additions.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createFactionState, createWorldState, spawnCreepRecord } from "../engine/worldState.ts";
import { encodeTerrain, loadRoomBlueprint, type RoomBlueprint } from "../maps/mapGenerator.ts";
import { resolveTick } from "../engine/tickResolver.ts";
import { runMatch } from "../runner/matchRunner.ts";
import { runBatchWithPool } from "../runner/pool.ts";
import { loadReplayFile, MatchRecorder, reconstructFrameState } from "../runner/recorder.ts";
import { SimDatabase } from "../db/database.ts";
import { probeContainment } from "../runtime/containment.ts";
import { expandBodySpec } from "../scenarios/bodySpec.ts";
import type { ScenarioSpec } from "../scenarios/types.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeRoomBp(
  roomName: string,
  edges: { top?: boolean; right?: boolean; bottom?: boolean; left?: boolean },
  structures: RoomBlueprint["structures"] = [],
): RoomBlueprint {
  const t = new Uint8Array(2500);
  for (let i = 0; i < 50; i++) {
    const isEdge = i < 20 || i > 29;
    t[0 * 50 + i] = isEdge || !edges.top ? 1 : 0;
    t[49 * 50 + i] = isEdge || !edges.bottom ? 1 : 0;
    t[i * 50 + 0] = isEdge || !edges.left ? 1 : 0;
    t[i * 50 + 49] = isEdge || !edges.right ? 1 : 0;
  }
  return {
    roomName,
    roomType: "normal",
    terrainEncoded: encodeTerrain(t),
    sources: [{ x: 10, y: 10, energyCapacity: 3000 }],
    minerals: [{ x: 40, y: 40, mineralType: "H", mineralAmount: 35000, density: 2 }],
    structures,
  };
}

function makeTerrainFile(
  dir: string,
  id: string,
  edges: { top?: boolean; right?: boolean; bottom?: boolean; left?: boolean },
): string {
  const t = new Uint8Array(2500);
  for (let i = 0; i < 50; i++) {
    const isEdge = i < 20 || i > 29;
    t[0 * 50 + i] = isEdge || !edges.top ? 1 : 0;
    t[49 * 50 + i] = isEdge || !edges.bottom ? 1 : 0;
    t[i * 50 + 0] = isEdge || !edges.left ? 1 : 0;
    t[i * 50 + 49] = isEdge || !edges.right ? 1 : 0;
  }
  const p = join(dir, `${id}-terrain.json`);
  writeFileSync(p, JSON.stringify({ room: id, terrain: encodeTerrain(t) }), "utf8");
  return p;
}

describe("self-play findings & replay recorder", () => {
  it("#1: second base clears prior neighbor objects, sees energyCapacityAvailable, spawns, and rejects duplicate controllers", async () => {
    const dir = makeTempDir("simlab-sp1-");
    try {
      makeTerrainFile(dir, "map1", { top: true, right: true, bottom: true, left: true });
      makeTerrainFile(dir, "map2", { top: true, right: true, bottom: true, left: true });
      const base1 = join(dir, "base1.json");
      const base2 = join(dir, "base2.json");
      writeFileSync(
        base1,
        JSON.stringify({
          room: "map1",
          rcl: 4,
          structures: [{ type: "spawn", x: 25, y: 25, store: { energy: 300 } }],
          meta: { controller: { x: 20, y: 20 }, sources: [{ x: 10, y: 10 }] },
        }),
      );
      writeFileSync(
        base2,
        JSON.stringify({
          room: "map2",
          rcl: 4,
          structures: [{ type: "spawn", x: 25, y: 25, store: { energy: 300 } }],
          meta: { controller: { x: 30, y: 30 }, sources: [{ x: 15, y: 15 }] },
        }),
      );
      const bot = join(dir, "spawner.js");
      writeFileSync(
        bot,
        `module.exports.loop = function () {
          const sp = Object.values(Game.spawns)[0];
          if (!sp) return;
          Memory.cap = sp.room.energyCapacityAvailable;
          Memory.ctrlCount = sp.room.find(FIND_STRUCTURES, { filter: s => s.structureType === STRUCTURE_CONTROLLER }).length;
          Memory.srcCount = sp.room.find(FIND_SOURCES).length;
          if (!sp.spawning && Object.keys(Game.creeps).length === 0) {
            sp.spawnCreep([MOVE], "worker_" + Game.time);
          }
        };`,
      );
      const res = await runMatch({
        name: "two-base-clear",
        suite: "test",
        variantLabel: "two-base",
        subtitle: "two-base",
        roomName: "W2N2",
        seed: 7,
        maxTicks: 10,
        goal: "defense",
        executionMode: "vm",
        terrainDir: dir,
        mapPoolPath: join(dir, "none.json"),
        rooms: [],
        factions: [
          { id: "blue", username: "Blue", kind: "cjs", botPath: bot, roomName: "W2N2", basePath: base1, safeModes: 0 },
          { id: "red", username: "Red", kind: "cjs", botPath: bot, roomName: "W3N2", basePath: base2, safeModes: 2 },
        ],
        creeps: [],
        events: [
          { tick: 2, seat: "red", console: "JSON.stringify({ cap: Memory.cap, ctrl: Memory.ctrlCount, src: Memory.srcCount, sm: Game.rooms.W3N2.controller.safeModeAvailable })" },
          { tick: 2, seat: "blue", console: "String(Game.rooms.W2N2.controller.safeModeAvailable)" },
        ],
      });
      assert.equal(res.botErrors.length, 0, JSON.stringify(res.botErrors));
      const redProbe = JSON.parse(res.consoleResults!.find((c) => c.seat === "red")!.value);
      assert.equal(redProbe.cap, 300);
      assert.equal(redProbe.ctrl, 1);
      assert.equal(redProbe.src, 1);
      assert.equal(redProbe.sm, 2);
      assert.equal(res.consoleResults!.find((c) => c.seat === "blue")!.value, "0");
      assert.ok(res.seatStats.red.creepsSpawned >= 1, "second base must spawn a creep");
      assert.ok(res.seatStats.blue.creepsSpawned >= 1, "first base must spawn a creep");

      // Loading a blueprint with 2 controllers must fail loudly.
      const w = createWorldState(1);
      assert.throws(
        () =>
          loadRoomBlueprint(
            w,
            makeRoomBp("W2N2", {}, [
              { structureType: "controller", x: 10, y: 10, level: 0 },
              { structureType: "controller", x: 20, y: 20, level: 0 },
            ]),
          ),
        /2 controllers/i,
      );
      // Loading over an existing room with clearExisting: false must also fail if duplicate controller results.
      loadRoomBlueprint(w, makeRoomBp("W2N2", {}, [{ structureType: "controller", x: 10, y: 10, level: 0 }]));
      assert.throws(
        () =>
          loadRoomBlueprint(
            w,
            makeRoomBp("W2N2", {}, [{ structureType: "controller", x: 20, y: 20, level: 0 }]),
            { clearExisting: false },
          ),
        /2 controllers/i,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("#2: stitches mismatched adjacent stamped edges, matches neighbors, and rejects mismatched raw scenarios", async () => {
    const dir = makeTempDir("simlab-sp2-");
    try {
      // mapA has right edge open (20..29); mapB has left edge completely walled
      makeTerrainFile(dir, "mapA", { top: true, right: true, bottom: true, left: false });
      makeTerrainFile(dir, "mapB", { top: true, right: false, bottom: true, left: false });
      const baseA = join(dir, "baseA.json");
      const baseB = join(dir, "baseB.json");
      writeFileSync(baseA, JSON.stringify({ room: "mapA", rcl: 4, structures: [{ type: "spawn", x: 25, y: 25 }] }));
      writeFileSync(baseB, JSON.stringify({ room: "mapB", rcl: 4, structures: [{ type: "spawn", x: 25, y: 25 }] }));
      const idleBot = join(dir, "idle.js");
      writeFileSync(idleBot, "module.exports.loop = function () {};");

      const res = await runMatch({
        name: "stitch-test",
        suite: "test",
        variantLabel: "stitch",
        subtitle: "stitch",
        roomName: "W2N2",
        seed: 1,
        maxTicks: 2,
        goal: "defense",
        executionMode: "vm",
        terrainDir: dir,
        mapPoolPath: join(dir, "none.json"),
        rooms: [],
        factions: [
          { id: "blue", username: "B", kind: "cjs", botPath: idleBot, roomName: "W3N2", basePath: baseA },
          { id: "red", username: "R", kind: "cjs", botPath: idleBot, roomName: "W2N2", basePath: baseB },
        ],
        creeps: [],
      });
      assert.ok(res.terrainStitches && res.terrainStitches.length === 1, JSON.stringify(res.terrainStitches));
      assert.equal(res.terrainStitches![0].closedInA, 10);
      assert.equal(res.terrainStitches![0].closedInB, 0);
      assert.equal(res.terrainStitches![0].openRemaining, 0);

      // Raw mismatched rooms must throw loudly at load!
      await assert.rejects(
        () =>
          runMatch({
            name: "bad-edges",
            suite: "test",
            variantLabel: "bad",
            subtitle: "bad",
            roomName: "W2N2",
            seed: 1,
            maxTicks: 1,
            goal: "economy",
            executionMode: "fast",
            rooms: [
              makeRoomBp("W3N2", { right: true }),
              makeRoomBp("W2N2", { left: false }),
            ],
            factions: [{ id: "blue", username: "B", kind: "scripted", behavior: "tower_only" }],
            creeps: [],
          }),
        /exit mismatch/i,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("#3: describeExits, findRoute, findExit, and findExitTo derive exits from terrain (vm and isolated)", async () => {
    const dir = makeTempDir("simlab-sp3-");
    try {
      const bot = join(dir, "routeBot.js");
      writeFileSync(bot, "module.exports.loop = function () {};");
      // 2x2 grid: W3N2 <-> W2N2 shared edge is CLOSED; must detour via W3N3 -> W2N3 -> W2N2.
      const rooms = [
        makeRoomBp("W3N2", { top: true, right: false, bottom: false, left: false }, [{ structureType: "spawn", x: 25, y: 25, ownerId: "red", name: "SR" }]),
        makeRoomBp("W2N2", { top: true, right: false, bottom: false, left: false }, [{ structureType: "spawn", x: 25, y: 25, ownerId: "blue", name: "SB" }]),
        makeRoomBp("W3N3", { top: false, right: true, bottom: true, left: false }),
        makeRoomBp("W2N3", { top: false, right: false, bottom: true, left: true }),
      ];
      const probeExpr = `JSON.stringify({
        exits: Game.map.describeExits("W3N2"),
        route: Game.map.findRoute("W3N2", "W2N2"),
        exit: Game.map.findExit("W3N2", "W2N2"),
        roomExit: Game.rooms.W3N2 ? Game.rooms.W3N2.findExitTo("W2N2") : null
      })`;
      const probe = probeContainment();
      const canIsolate = probe.networkIsolated;
      const spec: ScenarioSpec = {
        name: "terrain-exits",
        suite: "test",
        variantLabel: "exits",
        subtitle: "exits",
        roomName: "W2N2",
        seed: 5,
        maxTicks: 2,
        goal: "arena",
        executionMode: "vm",
        rooms,
        factions: [
          { id: "blue", username: "B", kind: "cjs", botPath: bot },
          { id: "red", username: "R", kind: "cjs", botPath: bot, isOpponent: canIsolate },
        ],
        creeps: [],
        events: [
          { tick: 1, seat: "blue", console: probeExpr },
          { tick: 1, seat: "red", console: probeExpr },
        ],
      };
      const res = await runMatch(spec);
      assert.equal(res.botErrors.length, 0, JSON.stringify(res.botErrors));
      for (const seat of ["blue", "red"]) {
        const entry = res.consoleResults!.find((c) => c.seat === seat)!;
        assert.ok(entry && entry.ok, `console failed for ${seat}: ${JSON.stringify(entry)}`);
        const out = JSON.parse(entry.value);
        assert.equal(out.exits["3"], undefined, `${seat}: solid east edge must not be listed in describeExits`);
        assert.equal(out.exits["1"], "W3N3");
        assert.deepEqual(out.route, [
          { exit: 1, room: "W3N3" },
          { exit: 3, room: "W2N3" },
          { exit: 5, room: "W2N2" },
        ]);
        assert.equal(out.exit, 1);
        if (seat === "red") assert.equal(out.roomExit, 1);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("#4 & #5: CLI --json and SQLite expose consoleResults; console logs are per-seat with configurable line/char limits", async () => {
    const dir = makeTempDir("simlab-sp45-");
    try {
      const botA = join(dir, "logA.js");
      const botB = join(dir, "logB.js");
      writeFileSync(
        botA,
        `module.exports.loop = function () {
          if (Game.time === 1) {
            console.log("LONG_" + "A".repeat(3495));
            for (let i = 1; i < 80; i++) console.log("A_line_" + i);
          }
        };`,
      );
      writeFileSync(
        botB,
        `module.exports.loop = function () {
          if (Game.time === 1) {
            for (let i = 0; i < 80; i++) console.log("B_line_" + i);
          }
        };`,
      );
      const specPath = join(dir, "sc.json");
      const dbPath = join(dir, "out.sqlite");
      const spec: ScenarioSpec = {
        name: "console-test",
        suite: "test",
        variantLabel: "console",
        subtitle: "console",
        roomName: "W2N2",
        seed: 1,
        maxTicks: 2,
        goal: "arena",
        executionMode: "vm",
        rooms: [
          makeRoomBp("W2N2", {}, [{ structureType: "spawn", x: 25, y: 25, ownerId: "blue", name: "SB" }]),
          makeRoomBp("W4N4", {}, [{ structureType: "spawn", x: 25, y: 25, ownerId: "red", name: "SR" }]),
        ],
        factions: [
          { id: "blue", username: "B", kind: "cjs", botPath: botA },
          { id: "red", username: "R", kind: "cjs", botPath: botB },
        ],
        creeps: [],
        events: [{ tick: 1, seat: "blue", console: "40 + 2" }],
      };
      writeFileSync(specPath, JSON.stringify(spec));

      const proc = spawnSync(
        process.execPath,
        ["--no-warnings", "sim/cli.ts", "run", specPath, "--json", "--db", dbPath, "--workers", "1"],
        { encoding: "utf8" },
      );
      assert.equal(proc.status, 0, proc.stderr);
      const summary = JSON.parse(proc.stdout);
      assert.equal(summary.topRuns[0].consoleResults.length, 1);
      assert.equal(summary.topRuns[0].consoleResults[0].value, 42);
      assert.equal(summary.topRuns[0].botConsoleDropped, 0);

      const db = new SimDatabase(dbPath);
      try {
        const row = db.runRawReadOnlyQuery("SELECT console_results_json, bot_console_by_seat_json FROM runs LIMIT 1")[0];
        const cr = JSON.parse(row.console_results_json);
        assert.equal(cr[0].value, 42);
        const bySeat = JSON.parse(row.bot_console_by_seat_json);
        assert.equal(bySeat.blue.lines.length, 80);
        assert.equal(bySeat.red.lines.length, 80);
        assert.equal(bySeat.blue.lines[0].text.length, 3500, "default char limit must exceed 2000");
        assert.equal(bySeat.blue.dropped, 0);
        assert.equal(bySeat.red.dropped, 0);
      } finally {
        db.close();
      }

      // Now test tight per-seat limits + truncation + dropped count.
      const capped = await runMatch({
        ...spec,
        consoleMaxLines: 10,
        consoleMaxChars: 40,
      });
      assert.equal(capped.botConsoleLogsBySeat.blue.lines.length, 10);
      assert.equal(capped.botConsoleLogsBySeat.blue.dropped, 70);
      assert.equal(capped.botConsoleLogsBySeat.blue.lines[0].text.length, 40);
      assert.equal(capped.botConsoleLogsBySeat.red.lines.length, 10);
      assert.equal(capped.botConsoleLogsBySeat.red.dropped, 70);
      assert.equal(capped.botConsoleDropped, 140);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("#6 & #7: defense goal does not stop at tick 1 for cjs opponent, supports quietTicks, and reports per-seat siege stats", async () => {
    const dir = makeTempDir("simlab-sp67-");
    try {
      const idleBot = join(dir, "idle.js");
      writeFileSync(idleBot, "module.exports.loop = function () {};");
      const baseSpec: ScenarioSpec = {
        name: "defense-cjs-opp",
        suite: "test",
        variantLabel: "def",
        subtitle: "def",
        roomName: "W2N2",
        seed: 3,
        maxTicks: 20,
        goal: "defense",
        executionMode: "vm",
        rooms: [
          makeRoomBp("W2N2", { right: true }, [
            { structureType: "spawn", x: 25, y: 25, ownerId: "blue", name: "SB" },
            { structureType: "rampart", x: 25, y: 25, ownerId: "blue", hits: 100000, hitsMax: 300000 },
            { structureType: "tower", x: 24, y: 25, ownerId: "blue", store: { energy: 1000 } },
          ]),
          makeRoomBp("W1N2", { left: true }, [
            { structureType: "spawn", x: 25, y: 25, ownerId: "red", name: "SR" },
          ]),
        ],
        factions: [
          { id: "blue", username: "Def", kind: "scripted", behavior: "tower_only", roomName: "W2N2" },
          { id: "red", username: "Atk", kind: "cjs", botPath: idleBot, roomName: "W1N2" },
        ],
        creeps: [],
      };
      const held = await runMatch(baseSpec);
      assert.equal(held.ticksRun, 20, "must not terminate at tick 1 when cjs attacker has no creeps yet");
      assert.equal(held.winner, "blue");
      assert.equal(held.terminationReason, "held_max_ticks");
      assert.equal(held.seatStats.blue.rampartsInitial, 1);
      assert.equal(held.seatStats.blue.lowestRampartHits, 100000);
      assert.equal(held.seatStats.red.spawnsInitial, 1);

      // With defenseQuietTicks, ends after attacker enters W2N2 and then stays absent for N ticks.
      const enterBot = join(dir, "enter.js");
      writeFileSync(
        enterBot,
        `module.exports.loop = function () {
          const c = Game.creeps.r1;
          if (!c) return;
          if (!Memory.entered) {
            c.move(LEFT);
            if (c.room.name === "W1N2" && c.pos.x === 1) Memory.entered = true;
          } else if (c.room.name === "W2N2") {
            c.move(RIGHT);
          } else if (c.pos.x === 0) {
            c.move(RIGHT);
          }
        };`,
      );
      const withdrew = await runMatch({
        ...baseSpec,
        maxTicks: 40,
        defenseQuietTicks: 5,
        factions: [
          { id: "blue", username: "Def", kind: "scripted", behavior: "tower_only", roomName: "W2N2" },
          { id: "red", username: "Atk", kind: "cjs", botPath: enterBot, roomName: "W1N2" },
        ],
        creeps: [
          {
            name: "r1",
            ownerId: "red",
            roomName: "W1N2",
            x: 1,
            y: 25,
            body: ["tough", "tough", "tough", "tough", "tough", "move", "move", "move", "move", "move"],
          },
        ],
      });
      assert.equal(withdrew.winner, "blue");
      assert.equal(withdrew.terminationReason, "attackers_withdrew");
      assert.ok(withdrew.ticksRun < 40, `expected early withdraw stop, ran ${withdrew.ticksRun}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("#8: 200-tick recorded replay matches live run, zero result diff, early-end flushes, reference beams, pool worker, and replay.html", async () => {
    const dir = makeTempDir("simlab-sp8-");
    try {
      const botPath = join(dir, "fighter.js");
      writeFileSync(
        botPath,
        `module.exports.loop = function () {
          Memory.siege = { ops: Game.time };
          const me = Game.creeps.a1;
          if (!me) return;
          const enemy = me.room.find(FIND_HOSTILE_CREEPS)[0];
          if (enemy) {
            if (me.pos.getRangeTo(enemy) > 1) me.moveTo(enemy);
            me.attack(enemy);
            me.say("t" + Game.time);
          }
          const tw = me.room.find(FIND_MY_STRUCTURES, { filter: s => s.structureType === STRUCTURE_TOWER })[0];
          if (tw && enemy) tw.attack(enemy);
        };`,
      );
      const spec: ScenarioSpec = {
        name: "replay-200",
        suite: "test",
        variantLabel: "rec",
        subtitle: "rec",
        roomName: "W2N2",
        seed: 42,
        maxTicks: 200,
        goal: "arena",
        executionMode: "fast",
        disableEarlyStop: true,
        recordMemoryPath: "siege.ops",
        rooms: [
          makeRoomBp("W2N2", {}, [
            { structureType: "spawn", x: 20, y: 20, ownerId: "blue", name: "SB" },
            { structureType: "controller", x: 18, y: 20, ownerId: "blue", level: 4 },
            { structureType: "rampart", x: 25, y: 25, ownerId: "blue", hits: 50000, hitsMax: 300000 },
            { structureType: "tower", x: 22, y: 22, ownerId: "blue", store: { energy: 1000 } },
          ]),
        ],
        factions: [
          { id: "blue", username: "Blue", kind: "cjs", botPath, recordMemoryPath: "siege.ops" },
          { id: "red", username: "Red", kind: "scripted", behavior: "raider_pack" },
        ],
        creeps: [
          { name: "a1", ownerId: "blue", roomName: "W2N2", x: 24, y: 25, body: ["tough", "tough", "attack", "attack", "move", "move"] },
          { name: "r1", ownerId: "red", roomName: "W2N2", x: 26, y: 25, body: ["tough", "tough", "tough", "tough", "work", "move", "heal", "move"] },
        ],
      };

      const recPath = join(dir, "match200.jsonl");
      const resOff = await runMatch(spec);
      const resOn = await runMatch({ ...spec }, { record: { path: recPath } });
      assert.equal(resOn.winner, resOff.winner);
      assert.equal(resOn.outcome, resOff.outcome);
      assert.equal(resOn.ticksRun, resOff.ticksRun);
      assert.equal(resOn.blueDamageDealt, resOff.blueDamageDealt);
      assert.equal(resOn.redDamageDealt, resOff.redDamageDealt);
      assert.equal(resOn.blueStructuresLost, resOff.blueStructuresLost);
      const stripWall = (stats: Record<string, any>) =>
        Object.fromEntries(
          Object.entries(stats).map(([k, v]) => {
            const { avgWallMs: _w, p95WallMs: _pw, worstWallMs: _ww, cpu, ...rest } = v;
            const cleanCpu = cpu
              ? (({ meanWall: _cmw, p95Wall: _cpw, worstWall: _cww, ...crest }) => crest)(cpu)
              : undefined;
            return [k, cleanCpu ? { ...rest, cpu: cleanCpu } : rest];
          }),
        );
      assert.deepEqual(stripWall(resOn.seatStats), stripWall(resOff.seatStats));
      assert.equal(resOn.stateHash, resOff.stateHash);

      const loaded = loadReplayFile(recPath);
      assert.equal(loaded.header.type, "header");
      assert.equal(loaded.header.seed, 42);
      assert.ok(loaded.header.seats[0].botHash, "cjs seat must include botHash");
      assert.equal(loaded.frames.length, 200);
      assert.ok(loaded.end && loaded.end.type === "end");
      assert.equal(loaded.end!.winner, resOn.winner);
      assert.equal(loaded.end!.outcome, resOn.outcome);
      assert.equal(loaded.end!.terminationReason, resOn.terminationReason);
      assert.ok(loaded.frames.some((f) => f.actions.some((a) => a.fromId && a.toId && typeof a.amount === "number")));
      assert.equal(loaded.frames[0].memory?.blue, 1);
      assert.ok(loaded.frames[0].controllers.W2N2);

      // Verify tick-by-tick positions & hits match live manual execution on the exact same world!
      const w = createWorldState(42, { enableInvaders: false, enableKeepers: false, enableDecay: false });
      w.factions.blue = createFactionState("blue", "Blue");
      w.factions.red = createFactionState("red", "Red");
      loadRoomBlueprint(w, spec.rooms[0]);
      spawnCreepRecord(w, { name: "a1", ownerId: "blue", pos: { x: 24, y: 25, roomName: "W2N2" }, body: expandBodySpec(spec.creeps[0].body) });
      spawnCreepRecord(w, { name: "r1", ownerId: "red", pos: { x: 26, y: 25, roomName: "W2N2" }, body: expandBodySpec(spec.creeps[1].body) });
      const { FastRealmDriver, ScriptedActorDriver } = await import("../runtime/botDrivers.ts");
      const dB = new FastRealmDriver({ factionId: "blue", botPath, world: w, quiet: true });
      const dR = new ScriptedActorDriver({ factionId: "red", behavior: "raider_pack", world: w, targetRoom: "W2N2" });
      try {
        for (let i = 0; i < 200; i++) {
          dB.runTick(w);
          dR.runTick(w);
          resolveTick(w);
          const rec = reconstructFrameState(loaded, i);
          assert.equal(rec.tick, w.time - 1);
          const liveCreeps = Object.values(w.creeps).filter((c) => !c.spawning).sort((a, b) => a.name.localeCompare(b.name));
          const recCreeps = rec.creeps.slice().sort((a, b) => a.name.localeCompare(b.name));
          assert.equal(recCreeps.length, liveCreeps.length, `creep count mismatch at tick ${rec.tick}`);
          for (let j = 0; j < liveCreeps.length; j++) {
            assert.equal(recCreeps[j].name, liveCreeps[j].name);
            assert.equal(recCreeps[j].x, liveCreeps[j].pos.x);
            assert.equal(recCreeps[j].y, liveCreeps[j].pos.y);
            assert.equal(recCreeps[j].hits, liveCreeps[j].hits);
          }
        }
      } finally {
        dB.dispose();
      }

      // Early-end flush test: spawn destroyed early must still write frames + end record.
      const killRecPath = join(dir, "early.jsonl");
      const killRes = await runMatch(
        {
          name: "early-kill",
          suite: "test",
          variantLabel: "early",
          subtitle: "early",
          roomName: "W2N2",
          seed: 9,
          maxTicks: 500,
          goal: "defense",
          executionMode: "fast",
          rooms: [
            makeRoomBp("W2N2", {}, [{ structureType: "spawn", x: 25, y: 25, ownerId: "blue", hits: 100, name: "SB" }]),
          ],
          factions: [
            { id: "blue", username: "B", kind: "scripted", behavior: "tower_only" },
            { id: "red", username: "R", kind: "scripted", behavior: "raider_pack" },
          ],
          creeps: [
            { name: "killer", ownerId: "red", roomName: "W2N2", x: 24, y: 25, body: ["attack", "attack", "attack", "attack", "move"] },
          ],
        },
        { record: { path: killRecPath } },
      );
      assert.equal(killRes.winner, "red");
      assert.ok(killRes.ticksRun < 10);
      const earlyLoaded = loadReplayFile(killRecPath);
      assert.equal(earlyLoaded.frames.length, killRes.ticksRun);
      assert.equal(earlyLoaded.end?.outcome, "breached_spawn_lost");

      // Reference engine recorder check
      const refRecPath = join(dir, "ref.jsonl");
      await runMatch(
        {
          ...spec,
          engineMode: "reference",
          maxTicks: 10,
        },
        { record: { path: refRecPath } },
      );
      const refLoaded = loadReplayFile(refRecPath);
      assert.equal(refLoaded.frames.length, 10);
      assert.ok(refLoaded.frames.some((f) => f.actions.some((a) => a.fromId && a.toId && typeof a.amount === "number")));

      // Pool worker recorder check
      const workerRecPath = join(dir, "worker.jsonl");
      const db = new SimDatabase(":memory:");
      try {
        const expId = db.createExperiment({ name: "rec", suite: "test", executionMode: "fast", workers: 1, config: {} });
        await runBatchWithPool({
          experimentId: expId,
          scenarios: [{ ...spec, maxTicks: 15 }],
          workers: 1,
          db,
          quiet: true,
          record: { path: workerRecPath },
        });
      } finally {
        db.close();
      }
      assert.ok(existsSync(`${workerRecPath}.gz`) || existsSync(workerRecPath));
      assert.equal(loadReplayFile(workerRecPath).frames.length, 15);

      // Verify sim/ui/replay.html exists, has zero network references, and valid inline JS syntax.
      const htmlPath = resolve("sim/ui/replay.html");
      assert.ok(existsSync(htmlPath));
      const html = readFileSync(htmlPath, "utf8");
      assert.ok(!/https?:\/\/|fetch\(|XMLHttpRequest|EventSource|WebSocket/i.test(html), "replay.html must have zero network references");
      const match = /<script>([\s\S]*?)<\/script>/.exec(html);
      assert.ok(match && match[1], "replay.html must contain inline script");
      new Function(match[1]);

      // Silence unused import lint
      assert.equal(typeof MatchRecorder, "function");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
