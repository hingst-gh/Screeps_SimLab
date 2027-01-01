// sim/runtime/isolatedSeatDriver.ts — Parent-side BotDriver launching an untrusted `opponent:`
// seat in a separate OS process (unshare [--user] --net + node --permission + clean env).

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeTerrain } from "../maps/mapGenerator.ts";
import { computeFactionVision } from "../engine/tickResolver.ts";
import { MEMORY_BYTE_LIMIT, type CpuMode } from "../engine/apiFactory.ts";
import {
  DEFAULT_CONSOLE_CHAR_LIMIT,
  DEFAULT_CONSOLE_LINE_LIMIT,
  type IntentRecord,
  type WorldState,
} from "../engine/worldState.ts";
import { buildCleanChildEnv } from "../tools/opponents.ts";
import { resolveBotEntry, type BotDriver, type TickRunResult } from "./botDrivers.ts";
import type { ContainmentProbe } from "./containment.ts";

interface PendingCall {
  resolve: (msg: any) => void;
  reject: (err: Error) => void;
}

const CREEP_INTENT_KINDS = new Set([
  "move",
  "move_follow",
  "pull",
  "harvest",
  "transfer",
  "withdraw",
  "pickup",
  "drop",
  "build",
  "repair",
  "dismantle",
  "attack",
  "ranged_attack",
  "ranged_mass_attack",
  "heal",
  "ranged_heal",
  "upgrade_controller",
  "claim_controller",
  "reserve_controller",
  "attack_controller",
  "sign_controller",
  "generate_safe_mode",
  "say",
  "suicide",
]);

const OWNED_STRUCTURE_INTENT_KINDS = new Set([
  "spawn_cancel",
  "spawn_set_directions",
  "spawn_creep",
  "renew_creep",
  "recycle_creep",
  "rampart_set_public",
  "activate_safe_mode",
  "unclaim_controller",
  "link_transfer",
  "tower_attack",
  "tower_heal",
  "tower_repair",
  "observe_room",
  "process_power",
  "lab_reaction",
  "lab_reverse_reaction",
  "lab_boost",
  "lab_unboost",
  "terminal_send",
  "launch_nuke",
  "factory_produce",
]);

const POWER_CREEP_INTENT_KINDS = new Set([
  "pc_spawn",
  "pc_renew",
  "pc_upgrade",
  "pc_delete",
  "pc_rename",
  "pc_enable_room",
  "pc_use_power",
  "pc_move",
  "pc_transfer",
  "pc_withdraw",
  "pc_pickup",
  "pc_drop",
  "pc_say",
  "pc_suicide",
]);

const FLAG_MUTATE_INTENT_KINDS = new Set([
  "remove_flag",
  "flag_color",
  "flag_pos",
]);

const MARKET_OWNED_ORDER_INTENT_KINDS = new Set([
  "market_cancel_order",
  "market_change_price",
  "market_extend_order",
]);

function hasOwnedControllerInRoom(world: WorldState, roomName: string, factionId: string): boolean {
  for (const id in world.structures) {
    const s = world.structures[id];
    if (s.structureType === "controller" && s.pos.roomName === roomName && s.ownerId === factionId) {
      return true;
    }
  }
  return false;
}

function hasOwnedTerminalInRoom(world: WorldState, roomName: string, factionId: string): boolean {
  for (const id in world.structures) {
    const s = world.structures[id];
    if (s.structureType === "terminal" && s.pos.roomName === roomName && s.ownerId === factionId) {
      return true;
    }
  }
  return false;
}

/**
 * Validates intents received from an isolated opponent child process against the
 * parent's authoritative WorldState. Rejects unknown/NPC kinds and any intent targeting
 * an actor not owned by `factionId`, always stamping `factionId` on accepted intents.
 */
export function filterIsolatedSeatIntents(
  world: WorldState,
  factionId: string,
  rawIntents: unknown,
): IntentRecord[] {
  if (!Array.isArray(rawIntents)) return [];
  const accepted: IntentRecord[] = [];
  for (const raw of rawIntents) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const kind = (raw as any).kind;
    const actorId = (raw as any).actorId;
    if (typeof kind !== "string" || !kind || typeof actorId !== "string" || !actorId) continue;
    const rawArgs = (raw as any).args;
    const args: Record<string, any> =
      rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};

    let allowed = false;
    if (CREEP_INTENT_KINDS.has(kind)) {
      allowed = world.creeps[actorId]?.ownerId === factionId;
    } else if (kind === "notify_when_attacked") {
      allowed =
        world.creeps[actorId]?.ownerId === factionId ||
        world.structures[actorId]?.ownerId === factionId ||
        world.powerCreeps[actorId]?.ownerId === factionId;
    } else if (OWNED_STRUCTURE_INTENT_KINDS.has(kind)) {
      allowed = world.structures[actorId]?.ownerId === factionId;
    } else if (kind === "structure_destroy") {
      const s = world.structures[actorId];
      if (s) {
        allowed =
          s.ownerId === factionId ||
          (!s.ownerId && hasOwnedControllerInRoom(world, s.pos.roomName, factionId));
      }
    } else if (kind === "pc_create") {
      allowed = actorId === factionId;
    } else if (POWER_CREEP_INTENT_KINDS.has(kind)) {
      allowed = world.powerCreeps[actorId]?.ownerId === factionId;
    } else if (kind === "create_site") {
      allowed = Boolean(world.rooms[actorId]);
    } else if (kind === "remove_site") {
      const cs = world.constructionSites[actorId];
      if (cs) {
        allowed =
          cs.ownerId === factionId ||
          hasOwnedControllerInRoom(world, cs.pos.roomName, factionId);
      }
    } else if (kind === "create_flag") {
      allowed =
        Boolean(world.rooms[actorId]) &&
        typeof args.name === "string" &&
        args.name.length > 0;
    } else if (FLAG_MUTATE_INTENT_KINDS.has(kind)) {
      allowed = world.flags[`${factionId}:${actorId}`]?.ownerId === factionId;
    } else if (kind === "market_create_order") {
      allowed = actorId === factionId;
    } else if (MARKET_OWNED_ORDER_INTENT_KINDS.has(kind)) {
      allowed =
        actorId === factionId &&
        typeof args.orderId === "string" &&
        world.marketOrders[args.orderId]?.ownerId === factionId;
    } else if (kind === "market_deal") {
      if (actorId === factionId) {
        allowed =
          args.yourRoomName === undefined ||
          (typeof args.yourRoomName === "string" &&
            hasOwnedTerminalInRoom(world, args.yourRoomName, factionId));
      }
    }

    if (!allowed) continue;
    accepted.push({
      kind,
      actorId,
      args,
      factionId,
      seq: world.intentSeq++,
    });
  }
  return accepted;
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
  private protoToken: string;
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
    deterministicClock?: boolean;
    deterministicCpuStep?: number;
  }) {
    this.factionId = opts.factionId;
    this.worldRef = opts.world;
    this.containment = opts.containment;
    this.protoToken = randomBytes(16).toString("hex");
    this.lastCpuMode = opts.cpuMode ?? "model";
    this.consoleMaxLines = opts.consoleMaxLines ?? DEFAULT_CONSOLE_LINE_LIMIT;
    this.consoleMaxChars = opts.consoleMaxChars ?? DEFAULT_CONSOLE_CHAR_LIMIT;
    this.lastRngState = opts.initialRngState;

    const { botDir } = resolveBotEntry(opts.botPath);
    const absBotPath = resolve(opts.botPath);
    const workerScript = fileURLToPath(new URL("./isolatedSeatWorker.ts", import.meta.url));
    const simDir = resolve(dirname(workerScript), "..");
    const repoRoot = resolve(simDir, "..");
    const runtimeDir = join(simDir, "runtime");
    const engineDir = join(simDir, "engine");
    const mapGeneratorFile = join(simDir, "maps", "mapGenerator.ts");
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
        `--allow-fs-read=${runtimeDir}`,
        `--allow-fs-read=${engineDir}`,
        `--allow-fs-read=${mapGeneratorFile}`,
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

    // fd 0 = stdin (parent->child), fd 1 = stdout (diagnostic only, never parsed),
    // fd 2 = stderr (diagnostic only), fd 3 = dedicated child->parent NDJSON protocol pipe.
    this.child = spawn(cmd, args, {
      cwd: repoRoot,
      env: cleanEnv,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });

    this.child.stdout?.setEncoding?.("utf8");
    this.child.stderr?.setEncoding?.("utf8");
    // Drain child stdout solely into diagnostics so a VM-escaped bundle writing to stdout cannot spoof protocol frames.
    this.child.stdout?.on("data", (chunk: any) => {
      this.stderrTail = (this.stderrTail + `[stdout] ${String(chunk)}`).slice(-2000);
    });
    this.child.stderr?.on("data", (chunk: any) => {
      this.stderrTail = (this.stderrTail + String(chunk)).slice(-2000);
    });

    const protoStream = this.child.stdio[3];
    protoStream?.setEncoding?.("utf8");
    protoStream?.on("data", (chunk: any) => {
      this.buf += String(chunk);
      let nl = this.buf.indexOf("\n");
      while (nl >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (line.length > 0) {
          try {
            const msg = JSON.parse(line);
            if (!msg || typeof msg !== "object" || msg.token !== this.protoToken) {
              this.stderrTail = (this.stderrTail + `\n[proto] rejected untrusted frame`).slice(-2000);
            } else {
              const call = this.pending.get(msg.id);
              if (call) {
                this.pending.delete(msg.id);
                if (msg.type === "error") call.reject(new Error(msg.error));
                else call.resolve(msg);
              }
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
      protoToken: this.protoToken,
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
      deterministicClock: Boolean(opts.deterministicClock),
      ...(typeof opts.deterministicCpuStep === "number" ? { deterministicCpuStep: opts.deterministicCpuStep } : {}),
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
    if (typeof out.rawMemory === "string" && out.rawMemory.length <= MEMORY_BYTE_LIMIT) {
      fac.rawMemory = out.rawMemory;
    }
    fac.rawMemorySetThisTick = Boolean(out.rawMemorySetThisTick);
    if (out.segments && typeof out.segments === "object" && !Array.isArray(out.segments)) {
      fac.segments = { ...out.segments };
    }
    if (Array.isArray(out.activeSegments)) fac.activeSegments = out.activeSegments;
    if (Array.isArray(out.publicSegments)) fac.publicSegments = out.publicSegments;
    fac.defaultPublicSegment = out.defaultPublicSegment ?? null;
    fac.activeForeignSegmentRequest = out.activeForeignSegmentRequest ?? null;
    if (out.interShardSegment !== undefined) fac.interShardSegment = out.interShardSegment;
    let observerCount = 0;
    for (const sid in world.structures) {
      const s = world.structures[sid];
      if (s.ownerId === this.factionId && s.structureType === "observer") observerCount++;
    }
    const nextObserved = new Set<string>();
    if (observerCount > 0 && Array.isArray(out.observedRoomsNextTick)) {
      for (const rn of out.observedRoomsNextTick) {
        if (nextObserved.size >= observerCount) break;
        if (typeof rn === "string" && world.rooms[rn]) nextObserved.add(rn);
      }
    }
    fac.observedRoomsNextTick = nextObserved;
    if (typeof out.cpuBucket === "number" && Number.isFinite(out.cpuBucket)) {
      fac.cpuBucket = Math.max(0, Math.min(10000, out.cpuBucket));
    }
    fac.nonDeterministic = fac.nonDeterministic || Boolean(out.nonDeterministic);
    if (typeof out.rngState === "number") this.lastRngState = out.rngState;
    if (typeof out.memoryBytesLast === "number" && Number.isFinite(out.memoryBytesLast)) {
      fac.ledger.memoryBytesLast = Math.max(0, Math.min(MEMORY_BYTE_LIMIT, out.memoryBytesLast));
    }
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
    const accepted = filterIsolatedSeatIntents(world, this.factionId, reply.intents);
    for (let i = 0; i < accepted.length; i++) {
      world.intents.push(accepted[i]);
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
