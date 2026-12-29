import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import { encodeTerrain, type RoomBlueprint } from "../maps/mapGenerator.ts";
import { runMatch } from "../runner/matchRunner.ts";
import { loadReplayFile } from "../runner/recorder.ts";
import { loadScenarioFile } from "../scenarios/loader.ts";

const CLI_PATH = resolve("sim/cli.ts");

function runCli(args: string[]): { stdout: string; stderr: string; status: number } {
  try {
    const out = execFileSync(process.execPath, ["--no-warnings", CLI_PATH, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { stdout: out, stderr: "", status: 0 };
  } catch (err: any) {
    return {
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? ""),
      status: typeof err.status === "number" ? err.status : 1,
    };
  }
}

function makeOpenRoom(roomName: string, structures: RoomBlueprint["structures"]): RoomBlueprint {
  const terrain = new Uint8Array(2500);
  return {
    roomName,
    roomType: "normal",
    terrainEncoded: encodeTerrain(terrain),
    sources: [{ x: 10, y: 40, energyCapacity: 3000 }],
    minerals: [{ x: 40, y: 10, mineralType: "H", mineralAmount: 50000, density: 2 }],
    structures: [
      { structureType: "controller", x: 40, y: 40, ownerId: "blue", level: 6 },
      ...structures,
    ],
  };
}

describe("Review 9 Controls 1–4", () => {
  it("Control 1: records all 5 death causes (killed, expired, recycled, suicide, nuke) and last-3-tick combat breakdown for killed creeps", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r9-c1-"));
    try {
      const blueBot = join(dir, "blue.js");
      writeFileSync(
        blueBot,
        `
module.exports.loop = function() {
  const sp = Game.spawns.S1;
  const tw = Game.rooms.W2N2.find(FIND_MY_STRUCTURES, { filter: (s) => s.structureType === STRUCTURE_TOWER })[0];
  const victim = Game.rooms.W2N2.find(FIND_HOSTILE_CREEPS).find((c) => c.name === "victim_k");
  if (tw && victim && Game.time >= 2) tw.attack(victim);
  const meleer = Game.creeps.b_melee;
  if (meleer && victim && Game.time >= 2) meleer.attack(victim);
  const ranger = Game.creeps.b_range;
  if (ranger && victim && Game.time >= 2) ranger.rangedAttack(victim);
  const rec = Game.creeps.b_recycle;
  if (sp && rec && Game.time === 3) sp.recycleCreep(rec);
  const sui = Game.creeps.b_suicide;
  if (sui && Game.time === 4) sui.suicide();
};
`,
        "utf8",
      );
      const redBot = join(dir, "red.js");
      writeFileSync(
        redBot,
        `
module.exports.loop = function() {
  const victim = Game.creeps.victim_k;
  const healer = Game.creeps.r_heal;
  if (victim && healer && Game.time >= 2 && Game.time <= 4) {
    healer.heal(victim);
  }
};
`,
        "utf8",
      );

      const room = makeOpenRoom("W2N2", [
        { structureType: "spawn", x: 20, y: 20, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
        { structureType: "tower", x: 25, y: 20, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
      ]);
      // victim_k: 20 tough parts = 2000 hits. Wait: at distance 5, tower=600, melee=150 (5 attack), ranged=50 (5 ranged) => 800 dmg/tick.
      // With healer healing 120/tick (10 heal): net dmg = 680/tick on ticks 2,3 -> hits=640, dies tick 4!
      // Wait: add tick 1? On tick 1 victim sits untouched; wait let's give victim 26 tough+move=2600 hits so it takes dmg ticks 2,3,4,5 (4 ticks > 3-tick window!).
      // 26 parts (2600 hits) - 680*3 = 560, dies on tick 5! Then recentCombat must ONLY have ticks [3,4,5]!
      const scenPath = join(dir, "c1.json");
      const scenario = {
        name: "r9-c1-deaths",
        suite: "custom",
        goal: "defense",
        roomName: "W2N2",
        seed: 42,
        maxTicks: 15,
        executionMode: "vm",
        rooms: [room],
        factions: [
          { id: "blue", username: "Blue", kind: "cjs", botPath: blueBot, safeModes: 0 },
          { id: "red", username: "Red", kind: "cjs", botPath: redBot },
        ],
        creeps: [
          { name: "b_melee", ownerId: "blue", roomName: "W2N2", x: 24, y: 25, body: { attack: 5, move: 1 } },
          { name: "b_range", ownerId: "blue", roomName: "W2N2", x: 23, y: 25, body: { ranged_attack: 5, move: 1 } },
          { name: "b_recycle", ownerId: "blue", roomName: "W2N2", x: 20, y: 21, body: ["move"] },
          { name: "b_suicide", ownerId: "blue", roomName: "W2N2", x: 21, y: 21, body: ["move"] },
          { name: "b_expire", ownerId: "blue", roomName: "W2N2", x: 10, y: 10, body: ["move"], ticksToLive: 2 },
          { name: "victim_k", ownerId: "red", roomName: "W2N2", x: 25, y: 25, body: { tough: 25, move: 1 } },
          { name: "r_heal", ownerId: "red", roomName: "W2N2", x: 26, y: 25, body: { heal: 10, move: 1 } },
        ],
        events: [
          { tick: 1, kind: "spawn_nuke", ownerId: "red", roomName: "W2N2", x: 30, y: 30, timeToLand: 10 },
        ],
        endConditions: { disableEarlyStop: true },
      };

      const res = await runMatch(scenario as any);
      const byName = new Map(res.deaths.map((d) => [d.name, d]));
      assert.equal(byName.get("b_expire")?.cause, "expired");
      assert.equal(byName.get("b_expire")?.tick, 2);
      assert.equal(byName.get("b_recycle")?.cause, "recycled");
      assert.equal(byName.get("b_recycle")?.tick, 3);
      assert.equal(byName.get("b_suicide")?.cause, "suicide");
      assert.equal(byName.get("b_suicide")?.tick, 4);

      const vk = byName.get("victim_k");
      assert.ok(vk, "victim_k death missing");
      assert.equal(vk.cause, "killed");
      assert.equal(vk.owner, "red");
      assert.equal(vk.room, "W2N2");
      assert.equal(vk.x, 25);
      assert.equal(vk.y, 25);
      assert.equal(vk.tick, 5);
      assert.deepEqual(
        vk.recentCombat?.map((h) => h.tick),
        [3, 4, 5],
        "recentCombat must keep only last 3 ticks ending on death tick",
      );
      // Ticks 3,4,5: tower=600*3=1800, melee=150*3=450, ranged=50*3=150; heal only on ticks 3,4 (120*2=240)
      assert.equal(vk.damageBySource?.tower?.blue, 1800);
      assert.equal(vk.damageBySource?.melee?.blue, 450);
      assert.equal(vk.damageBySource?.ranged?.blue, 150);
      assert.equal(vk.healingReceived, 240);

      // Anyone alive at tick 10 (b_melee, b_range, r_heal) dies by nuke at tick 10
      const nukeDeath = byName.get("r_heal");
      assert.ok(nukeDeath, "r_heal nuke death missing");
      assert.equal(nukeDeath.cause, "nuke");
      assert.equal(nukeDeath.tick, 10);

      // Check finalStatsJson and CLI --json output
      const parsedStats = JSON.parse(res.finalStatsJson);
      assert.equal(parsedStats.deaths.length, res.deaths.length);

      writeFileSync(scenPath, JSON.stringify(scenario), "utf8");
      const cliRes = runCli(["run", scenPath, "--json"]);
      assert.equal(cliRes.status, 0, cliRes.stderr);
      const cliJson = JSON.parse(cliRes.stdout);
      assert.ok(Array.isArray(cliJson.topRuns[0].deaths));
      assert.equal(cliJson.topRuns[0].deaths.length, res.deaths.length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Controls 2 & 3: replay trace and replay structure inspect gzip recordings accurately in text and --json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r9-c23-"));
    try {
      const blueBot = join(dir, "blue.js");
      writeFileSync(
        blueBot,
        `
module.exports.loop = function() {
  const rm = Game.rooms.W2N2;
  const ramp = rm.lookForAt(LOOK_STRUCTURES, 25, 25).find((s) => s.structureType === STRUCTURE_RAMPART);
  const tw = rm.find(FIND_MY_STRUCTURES, { filter: (s) => s.structureType === STRUCTURE_TOWER })[0];
  const atk = Game.rooms.W2N2.find(FIND_HOSTILE_CREEPS).find((c) => c.name === "raider_alpha");
  if (tw) {
    if (Game.time === 2 && ramp) tw.repair(ramp);
    else if (atk && Game.time >= 3) tw.attack(atk);
  }
  const bld = Game.creeps.b_builder;
  if (bld && ramp) {
    if (bld.store.getUsedCapacity(RESOURCE_ENERGY) === 0) {
      const cont = rm.lookForAt(LOOK_STRUCTURES, 25, 26).find((s) => s.structureType === STRUCTURE_CONTAINER);
      if (cont) bld.withdraw(cont, RESOURCE_ENERGY);
    } else {
      bld.repair(ramp);
    }
  }
};
`,
        "utf8",
      );
      const redBot = join(dir, "red.js");
      writeFileSync(
        redBot,
        `
module.exports.loop = function() {
  const rm = Game.rooms.W2N2;
  const ramp = rm.lookForAt(LOOK_STRUCTURES, 25, 25).find((s) => s.structureType === STRUCTURE_RAMPART);
  const dm = Game.creeps.raider_alpha;
  if (dm && ramp) {
    if (Game.time === 1) dm.dismantle(ramp);
    else if (Game.time === 2) dm.rangedAttack(ramp);
    else if (Game.time === 3) { dm.dismantle(ramp); dm.move(TOP); }
    else dm.dismantle(ramp);
  }
  const h = Game.creeps.r_healer;
  if (h && dm) h.heal(dm);
};
`,
        "utf8",
      );

      const recBase = join(dir, "match.jsonl");
      const room = makeOpenRoom("W2N2", [
        { structureType: "spawn", x: 20, y: 20, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
        { structureType: "tower", x: 35, y: 25, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
        { structureType: "rampart", x: 25, y: 25, ownerId: "blue", hits: 50_000, hitsMax: C.RAMPART_HITS_MAX[8] },
        { structureType: "container", x: 25, y: 26, hits: 250000, hitsMax: 250000, store: { energy: 2000 } },
      ]);
      const res = await runMatch({
        name: "r9-c23-replay",
        suite: "custom",
        variantLabel: "v",
        subtitle: "c23",
        roomName: "W2N2",
        seed: 5,
        maxTicks: 10,
        goal: "defense",
        executionMode: "vm",
        rooms: [room],
        factions: [
          { id: "blue", username: "Blue", kind: "cjs", botPath: blueBot, safeModes: 0 },
          { id: "red", username: "Red", kind: "cjs", botPath: redBot },
        ],
        creeps: [
          { name: "b_builder", ownerId: "blue", roomName: "W2N2", x: 25, y: 26, body: ["work", "work", "carry", "move"] },
          { name: "raider_alpha", ownerId: "red", roomName: "W2N2", x: 24, y: 25, body: ["tough", "tough", "tough", "tough", "tough", "tough", "tough", "tough", "work", "work", "ranged_attack", "move"] },
          { name: "r_healer", ownerId: "red", roomName: "W2N2", x: 23, y: 25, body: ["heal", "move"] },
        ],
        endConditions: { disableEarlyStop: true },
      } as any, { record: { path: recBase, gzip: true } });

      assert.ok(res.recordPath);
      const loaded = loadReplayFile(res.recordPath!);
      assert.ok(Array.isArray(loaded.end?.deaths), "replay end record must contain deaths");

      // Control 2: replay trace (--json and text)
      const traceJsonRes = runCli([
        "replay", "trace", res.recordPath!,
        "--owner", "red",
        "--name-match", "raider_",
        "--room", "W2N2",
        "--from", "1",
        "--to", "10",
        "--every", "1",
        "--json",
      ]);
      assert.equal(traceJsonRes.status, 0, traceJsonRes.stderr);
      const trace = JSON.parse(traceJsonRes.stdout);
      assert.ok(trace.rows.length >= 4);
      assert.equal(trace.rows[0].room, "W2N2");
      assert.equal(trace.rows[0].name, "raider_alpha");
      assert.ok(trace.rows[0].liveParts.work > 0);
      assert.ok(trace.rows.some((r: any) => r.did.some((d: any) => d.kind === "dismantle")));
      assert.ok(trace.rows.some((r: any) => r.did.some((d: any) => d.kind === "ranged")));
      assert.ok(trace.rows.some((r: any) => r.took.tower > 0));
      assert.ok(trace.rows.some((r: any) => r.took.heal > 0));
      assert.ok(trace.rows.some((r: any) => r.moved), "trace must report creep movement");

      const traceTextRes = runCli([
        "replay", "trace", res.recordPath!, "--owner", "red", "--name-match", "raider_", "--from", "1", "--to", "5", "--every", "2",
      ]);
      assert.equal(traceTextRes.status, 0, traceTextRes.stderr);
      assert.ok(traceTextRes.stdout.includes("raider_alpha"));

      // Unknown flag typo must suggest nearest flag
      const badFlag = runCli(["replay", "trace", res.recordPath!, "--onwer", "red"]);
      assert.notEqual(badFlag.status, 0);
      assert.ok(badFlag.stderr.includes("owner"), badFlag.stderr);

      // Control 3: replay structure (--json and text)
      const stJsonRes = runCli([
        "replay", "structure", res.recordPath!, "--room", "W2N2", "--x", "25", "--y", "25", "--json",
      ]);
      assert.equal(stJsonRes.status, 0, stJsonRes.stderr);
      const st = JSON.parse(stJsonRes.stdout);
      assert.ok(st.totalsByAction.dismantle > 0, `dismantle=${st.totalsByAction.dismantle}`);
      assert.ok(st.totalsByAction.ranged > 0, `ranged=${st.totalsByAction.ranged}`);
      assert.ok(st.totalsByAction.towerRepair > 0, `towerRepair=${st.totalsByAction.towerRepair}`);
      assert.ok(st.totalsByAction.builderRepair > 0, `builderRepair=${st.totalsByAction.builderRepair}`);
      assert.ok(st.totalsByActor.length >= 3);
      assert.ok(st.history.length >= 3);
      const builderActor = st.totalsByActor.find((a: any) => a.actorName === "b_builder");
      assert.ok(builderActor && builderActor.builderRepair > 0);
      const raiderActor = st.totalsByActor.find((a: any) => a.actorName === "raider_alpha");
      assert.ok(raiderActor && raiderActor.dismantle > 0 && raiderActor.ranged > 0);

      const stTextRes = runCli([
        "replay", "structure", res.recordPath!, "--room", "W2N2", "--x", "25", "--y", "25",
      ]);
      assert.equal(stTextRes.status, 0, stTextRes.stderr);
      assert.ok(stTextRes.stdout.includes("Totals by action:"));
      assert.ok(stTextRes.stdout.includes("Totals by actor:"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Control 4: repeating console events honor repeatEvery, repeatCount, untilTick, warmupTicks in fast & vm modes, and validate inputs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r9-c4-"));
    try {
      const botPath = join(dir, "main.js");
      writeFileSync(botPath, "module.exports.loop = function() {};\n", "utf8");
      const room = makeOpenRoom("W2N2", [
        { structureType: "spawn", x: 20, y: 20, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "S1" },
      ]);

      for (const mode of ["fast", "vm"] as const) {
        const res = await runMatch({
          name: `r9-c4-${mode}`,
          suite: "custom",
          variantLabel: mode,
          subtitle: "repeat console",
          roomName: "W2N2",
          seed: 1,
          warmupTicks: 5,
          maxTicks: 25,
          goal: "economy",
          executionMode: mode,
          rooms: [room],
          factions: [{ id: "blue", username: "Blue", kind: "cjs", botPath }],
          creeps: [],
          events: [
            { tick: 2, kind: "console", seat: "blue", console: "('A:' + Game.time)", repeatEvery: 5, repeatCount: 4 },
            { tick: 1, seat: "blue", console: "('B:' + Game.time)", repeatEvery: 3, untilTick: 10 },
          ],
          endConditions: { disableEarlyStop: true },
        } as any);

        const aTicks = (res.consoleResults ?? []).filter((r) => String(r.value).startsWith("A:")).map((r) => r.tick);
        const bTicks = (res.consoleResults ?? []).filter((r) => String(r.value).startsWith("B:")).map((r) => r.tick);
        // warmupTicks = 5 shifts tick 2 -> 7,12,17,22 (4 runs); tick 1, untilTick 10 -> 6,9,12,15 (untilTick 15!)
        assert.deepEqual(aTicks, [7, 12, 17, 22], `${mode}: repeatCount ticks`);
        assert.deepEqual(bTicks, [6, 9, 12, 15], `${mode}: untilTick ticks`);
      }

      // Validation rejects repeatEvery: 0 and unknown keys
      const badRepeat = join(dir, "bad-repeat.json");
      writeFileSync(
        badRepeat,
        JSON.stringify({
          name: "bad-repeat",
          goal: "economy",
          maxTicks: 10,
          rooms: [room],
          factions: [{ id: "blue", username: "Blue", kind: "cjs", botPath }],
          events: [{ tick: 1, kind: "console", seat: "blue", console: "1", repeatEvery: 0 }],
        }),
        "utf8",
      );
      await assert.rejects(() => loadScenarioFile(badRepeat), /repeatEvery/);

      const badKey = join(dir, "bad-key.json");
      writeFileSync(
        badKey,
        JSON.stringify({
          name: "bad-key",
          goal: "economy",
          maxTicks: 10,
          rooms: [room],
          factions: [{ id: "blue", username: "Blue", kind: "cjs", botPath }],
          events: [{ tick: 1, kind: "console", seat: "blue", console: "1", repeatEvry: 5 }],
        }),
        "utf8",
      );
      await assert.rejects(() => loadScenarioFile(badKey), /repeatEvery/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
