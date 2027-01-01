// sim/runtime/botDrivers.ts — Switchable Dual-Mode Bot Runtime.
// - FastRealmDriver (Approach C): Single CJS bot in native V8 realm (zero vm marshaling)
//   with ~100-tick batched vm.Script.runInThisContext watchdog (U2).
// - VmSandboxDriver (Approach A): Isolated node:vm sandbox per CJS bot (safe multi-bot PvP/co-op).
// - ScriptedActorDriver: Zero-overhead native TS tactical squads.

import { readFileSync, existsSync, statSync } from "node:fs";
import { resolve, dirname, join, relative, isAbsolute } from "node:path";
import { createRequire } from "node:module";
import vm from "node:vm";
import { createScreepsRealm, MEMORY_BYTE_LIMIT, type ApiTrackerLike, type CpuMode, type ScreepsRealm } from "../engine/apiFactory.ts";
import { computeFactionVision } from "../engine/tickResolver.ts";
import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import { posRange } from "../engine/coords.ts";
import { createPrng, type PrngFn } from "../engine/prng.ts";
import {
  DEFAULT_CONSOLE_CHAR_LIMIT,
  DEFAULT_CONSOLE_LINE_LIMIT,
  simTickToEpochMs,
  type WorldState,
} from "../engine/worldState.ts";

export function createDeterministicDateConstructor(
  getNowMs: () => number,
  BaseDate: DateConstructor = Date,
): DateConstructor {
  const DetDate = function (this: any, ...args: any[]) {
    if (!new.target) {
      return new BaseDate(getNowMs()).toUTCString();
    }
    if (args.length === 0) {
      return Reflect.construct(BaseDate, [getNowMs()], new.target);
    }
    return Reflect.construct(BaseDate, args, new.target);
  } as unknown as DateConstructor;
  Object.setPrototypeOf(DetDate, BaseDate);
  Object.defineProperty(DetDate, "prototype", { value: BaseDate.prototype, writable: false, enumerable: false, configurable: false });
  DetDate.now = () => getNowMs();
  DetDate.parse = (s: string) => BaseDate.parse(s);
  DetDate.UTC = BaseDate.UTC.bind(BaseDate);
  return DetDate;
}

const require = createRequire(import.meta.url);
const realLodash = require("lodash");

export const DEFAULT_WATCHDOG_MS = 5000;
export const WATCHDOG_BATCH_TICKS = 100;

export type ExecutionMode = "auto" | "vm" | "fast";
export type ResolvedExecutionMode = "vm" | "fast";

export function resolveBotEntry(botPath: string): { entryFile: string; botDir: string } {
  const abs = resolve(botPath);
  if (!existsSync(abs)) {
    throw new Error(`Bot path not found: ${abs}`);
  }
  const st = statSync(abs);
  if (st.isDirectory()) {
    const entryFile = join(abs, "main.js");
    if (!existsSync(entryFile) || !statSync(entryFile).isFile()) {
      throw new Error(`Bot folder '${abs}' is missing main.js`);
    }
    return { entryFile, botDir: abs };
  }
  return { entryFile: abs, botDir: dirname(abs) };
}

export function resolveExecutionMode(
  requested: ExecutionMode,
  cjsBotCount: number,
  hasOpponent = false,
): ResolvedExecutionMode {
  if (requested === "fast" && hasOpponent) {
    throw new Error(
      "Opponent seats are refused in fast in-process mode; use --mode vm or --mode auto.",
    );
  }
  if (requested === "auto") {
    return cjsBotCount <= 1 && !hasOpponent ? "fast" : "vm";
  }
  if (requested === "fast" && cjsBotCount >= 2) {
    throw new Error(
      `Fast shared-realm mode supports at most 1 CommonJS bot (got ${cjsBotCount}); use --mode vm or --mode auto for multi-bot matches.`,
    );
  }
  return requested;
}

export interface TickRunResult {
  cpuMs: number; // active clock CPU (model in model mode, wall+intent in wall mode)
  modelCpu: number;
  jsCpuMs: number; // wall-clock milliseconds spent inside bot tick
  intentCpu: number;
  intentCount: number;
  tickLimitExceeded?: boolean;
  timedOut?: boolean;
  error?: string;
}

export interface BotDriver {
  readonly factionId: string;
  readonly kind: "fast" | "vm" | "scripted" | "isolated";
  readonly isAsync?: boolean;
  runTick(world: WorldState): TickRunResult | Promise<TickRunResult>;
  evalConsole?(code: string, world: WorldState): { ok: boolean; value?: any; error?: string } | Promise<{ ok: boolean; value?: any; error?: string }>;
  resetGlobal?(world: WorldState): void;
  flushMemory?(world?: WorldState): string;
  readMemoryPath?(path: string, world: WorldState): any;
  setCreepMemory?(creepName: string, mem: Record<string, any>, world?: WorldState): void;
  getRngState?(): number | undefined;
  inspectGlobal?(expr: string): any;
  dispose?(): void;
}

export function mergeCreepMemoryIntoRaw(
  world: WorldState,
  factionId: string,
  creepName: string,
  mem: Record<string, any>,
  overwriteExisting = true,
): void {
  const faction = world.factions[factionId];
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
  const cloned = JSON.parse(JSON.stringify(mem));
  const existing = parsed.creeps[creepName];
  if (existing && typeof existing === "object" && !Array.isArray(existing)) {
    parsed.creeps[creepName] = overwriteExisting
      ? { ...existing, ...cloned }
      : { ...cloned, ...existing };
  } else {
    parsed.creeps[creepName] = cloned;
  }
  const raw = JSON.stringify(parsed);
  faction.rawMemory = raw;
  faction.ledger.memoryBytesLast = raw.length;
}

function getDotValue(root: any, path: string): any {
  if (!path || root == null || typeof root !== "object") return undefined;
  const parts = path.split(".");
  let cur: any = root;
  for (let i = 0; i < parts.length; i++) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[parts[i]];
  }
  if (cur === undefined) return undefined;
  try {
    const j = JSON.stringify(cur);
    return j === undefined ? undefined : JSON.parse(j);
  } catch {
    return undefined;
  }
}

function hashString(str: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function formatLogArg(a: any): string {
  if (typeof a === "string") return a;
  if (a === undefined) return "undefined";
  if (a === null) return "null";
  if (a instanceof Error) return a.stack || a.message;
  try {
    return JSON.stringify(a);
  } catch {
    return String(a);
  }
}

function makeCapturedConsole(
  getWorld: () => WorldState,
  factionId: string,
  mirrorToStdout: boolean,
  opts?: { maxLines?: number; maxChars?: number },
) {
  const maxLines = opts?.maxLines ?? DEFAULT_CONSOLE_LINE_LIMIT;
  const maxChars = opts?.maxChars ?? DEFAULT_CONSOLE_CHAR_LIMIT;
  const push = (level: string, args: any[]) => {
    const world = getWorld();
    const faction = world.factions[factionId];
    const text = args.map(formatLogArg).join(" ");
    if (faction) {
      if (faction.botConsoleLogs.length < maxLines) {
        const clipped = maxChars > 0 && text.length > maxChars ? text.slice(0, maxChars) : text;
        faction.botConsoleLogs.push({ tick: world.time, level, text: clipped });
      } else {
        faction.botConsoleDropped++;
      }
    }
    if (mirrorToStdout) {
      (console as any)[level]?.(`[${factionId}@t${world.time}]`, ...args);
    }
  };
  return {
    log: (...args: any[]) => push("log", args),
    info: (...args: any[]) => push("info", args),
    warn: (...args: any[]) => push("warn", args),
    error: (...args: any[]) => push("error", args),
    debug: (...args: any[]) => push("debug", args),
    trace: (...args: any[]) => push("trace", args),
  };
}

function recordBotError(world: WorldState, factionId: string, message: string, stack?: string): void {
  const faction = world.factions[factionId];
  if (!faction) return;
  if (faction.botErrors.length < 200) {
    faction.botErrors.push({ tick: world.time, message, stack });
  }
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const rel = relative(baseDir, targetPath);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function makeBotRequire(
  baseDir: string,
  evalFile: (filePath: string, mod: { exports: any }, req: (id: string) => any) => void,
) {
  const cache = new Map<string, { exports: any }>();
  const makeScopedRequire = (fromDir: string) => (id: string): any => {
    if (id === "lodash" || id === "lodash/lodash") return realLodash;
    if (typeof id !== "string" || id.length === 0) {
      throw new Error(`Unknown module '${String(id)}'`);
    }
    if (isAbsolute(id)) {
      throw new Error(`Unknown module '${id}'`);
    }
    const dirs = id.startsWith("./") || id.startsWith("../") ? [fromDir, baseDir] : [baseDir];
    for (const dir of dirs) {
      const candidates = [
        resolve(dir, id),
        resolve(dir, `${id}.js`),
        join(resolve(dir, id), "index.js"),
      ];
      for (const candidate of candidates) {
        if (!isInsideDir(baseDir, candidate)) continue;
        const cached = cache.get(candidate);
        if (cached) return cached.exports;
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          const mod = { exports: {} as any };
          cache.set(candidate, mod);
          try {
            evalFile(candidate, mod, makeScopedRequire(dirname(candidate)));
          } catch (err) {
            cache.delete(candidate);
            throw err;
          }
          return mod.exports;
        }
      }
    }
    throw new Error(`Unknown module '${id}'`);
  };
  return makeScopedRequire(baseDir);
}

function recordCpu(
  world: WorldState,
  factionId: string,
  jsCpuMs: number,
  intentCount: number,
  intentCpu: number,
  modelCpu: number,
  cpuMode: CpuMode,
  tickLimitExceeded = false,
  deterministicWallCpu?: number,
): number {
  const wallTotal = deterministicWallCpu !== undefined ? deterministicWallCpu : jsCpuMs + intentCpu;
  const activeCpu = cpuMode === "model" ? modelCpu : wallTotal;
  const f = world.factions[factionId];
  if (!f) return activeCpu;
  f.ledger.jsCpuTotalMs += jsCpuMs;
  f.ledger.intentCpuTotal += intentCpu;
  f.ledger.intentCountTotal += intentCount;
  f.ledger.modelCpuTotal += modelCpu;
  f.ledger.cpuUsedTotalMs += activeCpu;
  if (f.ledger.cpuSamplesMs.length < 200000) {
    f.ledger.cpuSamplesMs.push(activeCpu);
  }
  if (f.ledger.modelCpuSamples.length < 200000) {
    f.ledger.modelCpuSamples.push(modelCpu);
  }
  if (f.ledger.wallCpuSamplesMs.length < 200000) {
    f.ledger.wallCpuSamplesMs.push(jsCpuMs);
  }
  if (activeCpu > f.ledger.maxCpuMs) f.ledger.maxCpuMs = activeCpu;
  if (modelCpu > f.ledger.maxModelCpu) f.ledger.maxModelCpu = modelCpu;
  if (jsCpuMs > f.ledger.maxWallMs) f.ledger.maxWallMs = jsCpuMs;
  f.cpuBucket = Math.min(10000, Math.max(0, Math.round(f.cpuBucket + f.cpuLimit - activeCpu)));
  if (f.cpuBucket < f.ledger.minBucket) f.ledger.minBucket = f.cpuBucket;
  if (tickLimitExceeded) f.ledger.tickLimitExceededTicks++;
  return activeCpu;
}

function mergeWeightsOverride(memory: Record<string, any>, weights?: Record<string, number>): void {
  if (!weights) return;
  memory.simWeights = { ...(memory.simWeights ?? {}), ...weights };
}

function saveMemoryEndOfTick(
  world: WorldState,
  factionId: string,
  isAccessed: boolean,
  getMemObj: () => Record<string, any>,
): string | null {
  const faction = world.factions[factionId];
  if (!faction) return null;
  if (faction.rawMemorySetThisTick) {
    faction.ledger.memoryBytesLast = faction.rawMemory.length;
    return null;
  }
  if (!isAccessed) {
    return null;
  }
  try {
    const serialized = JSON.stringify(getMemObj() ?? {});
    const bytes = serialized.length > 1_000_000 ? Buffer.byteLength(serialized, "utf8") : serialized.length;
    faction.ledger.memoryBytesLast = bytes;
    if (bytes <= MEMORY_BYTE_LIMIT) {
      faction.rawMemory = serialized;
      return serialized;
    } else {
      recordBotError(world, factionId, `Memory size ${bytes} bytes exceeds 2 MB limit; save refused.`);
      return null;
    }
  } catch (e: any) {
    recordBotError(world, factionId, `Memory serialization failed: ${e?.message ?? e}`, e?.stack);
    return null;
  }
}

export function isWatchdogTimeoutError(err: any): boolean {
  const msg = String(err?.message ?? err ?? "");
  return err?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT" || /Script execution timed out/i.test(msg);
}

// ── Shared batched watchdog runner (U2) ──────────────────────────────────────
// Wraps ~100 ticks of synchronous bot+engine execution inside a single timed
// vm.Script / vm.runInContext call so per-tick overhead is amortized (~2 us/tick).
export function runTicksWithWatchdog(opts: {
  world: WorldState;
  drivers: BotDriver[];
  maxTicks: number;
  watchdogMs: number;
  mode: ResolvedExecutionMode;
  beforeTick?: (tickIndex: number) => void;
  onDriverTick?: (factionId: string, res: TickRunResult) => void;
  stepTick: (tickIndex: number) => boolean; // returns true to stop early
  batchSize?: number;
}): { timedOut: boolean; errors: string[] } {
  const errors: string[] = [];
  let timedOut = false;
  let tickIndex = 0;

  const allDriversSelfTimed =
    opts.drivers.length > 0 &&
    opts.drivers.every((d) => d instanceof VmSandboxDriver || d instanceof ScriptedActorDriver);

  if (allDriversSelfTimed) {
    while (tickIndex < opts.maxTicks) {
      if (opts.beforeTick) opts.beforeTick(tickIndex);
      for (let di = 0; di < opts.drivers.length; di++) {
        const drv = opts.drivers[di];
        const res = drv.runTick(opts.world) as TickRunResult;
        if (opts.onDriverTick) opts.onDriverTick(drv.factionId, res);
        if (res.error && errors.length < 20) {
          errors.push(`t=${opts.world.time} [${drv.factionId}]: ${res.error}`);
        }
        if (res.timedOut) {
          timedOut = true;
        }
      }
      const stop = opts.stepTick(tickIndex);
      tickIndex++;
      if (stop) break;
    }
    return { timedOut, errors };
  }

  const maxBatch = Math.max(1, opts.batchSize ?? WATCHDOG_BATCH_TICKS);
  let currentBatch = opts.batchSize !== undefined ? maxBatch : 1;
  let inBotCode = false;
  let activeFactionId = "";

  const g = globalThis as Record<string, any>;
  const stepScript = new vm.Script("__sim_watchdog_batch__()", { filename: "simlab:watchdog-batch" });

  while (tickIndex < opts.maxTicks) {
    const targetEnd = Math.min(opts.maxTicks, tickIndex + currentBatch);
    const batchStart = performance.now();
    let batchTicks = 0;
    const runBatchFn = () => {
      while (tickIndex < targetEnd) {
        if (opts.beforeTick) opts.beforeTick(tickIndex);
        for (let di = 0; di < opts.drivers.length; di++) {
          const drv = opts.drivers[di];
          activeFactionId = drv.factionId;
          inBotCode = true;
          const res = drv.runTick(opts.world) as TickRunResult;
          inBotCode = false;
          if (opts.onDriverTick) opts.onDriverTick(drv.factionId, res);
          if (res.error && errors.length < 20) {
            errors.push(`t=${opts.world.time} [${drv.factionId}]: ${res.error}`);
          }
          if (res.timedOut) {
            timedOut = true;
          }
        }
        inBotCode = false;
        const stop = opts.stepTick(tickIndex);
        tickIndex++;
        batchTicks++;
        if (stop) {
          tickIndex = opts.maxTicks;
          return;
        }
      }
    };

    const prevFn = g.__sim_watchdog_batch__;
    g.__sim_watchdog_batch__ = runBatchFn;
    try {
      stepScript.runInThisContext({ timeout: opts.watchdogMs });
      if (batchTicks > 0) {
        const elapsedMs = Math.max(0.01, performance.now() - batchStart);
        const msPerTick = elapsedMs / batchTicks;
        const targetBatchMs = Math.max(25, opts.watchdogMs * 0.2);
        currentBatch = Math.max(1, Math.min(maxBatch, Math.floor(targetBatchMs / msPerTick)));
      }
    } catch (err: any) {
      if (isWatchdogTimeoutError(err)) {
        timedOut = true;
        currentBatch = Math.max(1, Math.floor(currentBatch / 2));
        const facId = inBotCode ? activeFactionId : opts.drivers[0]?.factionId ?? "blue";
        const fac = opts.world.factions[facId];
        if (fac) fac.nonDeterministic = true;
        const msg = `Watchdog timeout (${opts.watchdogMs}ms) ${inBotCode ? `in bot '${facId}'` : "in engine"} at tick ${opts.world.time}`;
        recordBotError(opts.world, facId, msg, err?.stack);
        if (errors.length < 20) errors.push(msg);
        inBotCode = false;
        // Finish the interrupted tick cleanly so engine state is never half-updated
        const stop = opts.stepTick(tickIndex);
        tickIndex++;
        if (stop) break;
      } else {
        throw err;
      }
    } finally {
      if (prevFn === undefined) delete g.__sim_watchdog_batch__;
      else g.__sim_watchdog_batch__ = prevFn;
    }
  }

  return { timedOut, errors };
}

// ── FastRealmDriver (Approach C — Native V8 Speed) ───────────────────────────
export class FastRealmDriver implements BotDriver {
  readonly factionId: string;
  readonly kind = "fast" as const;
  private realm: ScreepsRealm;
  private loopFn: () => void = () => {};
  private savedGlobals = new Map<string, { had: boolean; value: any }>();
  private origMathRandom: () => number;
  private worldRef: WorldState;
  private botPath: string;
  private botDir: string;
  private weights?: Record<string, number>;
  private quiet: boolean;
  private cpuMode: CpuMode;
  private seededRandom: PrngFn;
  private globalResetTicks: Set<number>;
  private cachedMemory: Record<string, any> | null = null;
  private cachedMemoryRaw = "";
  private memoryDirty = false;
  private bundleEvaluated = false;
  private pendingReset = false;
  private lastResetTick = -1;
  private consoleMaxLines: number;
  private consoleMaxChars: number;
  private deterministicClock: boolean;
  private deterministicCpuStep?: number;
  private deterministicDate?: DateConstructor;
  private capturedConsole: ReturnType<typeof makeCapturedConsole>;

  constructor(opts: {
    factionId: string;
    botPath: string;
    world: WorldState;
    weights?: Record<string, number>;
    initialMemory?: Record<string, any>;
    initialRngState?: number;
    quiet?: boolean;
    cpuMode?: CpuMode;
    deterministicClock?: boolean;
    deterministicCpuStep?: number;
    globalResetAtTicks?: number[];
    consoleMaxLines?: number;
    consoleMaxChars?: number;
    apiTracker?: ApiTrackerLike;
  }) {
    this.factionId = opts.factionId;
    this.worldRef = opts.world;
    const entry = resolveBotEntry(opts.botPath);
    this.botPath = entry.entryFile;
    this.botDir = entry.botDir;
    this.weights = opts.weights;
    this.quiet = opts.quiet ?? true;
    this.cpuMode = opts.cpuMode ?? "model";
    this.deterministicClock = Boolean(opts.deterministicClock);
    this.deterministicCpuStep =
      typeof opts.deterministicCpuStep === "number" && Number.isFinite(opts.deterministicCpuStep) && opts.deterministicCpuStep >= 0
        ? opts.deterministicCpuStep
        : undefined;
    this.deterministicDate = this.deterministicClock
      ? createDeterministicDateConstructor(() => simTickToEpochMs(this.worldRef.time))
      : undefined;
    this.consoleMaxLines = opts.consoleMaxLines ?? DEFAULT_CONSOLE_LINE_LIMIT;
    this.consoleMaxChars = opts.consoleMaxChars ?? DEFAULT_CONSOLE_CHAR_LIMIT;
    this.origMathRandom = Math.random;
    this.seededRandom = createPrng((opts.world.seed ^ hashString(opts.factionId)) >>> 0, opts.initialRngState);
    this.globalResetTicks = new Set(opts.globalResetAtTicks ?? []);
    this.capturedConsole = makeCapturedConsole(() => this.worldRef, this.factionId, !this.quiet, {
      maxLines: this.consoleMaxLines,
      maxChars: this.consoleMaxChars,
    });

    if (opts.initialMemory) {
      const m = JSON.parse(JSON.stringify(opts.initialMemory));
      if (opts.weights) mergeWeightsOverride(m, opts.weights);
      opts.world.factions[opts.factionId].rawMemory = JSON.stringify(m);
    } else if (opts.weights && !opts.world.factions[opts.factionId].rawMemory) {
      const m: Record<string, any> = {};
      mergeWeightsOverride(m, opts.weights);
      opts.world.factions[opts.factionId].rawMemory = JSON.stringify(m);
    }

    this.realm = createScreepsRealm({
      factionId: opts.factionId,
      getWorld: () => this.worldRef,
      emitIntent: (i) => {
        this.worldRef.intents.push({ ...i, seq: this.worldRef.intentSeq++ });
      },
      apiTracker: opts.apiTracker,
    });
  }

  private installRealmGlobals(): void {
    const g = globalThis as Record<string, any>;
    const toInstall: Record<string, any> = {
      ...this.realm.globals,
      _: realLodash,
      global: g,
    };
    for (const key of Object.keys(toInstall)) {
      if (!this.savedGlobals.has(key)) {
        this.savedGlobals.set(key, {
          had: Object.prototype.hasOwnProperty.call(g, key),
          value: g[key],
        });
      }
      g[key] = toInstall[key];
    }
    if (this.weights) {
      if (!this.savedGlobals.has("__SIM_WEIGHTS__")) {
        this.savedGlobals.set("__SIM_WEIGHTS__", {
          had: Object.prototype.hasOwnProperty.call(g, "__SIM_WEIGHTS__"),
          value: g.__SIM_WEIGHTS__,
        });
      }
      Object.defineProperty(g, "__SIM_WEIGHTS__", {
        configurable: true,
        writable: true,
        enumerable: false,
        value: this.weights,
      });
    }
    for (const key of ["Game", "Memory", "RawMemory", "InterShardMemory"]) {
      if (!this.savedGlobals.has(key)) {
        this.savedGlobals.set(key, {
          had: Object.prototype.hasOwnProperty.call(g, key),
          value: g[key],
        });
      }
    }
    Math.random = this.seededRandom;
  }

  private evaluateBundle(): void {
    const botDir = this.botDir;
    const code = readFileSync(this.botPath, "utf8");
    const capturedConsole = this.capturedConsole;
    const evalFile = (filePath: string, mod: { exports: any }, reqFn: (id: string) => any) => {
      const fileCode = readFileSync(filePath, "utf8");
      const fn = new Function(
        "exports",
        "require",
        "module",
        "__filename",
        "__dirname",
        "console",
        fileCode,
      );
      fn(mod.exports, reqFn, mod, filePath, dirname(filePath), capturedConsole);
    };

    const req = makeBotRequire(botDir, evalFile);
    const mod: { exports: any } = { exports: {} };
    const fn = new Function(
      "exports",
      "require",
      "module",
      "__filename",
      "__dirname",
      "console",
      code,
    );
    fn(mod.exports, req, mod, this.botPath, botDir, capturedConsole);
    if (typeof mod.exports?.loop !== "function") {
      throw new Error(`Bot at ${this.botPath} does not export a 'loop' function`);
    }
    this.loopFn = mod.exports.loop;
  }

  flushMemory(world: WorldState = this.worldRef): string {
    const faction = world.factions[this.factionId];
    if (!faction) return "";
    if (!this.memoryDirty || this.cachedMemory === null) return faction.rawMemory ?? "";
    const saved = saveMemoryEndOfTick(world, this.factionId, true, () => this.cachedMemory ?? {});
    if (saved !== null) {
      this.cachedMemoryRaw = saved;
      this.memoryDirty = false;
    }
    return faction.rawMemory ?? "";
  }

  readMemoryPath(path: string, world: WorldState = this.worldRef): any {
    if (this.cachedMemory !== null) return getDotValue(this.cachedMemory, path);
    const raw = world.factions[this.factionId]?.rawMemory;
    if (!raw) return undefined;
    try {
      return getDotValue(JSON.parse(raw), path);
    } catch {
      return undefined;
    }
  }

  setCreepMemory(creepName: string, mem: Record<string, any>, world: WorldState = this.worldRef): void {
    const cloned = JSON.parse(JSON.stringify(mem));
    if (this.cachedMemory !== null) {
      if (!this.cachedMemory.creeps || typeof this.cachedMemory.creeps !== "object" || Array.isArray(this.cachedMemory.creeps)) {
        this.cachedMemory.creeps = {};
      }
      const prev = this.cachedMemory.creeps[creepName];
      this.cachedMemory.creeps[creepName] =
        prev && typeof prev === "object" && !Array.isArray(prev) ? { ...prev, ...cloned } : cloned;
      this.memoryDirty = true;
      this.flushMemory(world);
      return;
    }
    mergeCreepMemoryIntoRaw(world, this.factionId, creepName, cloned, true);
  }

  getRngState(): number {
    return this.seededRandom.getState();
  }

  resetGlobal(world: WorldState): void {
    this.flushMemory(world);
    this.worldRef = world;
    this.pendingReset = true;
    this.bundleEvaluated = false;
  }

  runTick(world: WorldState): TickRunResult {
    this.worldRef = world;
    const forceReset = this.globalResetTicks.has(world.time) && this.lastResetTick !== world.time;
    const shouldEval = !this.bundleEvaluated || this.pendingReset || forceReset;
    if (forceReset && this.bundleEvaluated) {
      this.flushMemory(world);
    }
    if (forceReset) {
      this.lastResetTick = world.time;
    }
    if (shouldEval) {
      this.installRealmGlobals();
    }
    const faction = world.factions[this.factionId];
    const g = globalThis as Record<string, any>;
    const visibleRooms = computeFactionVision(world, this.factionId);
    const start = performance.now();
    const rawMem = faction.rawMemory ?? "";
    if (!this.memoryDirty && this.cachedMemory !== null && rawMem !== this.cachedMemoryRaw) {
      this.cachedMemory = null;
    }
    const ctx = this.realm.buildTickContext({
      cachedMemory: this.cachedMemory,
      rawMemoryBytes: this.memoryDirty ? faction.ledger.memoryBytesLast : rawMem.length,
      onRawMemoryGet: () => this.flushMemory(world),
      visibleRooms,
      tickStartMs: start,
      getNowMs: () => performance.now(),
      cpuMode: this.cpuMode,
      deterministicClock: this.deterministicClock,
      deterministicCpuStep: this.deterministicCpuStep,
    });

    let overrideMem: Record<string, any> | undefined;
    g.Game = ctx.Game;
    g.RawMemory = ctx.RawMemory;
    g.InterShardMemory = ctx.InterShardMemory;
    Object.defineProperty(g, "Memory", {
      configurable: true,
      get: () => {
        if (overrideMem !== undefined) return overrideMem;
        const m = ctx.getMemory();
        if (this.weights) mergeWeightsOverride(m, this.weights);
        // Replace getter with plain data property for the rest of the tick (zero getter overhead)
        Object.defineProperty(g, "Memory", { configurable: true, writable: true, enumerable: true, value: m });
        return m;
      },
      set: (val: any) => {
        overrideMem = val;
        Object.defineProperty(g, "Memory", { configurable: true, writable: true, enumerable: true, value: val });
      },
    });

    const prevRandom = Math.random;
    const prevConsole = g.console;
    const prevDate = g.Date;
    Math.random = this.seededRandom;
    g.console = this.capturedConsole;
    if (this.deterministicDate) g.Date = this.deterministicDate;
    let error: string | undefined;
    let timedOut = false;
    try {
      if (shouldEval) {
        this.pendingReset = false;
        this.evaluateBundle();
        this.bundleEvaluated = true;
      }
      this.loopFn();
    } catch (e: any) {
      if (isWatchdogTimeoutError(e)) {
        timedOut = true;
        faction.nonDeterministic = true;
      }
      error = e?.stack || String(e);
      recordBotError(world, this.factionId, e?.message || String(e), e?.stack);
    } finally {
      Math.random = prevRandom;
      g.console = prevConsole;
      if (this.deterministicDate) g.Date = prevDate;
    }
    const jsCpuMs = Math.max(0, performance.now() - start);
    const memAccessed = overrideMem !== undefined || ctx.isMemoryAccessed();
    if (faction.rawMemorySetThisTick) {
      this.cachedMemory = null;
      this.cachedMemoryRaw = "";
      this.memoryDirty = false;
      faction.ledger.memoryBytesLast = faction.rawMemory.length;
    } else if (memAccessed) {
      const finalMemObj = overrideMem !== undefined ? overrideMem : ctx.getMemory();
      this.cachedMemory = finalMemObj;
      this.memoryDirty = true;
      // Lazy serialization: only stringify periodically (for timeseries/byte accounting),
      // on RawMemory.get(), on global reset, or on dispose().
      if (world.time % 25 === 0) {
        this.flushMemory(world);
      }
    }
    const { intentCount, intentCpu, modelCpu, tickLimitExceeded } = ctx.getTickIntentStats();
    const detWallCpu =
      this.deterministicClock && this.cpuMode === "wall"
        ? intentCpu + (this.deterministicCpuStep ?? 0.01)
        : undefined;
    const cpuMs = recordCpu(
      world,
      this.factionId,
      jsCpuMs,
      intentCount,
      intentCpu,
      modelCpu,
      this.cpuMode,
      tickLimitExceeded,
      detWallCpu,
    );
    return { cpuMs, modelCpu, jsCpuMs, intentCpu, intentCount, tickLimitExceeded, timedOut, error };
  }

  evalConsole(code: string, world: WorldState): { ok: boolean; value?: any; error?: string } {
    this.worldRef = world;
    const forceReset = this.globalResetTicks.has(world.time) && this.lastResetTick !== world.time;
    const shouldEval = !this.bundleEvaluated || this.pendingReset || forceReset;
    if (forceReset && this.bundleEvaluated) {
      this.flushMemory(world);
    }
    if (forceReset) {
      this.lastResetTick = world.time;
    }
    if (shouldEval || this.savedGlobals.size === 0) {
      this.installRealmGlobals();
    }
    const faction = world.factions[this.factionId];
    const g = globalThis as Record<string, any>;
    const visibleRooms = computeFactionVision(world, this.factionId, { preserveObserved: true });
    const rawMem = faction.rawMemory ?? "";
    if (!this.memoryDirty && this.cachedMemory !== null && rawMem !== this.cachedMemoryRaw) {
      this.cachedMemory = null;
    }
    const ctx = this.realm.buildTickContext({
      cachedMemory: this.cachedMemory,
      rawMemoryBytes: this.memoryDirty ? faction.ledger.memoryBytesLast : rawMem.length,
      onRawMemoryGet: () => this.flushMemory(world),
      visibleRooms,
      tickStartMs: performance.now(),
      getNowMs: () => performance.now(),
      cpuMode: this.cpuMode,
      deterministicClock: this.deterministicClock,
      deterministicCpuStep: this.deterministicCpuStep,
    });
    let overrideMem: Record<string, any> | undefined;
    g.Game = ctx.Game;
    g.RawMemory = ctx.RawMemory;
    g.InterShardMemory = ctx.InterShardMemory;
    Object.defineProperty(g, "Memory", {
      configurable: true,
      get: () => {
        if (overrideMem !== undefined) return overrideMem;
        const m = ctx.getMemory();
        if (this.weights) mergeWeightsOverride(m, this.weights);
        Object.defineProperty(g, "Memory", { configurable: true, writable: true, enumerable: true, value: m });
        return m;
      },
      set: (val: any) => {
        overrideMem = val;
        Object.defineProperty(g, "Memory", { configurable: true, writable: true, enumerable: true, value: val });
      },
    });
    const prevRandom = Math.random;
    const prevConsole = g.console;
    const prevDate = g.Date;
    Math.random = this.seededRandom;
    g.console = this.capturedConsole;
    if (this.deterministicDate) g.Date = this.deterministicDate;
    let res: { ok: boolean; value?: any; error?: string };
    try {
      if (shouldEval) {
        this.pendingReset = false;
        this.evaluateBundle();
        this.bundleEvaluated = true;
      }
      const value = (0, eval)(code);
      res = { ok: true, value };
    } catch (e: any) {
      res = { ok: false, error: e?.stack || e?.message || String(e) };
    } finally {
      Math.random = prevRandom;
      g.console = prevConsole;
      if (this.deterministicDate) g.Date = prevDate;
    }
    const memAccessed = overrideMem !== undefined || ctx.isMemoryAccessed();
    if (faction.rawMemorySetThisTick) {
      this.cachedMemory = null;
      this.cachedMemoryRaw = "";
      this.memoryDirty = false;
      faction.rawMemorySetThisTick = false;
      faction.ledger.memoryBytesLast = faction.rawMemory.length;
    } else if (memAccessed) {
      const finalMemObj = overrideMem !== undefined ? overrideMem : ctx.getMemory();
      this.cachedMemory = finalMemObj;
      this.memoryDirty = true;
    }
    return res;
  }

  inspectGlobal(expr: string): any {
    const fn = new Function(`return (${expr});`);
    return fn();
  }

  dispose(): void {
    this.flushMemory(this.worldRef);
    Math.random = this.origMathRandom;
    const g = globalThis as Record<string, any>;
    for (const [key, prev] of this.savedGlobals.entries()) {
      if (prev.had) {
        Object.defineProperty(g, key, { configurable: true, writable: true, enumerable: true, value: prev.value });
      } else {
        delete g[key];
      }
    }
    this.savedGlobals.clear();
  }
}

// ── VmSandboxDriver (Approach A — Multi-Bot Isolated VM Context) ────────────
export class VmSandboxDriver implements BotDriver {
  readonly factionId: string;
  readonly kind = "vm" as const;
  private realm: ScreepsRealm;
  private sandbox: vm.Context | null = null;
  private sandboxObj: Record<string, any> | null = null;
  private loopScript: vm.Script;
  private worldRef: WorldState;
  private botPath: string;
  private botDir: string;
  private weights?: Record<string, number>;
  private quiet: boolean;
  private timeoutMs: number;
  private cpuMode: CpuMode;
  private seededRandom: PrngFn;
  private globalResetTicks: Set<number>;
  private cachedMemory: Record<string, any> | null = null;
  private cachedMemoryRaw = "";
  private memoryDirty = false;
  private bundleEvaluated = false;
  private pendingReset = false;
  private lastResetTick = -1;
  private consoleMaxLines: number;
  private consoleMaxChars: number;
  private deterministicClock: boolean;
  private deterministicCpuStep?: number;

  constructor(opts: {
    factionId: string;
    botPath: string;
    world: WorldState;
    weights?: Record<string, number>;
    initialMemory?: Record<string, any>;
    initialRngState?: number;
    quiet?: boolean;
    timeoutMs?: number;
    cpuMode?: CpuMode;
    deterministicClock?: boolean;
    deterministicCpuStep?: number;
    globalResetAtTicks?: number[];
    consoleMaxLines?: number;
    consoleMaxChars?: number;
    apiTracker?: ApiTrackerLike;
  }) {
    this.factionId = opts.factionId;
    this.worldRef = opts.world;
    const entry = resolveBotEntry(opts.botPath);
    this.botPath = entry.entryFile;
    this.botDir = entry.botDir;
    this.weights = opts.weights;
    this.quiet = opts.quiet ?? true;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_WATCHDOG_MS;
    this.cpuMode = opts.cpuMode ?? "model";
    this.deterministicClock = Boolean(opts.deterministicClock);
    this.deterministicCpuStep =
      typeof opts.deterministicCpuStep === "number" && Number.isFinite(opts.deterministicCpuStep) && opts.deterministicCpuStep >= 0
        ? opts.deterministicCpuStep
        : undefined;
    this.consoleMaxLines = opts.consoleMaxLines ?? DEFAULT_CONSOLE_LINE_LIMIT;
    this.consoleMaxChars = opts.consoleMaxChars ?? DEFAULT_CONSOLE_CHAR_LIMIT;
    this.seededRandom = createPrng((opts.world.seed ^ hashString(opts.factionId)) >>> 0, opts.initialRngState);
    this.globalResetTicks = new Set(opts.globalResetAtTicks ?? []);
    this.loopScript = new vm.Script("__sim_loop()", { filename: `${opts.factionId}:loop` });

    if (opts.initialMemory) {
      const m = JSON.parse(JSON.stringify(opts.initialMemory));
      if (opts.weights) mergeWeightsOverride(m, opts.weights);
      opts.world.factions[opts.factionId].rawMemory = JSON.stringify(m);
    } else if (opts.weights && !opts.world.factions[opts.factionId].rawMemory) {
      const m: Record<string, any> = {};
      mergeWeightsOverride(m, opts.weights);
      opts.world.factions[opts.factionId].rawMemory = JSON.stringify(m);
    }

    this.realm = createScreepsRealm({
      factionId: opts.factionId,
      getWorld: () => this.worldRef,
      emitIntent: (i) => {
        this.worldRef.intents.push({ ...i, seq: this.worldRef.intentSeq++ });
      },
      apiTracker: opts.apiTracker,
    });
  }

  private initSandbox(): void {
    const capturedConsole = makeCapturedConsole(() => this.worldRef, this.factionId, !this.quiet, {
      maxLines: this.consoleMaxLines,
      maxChars: this.consoleMaxChars,
    });
    const sandboxObj: Record<string, any> = {
      ...this.realm.globals,
      _: realLodash,
      console: capturedConsole,
      Memory: {},
      Game: {},
      RawMemory: {},
      InterShardMemory: {},
      setTimeout,
      clearTimeout,
    };
    if (this.weights) {
      Object.defineProperty(sandboxObj, "__SIM_WEIGHTS__", {
        configurable: true,
        writable: true,
        enumerable: false,
        value: this.weights,
      });
    }
    // Seed Math.random inside the VM context without mutating host Math.random
    sandboxObj.global = sandboxObj;
    sandboxObj.globalThis = sandboxObj;
    this.sandboxObj = sandboxObj;
    this.sandbox = vm.createContext(sandboxObj);
    Object.defineProperty(sandboxObj, "__sim_rng", { configurable: true, writable: true, enumerable: false, value: this.seededRandom });
    vm.runInContext("Math.random = __sim_rng;", this.sandbox, { timeout: this.timeoutMs });
    delete sandboxObj.__sim_rng;
    if (this.deterministicClock) {
      Object.defineProperty(sandboxObj, "__sim_now", {
        configurable: true,
        writable: true,
        enumerable: false,
        value: () => simTickToEpochMs(this.worldRef.time),
      });
      vm.runInContext(
        `(function(getNow) {
          const BaseDate = Date;
          const DetDate = function Date(...args) {
            if (!new.target) return new BaseDate(getNow()).toUTCString();
            if (args.length === 0) return Reflect.construct(BaseDate, [getNow()], new.target);
            return Reflect.construct(BaseDate, args, new.target);
          };
          Object.setPrototypeOf(DetDate, BaseDate);
          Object.defineProperty(DetDate, "prototype", { value: BaseDate.prototype, writable: false, enumerable: false, configurable: false });
          DetDate.now = () => getNow();
          DetDate.parse = (s) => BaseDate.parse(s);
          DetDate.UTC = BaseDate.UTC.bind(BaseDate);
          globalThis.Date = DetDate;
        })(__sim_now);`,
        this.sandbox,
        { timeout: this.timeoutMs },
      );
      delete sandboxObj.__sim_now;
    }
  }

  private evaluateBundle(): void {
    const sandbox = this.sandbox!;
    const sandboxObj = this.sandboxObj!;
    const botDir = this.botDir;
    const code = readFileSync(this.botPath, "utf8");
    const setHidden = (k: string, v: any) => {
      Object.defineProperty(sandboxObj, k, { configurable: true, writable: true, enumerable: false, value: v });
    };

    const evalFile = (filePath: string, mod: { exports: any }, reqFn: (id: string) => any) => {
      const fCode = readFileSync(filePath, "utf8");
      setHidden("__sim_mod", mod);
      setHidden("__sim_req", reqFn);
      setHidden("__sim_filename", filePath);
      setHidden("__sim_dirname", dirname(filePath));
      const wrapped = `(function(exports, require, module, __filename, __dirname){\n${fCode}\n})(__sim_mod.exports, __sim_req, __sim_mod, __sim_filename, __sim_dirname);`;
      vm.runInContext(wrapped, sandbox, { filename: filePath, timeout: this.timeoutMs });
    };

    try {
      const req = makeBotRequire(botDir, evalFile);
      const mainMod: { exports: any } = { exports: {} };
      setHidden("__sim_mod", mainMod);
      setHidden("__sim_req", req);
      setHidden("__sim_filename", this.botPath);
      setHidden("__sim_dirname", botDir);
      const wrapped = `(function(exports, require, module, __filename, __dirname){\n${code}\n})(__sim_mod.exports, __sim_req, __sim_mod, __sim_filename, __sim_dirname);`;
      vm.runInContext(wrapped, sandbox, { filename: this.botPath, timeout: this.timeoutMs });

      if (typeof mainMod.exports?.loop !== "function") {
        throw new Error(`Bot at ${this.botPath} does not export a 'loop' function`);
      }
      setHidden("__sim_loop", mainMod.exports.loop);
    } finally {
      delete sandboxObj.__sim_mod;
      delete sandboxObj.__sim_req;
      delete sandboxObj.__sim_filename;
      delete sandboxObj.__sim_dirname;
    }
  }

  flushMemory(world: WorldState = this.worldRef): string {
    const faction = world.factions[this.factionId];
    if (!faction) return "";
    if (!this.memoryDirty || this.cachedMemory === null) return faction.rawMemory ?? "";
    const saved = saveMemoryEndOfTick(world, this.factionId, true, () => this.cachedMemory ?? {});
    if (saved !== null) {
      this.cachedMemoryRaw = saved;
      this.memoryDirty = false;
    }
    return faction.rawMemory ?? "";
  }

  readMemoryPath(path: string, world: WorldState = this.worldRef): any {
    if (this.cachedMemory !== null) return getDotValue(this.cachedMemory, path);
    const raw = world.factions[this.factionId]?.rawMemory;
    if (!raw) return undefined;
    try {
      return getDotValue(JSON.parse(raw), path);
    } catch {
      return undefined;
    }
  }

  setCreepMemory(creepName: string, mem: Record<string, any>, world: WorldState = this.worldRef): void {
    this.flushMemory(world);
    mergeCreepMemoryIntoRaw(world, this.factionId, creepName, mem, true);
    this.cachedMemory = null;
    this.cachedMemoryRaw = "";
    this.memoryDirty = false;
  }

  getRngState(): number {
    return this.seededRandom.getState();
  }

  resetGlobal(world: WorldState): void {
    this.flushMemory(world);
    this.worldRef = world;
    this.pendingReset = true;
    this.bundleEvaluated = false;
  }

  runTick(world: WorldState): TickRunResult {
    this.worldRef = world;
    const forceReset = this.globalResetTicks.has(world.time) && this.lastResetTick !== world.time;
    const shouldEval = !this.bundleEvaluated || this.pendingReset || forceReset || !this.sandbox || !this.sandboxObj;
    if (forceReset && this.bundleEvaluated) {
      this.flushMemory(world);
    }
    if (forceReset) {
      this.lastResetTick = world.time;
    }
    if (shouldEval) {
      this.initSandbox();
    }
    const sandbox = this.sandbox!;
    const sandboxObj = this.sandboxObj!;
    const faction = world.factions[this.factionId];
    const visibleRooms = computeFactionVision(world, this.factionId);
    const start = performance.now();
    const rawMem = faction.rawMemory ?? "";
    if (!this.memoryDirty && this.cachedMemory !== null && rawMem !== this.cachedMemoryRaw) {
      this.cachedMemory = null;
    }
    const ctx = this.realm.buildTickContext({
      cachedMemory: this.cachedMemory,
      rawMemoryBytes: this.memoryDirty ? faction.ledger.memoryBytesLast : rawMem.length,
      onRawMemoryGet: () => this.flushMemory(world),
      visibleRooms,
      tickStartMs: start,
      getNowMs: () => performance.now(),
      cpuMode: this.cpuMode,
      deterministicClock: this.deterministicClock,
      deterministicCpuStep: this.deterministicCpuStep,
    });

    let overrideMem: Record<string, any> | undefined;
    sandboxObj.Game = ctx.Game;
    sandboxObj.RawMemory = ctx.RawMemory;
    sandboxObj.InterShardMemory = ctx.InterShardMemory;
    Object.defineProperty(sandboxObj, "Memory", {
      configurable: true,
      get: () => {
        if (overrideMem !== undefined) return overrideMem;
        const m = ctx.getMemory();
        if (this.weights) mergeWeightsOverride(m, this.weights);
        Object.defineProperty(sandboxObj, "Memory", { configurable: true, writable: true, enumerable: true, value: m });
        return m;
      },
      set: (val: any) => {
        overrideMem = val;
        Object.defineProperty(sandboxObj, "Memory", { configurable: true, writable: true, enumerable: true, value: val });
      },
    });

    let error: string | undefined;
    let timedOut = false;
    try {
      if (shouldEval) {
        this.pendingReset = false;
        this.evaluateBundle();
        this.bundleEvaluated = true;
      }
      this.loopScript.runInContext(sandbox, { timeout: this.timeoutMs });
    } catch (e: any) {
      if (isWatchdogTimeoutError(e)) {
        timedOut = true;
        faction.nonDeterministic = true;
      }
      error = e?.stack || String(e);
      recordBotError(world, this.factionId, e?.message || String(e), e?.stack);
    }
    const jsCpuMs = Math.max(0, performance.now() - start);
    const memAccessed = overrideMem !== undefined || ctx.isMemoryAccessed();
    if (faction.rawMemorySetThisTick) {
      this.cachedMemory = null;
      this.cachedMemoryRaw = "";
      this.memoryDirty = false;
      faction.ledger.memoryBytesLast = faction.rawMemory.length;
    } else if (memAccessed) {
      const finalMemObj = overrideMem !== undefined ? overrideMem : ctx.getMemory();
      this.cachedMemory = finalMemObj;
      this.memoryDirty = true;
      if (world.time % 25 === 0) {
        this.flushMemory(world);
      }
    }
    const { intentCount, intentCpu, modelCpu, tickLimitExceeded } = ctx.getTickIntentStats();
    const detWallCpu =
      this.deterministicClock && this.cpuMode === "wall"
        ? intentCpu + (this.deterministicCpuStep ?? 0.01)
        : undefined;
    const cpuMs = recordCpu(
      world,
      this.factionId,
      jsCpuMs,
      intentCount,
      intentCpu,
      modelCpu,
      this.cpuMode,
      tickLimitExceeded,
      detWallCpu,
    );
    return { cpuMs, modelCpu, jsCpuMs, intentCpu, intentCount, tickLimitExceeded, timedOut, error };
  }

  evalConsole(code: string, world: WorldState): { ok: boolean; value?: any; error?: string } {
    this.worldRef = world;
    const forceReset = this.globalResetTicks.has(world.time) && this.lastResetTick !== world.time;
    const shouldEval = !this.bundleEvaluated || this.pendingReset || forceReset || !this.sandbox || !this.sandboxObj;
    if (forceReset && this.bundleEvaluated) {
      this.flushMemory(world);
    }
    if (forceReset) {
      this.lastResetTick = world.time;
    }
    if (shouldEval) {
      this.initSandbox();
    }
    const sandbox = this.sandbox!;
    const sandboxObj = this.sandboxObj!;
    const faction = world.factions[this.factionId];
    const visibleRooms = computeFactionVision(world, this.factionId, { preserveObserved: true });
    const rawMem = faction.rawMemory ?? "";
    if (!this.memoryDirty && this.cachedMemory !== null && rawMem !== this.cachedMemoryRaw) {
      this.cachedMemory = null;
    }
    const ctx = this.realm.buildTickContext({
      cachedMemory: this.cachedMemory,
      rawMemoryBytes: this.memoryDirty ? faction.ledger.memoryBytesLast : rawMem.length,
      onRawMemoryGet: () => this.flushMemory(world),
      visibleRooms,
      tickStartMs: performance.now(),
      getNowMs: () => performance.now(),
      cpuMode: this.cpuMode,
      deterministicClock: this.deterministicClock,
      deterministicCpuStep: this.deterministicCpuStep,
    });
    let overrideMem: Record<string, any> | undefined;
    sandboxObj.Game = ctx.Game;
    sandboxObj.RawMemory = ctx.RawMemory;
    sandboxObj.InterShardMemory = ctx.InterShardMemory;
    Object.defineProperty(sandboxObj, "Memory", {
      configurable: true,
      get: () => {
        if (overrideMem !== undefined) return overrideMem;
        const m = ctx.getMemory();
        if (this.weights) mergeWeightsOverride(m, this.weights);
        Object.defineProperty(sandboxObj, "Memory", { configurable: true, writable: true, enumerable: true, value: m });
        return m;
      },
      set: (val: any) => {
        overrideMem = val;
        Object.defineProperty(sandboxObj, "Memory", { configurable: true, writable: true, enumerable: true, value: val });
      },
    });
    let res: { ok: boolean; value?: any; error?: string };
    try {
      if (shouldEval) {
        this.pendingReset = false;
        this.evaluateBundle();
        this.bundleEvaluated = true;
      }
      const value = vm.runInContext(code, sandbox, { filename: `${this.factionId}:console`, timeout: this.timeoutMs });
      res = { ok: true, value };
    } catch (e: any) {
      res = { ok: false, error: e?.stack || e?.message || String(e) };
    }
    const memAccessed = overrideMem !== undefined || ctx.isMemoryAccessed();
    if (faction.rawMemorySetThisTick) {
      this.cachedMemory = null;
      this.cachedMemoryRaw = "";
      this.memoryDirty = false;
      faction.rawMemorySetThisTick = false;
      faction.ledger.memoryBytesLast = faction.rawMemory.length;
    } else if (memAccessed) {
      const finalMemObj = overrideMem !== undefined ? overrideMem : ctx.getMemory();
      this.cachedMemory = finalMemObj;
      this.memoryDirty = true;
    }
    return res;
  }

  inspectGlobal(expr: string): any {
    if (!this.sandbox) return undefined;
    return vm.runInContext(expr, this.sandbox, { timeout: 500 });
  }

  dispose(): void {
    this.flushMemory(this.worldRef);
  }
}

// ── ScriptedActorDriver (Zero-overhead TS tactical squads) ───────────────────
export type ScriptedBehavior =
  | "raider_pack"
  | "kiter_duo"
  | "keeper_hunter"
  | "ally_defender"
  | "tower_defender"
  | "tower_only";

export class ScriptedActorDriver implements BotDriver {
  readonly factionId: string;
  readonly kind = "scripted" as const;
  private realm: ScreepsRealm;
  private behavior: ScriptedBehavior;
  private worldRef: WorldState;

  constructor(opts: {
    factionId: string;
    behavior: ScriptedBehavior;
    world: WorldState;
    targetRoom?: string;
  }) {
    this.factionId = opts.factionId;
    this.behavior = opts.behavior;
    this.worldRef = opts.world;
    this.realm = createScreepsRealm({
      factionId: opts.factionId,
      getWorld: () => this.worldRef,
      emitIntent: (i) => {
        this.worldRef.intents.push({ ...i, seq: this.worldRef.intentSeq++ });
      },
    });
  }

  runTick(world: WorldState): TickRunResult {
    this.worldRef = world;
    if (this.behavior === "tower_only") {
      const t0 = performance.now();
      const intentCount = this.runTowerOnly(world);
      const jsCpuMs = Math.max(0, performance.now() - t0);
      const intentCpu = intentCount * 0.2;
      const modelCpu = intentCpu;
      const cpuMs = recordCpu(world, this.factionId, jsCpuMs, intentCount, intentCpu, modelCpu, "model");
      return { cpuMs, modelCpu, jsCpuMs, intentCpu, intentCount };
    }
    const start = performance.now();
    const visible = computeFactionVision(world, this.factionId);
    const ctx = this.realm.buildTickContext({
      memory: {},
      visibleRooms: visible,
      tickStartMs: start,
      getNowMs: () => performance.now(),
      cpuMode: "model",
    });
    const { Game } = ctx;

    if (this.behavior === "raider_pack" || this.behavior === "kiter_duo") {
      this.runRaider(Game);
    } else if (this.behavior === "keeper_hunter") {
      this.runKeeperHunter(Game);
    } else if (this.behavior === "ally_defender") {
      this.runAllyDefender(Game);
    } else if (this.behavior === "tower_defender") {
      this.runTowerDefender(Game);
    }

    const jsCpuMs = Math.max(0, performance.now() - start);
    const { intentCount, intentCpu, modelCpu } = ctx.getTickIntentStats();
    const cpuMs = recordCpu(world, this.factionId, jsCpuMs, intentCount, intentCpu, modelCpu, "model");
    return { cpuMs, modelCpu, jsCpuMs, intentCpu, intentCount };
  }

  private runTowerOnly(world: WorldState): number {
    // Fast direct scan skipping API wrapper creation; deterministic target tie-break:
    // highest active HEAL parts -> lowest hits -> closest range -> lowest id.
    let intents = 0;
    const hostilesByRoom = new Map<string, Array<{ id: string; x: number; y: number; healParts: number; hits: number }>>();
    for (const id in world.creeps) {
      const c = world.creeps[id];
      if (c.spawning || c.ownerId === this.factionId) continue;
      if (c.ownerId === "Source Keeper" || c.ownerId === "Invader") continue;
      let healParts = 0;
      for (let i = 0; i < c.body.length; i++) {
        if (c.body[i].type === "heal" && c.body[i].hits > 0) healParts++;
      }
      let arr = hostilesByRoom.get(c.pos.roomName);
      if (!arr) {
        arr = [];
        hostilesByRoom.set(c.pos.roomName, arr);
      }
      arr.push({ id: c.id, x: c.pos.x, y: c.pos.y, healParts, hits: c.hits });
    }
    if (hostilesByRoom.size === 0) return 0;

    for (const id in world.structures) {
      const s = world.structures[id];
      if (s.structureType !== "tower" || s.ownerId !== this.factionId || (s.store.energy ?? 0) < 10) continue;
      const hostiles = hostilesByRoom.get(s.pos.roomName);
      if (!hostiles || hostiles.length === 0) continue;
      let best = hostiles[0];
      let bestDist = Math.max(Math.abs(best.x - s.pos.x), Math.abs(best.y - s.pos.y));
      for (let i = 1; i < hostiles.length; i++) {
        const h = hostiles[i];
        const d = Math.max(Math.abs(h.x - s.pos.x), Math.abs(h.y - s.pos.y));
        if (
          h.healParts > best.healParts ||
          (h.healParts === best.healParts && (
            h.hits < best.hits ||
            (h.hits === best.hits && (d < bestDist || (d === bestDist && h.id < best.id)))
          ))
        ) {
          best = h;
          bestDist = d;
        }
      }
      world.intents.push({
        factionId: this.factionId,
        kind: "tower_attack",
        actorId: s.id,
        args: { targetId: best.id },
        seq: world.intentSeq++,
      });
      intents++;
    }
    return intents;
  }

  private runTowerDefender(Game: any): void {
    for (const room of Object.values<any>(Game.rooms)) {
      if (!room.controller?.my) continue;
      const hostiles = room.find(C.FIND_HOSTILE_CREEPS);
      const towers = room.find(C.FIND_MY_STRUCTURES, {
        filter: (s: any) => s.structureType === "tower" && s.store.energy >= 10,
      });
      if (hostiles.length > 0) {
        hostiles.sort((a: any, b: any) => {
          const ah = a.getActiveBodyparts(C.HEAL);
          const bh = b.getActiveBodyparts(C.HEAL);
          if (ah !== bh) return bh - ah;
          return a.hits - b.hits;
        });
        for (const t of towers) t.attack(hostiles[0]);
      } else {
        const injured = room.find(C.FIND_MY_CREEPS, { filter: (c: any) => c.hits < c.hitsMax });
        if (injured.length > 0) {
          for (const t of towers) t.heal(injured[0]);
        }
      }
      const defenders = room.find(C.FIND_MY_CREEPS);
      for (const c of defenders) {
        if (hostiles.length === 0) continue;
        const target = c.pos.findClosestByRange(hostiles);
        if (!target) continue;
        if (c.getActiveBodyparts(C.ATTACK) > 0) {
          if (c.attack(target) === C.ERR_NOT_IN_RANGE) c.moveTo(target, { maxOps: 600 });
        }
        if (c.getActiveBodyparts(C.RANGED_ATTACK) > 0) {
          const r = c.pos.getRangeTo(target);
          if (r <= 1) c.rangedMassAttack();
          else if (r <= 3) c.rangedAttack(target);
          else c.moveTo(target, { range: 3, maxOps: 600 });
        }
        if (c.getActiveBodyparts(C.HEAL) > 0) {
          const hurt = room.find(C.FIND_MY_CREEPS, { filter: (x: any) => x.hits < x.hitsMax });
          if (hurt.length > 0) {
            hurt.sort((a: any, b: any) => a.hits / a.hitsMax - b.hits / b.hitsMax);
            if (c.heal(hurt[0]) === C.ERR_NOT_IN_RANGE) c.rangedHeal(hurt[0]);
          } else {
            c.heal(c);
          }
        }
      }
    }
  }

  private runRaider(Game: any): void {
    const creeps = Object.values<any>(Game.creeps);
    const injuredAllies = creeps.filter((c) => c.hits < c.hitsMax).sort((a, b) => a.hits / a.hitsMax - b.hits / b.hitsMax);
    const vanguard = creeps.find((c) => c.getActiveBodyparts(C.WORK) > 0 || c.getActiveBodyparts(C.ATTACK) > 0 || c.getActiveBodyparts(C.RANGED_ATTACK) > 0) ?? creeps[0];

    for (const creep of creeps) {
      const room = creep.room;
      if (!room) continue;
      const hostileCreeps = room.find(C.FIND_HOSTILE_CREEPS);
      const priorityTargets = room.find(C.FIND_HOSTILE_STRUCTURES, {
        filter: (s: any) =>
          s.structureType === "spawn" ||
          s.structureType === "tower" ||
          s.structureType === "storage" ||
          s.structureType === "extension",
      });
      const walls = room.find(C.FIND_STRUCTURES, {
        filter: (s: any) => s.structureType === "rampart" || s.structureType === "constructedWall",
      });

      const hasWork = creep.getActiveBodyparts(C.WORK) > 0;
      const hasAttack = creep.getActiveBodyparts(C.ATTACK) > 0;
      const hasRanged = creep.getActiveBodyparts(C.RANGED_ATTACK) > 0;
      const hasHeal = creep.getActiveBodyparts(C.HEAL) > 0;

      if (hasHeal && !hasAttack && !hasWork && !hasRanged) {
        const healTarget = injuredAllies[0] ?? vanguard;
        if (healTarget) {
          if (creep.pos.isNearTo(healTarget)) creep.heal(healTarget);
          else if (creep.pos.inRangeTo(healTarget, 3)) {
            creep.rangedHeal(healTarget);
            creep.moveTo(healTarget, { range: 1, maxOps: 500 });
          } else {
            creep.moveTo(healTarget, { range: 1, maxOps: 500 });
          }
        }
        continue;
      }

      if (hasHeal) {
        const hurt = injuredAllies[0] ?? (creep.hits < creep.hitsMax ? creep : null);
        if (hurt && creep.pos.isNearTo(hurt)) creep.heal(hurt);
        else if (hurt && creep.pos.inRangeTo(hurt, 3)) creep.rangedHeal(hurt);
      }

      const structTarget = creep.pos.findClosestByRange(priorityTargets);
      const wallTarget = creep.pos.findClosestByRange(walls);
      const creepTarget = creep.pos.findClosestByRange(hostileCreeps);

      if (hasRanged) {
        if (creepTarget && creep.pos.inRangeTo(creepTarget, 3)) {
          if (creep.pos.isNearTo(creepTarget)) creep.rangedMassAttack();
          else creep.rangedAttack(creepTarget);
        } else if (structTarget && creep.pos.inRangeTo(structTarget, 3)) {
          creep.rangedAttack(structTarget);
        } else if (wallTarget && creep.pos.inRangeTo(wallTarget, 3)) {
          creep.rangedAttack(wallTarget);
        }

        if (this.behavior === "kiter_duo" && creepTarget && creep.pos.getRangeTo(creepTarget) <= 2) {
          const flee = this.realm.globals.PathFinder.search(
            creep.pos,
            { pos: creepTarget.pos, range: 3 },
            { flee: true, maxRooms: 1, maxOps: 300 },
          );
          if (flee.path.length > 0) {
            creep.move(creep.pos.getDirectionTo(flee.path[0]));
            continue;
          }
        }
      }

      if (hasWork) {
        const target = wallTarget && (!structTarget || creep.pos.getRangeTo(wallTarget) <= 2)
          ? wallTarget
          : structTarget ?? wallTarget;
        if (target) {
          if (creep.dismantle(target) === C.ERR_NOT_IN_RANGE) creep.moveTo(target, { range: 1, maxOps: 600 });
        }
        continue;
      }

      if (hasAttack) {
        const target = creepTarget && creep.pos.getRangeTo(creepTarget) <= 2
          ? creepTarget
          : wallTarget && (!structTarget || creep.pos.getRangeTo(wallTarget) <= 2)
            ? wallTarget
            : structTarget ?? creepTarget ?? wallTarget;
        if (target) {
          if (creep.attack(target) === C.ERR_NOT_IN_RANGE) creep.moveTo(target, { range: 1, maxOps: 600 });
        }
        continue;
      }

      if (hasRanged) {
        const moveTarget = creepTarget ?? structTarget ?? wallTarget;
        if (moveTarget && !creep.pos.inRangeTo(moveTarget, 3)) {
          creep.moveTo(moveTarget, { range: 3, maxOps: 600 });
        }
      }
    }
  }

  private runKeeperHunter(Game: any): void {
    const creeps = Object.values<any>(Game.creeps);
    const injured = creeps.filter((c) => c.hits < c.hitsMax).sort((a, b) => a.hits / a.hitsMax - b.hits / b.hitsMax);

    for (const creep of creeps) {
      const room = creep.room;
      if (!room) continue;
      const keepers = room.find(C.FIND_HOSTILE_CREEPS);
      const lairs = room.find(C.FIND_STRUCTURES, { filter: (s: any) => s.structureType === "keeperLair" });
      const sources = room.find(C.FIND_SOURCES_ACTIVE);
      const minerals = room.find(C.FIND_MINERALS);
      const containers = room.find(C.FIND_STRUCTURES, { filter: (s: any) => s.structureType === "container" });

      const hasWork = creep.getActiveBodyparts(C.WORK) > 0;
      const hasCarry = creep.getActiveBodyparts(C.CARRY) > 0;
      const hasAttack = creep.getActiveBodyparts(C.ATTACK) > 0;
      const hasRanged = creep.getActiveBodyparts(C.RANGED_ATTACK) > 0;
      const hasHeal = creep.getActiveBodyparts(C.HEAL) > 0;

      if ((hasWork || hasCarry) && !hasAttack && !hasRanged && !hasHeal) {
        const nearDanger = keepers.find((k: any) => posRange(k.pos.x, k.pos.y, creep.pos.x, creep.pos.y) <= 4);
        if (nearDanger) {
          const flee = this.realm.globals.PathFinder.search(creep.pos, { pos: nearDanger.pos, range: 6 }, { flee: true, maxRooms: 1 });
          if (flee.path.length > 0) creep.move(creep.pos.getDirectionTo(flee.path[0]));
          continue;
        }
        const safeSources = sources.filter((s: any) => keepers.every((k: any) => s.pos.getRangeTo(k) > 4));
        const safeMineral = minerals.find((m: any) => m.mineralAmount > 0 && keepers.every((k: any) => m.pos.getRangeTo(k) > 4));
        const target = safeSources[0] ?? safeMineral;
        if (hasWork && target) {
          if (creep.harvest(target) === C.ERR_NOT_IN_RANGE) creep.moveTo(target, { range: 1, maxOps: 500 });
        }
        if (hasCarry && (creep.store.getFreeCapacity() ?? 0) === 0 && containers[0]) {
          if (creep.transfer(containers[0], C.RESOURCE_ENERGY) === C.ERR_NOT_IN_RANGE) creep.moveTo(containers[0], { range: 1 });
        }
        continue;
      }

      if (hasHeal && !hasAttack && !hasRanged) {
        const fighters = creeps.filter((c) => c.getActiveBodyparts(C.ATTACK) > 0 || c.getActiveBodyparts(C.RANGED_ATTACK) > 0);
        const healTarget = injured[0] ?? fighters[0];
        if (healTarget) {
          if (creep.pos.isNearTo(healTarget)) creep.heal(healTarget);
          else if (creep.pos.inRangeTo(healTarget, 3)) {
            creep.rangedHeal(healTarget);
            creep.moveTo(healTarget, { range: 1, maxOps: 500 });
          } else {
            creep.moveTo(healTarget, { range: 1, maxOps: 500 });
          }
        }
        continue;
      }

      if (hasHeal) {
        const hurt = injured[0] ?? (creep.hits < creep.hitsMax ? creep : null);
        if (hurt && creep.pos.isNearTo(hurt)) creep.heal(hurt);
        else if (hurt && creep.pos.inRangeTo(hurt, 3)) creep.rangedHeal(hurt);
      }

      const target = creep.pos.findClosestByRange(keepers);
      if (target) {
        if (hasAttack && creep.attack(target) === C.ERR_NOT_IN_RANGE) creep.moveTo(target, { range: 1, maxOps: 600 });
        if (hasRanged) {
          const r = creep.pos.getRangeTo(target);
          if (r <= 1) creep.rangedMassAttack();
          else if (r <= 3) creep.rangedAttack(target);
          if (!hasAttack) {
            if (r < 3) {
              const flee = this.realm.globals.PathFinder.search(creep.pos, { pos: target.pos, range: 3 }, { flee: true, maxRooms: 1 });
              if (flee.path.length > 0) creep.move(creep.pos.getDirectionTo(flee.path[0]));
            } else if (r > 3) {
              creep.moveTo(target, { range: 3, maxOps: 600 });
            }
          }
        }
      } else if (lairs.length > 0) {
        lairs.sort((a: any, b: any) => (a.ticksToSpawn ?? 999) - (b.ticksToSpawn ?? 999));
        if (!creep.pos.isNearTo(lairs[0])) creep.moveTo(lairs[0], { range: 1, maxOps: 600 });
      }
    }
  }

  private runAllyDefender(Game: any): void {
    const creeps = Object.values<any>(Game.creeps);
    const injured = creeps.filter((c) => c.hits < c.hitsMax).sort((a, b) => a.hits / a.hitsMax - b.hits / b.hitsMax);

    for (const creep of creeps) {
      const room = creep.room;
      if (!room) continue;
      const hostiles = room.find(C.FIND_HOSTILE_CREEPS);
      const hasAttack = creep.getActiveBodyparts(C.ATTACK) > 0;
      const hasRanged = creep.getActiveBodyparts(C.RANGED_ATTACK) > 0;
      const hasHeal = creep.getActiveBodyparts(C.HEAL) > 0;

      if (hasHeal) {
        const hurt = injured[0] ?? (creep.hits < creep.hitsMax ? creep : null);
        if (hurt && creep.pos.isNearTo(hurt)) creep.heal(hurt);
        else if (hurt && creep.pos.inRangeTo(hurt, 3)) creep.rangedHeal(hurt);
      }

      const target = creep.pos.findClosestByRange(hostiles);
      if (target) {
        if (hasAttack && creep.attack(target) === C.ERR_NOT_IN_RANGE) creep.moveTo(target, { range: 1, maxOps: 600 });
        if (hasRanged) {
          const r = creep.pos.getRangeTo(target);
          if (r <= 1) creep.rangedMassAttack();
          else if (r <= 3) creep.rangedAttack(target);
          else if (!hasAttack) creep.moveTo(target, { range: 3, maxOps: 600 });
        }
      }
    }
  }
}
