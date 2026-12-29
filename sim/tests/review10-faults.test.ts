import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import vm from "node:vm";
import { gunzipSync, gzipSync, inflateRawSync } from "node:zlib";
import { createFactionState, createWorldState, ensureRoom } from "../engine/worldState.ts";
import { TEST_MUTATIONS } from "../engine/tickResolver.ts";
import { runFuzzSuite } from "../referee/fuzzer.ts";
import { MatchRecorder } from "../runner/recorder.ts";

function runCli(args: string[]) {
  return spawnSync(process.execPath, ["--no-warnings", resolve("sim/cli.ts"), ...args], {
    encoding: "utf8",
    cwd: resolve("."),
    timeout: 60_000,
  });
}

function runFuzzerCli(args: string[]) {
  return spawnSync(process.execPath, ["--no-warnings", resolve("sim/referee/fuzzer.ts"), ...args], {
    encoding: "utf8",
    cwd: resolve("."),
    timeout: 60_000,
  });
}

function countGzipMembers(buf: Uint8Array): { count: number; trailingBytes: number } {
  let offset = 0;
  let count = 0;
  while (offset < buf.length) {
    if (offset + 18 > buf.length || buf[offset] !== 0x1f || buf[offset + 1] !== 0x8b || buf[offset + 2] !== 0x08) {
      return { count, trailingBytes: buf.length - offset };
    }
    const flags = buf[offset + 3];
    let pos = offset + 10;
    if (flags & 0x04) {
      const xlen = buf[pos] | (buf[pos + 1] << 8);
      pos += 2 + xlen;
    }
    if (flags & 0x08) {
      while (pos < buf.length && buf[pos++] !== 0) {
        // skip FNAME
      }
    }
    if (flags & 0x10) {
      while (pos < buf.length && buf[pos++] !== 0) {
        // skip FCOMMENT
      }
    }
    if (flags & 0x02) pos += 2;
    const inf = inflateRawSync(buf.subarray(pos), { info: true }) as unknown as {
      buffer: Uint8Array;
      engine: { bytesWritten: number };
    };
    const memberEnd = pos + inf.engine.bytesWritten + 8;
    if (memberEnd > buf.length) {
      return { count, trailingBytes: buf.length - offset };
    }
    count++;
    offset = memberEnd;
  }
  return { count, trailingBytes: 0 };
}

class StrictSingleMemberDecompressionStream {
  readable: any;
  writable: any;
  constructor(format: string) {
    if (format !== "gzip") throw new Error(`Unsupported format: ${format}`);
    const RS = (globalThis as any).ReadableStream;
    const WS = (globalThis as any).WritableStream;
    const chunks: Uint8Array[] = [];
    let ctrl: any;
    this.readable = new RS({
      start(c: any) {
        ctrl = c;
      },
    });
    this.writable = new WS({
      write(chunk: any) {
        chunks.push(new Uint8Array(chunk));
      },
      close() {
        try {
          const total = chunks.reduce((a, b) => a + b.byteLength, 0);
          const merged = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) {
            merged.set(c, off);
            off += c.byteLength;
          }
          const info = countGzipMembers(merged);
          if (info.count === 0 || info.trailingBytes > 0) {
            ctrl.error(new TypeError("Invalid gzip data."));
            return;
          }
          if (info.count > 1) {
            ctrl.error(new TypeError("Junk found after end of compressed data"));
            return;
          }
          const out = gunzipSync(merged);
          ctrl.enqueue(new Uint8Array(out.buffer, out.byteOffset, out.byteLength));
          ctrl.close();
        } catch (err) {
          ctrl.error(err);
        }
      },
    });
  }
}

function createReplaySandbox() {
  const html = readFileSync(resolve("sim/ui/replay.html"), "utf8");
  const m = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(m, "replay.html script tag not found");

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
      dispatch(ev: string, eventObj: any) {
        for (const fn of listeners[ev] ?? []) fn(eventObj);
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
          beginPath() {},
          arc() {},
          fill() {},
          stroke() {},
          moveTo() {},
          lineTo() {},
          fillText() {},
        };
      },
    };
    return elObj;
  };

  const elements = new Map<string, any>();
  const documentMock = {
    documentElement: makeEl("html"),
    body: makeEl("body"),
    getElementById(id: string) {
      let e = elements.get(id);
      if (!e) {
        e = makeEl(id.includes("Select") ? "select" : "div");
        elements.set(id, e);
      }
      return e;
    },
    createElement(tag: string) {
      return makeEl(tag);
    },
    addEventListener() {},
  };

  const alerts: string[] = [];
  const sandbox: any = {
    document: documentMock,
    window: { addEventListener() {} },
    console,
    alert(msg: string) {
      alerts.push(msg);
    },
    setInterval,
    clearInterval,
    Math,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    JSON,
    Date,
    Uint8Array,
    DataView,
    Blob: (globalThis as any).Blob,
    Response: (globalThis as any).Response,
    TextDecoder: (globalThis as any).TextDecoder,
    DecompressionStream: StrictSingleMemberDecompressionStream,
  };
  vm.createContext(sandbox);
  vm.runInContext(m[1], sandbox);
  return { sandbox, documentMock, alerts };
}

describe("Review 10 Fault 1 — fuzz seed 347", () => {
  it("passes seed 347 with 3,000 cases and 0 diffs", async () => {
    const res = await runFuzzSuite({ cases: 3000, seed: 347, quiet: true });
    assert.equal(res.passed, true);
    assert.equal(res.casesRun, 3000);
  });
});

describe("Review 10 Fault 2 — single-member gzip replay & inline load error", () => {
  it("writes single-member RFC 1952 gzip, loads single-member and legacy multi-member files in strict DecompressionStream, and shows inline error without alert()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r10-f2-"));
    try {
      const gzPath = join(dir, "match.jsonl.gz");
      const world = createWorldState(1, { enableInvaders: false, enableKeepers: false, enableDecay: false });
      world.factions.blue = createFactionState("blue", "blue", { cpuLimit: 20 });
      ensureRoom(world, "W2N2");
      const rec = new MatchRecorder({
        record: { path: gzPath, gzip: true },
        spec: {
          name: "gz_test",
          suite: "custom",
          variantLabel: "v",
          subtitle: "",
          roomName: "W2N2",
          seed: 1,
          maxTicks: 60,
          goal: "defense",
          executionMode: "fast",
          rooms: [],
          factions: [{ id: "blue", username: "Blue", kind: "scripted" }],
          creeps: [],
        } as any,
        world,
        defaultRoom: "W2N2",
        defenderId: "blue",
      });
      // Record 60 ticks so MatchRecorder flushes multiple times (every 25 frames).
      const emptyDrivers = new Map();
      for (let t = 1; t <= 60; t++) {
        rec.recordTick(world, t, emptyDrivers);
      }
      rec.finish({ tick: 60, winner: "blue", outcome: "held", terminationReason: "maxTicks", deaths: [] });
      rec.close();

      const rawGz = readFileSync(gzPath);
      const memberInfo = countGzipMembers(rawGz);
      assert.equal(memberInfo.count, 1, "MatchRecorder must emit a single RFC 1952 gzip member");
      assert.equal(memberInfo.trailingBytes, 0);

      const unpacked = gunzipSync(rawGz).toString("utf8");
      assert.ok(unpacked.includes('"type":"header"') && unpacked.includes('"type":"end"'));

      const gzipBin = spawnSync("gzip", ["-t", gzPath], { encoding: "utf8" });
      if (!gzipBin.error) {
        assert.equal(gzipBin.status, 0, gzipBin.stderr);
      }

      // 1) Load single-member .jsonl.gz through handleFile under strict DecompressionStream.
      const s1 = createReplaySandbox();
      s1.sandbox.__file = {
        name: "match.jsonl.gz",
        async arrayBuffer() {
          return rawGz.buffer.slice(rawGz.byteOffset, rawGz.byteOffset + rawGz.byteLength);
        },
      };
      await s1.sandbox.handleFile(s1.sandbox.__file);
      assert.deepEqual(s1.alerts, []);
      assert.equal(s1.documentMock.getElementById("loadError").style.display, "none");
      assert.equal(vm.runInContext("state.frames.length", s1.sandbox), 60);
      assert.deepEqual(Array.from(vm.runInContext("state.allRooms", s1.sandbox)), ["W2N2"]);

      // 2) Load legacy multi-member concatenated .jsonl.gz (2 gzipSync members).
      const lines = unpacked.trim().split("\n");
      const splitAt = Math.ceil(lines.length / 2);
      const part1 = gzipSync(Buffer.from(lines.slice(0, splitAt).join("\n") + "\n", "utf8"));
      const part2 = gzipSync(Buffer.from(lines.slice(splitAt).join("\n") + "\n", "utf8"));
      const legacyBuf = Buffer.concat([part1, part2]);
      assert.equal(countGzipMembers(legacyBuf).count, 2);

      const s2 = createReplaySandbox();
      s2.sandbox.__file = {
        name: "legacy.jsonl.gz",
        async arrayBuffer() {
          return legacyBuf.buffer.slice(legacyBuf.byteOffset, legacyBuf.byteOffset + legacyBuf.byteLength);
        },
      };
      await s2.sandbox.handleFile(s2.sandbox.__file);
      assert.deepEqual(s2.alerts, []);
      assert.equal(s2.documentMock.getElementById("loadError").style.display, "none");
      assert.equal(vm.runInContext("state.frames.length", s2.sandbox), 60);

      // 3) Invalid gzip shows inline #loadError without calling alert(), and re-selecting resets input.value.
      const badBuf = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]);
      const inputEl = s2.documentMock.getElementById("fileInput");
      inputEl.value = "C:\\fake\\bad.jsonl.gz";
      const fileObj = {
        name: "bad.jsonl.gz",
        async arrayBuffer() {
          return badBuf.buffer.slice(badBuf.byteOffset, badBuf.byteOffset + badBuf.byteLength);
        },
      };
      inputEl.dispatch("change", { target: Object.assign(inputEl, { files: [fileObj] }) });
      assert.equal(inputEl.value, "", "fileInput value must reset on change");
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(s2.alerts, [], "invalid replay must not call alert()");
      const errEl = s2.documentMock.getElementById("loadError");
      assert.equal(errEl.style.display, "block");
      assert.match(errEl.textContent, /Failed to load replay:/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Review 10 Fault 3 — replay.html unrecorded rooms", () => {
  it("lists only recorded rooms, labels unrecorded deaths, and keeps canvas on a recorded room when jumping to death", () => {
    const { sandbox, documentMock } = createReplaySandbox();
    const unrecordedRooms = ["W4N2", "W5N2", "W6N2", "W7N2", "W8N2"];
    const header = {
      type: "header",
      version: 1,
      scenario: "two_room_rec",
      rooms: ["W2N2", "W3N2"],
      defaultRoom: "W2N2",
      defenderId: "blue",
      seats: [{ id: "blue", username: "Blue", kind: "scripted" }],
      terrain: { W2N2: "0".repeat(2500), W3N2: "0".repeat(2500) },
      sources: {},
      minerals: {},
    };
    const frame1 = {
      type: "frame",
      tick: 1,
      rooms: ["W2N2", "W3N2"],
      creeps: [],
      structures: [],
      structuresRemoved: [],
      actions: [],
      controllers: {},
    };
    const frame2 = {
      type: "frame",
      tick: 2,
      rooms: ["W2N2", "W3N2"],
      creeps: [],
      structures: [],
      structuresRemoved: [],
      actions: [],
      controllers: {},
    };
    const end = {
      type: "end",
      deaths: [
        { tick: 1, id: "id_rec", name: "d_rec", room: "W3N2", owner: "blue", cause: "killed", x: 10, y: 10 },
        ...unrecordedRooms.map((rm, idx) => ({
          tick: 2,
          id: `id_unrec_${idx}`,
          name: `d_unrec_${idx}`,
          room: rm,
          owner: "blue",
          cause: "expired",
          x: 20,
          y: 20,
        })),
      ],
    };
    const text = [header, frame1, frame2, end].map((x) => JSON.stringify(x)).join("\n");
    sandbox.__parsed = vm.runInContext(`parseReplayText(${JSON.stringify(text)})`, sandbox);
    vm.runInContext(`loadReplayObj(__parsed, "two-room.jsonl")`, sandbox);

    const allRooms = Array.from(vm.runInContext("state.allRooms", sandbox));
    assert.deepEqual(allRooms, ["W2N2", "W3N2"]);

    const deathListText = documentMock
      .getElementById("deathsBox")
      .children.map((ch: any) => ch.innerHTML || ch.textContent)
      .join("\n");
    assert.match(deathListText, /\(not recorded\)/);

    // Jump to unrecorded death while currently viewing W2N2 -> stays on W2N2, jumps tick to 2.
    assert.equal(vm.runInContext("state.selectedRoom", sandbox), "W2N2");
    const unrecDeath = vm.runInContext("state.deaths[1]", sandbox);
    sandbox.__unrec = unrecDeath;
    vm.runInContext("jumpToDeath(__unrec)", sandbox);
    assert.equal(vm.runInContext("state.selectedRoom", sandbox), "W2N2");
    assert.equal(vm.runInContext("state.frames[state.frameIndex].tick", sandbox), 2);

    // Next death button stays on a recorded room when stepping onto unrecorded deaths.
    vm.runInContext("state.frameIndex = 0", sandbox);
    documentMock.getElementById("nextDeathBtn").dispatch("click", {});
    assert.ok(allRooms.includes(vm.runInContext("state.selectedRoom", sandbox)));
  });
});

describe("Review 10 Fault 4 — --console-out deduplication", () => {
  it("drops duplicate [log] and [event:result] when equal to [event:log] on the same tick, keeps distinct and result-only lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r10-f4-"));
    try {
      const botFile = join(dir, "bot.js");
      writeFileSync(
        botFile,
        `module.exports.loop = function () {
          if (Game.time === 1) console.log("NORMAL_BOT_LINE");
        };`,
        "utf8",
      );
      const scenFile = join(dir, "scen.json");
      writeFileSync(
        scenFile,
        JSON.stringify({
          name: "f4-console-dedup",
          goal: "economy",
          maxTicks: 6,
          executionMode: "fast",
          roomSpecs: [{ kind: "generated", roomName: "W2N2", seed: 12, ownerId: "blue", rcl: 1 }],
          seats: [{ id: "blue", username: "Blue", kind: "cjs", botPath: botFile, roomName: "W2N2" }],
          events: [
            { tick: 2, kind: "console", seat: "blue", console: 'console.log("SAME_LINE"); "SAME_LINE";' },
            { tick: 3, kind: "console", seat: "blue", console: 'console.log("DIFF_LOG"); "DIFF_RES";' },
            { tick: 4, kind: "console", seat: "blue", console: '"ONLY_RES";' },
          ],
        }),
        "utf8",
      );
      const dbFile = join(dir, "db.sqlite");
      const outTxt = join(dir, "console.txt");
      const proc = runCli(["run", scenFile, "--mode", "fast", "--json", "--db", dbFile, "--console-out", outTxt]);
      assert.equal(proc.status, 0, proc.stderr);

      const lines = readFileSync(outTxt, "utf8").trim().split("\n");
      assert.equal(lines.filter((l) => l.includes("NORMAL_BOT_LINE")).length, 1);
      assert.equal(lines.filter((l) => l.includes("SAME_LINE")).length, 1, `unexpected duplicate SAME_LINE:\n${lines.join("\n")}`);
      assert.match(lines.find((l) => l.includes("SAME_LINE"))!, /\[event:log\] SAME_LINE$/);
      assert.equal(lines.filter((l) => l.includes("[event:log] DIFF_LOG")).length, 1);
      assert.equal(lines.filter((l) => l.includes("[event:result] DIFF_RES")).length, 1);
      assert.equal(lines.filter((l) => l.includes("[log] DIFF_LOG")).length, 0);
      assert.equal(lines.filter((l) => l.includes("[event:result] ONLY_RES")).length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Review 10 Fault 6 — fuzzer --mutation and strict flag parsing", () => {
  it("catches damage_indestructible, lists all 50 mutations, and rejects invalid flags/names", () => {
    const listProc = runFuzzerCli(["--list-mutations"]);
    assert.equal(listProc.status, 0, listProc.stderr);
    const listed = listProc.stdout.trim().split("\n").filter(Boolean);
    assert.equal(listed.length, TEST_MUTATIONS.filter((m) => m !== "none").length);
    assert.equal(listed.length, 50);
    assert.ok(listed.includes("damage_indestructible"));

    const mutProc = runFuzzerCli(["--cases", "600", "--seed", "1", "--mutation", "damage_indestructible"]);
    assert.equal(mutProc.status, 1, `expected exit 1, got ${mutProc.status}\n${mutProc.stdout}\n${mutProc.stderr}`);
    assert.match(mutProc.stdout + mutProc.stderr, /DIFF_FOUND/);

    const badMut = runFuzzerCli(["--mutation", "damage_indestructibl"]);
    assert.notEqual(badMut.status, 0);
    assert.match(badMut.stderr, /damage_indestructible/);

    const badFlag = runFuzzerCli(["--bogus-flag"]);
    assert.notEqual(badFlag.status, 0);
    assert.match(badFlag.stderr, /--bogus-flag|unknown/i);
  });
});
