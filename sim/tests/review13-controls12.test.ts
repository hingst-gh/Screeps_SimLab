import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import vm from "node:vm";
import { gunzipSync } from "node:zlib";
import { runMatch } from "../runner/matchRunner.ts";
import { resolveScenarioSpec } from "../scenarios/loader.ts";
import { exportReplayHtml } from "../tools/replayExport.ts";

const CLI_PATH = resolve("sim/cli.ts");

function runCli(args: string[]) {
  return spawnSync(process.execPath, ["--no-warnings", CLI_PATH, ...args], {
    encoding: "utf8",
    timeout: 60_000,
  });
}

function makeMockDom(embeddedJson?: string) {
  const els = new Map<string, any>();
  const makeEl = (tag = "div") => {
    const listeners: Record<string, Function[]> = {};
    const elObj: any = {
      tagName: tag.toUpperCase(),
      value: "",
      textContent: "",
      innerHTML: "",
      disabled: false,
      min: "0",
      max: "0",
      width: 500,
      height: 500,
      style: {},
      dataset: {},
      children: [] as any[],
      classList: {
        add() {},
        remove() {},
        toggle() {},
      },
      appendChild(child: any) {
        this.children.push(child);
        return child;
      },
      remove() {},
      querySelectorAll() {
        return [];
      },
      addEventListener(ev: string, fn: Function) {
        (listeners[ev] ??= []).push(fn);
      },
      getContext() {
        return {
          fillStyle: "",
          strokeStyle: "",
          lineWidth: 1,
          font: "",
          textAlign: "",
          textBaseline: "",
          fillRect() {},
          strokeRect() {},
          clearRect() {},
          beginPath() {},
          moveTo() {},
          lineTo() {},
          stroke() {},
          arc() {},
          fill() {},
          fillText() {},
          save() {},
          restore() {},
          setLineDash() {},
        };
      },
    };
    return elObj;
  };
  const getEl = (id: string) => {
    if (id === "embeddedReplay") {
      if (embeddedJson === undefined) return null;
      if (!els.has(id)) {
        const node = makeEl("script");
        node.textContent = embeddedJson;
        els.set(id, node);
      }
      return els.get(id);
    }
    if (!els.has(id)) els.set(id, makeEl());
    return els.get(id);
  };
  return {
    getEl,
    document: {
      documentElement: makeEl("html"),
      body: makeEl("body"),
      getElementById: getEl,
      createElement: (tag: string) => makeEl(tag),
      addEventListener() {},
    },
  };
}

describe("Review 13 Control 1 — self-contained HTML replay export", () => {
  it("exports .jsonl.gz and .jsonl replays to standalone HTML that auto-loads with zero external requests and escapes XSS", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r13-c1-"));
    try {
      const botPath = join(dir, "bot.js");
      writeFileSync(
        botPath,
        "module.exports.loop = function () { const s = Game.spawns.Spawn1; if (s && Game.time === 1) s.spawnCreep([MOVE], 'c1'); };",
        "utf8",
      );
      const gzPath = join(dir, "match_demo.jsonl.gz");
      const spec = await resolveScenarioSpec({
        name: "r13-c1-</script><img src=x onerror=alert(1)> $&",
        goal: "economy",
        seed: 5,
        maxTicks: 10,
        roomSpecs: [{ kind: "generated", roomName: "W2N2", seed: 5, ownerId: "blue", rcl: 1 }],
        seats: [{ id: "blue", username: "Blue", kind: "cjs", botPath, roomName: "W2N2" }],
        record: gzPath,
        recordEvery: 1,
      });
      const matchRes = await runMatch(spec);
      assert.equal(matchRes.errors.length, 0, matchRes.errors.join("\n"));
      assert.ok(matchRes.recordPath && existsSync(matchRes.recordPath));

      // 1. Export .jsonl.gz via CLI with --out DIR.
      const outDir = join(dir, "exported");
      const cliRes = runCli(["replay", "export", matchRes.recordPath, "--out", outDir, "--json"]);
      assert.equal(cliRes.status, 0, cliRes.stderr);
      const exported = JSON.parse(cliRes.stdout);
      assert.equal(exported.outPath, join(outDir, "match_demo.html"));
      assert.ok(existsSync(exported.outPath));
      assert.equal(exported.encoding, "gzip-base64");
      assert.ok(exported.ticksRecorded >= 5);

      const html = readFileSync(exported.outPath, "utf8");
      // Must have zero external URLs/assets.
      assert.ok(!/https?:\/\//i.test(html), "exported HTML must not contain http(s) URLs");
      assert.ok(!/<link\b/i.test(html), "exported HTML must not contain <link> tags");
      assert.ok(!/<script[^>]*\bsrc=/i.test(html), "exported HTML must not contain external script src");
      assert.ok(!/@import\b/i.test(html), "exported HTML must not contain @import");
      assert.ok(!/\bfetch\s*\(/i.test(html), "exported HTML must not call fetch()");

      // XSS/HTML-break safety: raw </script><img must not appear in <title> or embedded JSON.
      assert.ok(!html.includes("</script><img"), "raw XSS payload leaked into exported HTML");
      assert.ok(html.includes("&lt;/script&gt;&lt;img"), "title must HTML-escape special chars");

      // Single bare <script> regex used by review9-controls58.test.ts must still match cleanly.
      const viewerMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
      assert.ok(viewerMatch, "single bare <script> tag must still match viewer script");
      const embedMatch = /<script id="embeddedReplay" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
      assert.ok(embedMatch, "embeddedReplay JSON script tag missing");

      // Execute viewer script in VM context and verify loadEmbeddedReplay auto-loads and renders.
      const dom = makeMockDom(embedMatch[1]);
      const g = globalThis as any;
      const ctx = vm.createContext({
        document: dom.document,
        window: { addEventListener() {}, devicePixelRatio: 1 },
        Blob: g.Blob,
        DecompressionStream: g.DecompressionStream,
        Response: g.Response,
        TextDecoder: g.TextDecoder,
        atob: g.atob,
        setInterval: () => 0,
        clearInterval() {},
        console,
      });
      vm.runInContext(viewerMatch[1], ctx);
      // Let async DecompressionStream pipeline settle.
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 15));
        const count = vm.runInContext("state.frames.length", ctx);
        if (count > 0) break;
      }
      const framesLoaded = vm.runInContext("state.frames.length", ctx);
      assert.equal(framesLoaded, exported.ticksRecorded);
      assert.equal(dom.getEl("loadError").textContent, "");

      // 2. Also export uncompressed .jsonl to explicit --out FILE.html.
      const plainPath = join(dir, "plain.jsonl");
      writeFileSync(plainPath, gunzipSync(readFileSync(matchRes.recordPath)));
      const explicitHtml = join(dir, "custom-name.html");
      const exp2 = exportReplayHtml(plainPath, { outDir: explicitHtml, title: "Custom Title $&" });
      assert.equal(exp2.outPath, explicitHtml);
      const html2 = readFileSync(explicitHtml, "utf8");
      assert.ok(html2.includes("<title>Custom Title $&amp;</title>"), "title replacement must not expand $&");
      assert.equal(exp2.ticksRecorded, exported.ticksRecorded);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Review 13 Control 2 — run FILE --repeat N whole-run determinism check", () => {
  it("passes in fast, vm (--workers 2), and isolated opponent seats; fails on non-deterministic bot and invalid flags", () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r13-c2-"));
    const dbPath = join(dir, "det.sqlite");
    try {
      const detBot = join(dir, "det-bot.js");
      writeFileSync(
        detBot,
        `
module.exports.loop = function () {
  Memory.ticks = (Memory.ticks || 0) + 1;
  const s = Game.spawns.Spawn1;
  if (s && !s.spawning && Object.keys(Game.creeps).length === 0) {
    s.spawnCreep([WORK, CARRY, MOVE], "w1");
  }
  const c = Game.creeps.w1;
  if (c) {
    const src = c.room.find(FIND_SOURCES)[0];
    if (src) {
      if (c.harvest(src) === ERR_NOT_IN_RANGE) c.moveTo(src);
    }
  }
};
`,
        "utf8",
      );

      const nonDetBot = join(dir, "nondet-bot.js");
      writeFileSync(
        nonDetBot,
        `
module.exports.loop = function () {
  if (Game.time === 1) {
    const t0 = Date.now();
    while (Date.now() <= t0 + 2) {}
    Memory.wallClock = Date.now();
  }
};
`,
        "utf8",
      );

      const fastScenario = join(dir, "fast.json");
      writeFileSync(
        fastScenario,
        JSON.stringify({
          name: "r13-c2-fast",
          goal: "economy",
          seed: 42,
          maxTicks: 25,
          executionMode: "fast",
          roomSpecs: [{ kind: "generated", roomName: "W2N2", seed: 42, ownerId: "blue", rcl: 1 }],
          seats: [{ id: "blue", username: "Blue", kind: "cjs", botPath: detBot, roomName: "W2N2" }],
        }),
        "utf8",
      );

      const fastRes = runCli(["run", fastScenario, "--mode", "fast", "--repeat", "2", "--db", dbPath, "--json"]);
      assert.equal(fastRes.status, 0, fastRes.stderr);
      const fastJson = JSON.parse(fastRes.stdout);
      assert.equal(fastJson.totalRuns, 2);
      assert.equal(fastJson.repeatCheck.passed, true);
      assert.equal(fastJson.repeatCheck.mismatches, 0);
      assert.equal(fastJson.repeatCheck.scenarios[0].uniqueHashes.length, 1);
      assert.match(fastJson.repeatCheck.scenarios[0].uniqueHashes[0], /^[0-9a-f]{64}$/);

      const vmScenario = join(dir, "vm.json");
      writeFileSync(
        vmScenario,
        JSON.stringify({
          name: "r13-c2-vm",
          goal: "arena",
          seed: 43,
          maxTicks: 20,
          executionMode: "vm",
          roomSpecs: [
            { kind: "generated", roomName: "W2N2", seed: 43, ownerId: "blue", rcl: 1 },
            { kind: "generated", roomName: "W3N2", seed: 44, ownerId: "red", rcl: 1 },
          ],
          seats: [
            { id: "blue", username: "Blue", kind: "cjs", botPath: detBot, roomName: "W2N2" },
            { id: "red", username: "Red", kind: "cjs", botPath: detBot, roomName: "W3N2" },
          ],
        }),
        "utf8",
      );

      const vmRes = runCli(["run", vmScenario, "--mode", "vm", "--repeat", "2", "--workers", "2", "--db", dbPath, "--json"]);
      assert.equal(vmRes.status, 0, vmRes.stderr);
      const vmJson = JSON.parse(vmRes.stdout);
      assert.equal(vmJson.repeatCheck.passed, true);
      assert.equal(vmJson.repeatCheck.scenarios[0].executionMode, "vm");
      assert.equal(vmJson.repeatCheck.scenarios[0].uniqueHashes.length, 1);

      const oppScenario = join(dir, "opp.json");
      writeFileSync(
        oppScenario,
        JSON.stringify({
          name: "r13-c2-opp",
          goal: "arena",
          seed: 45,
          maxTicks: 15,
          executionMode: "vm",
          roomSpecs: [
            { kind: "generated", roomName: "W2N2", seed: 45, ownerId: "blue", rcl: 1 },
            { kind: "generated", roomName: "W3N2", seed: 46, ownerId: "red", rcl: 1 },
          ],
          seats: [
            { id: "blue", username: "Blue", kind: "cjs", botPath: detBot, roomName: "W2N2" },
            { id: "red", username: "Red", kind: "cjs", botPath: detBot, roomName: "W3N2", isOpponent: true },
          ],
        }),
        "utf8",
      );

      const oppRes = runCli(["run", oppScenario, "--mode", "vm", "--repeat", "2", "--workers", "2", "--db", dbPath, "--json"]);
      assert.equal(oppRes.status, 0, oppRes.stderr);
      const oppJson = JSON.parse(oppRes.stdout);
      assert.equal(oppJson.repeatCheck.passed, true);
      assert.equal(oppJson.repeatCheck.scenarios[0].uniqueHashes.length, 1);
      const cl = oppJson.repeatCheck.scenarios[0].containmentLevel;
      assert.ok(typeof cl === "string" && cl.length > 0 && cl !== "vm context only", `expected isolated containment, got '${cl}'`);

      // Non-deterministic bot must FAIL with exit code 1.
      const ndScenario = join(dir, "nondet.json");
      writeFileSync(
        ndScenario,
        JSON.stringify({
          name: "r13-c2-nondet",
          goal: "economy",
          seed: 47,
          maxTicks: 5,
          executionMode: "vm",
          roomSpecs: [{ kind: "generated", roomName: "W2N2", seed: 47, ownerId: "blue", rcl: 1 }],
          seats: [{ id: "blue", username: "Blue", kind: "cjs", botPath: nonDetBot, roomName: "W2N2" }],
        }),
        "utf8",
      );

      const ndRes = runCli(["run", ndScenario, "--mode", "vm", "--repeat", "2", "--workers", "1", "--db", dbPath, "--json"]);
      assert.equal(ndRes.status, 1, `expected exit code 1, got ${ndRes.status}\n${ndRes.stdout}\n${ndRes.stderr}`);
      const ndJson = JSON.parse(ndRes.stdout);
      assert.equal(ndJson.repeatCheck.passed, false);
      assert.equal(ndJson.repeatCheck.mismatches, 1);
      assert.equal(ndJson.repeatCheck.scenarios[0].uniqueHashes.length, 2);

      // Invalid --repeat values fail cleanly.
      const bad0 = runCli(["run", fastScenario, "--repeat", "0"]);
      assert.notEqual(bad0.status, 0);
      assert.match(bad0.stderr, /Invalid --repeat/);

      const badAbc = runCli(["run", fastScenario, "--repeat", "abc"]);
      assert.notEqual(badAbc.status, 0);
      assert.match(badAbc.stderr, /Invalid --repeat/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
