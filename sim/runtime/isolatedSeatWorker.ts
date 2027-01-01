// sim/runtime/isolatedSeatWorker.ts — Child process host for a single untrusted `opponent:` seat.
// Communicates strictly via NDJSON on stdin (fd 0) and dedicated protocol pipe (fd 3);
// stdout is decoupled from protocol framing. Runs the bot inside VmSandboxDriver within
// an OS-isolated process (unshare [--user] --net + node --permission + clean env).

import { createWriteStream } from "node:fs";
import {
  createFactionState,
  createWorldState,
  type WorldState,
} from "../engine/worldState.ts";
import { decodeTerrain } from "../maps/mapGenerator.ts";
import { VmSandboxDriver } from "./botDrivers.ts";

const protoStream = createWriteStream(null as unknown as string, { fd: 3, autoClose: false });
const rawProtoWrite = protoStream.write.bind(protoStream);
let protoToken = "";

function sendMsg(obj: any, cb?: () => void): void {
  const payload = protoToken ? { ...obj, token: protoToken } : obj;
  if (cb) rawProtoWrite(`${JSON.stringify(payload)}\n`, cb);
  else rawProtoWrite(`${JSON.stringify(payload)}\n`);
}

let world: WorldState | null = null;
let driver: VmSandboxDriver | null = null;
let factionId = "red";
let lastConsoleLen = 0;
let lastConsoleDropped = 0;
let lastErrorLen = 0;
let lastNotifyLen = 0;

function syncWorldSnapshot(w: WorldState, msg: any): void {
  w.time = msg.time;
  if (Array.isArray(msg.rooms)) {
    for (const r of msg.rooms) {
      let existing = w.rooms[r.name];
      if (!existing) {
        existing = {
          name: r.name,
          roomType: r.roomType ?? "normal",
          status: r.status,
          terrain: r.terrainEncoded ? decodeTerrain(r.terrainEncoded) : new Uint8Array(2500),
          harvestedEnergyTotal: r.harvestedEnergyTotal ?? 0,
          econBySeat: {},
          eventLog: r.eventLog ?? [],
          visuals: {},
        };
        w.rooms[r.name] = existing;
      } else {
        if (r.terrainEncoded) existing.terrain = decodeTerrain(r.terrainEncoded);
        existing.roomType = r.roomType ?? existing.roomType;
        existing.status = r.status;
        existing.harvestedEnergyTotal = r.harvestedEnergyTotal ?? existing.harvestedEnergyTotal;
        existing.eventLog = r.eventLog ?? [];
        existing.visuals = {};
      }
    }
  }
  w.creeps = msg.creeps ?? {};
  w.powerCreeps = msg.powerCreeps ?? {};
  w.structures = msg.structures ?? {};
  w.sources = msg.sources ?? {};
  w.minerals = msg.minerals ?? {};
  w.deposits = msg.deposits ?? {};
  w.resources = msg.resources ?? {};
  w.tombstones = msg.tombstones ?? {};
  w.ruins = msg.ruins ?? {};
  w.constructionSites = msg.constructionSites ?? {};
  w.flags = msg.flags ?? {};
  w.nukes = msg.nukes ?? {};
  w.marketOrders = msg.marketOrders ?? {};
  w.transactions = msg.transactions ?? [];
  w.intents = [];
  w.intentSeq = 0;

  // Ensure faction metadata entries exist for owner lookup (isFriendly / username).
  if (Array.isArray(msg.factionsMeta)) {
    for (const fm of msg.factionsMeta) {
      if (!w.factions[fm.id]) {
        w.factions[fm.id] = createFactionState(fm.id, fm.username, { allyIds: fm.allyIds });
      } else {
        w.factions[fm.id].username = fm.username;
        w.factions[fm.id].allyIds = fm.allyIds ?? [];
      }
    }
  }
  const fac = w.factions[factionId];
  if (fac && msg.factionSync) {
    fac.gcl = msg.factionSync.gcl ?? fac.gcl;
    fac.gpl = msg.factionSync.gpl ?? fac.gpl;
    fac.credits = msg.factionSync.credits ?? fac.credits;
    fac.cpuLimit = msg.factionSync.cpuLimit ?? fac.cpuLimit;
    fac.cpuBucket = msg.factionSync.cpuBucket ?? fac.cpuBucket;
    fac.foreignSegment = msg.factionSync.foreignSegment ?? null;
    if (msg.factionSync.rawMemory !== undefined && msg.factionSync.rawMemory !== fac.rawMemory) {
      fac.rawMemory = msg.factionSync.rawMemory;
    }
    if (msg.factionSync.segments) {
      fac.segments = { ...msg.factionSync.segments };
    }
    if (msg.factionSync.interShardSegment !== undefined) {
      fac.interShardSegment = msg.factionSync.interShardSegment;
    }
    fac.rawMemorySetThisTick = false;
    fac.observedRoomsNextTick = new Set();
  }
}

function collectFactionOut(w: WorldState) {
  const fac = w.factions[factionId];
  const newLogs = fac.botConsoleLogs.slice(lastConsoleLen);
  const droppedDelta = Math.max(0, fac.botConsoleDropped - lastConsoleDropped);
  const newErrors = fac.botErrors.slice(lastErrorLen);
  const newNotifies = fac.notifyCalls.slice(lastNotifyLen);
  lastConsoleLen = fac.botConsoleLogs.length;
  lastConsoleDropped = fac.botConsoleDropped;
  lastErrorLen = fac.botErrors.length;
  lastNotifyLen = fac.notifyCalls.length;
  return {
    rawMemory: fac.rawMemory,
    rawMemorySetThisTick: fac.rawMemorySetThisTick,
    segments: fac.segments,
    activeSegments: fac.activeSegments,
    publicSegments: fac.publicSegments,
    defaultPublicSegment: fac.defaultPublicSegment,
    activeForeignSegmentRequest: fac.activeForeignSegmentRequest,
    interShardSegment: fac.interShardSegment,
    observedRoomsNextTick: Array.from(fac.observedRoomsNextTick),
    cpuBucket: fac.cpuBucket,
    memoryBytesLast: fac.ledger.memoryBytesLast,
    ordersCount: fac.ledger.ordersCount,
    nonDeterministic: fac.nonDeterministic,
    rngState: driver?.getRngState(),
    botConsoleLogs: newLogs,
    botConsoleDroppedDelta: droppedDelta,
    botErrors: newErrors,
    notifyCalls: newNotifies,
  };
}

function handleMessage(msg: any): void {
  try {
    if (msg.type === "init") {
      if (typeof msg.protoToken === "string" && msg.protoToken) {
        protoToken = msg.protoToken;
      }
      factionId = msg.factionId;
      world = createWorldState(msg.seed ?? 1, msg.config ?? { enableInvaders: false, enableKeepers: false, enableDecay: false });
      world.time = msg.time ?? 1;
      const fac = createFactionState(factionId, msg.username ?? factionId, {
        allyIds: msg.allyIds,
        cpuLimit: msg.cpuLimit,
      });
      if (msg.cpuBucket !== undefined) fac.cpuBucket = msg.cpuBucket;
      if (msg.gcl) fac.gcl = msg.gcl;
      if (msg.gpl) fac.gpl = msg.gpl;
      if (msg.segments) fac.segments = { ...msg.segments };
      world.factions[factionId] = fac;
      driver = new VmSandboxDriver({
        factionId,
        botPath: msg.botPath,
        world,
        weights: msg.weights,
        initialMemory: msg.initialMemory,
        initialRngState: msg.initialRngState,
        quiet: true,
        timeoutMs: msg.timeoutMs,
        cpuMode: msg.cpuMode,
        globalResetAtTicks: msg.globalResetAtTicks,
        consoleMaxLines: msg.consoleMaxLines,
        consoleMaxChars: msg.consoleMaxChars,
        deterministicClock: Boolean(msg.deterministicClock),
        ...(typeof msg.deterministicCpuStep === "number" ? { deterministicCpuStep: msg.deterministicCpuStep } : {}),
      });
      lastConsoleLen = 0;
      lastConsoleDropped = 0;
      lastErrorLen = 0;
      lastNotifyLen = 0;
      sendMsg({ type: "ready", id: msg.id });
      return;
    }

    if (msg.type === "tick") {
      if (!world || !driver) throw new Error("isolatedSeatWorker received tick before init");
      syncWorldSnapshot(world, msg);
      if (msg.doReset) driver.resetGlobal(world);
      const tickResult = driver.runTick(world);
      driver.flushMemory(world);
      const intents = world.intents.slice();
      world.intents = [];
      sendMsg({
        type: "result",
        id: msg.id,
        tickResult,
        intents,
        factionOut: collectFactionOut(world),
      });
      return;
    }

    if (msg.type === "console") {
      if (!world || !driver) throw new Error("isolatedSeatWorker received console before init");
      syncWorldSnapshot(world, msg);
      const res = driver.evalConsole(msg.code, world);
      driver.flushMemory(world);
      sendMsg({
        type: "console_result",
        id: msg.id,
        ok: res.ok,
        value: res.ok ? (res.value === undefined ? undefined : String(res.value)) : undefined,
        error: res.error,
        factionOut: collectFactionOut(world),
      });
      return;
    }

    if (msg.type === "exit") {
      try {
        driver?.dispose?.();
      } catch {
        // ignore
      }
      sendMsg({ type: "bye", id: msg.id }, () => process.exit(0));
    }
  } catch (err: any) {
    sendMsg({ type: "error", id: msg?.id ?? 0, error: err?.stack || err?.message || String(err) });
  }
}

let buf = "";
process.stdin.setEncoding?.("utf8");
process.stdin.on("data", (chunk: any) => {
  buf += String(chunk);
  let nl = buf.indexOf("\n");
  while (nl >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line.length > 0) {
      let parsed: any;
      try {
        parsed = JSON.parse(line);
      } catch (e: any) {
        sendMsg({ type: "error", id: 0, error: `Invalid NDJSON: ${e?.message ?? e}` });
      }
      if (parsed) handleMessage(parsed);
    }
    nl = buf.indexOf("\n");
  }
});

process.stdin.on("end", () => {
  process.exit(0);
});
