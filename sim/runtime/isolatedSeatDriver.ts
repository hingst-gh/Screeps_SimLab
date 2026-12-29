// sim/runtime/isolatedSeatDriver.ts — Parent-side BotDriver launching an untrusted `opponent:`
// seat in a separate OS process (unshare [--user] --net + node --permission + clean env).

import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeTerrain } from "../maps/mapGenerator.ts";
import { computeFactionVision } from "../engine/tickResolver.ts";
import type { CpuMode } from "../engine/apiFactory.ts";
import {
  DEFAULT_CONSOLE_CHAR_LIMIT,
  DEFAULT_CONSOLE_LINE_LIMIT,
  type WorldState,
} from "../engine/worldState.ts";
import { buildCleanChildEnv } from "../tools/opponents.ts";
import { resolveBotEntry, type BotDriver, type TickRunResult } from "./botDrivers.ts";
import type { ContainmentProbe } from "./containment.ts";

interface PendingCall {
  resolve: (msg: any) => void;
  reject: (err: Error) => void;
}

function filterMapByRooms<T extends { pos: { roomName: string } }>(
  map: Record<string, T>,
  visible: Set<string>,
  ownerFallback?: string,
): Record<string, T> {
  const out: Record<string, T> = {};
  for (const id in map) {
    const obj = map[id];
    if (visible.has(obj.pos.roomName) || (ownerFallback && (obj as any).ownerId === ownerFallback)) {
      out[id] = obj;
    }
  }
  return out;
}

export class IsolatedSeatDriver implements BotDriver {
  readonly factionId: string;
  readonly kind = "isolated" as const;
  readonly isAsync = true;
  readonly containment: ContainmentProbe;

  private child: ChildProcess;
  private tempHome: string;
  private pending = new Map<number, PendingCall>();
  private nextId = 1;
  private buf = "";
  private stderrTail = "";
  private sentTerrains = new Set<string>();
  private readyPromise: Promise<void>;
  private closed = false;
  private pendingReset = false;
  private lastCpuMode: CpuMode;
  private worldRef: WorldState;
  private consoleMaxLines: number;
  private consoleMaxChars: number;
  private lastRngState?: number;

  constructor(opts: {
    factionId: string;
    botPath: string;
    world: WorldState;
    containment: ContainmentProbe;
    weights?: Record<string, number>;
    initialMemory?: Record<string, any>;
    initialRngState?: number;
    timeoutMs?: number;
    cpuMode?: CpuMode;
    globalResetAtTicks?: number[];
    consoleMaxLines?: number;
    consoleMaxChars?: number;
  }) {
    this.factionId = opts.factionId;
    this.worldRef = opts.world;
    this.containment = opts.containment;
    this.lastCpuMode = opts.cpuMode ?? "model";
    this.consoleMaxLines = opts.consoleMaxLines ?? DEFAULT_CONSOLE_LINE_LIMIT;
    this.consoleMaxChars = opts.consoleMaxChars ?? DEFAULT_CONSOLE_CHAR_LIMIT;
    this.lastRngState = opts.initialRngState;

    const { botDir } = resolveBotEntry(opts.botPath);
    const absBotPath = resolve(opts.botPath);
    const workerScript = fileURLToPath(new URL("./isolatedSeatWorker.ts", import.meta.url));
    const simDir = resolve(dirname(workerScript), "..");
    const repoRoot = resolve(simDir, "..");
    const nodeModulesDir = join(repoRoot, "node_modules");
    const packageJsonPath = join(repoRoot, "package.json");

    this.tempHome = mkdtempSync(join(tmpdir(), "simlab-seat-"));
    mkdirSync(join(this.tempHome, "tmp"), { recursive: true });
    const cleanEnv = buildCleanChildEnv(this.tempHome, false);
    cleanEnv.SIM_ISOLATED_SEAT = "1";

    const nodeArgs: string[] = ["--no-warnings"];
    if (this.containment.hasNodePermission) {
      nodeArgs.push(
        "--permission",
        `--allow-fs-read=${simDir}`,
        `--allow-fs-read=${nodeModulesDir}`,
        `--allow-fs-read=${packageJsonPath}`,
        `--allow-fs-read=${botDir}`,
      );
      if (botDir !== absBotPath) {
        nodeArgs.push(`--allow-fs-read=${absBotPath}`);
      }
    }
    nodeArgs.push(workerScript);

    const cmd = this.containment.unshareArgs ? "unshare" : process.execPath;
    const args = this.containment.unshareArgs
      ? [...this.containment.unshareArgs, process.execPath, ...nodeArgs]
      : nodeArgs;

    this.child = spawn(cmd, args, {
      cwd: repoRoot,
      env: cleanEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.stdout?.setEncoding?.("utf8");
    this.child.stderr?.setEncoding?.("utf8");
    this.child.stderr?.on("data", (chunk: any) => {
      this.stderrTail = (this.stderrTail + String(chunk)).slice(-2000);
    });
    this.child.stdout?.on("data", (chunk: any) => {
      this.buf += String(chunk);
      let nl = this.buf.indexOf("\n");
      while (nl >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (line.length > 0) {
          try {
            const msg = JSON.parse(line);
            const call = this.pending.get(msg.id);
            if (call) {
              this.pending.delete(msg.id);
              if (msg.type === "error") call.reject(new Error(msg.error));
              else call.resolve(msg);
            }
          } catch (e: any) {
            this.stderrTail = (this.stderrTail + `\n[ndjson] ${e?.message ?? e}: ${line.slice(0, 200)}`).slice(-2000);
          }
        }
        nl = this.buf.indexOf("\n");
      }
    });
    this.child.on("error", (err) => {
      this.rejectAll(new Error(`Isolated seat '${this.factionId}' spawn error: ${err?.message ?? err}`));
    });
    this.child.on("exit", (code) => {
      if (!this.closed) {
        this.rejectAll(
          new Error(`Isolated seat '${this.factionId}' exited unexpectedly (code=${code}): ${this.stderrTail}`),
        );
      }
    });

    const fac = opts.world.factions[opts.factionId];
    this.readyPromise = this.request({
      type: "init",
      factionId: opts.factionId,
      username: fac?.username ?? opts.factionId,
      allyIds: fac?.allyIds ?? [],
      botPath: absBotPath,
      weights: opts.weights,
      initialMemory: opts.initialMemory,
      initialRngState: opts.initialRngState,
      cpuLimit: fac?.cpuLimit,
      cpuBucket: fac?.cpuBucket,
      gcl: fac?.gcl,
      gpl: fac?.gpl,
      segments: fac?.segments,
      seed: opts.world.seed,
      config: opts.world.config,
      time: opts.world.time,
      timeoutMs: opts.timeoutMs,
      cpuMode: this.lastCpuMode,
      globalResetAtTicks: opts.globalResetAtTicks,
      consoleMaxLines: this.consoleMaxLines,
      consoleMaxChars: this.consoleMaxChars,
    }).then(() => {});
  }

  private rejectAll(err: Error): void {
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
  }

  private request(payload: Record<string, any>): Promise<any> {
    if (this.closed || !this.child.stdin) {
      return Promise.reject(new Error(`Isolated seat '${this.factionId}' is closed`));
    }
    const id = this.nextId++;
    return new Promise((resolveCall, rejectCall) => {
      this.pending.set(id, { resolve: resolveCall, reject: rejectCall });
      this.child.stdin!.write(`${JSON.stringify({ ...payload, id })}\n`);
    });
  }

  private buildSnapshot(world: WorldState) {
    const visible = computeFactionVision(world, this.factionId);
    const rooms: any[] = [];
    for (const rn of visible) {
      const r = world.rooms[rn];
      if (!r) continue;
      const includeTerrain = !this.sentTerrains.has(rn);
      if (includeTerrain) this.sentTerrains.add(rn);
      rooms.push({
        name: r.name,
        roomType: r.roomType,
        status: r.status,
        harvestedEnergyTotal: r.harvestedEnergyTotal,
        eventLog: r.eventLog,
        ...(includeTerrain ? { terrainEncoded: encodeTerrain(r.terrain) } : {}),
      });
    }
    for (const rn in world.rooms) {
      if (visible.has(rn) || this.sentTerrains.has(rn)) continue;
      const r = world.rooms[rn];
      this.sentTerrains.add(rn);
      rooms.push({
        name: r.name,
        roomType: r.roomType,
        status: r.status,
        harvestedEnergyTotal: 0,
        eventLog: [],
        terrainEncoded: encodeTerrain(r.terrain),
      });
    }
    const fac = world.factions[this.factionId];
    const factionsMeta = Object.values(world.factions).map((f) => ({
      id: f.id,
      username: f.username,
      allyIds: f.allyIds,
    }));
    const powerCreeps: Record<string, any> = {};
    for (const id in world.powerCreeps) {
      const pc = world.powerCreeps[id];
      if (pc.ownerId === this.factionId || (pc.pos && visible.has(pc.pos.roomName))) {
        powerCreeps[id] = pc;
      }
    }
    const flags: Record<string, any> = {};
    for (const k in world.flags) {
      const fl = world.flags[k];
      if (fl.ownerId === this.factionId || visible.has(fl.pos.roomName)) {
        flags[k] = fl;
      }
    }
    return {
      time: world.time,
      rooms,
      creeps: filterMapByRooms(world.creeps, visible, this.factionId),
      powerCreeps,
      structures: filterMapByRooms(world.structures, visible),
      sources: filterMapByRooms(world.sources, visible),
      minerals: filterMapByRooms(world.minerals, visible),
      deposits: filterMapByRooms(world.deposits, visible),
      resources: filterMapByRooms(world.resources, visible),
      tombstones: filterMapByRooms(world.tombstones, visible),
      ruins: filterMapByRooms(world.ruins, visible),
      constructionSites: filterMapByRooms(world.constructionSites, visible),
      flags,
      nukes: filterMapByRooms(world.nukes, visible),
      factionsMeta,
      factionSync: fac
        ? {
            gcl: fac.gcl,
            gpl: fac.gpl,
            credits: fac.credits,
            cpuLimit: fac.cpuLimit,
            cpuBucket: fac.cpuBucket,
            rawMemory: fac.rawMemory,
            segments: fac.segments,
            foreignSegment: fac.foreignSegment,
            interShardSegment: fac.interShardSegment,
          }
        : undefined,
    };
  }

  private applyFactionOut(world: WorldState, out: any, tickResult?: TickRunResult): void {
    const fac = world.factions[this.factionId];
    if (!fac || !out) return;
    fac.rawMemory = out.rawMemory ?? fac.rawMemory;
    fac.rawMemorySetThisTick = Boolean(out.rawMemorySetThisTick);
    if (out.segments) fac.segments = { ...out.segments };
    if (Array.isArray(out.activeSegments)) fac.activeSegments = out.activeSegments;
    if (Array.isArray(out.publicSegments)) fac.publicSegments = out.publicSegments;
    fac.defaultPublicSegment = out.defaultPublicSegment ?? null;
    fac.activeForeignSegmentRequest = out.activeForeignSegmentRequest ?? null;
    if (out.interShardSegment !== undefined) fac.interShardSegment = out.interShardSegment;
    fac.observedRoomsNextTick = new Set(Array.isArray(out.observedRoomsNextTick) ? out.observedRoomsNextTick : []);
    fac.cpuBucket = out.cpuBucket ?? fac.cpuBucket;
    fac.nonDeterministic = fac.nonDeterministic || Boolean(out.nonDeterministic);
    if (typeof out.rngState === "number") this.lastRngState = out.rngState;
    fac.ledger.memoryBytesLast = out.memoryBytesLast ?? fac.ledger.memoryBytesLast;
    if (Array.isArray(out.botConsoleLogs)) {
      for (const l of out.botConsoleLogs) {
        if (fac.botConsoleLogs.length < this.consoleMaxLines) fac.botConsoleLogs.push(l);
        else fac.botConsoleDropped++;
      }
    }
    if (typeof out.botConsoleDroppedDelta === "number" && out.botConsoleDroppedDelta > 0) {
      fac.botConsoleDropped += out.botConsoleDroppedDelta;
    }
    if (Array.isArray(out.botErrors)) {
      for (const e of out.botErrors) {
        if (fac.botErrors.length < 200) fac.botErrors.push(e);
      }
    }
    if (Array.isArray(out.notifyCalls)) {
      for (const n of out.notifyCalls) {
        if (fac.notifyCalls.length < 200) fac.notifyCalls.push(n);
      }
    }
    if (tickResult) {
      fac.ledger.jsCpuTotalMs += tickResult.jsCpuMs;
      fac.ledger.intentCpuTotal += tickResult.intentCpu;
      fac.ledger.intentCountTotal += tickResult.intentCount;
      fac.ledger.modelCpuTotal += tickResult.modelCpu;
      fac.ledger.cpuUsedTotalMs += tickResult.cpuMs;
      if (fac.ledger.cpuSamplesMs.length < 200000) fac.ledger.cpuSamplesMs.push(tickResult.cpuMs);
      if (fac.ledger.modelCpuSamples.length < 200000) fac.ledger.modelCpuSamples.push(tickResult.modelCpu);
      if (fac.ledger.wallCpuSamplesMs.length < 200000) fac.ledger.wallCpuSamplesMs.push(tickResult.jsCpuMs);
      if (tickResult.cpuMs > fac.ledger.maxCpuMs) fac.ledger.maxCpuMs = tickResult.cpuMs;
      if (tickResult.modelCpu > fac.ledger.maxModelCpu) fac.ledger.maxModelCpu = tickResult.modelCpu;
      if (tickResult.jsCpuMs > fac.ledger.maxWallMs) fac.ledger.maxWallMs = tickResult.jsCpuMs;
      if (fac.cpuBucket < fac.ledger.minBucket) fac.ledger.minBucket = fac.cpuBucket;
      if (tickResult.tickLimitExceeded) fac.ledger.tickLimitExceededTicks++;
    }
  }

  async runTick(world: WorldState): Promise<TickRunResult> {
    this.worldRef = world;
    await this.readyPromise;
    const snap = this.buildSnapshot(world);
    const doReset = this.pendingReset;
    this.pendingReset = false;
    const reply = await this.request({ type: "tick", doReset, ...snap });
    if (Array.isArray(reply.intents)) {
      for (const it of reply.intents) {
        world.intents.push({ ...it, factionId: this.factionId, seq: world.intentSeq++ });
      }
    }
    const tickResult: TickRunResult = reply.tickResult;
    this.applyFactionOut(world, reply.factionOut, tickResult);
    return tickResult;
  }

  async evalConsole(code: string, world: WorldState): Promise<{ ok: boolean; value?: any; error?: string }> {
    this.worldRef = world;
    await this.readyPromise;
    const snap = this.buildSnapshot(world);
    const reply = await this.request({ type: "console", code, ...snap });
    this.applyFactionOut(world, reply.factionOut);
    return { ok: Boolean(reply.ok), value: reply.value, error: reply.error };
  }

  resetGlobal(_world: WorldState): void {
    this.pendingReset = true;
  }

  flushMemory(world: WorldState = this.worldRef): string {
    return world.factions[this.factionId]?.rawMemory ?? "";
  }

  setCreepMemory(creepName: string, mem: Record<string, any>, world: WorldState = this.worldRef): void {
    const faction = world.factions[this.factionId];
    if (!faction) return;
    let parsed: Record<string, any> = {};
    if (faction.rawMemory) {
      try {
        const obj = JSON.parse(faction.rawMemory);
        if (obj && typeof obj === "object" && !Array.isArray(obj)) parsed = obj;
      } catch {
        parsed = {};
      }
    }
    if (!parsed.creeps || typeof parsed.creeps !== "object" || Array.isArray(parsed.creeps)) {
      parsed.creeps = {};
    }
    parsed.creeps[creepName] = {
      ...(parsed.creeps[creepName] && typeof parsed.creeps[creepName] === "object" ? parsed.creeps[creepName] : {}),
      ...JSON.parse(JSON.stringify(mem)),
    };
    const raw = JSON.stringify(parsed);
    faction.rawMemory = raw;
    faction.ledger.memoryBytesLast = raw.length;
  }

  getRngState(): number | undefined {
    return this.lastRngState;
  }

  readMemoryPath(path: string, world: WorldState = this.worldRef): any {
    const raw = world.factions[this.factionId]?.rawMemory;
    if (!raw || !path) return undefined;
    try {
      let cur: any = JSON.parse(raw);
      for (const part of path.split(".")) {
        if (cur == null || typeof cur !== "object") return undefined;
        cur = cur[part];
      }
      return cur;
    } catch {
      return undefined;
    }
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.child.stdin?.write(`${JSON.stringify({ type: "exit", id: this.nextId++ })}\n`);
      this.child.stdin?.end();
    } catch {
      // ignore
    }
    try {
      this.child.kill();
    } catch {
      // ignore
    }
    try {
      rmSync(this.tempHome, { recursive: true, force: true });
    } catch {
      // ignore
    }
    this.rejectAll(new Error("Disposed"));
  }
}
