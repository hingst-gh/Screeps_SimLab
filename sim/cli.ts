// sim/cli.ts — Claude-first CLI for Unified Screeps Sim Lab.
// Usage: npm run sim -- <subcommand> [options]

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve, dirname, basename, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { SimDatabase, DEFAULT_DB_PATH } from "./db/database.ts";
import { BUILTIN_SUITES, buildSuite } from "./scenarios/suites.ts";
import { runBatchWithPool, defaultWorkerCount } from "./runner/pool.ts";
import { formatRoomEconomyTable, formatSeatCpuPeriodsTable, runMatch } from "./runner/matchRunner.ts";
import { startLiveCameraServer } from "./ui/liveServer.ts";
import { importRoomFromScreeps } from "./maps/roomImporter.ts";
import { formatImportCallPlan, importMapFromScreeps, type ObjectsForMode } from "./maps/mapImporter.ts";
import { exportRoomBlueprint, generateStandardRoom, loadRoomBlueprint } from "./maps/mapGenerator.ts";
import { createFactionState, createWorldState } from "./engine/worldState.ts";
import { diffCanonicalPayloads } from "./engine/snapshot.ts";
import { FastRealmDriver } from "./runtime/botDrivers.ts";
import { resolveTick } from "./engine/tickResolver.ts";
import { formatExclusionsNotice } from "./referee/exclusions.ts";
import { runApiReport } from "./tools/apiReport.ts";
import { ensureOpponentCached, fetchAllOpponents, listOpponents } from "./tools/opponents.ts";
import { listStockPresets, mergeDefenderSupply, parseIncomeFlag, parseStockFlag } from "./runner/events.ts";
import { runSiegeMatrix, runSiegeMerge } from "./runner/siegeMatrix.ts";
import { runMatrix, runMatrixMerge } from "./runner/matrixRunner.ts";
import { loadScenarioFile, formatMeasuresList, getMeasuresCatalog, validateMeasureNames } from "./scenarios/loader.ts";
import { findNearestName } from "./scenarios/validation.ts";
import { addToOpponentPool, loadPoolManifest } from "./runner/opponentPool.ts";
import { loadReplayFile } from "./runner/recorder.ts";
import { exportReplayStructure, exportReplayTrace, formatReplayStructure, formatReplayTrace } from "./tools/replayInspect.ts";
import { exportReplayHtml } from "./tools/replayExport.ts";
import { formatRulesTable, getRulesSummary, type RuleState } from "./referee/rulesCatalog.ts";
import { runPlanBase } from "./maps/planBase.ts";
import { assertOpponentContainment } from "./runtime/containment.ts";
import type { BoostTier } from "./scenarios/attackPlans.ts";
import type { CpuMode } from "./engine/apiFactory.ts";
import type { ExecutionMode } from "./runtime/botDrivers.ts";
import type { EngineMode, FactionControllerSpec, ScenarioSpec, SweepConfigFile } from "./scenarios/types.ts";

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
  multiFlags: Record<string, string[]>;
}

const BOOLEAN_FLAGS = new Set([
  "json",
  "help",
  "all",
  "offline",
  "unsafe-opponents",
  "scripted-baseline",
  "live",
  "fail-on-error",
  "fail-on-diff",
  "stop-on-core-lost",
  "no-calibration-row",
  "mirror",
  "swap-seats",
  "no-calibrate",
  "holdout",
  "split-ramparts",
  "with-foreign",
  "with-creeps",
  "with-memory",
  "refresh",
  "csv",
]);

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const multiFlags: Record<string, string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq >= 0) {
        const k = a.slice(2, eq);
        const v = a.slice(eq + 1);
        flags[k] = v;
        (multiFlags[k] ??= []).push(v);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (!BOOLEAN_FLAGS.has(key) && next && !next.startsWith("--")) {
          flags[key] = next;
          (multiFlags[key] ??= []).push(next);
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags, multiFlags };
}

function validateFlags(
  cmdLabel: string,
  flags: Record<string, string | boolean>,
  allowed: ReadonlySet<string>,
): void {
  for (const key of Object.keys(flags)) {
    if (allowed.has(key)) continue;
    const nearest = findNearestName(key, allowed);
    throw new Error(
      `Unknown flag '--${key}' for '${cmdLabel}'.${nearest ? ` Did you mean '--${nearest}'?` : ` Allowed flags: ${Array.from(allowed).sort().map((k) => `--${k}`).join(", ")}`}`,
    );
  }
}

function strFlag(flags: Record<string, string | boolean>, k: string): string | undefined {
  const v = flags[k];
  return typeof v === "string" ? v : undefined;
}

function numFlag(flags: Record<string, string | boolean>, k: string): number | undefined {
  const v = strFlag(flags, k);
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function printHelp(): void {
  process.stdout.write(`Unified Screeps Sim Lab CLI

Usage:
  npm run sim -- list-scenarios [--json]
  npm run sim -- measures [--json]
  npm run sim -- run <suite-or-file> [--bot <path>] [--opponent <path> ...]
                     [--seat name=path ...] [--base FILE] [--ramparts A,B,...]
                     [--maps POOL_JSON] [--terrain-dir DIR] [--offline] [--unsafe-opponents]
                     [--stock SPEC|PRESET] [--income closed|"remote: N every M ticks"] [--safe-modes N]
                     [--from-state FILE] [--save-state FILE] [--save-state-tick N] [--save-state-clean] [--warmup-ticks N]
                     [--stop-on-core-lost] [--measures a,b,c]
                     [--mode auto|vm|fast] [--engine fast|reference] [--shadow N]
                     [--cpu model|wall] [--deterministic-clock] [--deterministic-cpu-step N] [--watchdog-ms N] [--fail-on-error] [--fail-on-diff]
                     [--workers N] [--ticks N] [--limit N] [--seed N] [--repeat N]
                     [--live] [--port 4321] [--snapshot-every N] [--snapshots-dir PATH]
                     [--console-max-lines N] [--console-max-chars N] [--console-out FILE] [--quiet-ticks N]
                     [--record FILE] [--record-rooms A,B] [--record-from N] [--record-to N] [--record-every N] [--record-memory-path PATH]
                     [--db PATH] [--weights JSON] [--scripted-baseline] [--name LABEL] [--json]
  npm run sim -- matrix <matrix.json> [--workers N] [--ticks N] [--out DIR] [--db PATH] [--resume [DB]]
                     [--measures a,b,c] [--group-by a,b] [--emit-scenarios DIR] [--csv]
                     [--mode auto|vm|fast] [--engine fast|reference] [--shadow N]
                     [--offline] [--unsafe-opponents] [--fail-on-error] [--fail-on-diff] [--json]
  npm run sim -- matrix merge <a.sqlite> <b.sqlite> [...] [--out merged.sqlite]
                     [--measures a,b,c] [--group-by a,b] [--name LABEL] [--csv] [--json]
  npm run siege -- [--profile routine|full] [--base FILE] [--ramparts A,B,...] [--attacks A,B,...]
                   [--pool DIR] [--maps POOL_JSON] [--terrain-dir DIR] [--map-ids A,B] [--holdout]
                   [--bot PATH | --candidate PATH --prev PATH] [--boost-tier 0..3] [--size N]
                   [--waves N|budget:ENERGY|continuous] [--safe-modes N] [--no-calibration-row]
                   [--entry-rank 1|2|3|all] [--stop-on-core-lost] [--emit-scenarios DIR]
                   [--stock SPEC|PRESET] [--income closed|"remote: N every M ticks"]
                   [--seeds N] [--ticks N] [--workers N] [--date YYYY-MM-DD]
                   [--record-dir DIR] [--record-match VARIANT:ATTACK:SEED[:RANK],...] [--record FILE]
                   [--mirror] [--swap-seats] [--resume DB] [--out DIR] [--db PATH]
                   [--offline] [--unsafe-opponents] [--no-calibrate] [--shadow N]
                   [--fail-on-error] [--fail-on-diff] [--json]
  npm run siege -- merge <a.sqlite> <b.sqlite> [--out merged.sqlite] [--json]
  npm run sim -- pool add --name <name> --bundle <path> [--pool DIR] [--role attacker|defender|both] [--holdout] [--json]
  npm run sim -- pool list [--pool DIR] [--json]
  npm run sim -- plan-base --map <id> --seat <bundle> --rcl N --out <file.json> [--maps POOL] [--terrain-dir DIR] [--hook EXPR] [--ticks N] [--json]
  npm run sim -- api-report --bot <path> [--ticks N] [--seed 42] [--room W2N2] [--rcl 4] [--mode vm|fast] [--json]
  npm run sim -- opponents list [--manifest PATH] [--json]
  npm run sim -- opponents fetch [<name> | --all] [--manifest PATH] [--cache-dir PATH] [--offline] [--json]
  npm run sim -- sweep <sweep.json> [--workers N] [--ticks N] [--mode auto|vm|fast] [--db PATH] [--json]
  npm run sim -- query [--experiment ID] [--suite NAME] [--top N] [--sort COL] [--sql SELECT...] [--db PATH] [--json]
  npm run sim -- compare <expA> <expB> [--db PATH] [--json]
  npm run sim -- snapshot [--scenario SUITE_OR_FILE] [--bot PATH] [--tick N] [--out DIR] [--json]
  npm run sim -- snapshot-base --bot <path> [--ticks 1000] [--room W1N1] [--seed 42] [--out FILE] [--json]
  npm run sim -- import-room <roomName> [--shard shard3] [--server https://screeps.com]
                     [--neutral-id ID] [--out-dir DIR] [--out-base FILE] [--out-ramparts FILE]
                     [--out-terrain FILE] [--out-memory FILE] [--split-ramparts] [--overlay-name NAME]
                     [--with-creeps] [--with-memory] [--offline] [--json]
                     (Auth token is read strictly from SCREEPS_TOKEN env var; never pass --token.)
  npm run sim -- import-map <CENTER> [--size 1|3|5|7|9] [--shard shard3] [--server https://screeps.com]
                     [--neutral-id ID] [--out-dir DIR] [--api-cache-dir DIR] [--terrain-cache-dir DIR]
                     [--objects-for owned|all|none] [--dry-run] [--rate-ms N]
                     [--split-ramparts] [--with-foreign] [--with-creeps] [--with-memory]
                     [--memory-mode strip|keys] [--memory-keys a,b,c] [--refresh] [--offline] [--json]
  npm run sim -- replay trace <FILE> --owner <SEAT> [--name-match TEXT] [--room R] [--from N] [--to M] [--every K] [--json]
  npm run sim -- replay structure <FILE> --room <R> --x <X> --y <Y> [--from N] [--to M] [--json]
  npm run sim -- replay export <FILE> --out <DIR|FILE.html> [--title TEXT] [--json]
                     (Warning: recordings, exported HTML replays, saved states, and .sim-cache hold real terrain and must stay out of the repository.)
  npm run sim -- rules [--state done|partial|excluded|missing] [--json]

Stock presets: ${listStockPresets().join(", ")} (aliases: rcl8, rcl8-t3)
Suites: ${BUILTIN_SUITES.map((s) => s.name).join(", ")}
`);
}

async function loadScenariosFromTarget(
  target: string,
  opts: {
    botPath?: string;
    opponentPaths?: string[];
    opponentPath?: string;
    mode?: ExecutionMode;
    engineMode?: EngineMode;
    cpuMode?: CpuMode;
    watchdogMs?: number;
    shadowEvery?: number;
    maxTicks?: number;
    seed?: number;
    limit?: number;
    weights?: Record<string, number>;
    useScriptedBaseline?: boolean;
    offline?: boolean;
    unsafeOpponents?: boolean;
    onLog?: (msg: string) => void;
  },
): Promise<ScenarioSpec[]> {
  if (BUILTIN_SUITES.some((s) => s.name === target) || target === "economy-benchmark" || target === "bot-arena") {
    return buildSuite(target, opts);
  }
  const abs = resolve(target);
  if (!existsSync(abs)) {
    throw new Error(`Unknown suite or missing scenario file: ${target}`);
  }
  if (abs.endsWith(".json")) {
    const list = await loadScenarioFile(abs, {
      offline: opts.offline,
      unsafeOpponents: opts.unsafeOpponents,
      onLog: opts.onLog,
    });
    const sliced = opts.limit ? list.slice(0, opts.limit) : list;
    return sliced.map((s) => ({
      ...s,
      executionMode: opts.mode && opts.mode !== "auto" ? opts.mode : (s.executionMode ?? opts.mode ?? "auto"),
      engineMode: opts.engineMode ?? s.engineMode ?? "fast",
      cpuMode: opts.cpuMode ?? s.cpuMode ?? "model",
      watchdogMs: opts.watchdogMs ?? s.watchdogMs,
      shadowEvery: opts.shadowEvery ?? s.shadowEvery,
      maxTicks: opts.maxTicks ?? s.maxTicks,
      seed: opts.seed ?? s.seed,
    }));
  }
  const mod = await import(pathToFileURL(abs).href);
  const val = typeof mod.default === "function" ? mod.default(opts) : mod.default ?? mod.scenarios;
  const list: ScenarioSpec[] = Array.isArray(val) ? val : [val];
  return opts.limit ? list.slice(0, opts.limit) : list;
}

function outputJsonOrTable(asJson: boolean, data: any, humanLine?: string): void {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  } else if (humanLine) {
    process.stdout.write(`${humanLine}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  }
}

async function main(): Promise<void> {
  const { positional, flags, multiFlags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];
  const asJson = Boolean(flags.json);
  const dbPath = strFlag(flags, "db") ?? DEFAULT_DB_PATH;

  if (!cmd || cmd === "help" || flags.help) {
    printHelp();
    return;
  }

  if (cmd === "list-scenarios") {
    validateFlags("list-scenarios", flags, new Set(["json", "help"]));
    outputJsonOrTable(
      asJson,
      BUILTIN_SUITES,
      BUILTIN_SUITES.map((s) => `  ${s.name.padEnd(20)} [${s.defaultMode}, ${s.defaultTicks}t] ${s.description}`).join("\n"),
    );
    return;
  }

  if (cmd === "measures") {
    validateFlags("measures", flags, new Set(["json", "help"]));
    outputJsonOrTable(asJson, getMeasuresCatalog(), formatMeasuresList());
    return;
  }

  if (cmd === "api-report") {
    validateFlags("api-report", flags, new Set(["bot", "ticks", "seed", "room", "rcl", "mode", "json", "help"]));
    const botPath = strFlag(flags, "bot");
    if (!botPath) throw new Error("api-report requires --bot <path>");
    const ticks = numFlag(flags, "ticks") ?? 20;
    const seed = numFlag(flags, "seed") ?? 42;
    const roomName = strFlag(flags, "room") ?? "W2N2";
    const rcl = numFlag(flags, "rcl") ?? 4;
    const modeRaw = strFlag(flags, "mode") ?? "vm";
    if (modeRaw !== "vm" && modeRaw !== "fast") {
      throw new Error(`api-report --mode must be 'vm' or 'fast' (got '${modeRaw}')`);
    }
    const res = runApiReport({ botPath, ticks, seed, roomName, rcl, mode: modeRaw });
    const ach = res.achievements;
    const roomsLabel = ach.roomsEnteredList.length > 0 ? ` (${ach.roomsEnteredList.join(", ")})` : "";
    outputJsonOrTable(
      asJson,
      res,
      `${res.table}\n\nAchievements: creepsSpawned=${ach.creepsSpawned} | energyHarvested=${ach.energyHarvested} | controllerLevel=${ach.controllerLevel} (progress=${ach.controllerProgress}) | roomsEntered=${ach.roomsEntered}${roomsLabel}\nTicks: ${res.ticksRun} | Seed: ${res.seed} | Entries: ${res.entries.length} | Bot errors: ${res.botErrors.length}`,
    );
    return;
  }

  if (cmd === "opponents") {
    const sub = positional[1];
    const manifestPath = strFlag(flags, "manifest");
    const cacheDir = strFlag(flags, "cache-dir");
    const offline = Boolean(flags.offline);
    if (sub === "list") {
      validateFlags("opponents list", flags, new Set(["manifest", "cache-dir", "offline", "json", "help"]));
      const list = listOpponents(manifestPath);
      outputJsonOrTable(
        asJson,
        list,
        list
          .map(
            (o) =>
              `  ${o.name.padEnd(18)} ${o.commit.slice(0, 10)} [${o.licence}]${o.holdout ? " (holdout)" : ""} ${o.attacksOnItsOwn ? "auto-attack" : "prompted"}`,
          )
          .join("\n"),
      );
      return;
    }
    if (sub === "fetch") {
      validateFlags("opponents fetch", flags, new Set(["all", "manifest", "cache-dir", "offline", "json", "help"]));
      const fetchAll = Boolean(flags.all);
      const name = positional[2];
      const onLog = asJson ? () => {} : (msg: string) => process.stdout.write(`${msg}\n`);
      if (fetchAll) {
        const fetched = fetchAllOpponents({ manifestPath, cacheDir, offline, onLog });
        outputJsonOrTable(
          asJson,
          fetched,
          fetched
            .map(
              (r) =>
                `  ${r.entry.name.padEnd(18)} ${r.fromCache ? "cache" : "fetch"} sha256=${r.sha256.slice(0, 12)} [${r.entry.licence}]`,
            )
            .join("\n"),
        );
        return;
      }
      if (!name) {
        throw new Error("Usage: npm run sim -- opponents fetch [<name> | --all] [--offline] [--json]");
      }
      const res = ensureOpponentCached(name, { manifestPath, cacheDir, offline, onLog });
      outputJsonOrTable(
        asJson,
        res,
        `${res.entry.name}@${res.entry.commit} (${res.fromCache ? "cached" : "fetched"}) [${res.entry.licence}] sha256=${res.sha256} -> ${res.bundlePath}`,
      );
      return;
    }
    throw new Error("Usage: npm run sim -- opponents <list|fetch> [...]");
  }

  if (cmd === "siege-matrix") {
    if (positional[1] === "merge") {
      validateFlags("siege-matrix merge", flags, new Set(["out", "json", "help"]));
      const aPath = positional[2];
      const bPath = positional[3];
      if (!aPath || !bPath) {
        throw new Error("Usage: npm run siege -- merge <a.sqlite> <b.sqlite> [--out merged.sqlite] [--json]");
      }
      const res = runSiegeMerge(aPath, bPath, strFlag(flags, "out"));
      outputJsonOrTable(
        asJson,
        res,
        `Merged ${res.runsCopied} run(s) (${res.duplicatesSkipped} duplicate(s) skipped) -> ${res.outPath}`,
      );
      return;
    }
    validateFlags(
      "siege-matrix",
      flags,
      new Set([
        "profile", "profiles-file", "base", "ramparts", "attacks", "boost-tier", "size", "waves",
        "safe-modes", "entry-rank", "stop-on-core-lost", "emit-scenarios", "no-calibration-row",
        "pool", "maps", "terrain-dir", "map-ids", "holdout", "resume", "out", "db",
        "snapshots-dir", "record-dir", "record-match", "record", "workers", "candidate", "prev",
        "bot", "date", "ticks", "seeds", "stock", "income", "mirror", "swap-seats", "shadow",
        "fail-on-error", "fail-on-diff", "offline", "unsafe-opponents", "no-calibrate", "json", "help",
      ]),
    );
    const splitCsv = (key: string): string[] | undefined => {
      const vals = (multiFlags[key] ?? []).flatMap((v) => v.split(",")).map((s) => s.trim()).filter(Boolean);
      return vals.length > 0 ? vals : undefined;
    };
    const stockFlags = multiFlags.stock ?? [];
    const incomeFlag = strFlag(flags, "income");
    let supply = undefined;
    for (const rawStock of stockFlags) supply = parseStockFlag(rawStock, supply);
    if (incomeFlag !== undefined) supply = { ...(supply ?? {}), income: parseIncomeFlag(incomeFlag) };
    const rawEntryRank = strFlag(flags, "entry-rank");
    let entryRank: 1 | 2 | 3 | "all" | undefined;
    if (rawEntryRank !== undefined) {
      const low = rawEntryRank.trim().toLowerCase();
      if (low === "all") entryRank = "all";
      else if (low === "1" || low === "2" || low === "3") entryRank = Number(low) as 1 | 2 | 3;
      else throw new Error(`Invalid --entry-rank '${rawEntryRank}' (expected 1, 2, 3, or all)`);
    }
    const summary = await runSiegeMatrix({
      profile: strFlag(flags, "profile"),
      profilesFile: strFlag(flags, "profiles-file"),
      basePath: strFlag(flags, "base"),
      rampartPaths: splitCsv("ramparts"),
      attacks: splitCsv("attacks"),
      boostTier: numFlag(flags, "boost-tier") as BoostTier | undefined,
      size: numFlag(flags, "size"),
      waves: strFlag(flags, "waves"),
      safeModes: numFlag(flags, "safe-modes"),
      entryRank,
      stopOnCoreLost: Boolean(flags["stop-on-core-lost"]),
      emitScenariosDir: strFlag(flags, "emit-scenarios"),
      noCalibrationRow: Boolean(flags["no-calibration-row"]),
      poolPath: strFlag(flags, "pool"),
      mapPoolPath: strFlag(flags, "maps"),
      terrainDir: strFlag(flags, "terrain-dir"),
      mapIds: splitCsv("map-ids"),
      holdout: flags.holdout ? true : undefined,
      resumeDb: strFlag(flags, "resume"),
      outDir: strFlag(flags, "out"),
      dbPath: strFlag(flags, "db"),
      snapshotsDir: strFlag(flags, "snapshots-dir"),
      recordDir: strFlag(flags, "record-dir"),
      recordMatch: splitCsv("record-match"),
      recordPath: strFlag(flags, "record"),
      workers: numFlag(flags, "workers"),
      candidatePath: strFlag(flags, "candidate"),
      prevPath: strFlag(flags, "prev"),
      botPath: strFlag(flags, "bot"),
      date: strFlag(flags, "date"),
      ticks: numFlag(flags, "ticks"),
      seeds: numFlag(flags, "seeds"),
      supply,
      mirror: Boolean(flags.mirror),
      swapSeats: Boolean(flags["swap-seats"]),
      shadowEvery: numFlag(flags, "shadow"),
      failOnError: Boolean(flags["fail-on-error"]),
      failOnDiff: Boolean(flags["fail-on-diff"]),
      offline: Boolean(flags.offline),
      unsafeOpponents: Boolean(flags["unsafe-opponents"]),
      noCalibrate: Boolean(flags["no-calibrate"]),
      quiet: asJson,
    });
    outputJsonOrTable(asJson, summary, summary.tableText);
    if ((flags["fail-on-error"] && summary.totalBotErrors > 0) || (flags["fail-on-diff"] && summary.totalRuleDiffs > 0)) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === "matrix") {
    const sub = positional[1];
    if (sub === "merge") {
      validateFlags(
        "matrix merge",
        flags,
        new Set(["out", "measures", "group-by", "name", "csv", "json", "help"]),
      );
      const inputs = positional.slice(2);
      if (inputs.length < 2) {
        throw new Error(
          "Usage: npm run sim -- matrix merge <a.sqlite> <b.sqlite> [...] [--out merged.sqlite] [--measures a,b,c] [--group-by a,b] [--name LABEL] [--csv] [--json]",
        );
      }
      const splitCsv = (key: string): string[] | undefined => {
        const vals = (multiFlags[key] ?? []).flatMap((v) => v.split(",")).map((s) => s.trim()).filter(Boolean);
        return vals.length > 0 ? vals : undefined;
      };
      const merged = runMatrixMerge(inputs, {
        outPath: strFlag(flags, "out"),
        measures: splitCsv("measures"),
        groupBy: splitCsv("group-by"),
        name: strFlag(flags, "name"),
      });
      if (flags.csv && !asJson) {
        process.stdout.write(`${merged.summaryCsv}\n`);
      } else {
        outputJsonOrTable(
          asJson,
          merged,
          `Merged ${inputs.length} databases -> ${merged.dbPath} (runsCopied=${merged.runsCopied}, duplicatesSkipped=${merged.duplicatesSkipped})\n${merged.tableText}\nSummary CSV: ${merged.summaryCsvPath}`,
        );
      }
      return;
    }

    validateFlags(
      "matrix",
      flags,
      new Set([
        "workers", "ticks", "out", "db", "resume", "measures", "group-by", "emit-scenarios", "csv",
        "mode", "engine", "shadow", "offline", "unsafe-opponents", "fail-on-error", "fail-on-diff", "json", "help",
      ]),
    );
    let cfgPath = sub;
    let resumeFlag = flags.resume === true;
    let resumeDb = strFlag(flags, "resume");
    // Support `--resume <cfg.json>` when bare `--resume` precedes the config path.
    if (!cfgPath && typeof resumeDb === "string" && resumeDb.endsWith(".json")) {
      cfgPath = resumeDb;
      resumeDb = undefined;
      resumeFlag = true;
    }
    if (!cfgPath) {
      throw new Error("Usage: npm run sim -- matrix <matrix.json> [--workers N] [--ticks N] [--out DIR] [--db PATH] [--resume [DB]] [--measures a,b,c] [--group-by a,b] [--emit-scenarios DIR] [--csv] [--json]");
    }
    const splitCsv = (key: string): string[] | undefined => {
      const vals = (multiFlags[key] ?? []).flatMap((v) => v.split(",")).map((s) => s.trim()).filter(Boolean);
      return vals.length > 0 ? vals : undefined;
    };
    const modeRaw = strFlag(flags, "mode") as ExecutionMode | undefined;
    const engineRaw = strFlag(flags, "engine") as EngineMode | undefined;
    const summary = await runMatrix(cfgPath, {
      workers: numFlag(flags, "workers"),
      maxTicks: numFlag(flags, "ticks"),
      outDir: strFlag(flags, "out"),
      dbPath: strFlag(flags, "db"),
      resume: resumeFlag,
      resumeDb,
      measures: splitCsv("measures"),
      groupBy: splitCsv("group-by"),
      emitScenariosDir: strFlag(flags, "emit-scenarios"),
      executionMode: modeRaw,
      engineMode: engineRaw,
      shadowEvery: numFlag(flags, "shadow"),
      offline: Boolean(flags.offline),
      unsafeOpponents: Boolean(flags["unsafe-opponents"]),
      quiet: asJson || Boolean(flags.csv),
    });
    if (flags.csv && !asJson) {
      process.stdout.write(`${summary.summaryCsv}\n`);
    } else {
      outputJsonOrTable(asJson, summary, `${summary.tableText}\nSummary CSV: ${summary.summaryCsvPath}`);
    }
    if ((flags["fail-on-error"] && summary.totalBotErrors > 0) || (flags["fail-on-diff"] && summary.totalRuleDiffs > 0)) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === "pool") {
    const sub = positional[1];
    const poolDir = strFlag(flags, "pool");
    if (sub === "add") {
      validateFlags("pool add", flags, new Set(["name", "bundle", "pool", "role", "holdout", "notes", "json", "help"]));
      const name = strFlag(flags, "name");
      const bundlePath = strFlag(flags, "bundle");
      if (!name || !bundlePath) {
        throw new Error("Usage: npm run sim -- pool add --name <name> --bundle <path> [--pool DIR] [--role attacker|defender|both] [--holdout]");
      }
      const roleRaw = strFlag(flags, "role") ?? "both";
      if (roleRaw !== "attacker" && roleRaw !== "defender" && roleRaw !== "both") {
        throw new Error(`Invalid --role '${roleRaw}'`);
      }
      const res = addToOpponentPool({
        name,
        bundlePath,
        poolDir,
        role: roleRaw,
        holdout: flags.holdout ? true : undefined,
        notes: strFlag(flags, "notes"),
      });
      outputJsonOrTable(asJson, res, `Added '${res.member.name}' (sha256=${res.member.sha256?.slice(0, 12)}) to ${res.manifestPath}`);
      return;
    }
    if (sub === "list") {
      validateFlags("pool list", flags, new Set(["pool", "json", "help"]));
      const loaded = loadPoolManifest(poolDir ?? "sim/pool");
      outputJsonOrTable(
        asJson,
        loaded.manifest,
        loaded.manifest.members.length === 0
          ? "Pool manifest is empty."
          : loaded.manifest.members.map((m) => `  ${m.name.padEnd(20)} [${m.kind}/${m.role}]${m.holdout ? " (holdout)" : ""} ${m.target}`).join("\n"),
      );
      return;
    }
    throw new Error("Usage: npm run sim -- pool <add|list> [...]");
  }

  if (cmd === "plan-base") {
    validateFlags("plan-base", flags, new Set(["map", "seat", "bot", "rcl", "out", "maps", "terrain-dir", "hook", "ticks", "seed", "json", "help"]));
    const mapId = strFlag(flags, "map");
    const botPath = strFlag(flags, "seat") ?? strFlag(flags, "bot");
    const rcl = numFlag(flags, "rcl");
    const outPath = strFlag(flags, "out");
    if (!mapId || !botPath || rcl === undefined || !outPath) {
      throw new Error("Usage: npm run sim -- plan-base --map <id> --seat <bundle> --rcl N --out <file.json> [--maps POOL] [--terrain-dir DIR] [--hook EXPR] [--ticks N]");
    }
    const res = await runPlanBase({
      mapId,
      botPath,
      rcl,
      outPath,
      mapPoolPath: strFlag(flags, "maps"),
      terrainDir: strFlag(flags, "terrain-dir"),
      hook: strFlag(flags, "hook"),
      ticks: numFlag(flags, "ticks"),
      seed: numFlag(flags, "seed"),
    });
    outputJsonOrTable(
      asJson,
      res,
      `Planned base for map '${res.mapId}' (RCL ${res.rcl}, ${res.structuresCount} structures after ${res.ticksRun}t) -> ${res.outPath}`,
    );
    return;
  }

  if (cmd === "run") {
    validateFlags(
      "run",
      flags,
      new Set([
        "bot", "opponent", "seat", "base", "ramparts", "maps", "terrain-dir", "offline",
        "unsafe-opponents", "stock", "income", "safe-modes", "from-state", "save-state",
        "save-state-tick", "save-state-clean", "warmup-ticks", "stop-on-core-lost", "measures", "mode", "engine", "shadow",
        "cpu", "deterministic-clock", "deterministic-cpu-step", "watchdog-ms", "fail-on-error", "fail-on-diff", "workers", "ticks", "limit",
        "seed", "repeat", "live", "port", "snapshot-every", "snapshots-dir", "console-max-lines",
        "console-max-chars", "console-out", "quiet-ticks", "record", "record-rooms",
        "record-from", "record-to", "record-every", "record-memory-path", "db", "weights",
        "scripted-baseline", "name", "json", "help",
      ]),
    );
    const target = positional[1];
    if (!target) throw new Error("Missing suite or scenario file. Try: npm run sim -- list-scenarios");
    const mode = (strFlag(flags, "mode") ?? "auto") as ExecutionMode;
    const engineMode = (strFlag(flags, "engine") ?? "fast") as EngineMode;
    const cpuMode = (strFlag(flags, "cpu") ?? "model") as CpuMode;
    const deterministicClockFlag = Boolean(flags["deterministic-clock"]);
    const deterministicCpuStepFlag = numFlag(flags, "deterministic-cpu-step");
    if (flags["deterministic-cpu-step"] !== undefined && (deterministicCpuStepFlag === undefined || deterministicCpuStepFlag < 0)) {
      throw new Error(`Invalid --deterministic-cpu-step '${String(flags["deterministic-cpu-step"])}' (expected number >= 0)`);
    }
    const watchdogMs = numFlag(flags, "watchdog-ms");
    const shadowEvery = numFlag(flags, "shadow");
    const failOnError = Boolean(flags["fail-on-error"]);
    const failOnDiff = Boolean(flags["fail-on-diff"]);
    const workers = numFlag(flags, "workers") ?? defaultWorkerCount();
    const maxTicks = numFlag(flags, "ticks");
    const warmupTicksFlag = numFlag(flags, "warmup-ticks");
    if (warmupTicksFlag !== undefined && (!Number.isInteger(warmupTicksFlag) || warmupTicksFlag < 0)) {
      throw new Error(`Invalid --warmup-ticks '${warmupTicksFlag}' (expected non-negative integer)`);
    }
    const limit = numFlag(flags, "limit");
    const seed = numFlag(flags, "seed");
    const repeatFlag = numFlag(flags, "repeat");
    if (flags.repeat !== undefined && (repeatFlag === undefined || !Number.isInteger(repeatFlag) || repeatFlag < 1)) {
      throw new Error(`Invalid --repeat '${String(flags.repeat)}' (expected integer >= 1)`);
    }
    const repeatCount = repeatFlag ?? 1;
    const botPath = strFlag(flags, "bot");
    const opponentPaths = multiFlags.opponent ?? [];
    const weightsRaw = strFlag(flags, "weights");
    const weights = weightsRaw ? JSON.parse(weightsRaw) : undefined;
    const useScriptedBaseline = Boolean(flags["scripted-baseline"]);
    const snapshotEvery = numFlag(flags, "snapshot-every");
    const snapshotsDir = strFlag(flags, "snapshots-dir") ?? resolve("sim/snapshots");
    const live = Boolean(flags.live);
    const port = numFlag(flags, "port") ?? 4321;
    const expName = strFlag(flags, "name") ?? `${target}_${new Date().toISOString().slice(11, 19)}`;
    const baseFlag = strFlag(flags, "base");
    const rampartsFlag = (multiFlags.ramparts ?? [])
      .flatMap((v) => v.split(","))
      .map((s) => s.trim())
      .filter(Boolean);
    const mapsFlag = strFlag(flags, "maps");
    const terrainDirFlag = strFlag(flags, "terrain-dir");
    const offlineFlag = Boolean(flags.offline);
    const unsafeOpponents = Boolean(flags["unsafe-opponents"]);
    const safeModesFlag = numFlag(flags, "safe-modes");
    const consoleMaxLinesFlag = numFlag(flags, "console-max-lines");
    const consoleMaxCharsFlag = numFlag(flags, "console-max-chars");
    const consoleOutFlag = strFlag(flags, "console-out");
    const quietTicksFlag = numFlag(flags, "quiet-ticks");
    const recordPathFlag = strFlag(flags, "record");
    const recordRoomsFlag = (multiFlags["record-rooms"] ?? [])
      .flatMap((v) => v.split(","))
      .map((s) => s.trim())
      .filter(Boolean);
    const recordFromFlag = numFlag(flags, "record-from");
    const recordToFlag = numFlag(flags, "record-to");
    const recordEveryFlag = numFlag(flags, "record-every");
    if (recordEveryFlag !== undefined && (!Number.isInteger(recordEveryFlag) || recordEveryFlag < 1)) {
      throw new Error(`Invalid --record-every '${recordEveryFlag}' (expected integer >= 1)`);
    }
    const recordMemoryPathFlag = strFlag(flags, "record-memory-path");
    const fromStateFlag = strFlag(flags, "from-state");
    const saveStateFlag = strFlag(flags, "save-state");
    const saveStateTickFlag = numFlag(flags, "save-state-tick");
    const saveStateCleanFlag = Boolean(flags["save-state-clean"]);
    const stopOnCoreLostFlag = Boolean(flags["stop-on-core-lost"]);
    const measuresFlag = (multiFlags.measures ?? [])
      .flatMap((v) => v.split(","))
      .map((s) => s.trim());
    if (multiFlags.measures && multiFlags.measures.length > 0) {
      if (measuresFlag.length === 0 || measuresFlag.some((m) => !m)) {
        throw new Error("Empty measure name is not allowed in --measures. Run 'npm run sim -- measures' to list valid names.");
      }
      validateMeasureNames(measuresFlag);
    }
    const stockFlags = multiFlags.stock ?? [];
    const incomeFlag = strFlag(flags, "income");
    let cliSupply = undefined;
    for (const rawStock of stockFlags) {
      cliSupply = parseStockFlag(rawStock, cliSupply);
    }
    if (incomeFlag !== undefined) {
      cliSupply = { ...(cliSupply ?? {}), income: parseIncomeFlag(incomeFlag) };
    }
    const rawSeats = multiFlags.seat ?? [];
    const parsedSeats: Array<{ id: string; botPath: string; isOpponent: boolean; opponentMeta?: FactionControllerSpec["opponentMeta"] }> = [];
    for (const s of rawSeats) {
      const eq = s.indexOf("=");
      if (eq <= 0 || eq === s.length - 1) {
        throw new Error(`Invalid --seat value '${s}' (expected name=path or name=opponent:<name>)`);
      }
      const seatId = s.slice(0, eq).trim();
      const seatTarget = s.slice(eq + 1).trim();
      if (seatTarget.startsWith("opponent:")) {
        assertOpponentContainment({
          mode,
          unsafeOpponents,
          onLog: asJson ? undefined : (m) => process.stdout.write(`${m}\n`),
        });
        const oppName = seatTarget.slice("opponent:".length).trim();
        const cached = ensureOpponentCached(oppName, {
          offline: offlineFlag,
          onLog: asJson ? () => {} : undefined,
        });
        parsedSeats.push({
          id: seatId,
          botPath: cached.bundlePath,
          isOpponent: true,
          opponentMeta: {
            name: cached.entry.name,
            commit: cached.entry.commit,
            url: cached.entry.url,
            licence: cached.entry.licence,
            sha256: cached.sha256,
            fromCache: cached.fromCache,
          },
        });
      } else {
        parsedSeats.push({ id: seatId, botPath: seatTarget, isOpponent: false });
      }
    }

    if (shadowEvery && shadowEvery > 0 && !asJson) {
      process.stdout.write(`[shadow=${shadowEvery}] ${formatExclusionsNotice()}\n`);
    }

    const loadedScenarios = await loadScenariosFromTarget(target, {
      botPath: botPath ?? parsedSeats[0]?.botPath,
      opponentPaths,
      mode,
      engineMode,
      cpuMode,
      watchdogMs,
      shadowEvery,
      maxTicks,
      seed,
      limit,
      weights,
      useScriptedBaseline,
      offline: offlineFlag,
      unsafeOpponents,
      onLog: asJson ? () => {} : (m) => process.stdout.write(`${m}\n`),
    });
    const baseScenarios: ScenarioSpec[] = loadedScenarios.map((sc, idx) => {
      const mergedSupply = mergeDefenderSupply(sc.supply, cliSupply);
      let saveStateOpt = sc.saveState;
      if (saveStateFlag) {
        const absSave = resolve(saveStateFlag);
        let targetPath = absSave;
        if (loadedScenarios.length > 1) {
          const ext = extname(absSave) || ".json";
          const stem = basename(absSave, extname(absSave));
          targetPath = join(dirname(absSave), `${stem}.run${idx + 1}${ext}`);
        }
        saveStateOpt = {
          path: targetPath,
          ...(saveStateTickFlag !== undefined ? { tick: saveStateTickFlag } : {}),
          ...(saveStateCleanFlag ? { omitLedger: true } : {}),
        };
      } else if (saveStateCleanFlag && saveStateOpt) {
        saveStateOpt = { ...saveStateOpt, omitLedger: true };
      }
      const next: ScenarioSpec = {
        ...sc,
        ...(warmupTicksFlag !== undefined ? { warmupTicks: warmupTicksFlag } : {}),
        ...(deterministicClockFlag ? { deterministicClock: true } : {}),
        ...(deterministicCpuStepFlag !== undefined ? { deterministicCpuStep: deterministicCpuStepFlag } : {}),
        ...(baseFlag ? { base: baseFlag } : {}),
        ...(rampartsFlag.length > 0 ? { ramparts: rampartsFlag } : {}),
        ...(mapsFlag ? { mapPoolPath: mapsFlag } : {}),
        ...(terrainDirFlag ? { terrainDir: terrainDirFlag } : {}),
        ...(offlineFlag ? { offline: offlineFlag } : {}),
        ...(unsafeOpponents ? { unsafeOpponents: true } : {}),
        ...(safeModesFlag !== undefined ? { safeModes: safeModesFlag } : {}),
        ...(consoleMaxLinesFlag !== undefined ? { consoleMaxLines: consoleMaxLinesFlag } : {}),
        ...(consoleMaxCharsFlag !== undefined ? { consoleMaxChars: consoleMaxCharsFlag } : {}),
        ...(quietTicksFlag !== undefined ? { defenseQuietTicks: quietTicksFlag } : {}),
        ...(recordRoomsFlag.length > 0 ? { recordRooms: recordRoomsFlag } : {}),
        ...(recordFromFlag !== undefined ? { recordFrom: recordFromFlag } : {}),
        ...(recordToFlag !== undefined ? { recordTo: recordToFlag } : {}),
        ...(recordEveryFlag !== undefined ? { recordEvery: recordEveryFlag } : {}),
        ...(recordMemoryPathFlag ? { recordMemoryPath: recordMemoryPathFlag } : {}),
        ...(fromStateFlag ? { fromState: resolve(fromStateFlag) } : {}),
        ...(saveStateOpt ? { saveState: saveStateOpt } : {}),
        ...(stopOnCoreLostFlag ? { stopOnCoreLost: true } : {}),
        ...(measuresFlag.length > 0 ? { measures: measuresFlag } : {}),
        ...(mergedSupply ? { supply: mergedSupply } : {}),
      };
      if (parsedSeats.length > 0) {
        const factions: FactionControllerSpec[] = next.factions.map((f) => ({ ...f }));
        for (const seat of parsedSeats) {
          const idx = factions.findIndex((f) => f.id === seat.id);
          if (idx >= 0) {
            factions[idx] = {
              ...factions[idx],
              kind: "cjs",
              botPath: seat.botPath,
              isOpponent: seat.isOpponent,
              ...(seat.opponentMeta ? { opponentMeta: seat.opponentMeta } : {}),
            };
          } else {
            factions.push({
              id: seat.id,
              username: seat.id,
              kind: "cjs",
              botPath: seat.botPath,
              isOpponent: seat.isOpponent,
              ...(seat.opponentMeta ? { opponentMeta: seat.opponentMeta } : {}),
            });
          }
        }
        next.factions = factions;
      }
      return next;
    });

    const scenarios: ScenarioSpec[] =
      repeatCount <= 1
        ? baseScenarios
        : baseScenarios.flatMap((base) =>
            Array.from({ length: repeatCount }, (_, rIdx) => {
              const rep = rIdx + 1;
              let repSaveState = base.saveState;
              if (repSaveState) {
                const absSave = resolve(repSaveState.path);
                const ext = extname(absSave) || ".json";
                const stem = basename(absSave, extname(absSave));
                repSaveState = {
                  ...repSaveState,
                  path: join(dirname(absSave), `${stem}.repeat${rep}${ext}`),
                };
              }
              return {
                ...base,
                captureStateForDiff: true,
                variantLabel: `${base.variantLabel} (repeat ${rep}/${repeatCount})`,
                ...(repSaveState ? { saveState: repSaveState } : {}),
              };
            }),
          );

    const db = new SimDatabase(dbPath);
    const experimentId = db.createExperiment({
      name: expName,
      suite: scenarios[0]?.suite ?? target,
      executionMode: mode,
      workers,
      config: { target, mode, engineMode, cpuMode, shadowEvery, watchdogMs, workers, maxTicks, limit, seed, repeat: repeatCount, weights },
    });

    const liveServer = live
      ? await startLiveCameraServer({
          port,
          workerCount: Math.min(workers, scenarios.length),
          totalRuns: scenarios.length,
        })
      : null;

    if (liveServer && !asJson) {
      process.stdout.write(`Live cameras: ${liveServer.url}\n`);
    }

    try {
      const { results, durationMs, ratePerMin } = await runBatchWithPool({
        experimentId,
        scenarios,
        workers,
        db,
        live,
        snapshotEvery,
        snapshotsDir: snapshotEvery ? snapshotsDir : resolve(snapshotsDir),
        record: recordPathFlag
          ? {
              path: recordPathFlag,
              rooms: recordRoomsFlag.length > 0 ? recordRoomsFlag : undefined,
              fromTick: recordFromFlag,
              toTick: recordToFlag,
              every: recordEveryFlag,
              memoryPath: recordMemoryPathFlag,
            }
          : undefined,
        quiet: asJson,
        onCameraFrame: liveServer ? (f) => liveServer.pushFrame(f) : undefined,
        onProgress: liveServer
          ? (done, total, rate) => liveServer.updateProgress(done, total, rate)
          : undefined,
      });

      let consoleOutPath: string | undefined;
      if (consoleOutFlag) {
        consoleOutPath = resolve(consoleOutFlag);
        const dir = dirname(consoleOutPath);
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        if (consoleOutPath.endsWith(".json")) {
          writeFileSync(
            consoleOutPath,
            JSON.stringify(
              {
                experimentId,
                runs: results.map((r) => ({
                  runId: r.runId,
                  variantLabel: r.variantLabel,
                  botConsoleBySeat: r.botConsoleLogsBySeat ?? {},
                  botConsoleDropped: r.botConsoleDropped ?? 0,
                  consoleResults: r.consoleResults ?? [],
                })),
              },
              null,
              2,
            ),
            "utf8",
          );
        } else {
          const outLines: string[] = [];
          for (const r of results) {
            const runTag = r.runId ?? r.variantLabel;
            const eventLogCounts = new Map<string, number>();
            for (const ev of r.consoleResults ?? []) {
              for (const log of ev.logs ?? []) {
                const k = `${ev.seat}|${log.tick}|${log.level}|${log.text}`;
                eventLogCounts.set(k, (eventLogCounts.get(k) ?? 0) + 1);
              }
            }
            const bySeat = r.botConsoleLogsBySeat ?? {};
            for (const [seatId, entry] of Object.entries(bySeat)) {
              for (const line of entry.lines) {
                const k = `${seatId}|${line.tick}|${line.level}|${line.text}`;
                const rem = eventLogCounts.get(k) ?? 0;
                if (rem > 0) {
                  eventLogCounts.set(k, rem - 1);
                  continue;
                }
                outLines.push(`[${runTag}][${seatId}@t${line.tick}][${line.level}] ${line.text}`);
              }
              if (entry.dropped > 0) {
                outLines.push(`[${runTag}][${seatId}] ... (${entry.dropped} lines dropped)`);
              }
            }
            for (const ev of r.consoleResults ?? []) {
              const evLogs = ev.logs ?? [];
              for (const log of evLogs) {
                outLines.push(`[${runTag}][${ev.seat}@t${log.tick}][event:${log.level}] ${log.text}`);
              }
              if (ev.error) {
                outLines.push(`[${runTag}][${ev.seat}@t${ev.tick}][event:error] ${ev.error}`);
              } else if (ev.value !== undefined) {
                const valText = typeof ev.value === "string" ? ev.value : JSON.stringify(ev.value);
                if (!evLogs.some((l) => l.tick === ev.tick && l.text === valText)) {
                  outLines.push(`[${runTag}][${ev.seat}@t${ev.tick}][event:result] ${valText}`);
                }
              }
            }
          }
          writeFileSync(consoleOutPath, outLines.length > 0 ? `${outLines.join("\n")}\n` : "", "utf8");
        }
      }

      const wins = results.filter((r) => r.winner === "blue").length;
      const totalErrors = results.reduce((acc, r) => acc + r.botErrors.length, 0);
      const totalRuleDiffs = results.reduce((acc, r) => acc + r.ruleDiffsCount, 0);
      const totalBotMs = Number(results.reduce((acc, r) => acc + r.botTimeMs, 0).toFixed(2));
      const totalEngineMs = Number(results.reduce((acc, r) => acc + r.engineTimeMs, 0).toFixed(2));
      const avgTicksPerSec = Number(
        (results.reduce((acc, r) => acc + r.ticksPerSec, 0) / Math.max(1, results.length)).toFixed(1),
      );

      const repeatCheck =
        repeatCount >= 2
          ? (() => {
              const scenarioChecks = baseScenarios.map((base, baseIdx) => {
                const group = results.slice(baseIdx * repeatCount, (baseIdx + 1) * repeatCount);
                const hashes = group.map((r) => r.stateHash ?? "");
                const uniqueHashes = Array.from(new Set(hashes));
                const deterministic =
                  group.length === repeatCount && uniqueHashes.length === 1 && Boolean(uniqueHashes[0]);
                let comparedRepeats: [number, number] | undefined;
                let diffPaths: Array<{ path: string; a: unknown; b: unknown }> | undefined;
                if (!deterministic && group.length >= 2) {
                  const mismatchIdx = hashes.findIndex((h, i) => i > 0 && h !== hashes[0]);
                  if (mismatchIdx > 0) {
                    comparedRepeats = [1, mismatchIdx + 1];
                    const pA = group[0]?.stateHashPayload;
                    const pB = group[mismatchIdx]?.stateHashPayload;
                    if (pA && pB) {
                      diffPaths = diffCanonicalPayloads(pA, pB, 10);
                    }
                  }
                }
                return {
                  name: base.name,
                  variantLabel: base.variantLabel,
                  executionMode: group[0]?.executionMode ?? mode,
                  containmentLevel: group[0]?.containmentLevel ?? "",
                  deterministic,
                  hashes,
                  uniqueHashes,
                  ...(comparedRepeats ? { comparedRepeats } : {}),
                  ...(diffPaths ? { diffPaths } : {}),
                };
              });
              return {
                repeat: repeatCount,
                passed: scenarioChecks.every((s) => s.deterministic),
                mismatches: scenarioChecks.filter((s) => !s.deterministic).length,
                scenarios: scenarioChecks,
              };
            })()
          : undefined;

      const summary = {
        experimentId,
        suite: scenarios[0]?.suite ?? target,
        mode,
        engineMode,
        cpuMode,
        shadowEvery: shadowEvery ?? 0,
        workers,
        totalRuns: results.length,
        blueWins: wins,
        totalBotErrors: totalErrors,
        totalRuleDiffs,
        durationMs,
        ticksPerSec: avgTicksPerSec,
        botTimeMs: totalBotMs,
        engineTimeMs: totalEngineMs,
        ratePerMin,
        dbPath,
        ...(consoleOutPath ? { consoleOutPath } : {}),
        ...(repeatCheck ? { repeatCheck } : {}),
        topRuns: results
          .slice()
          .sort((a, b) => b.netEfficiencyScore - a.netEfficiencyScore)
          .slice(0, 10)
          .map((r) => ({
            runId: r.runId,
            variantLabel: r.variantLabel,
            mode: r.executionMode,
            engineMode: r.engineMode,
            cpuModelVersion: r.cpuModelVersion,
            winner: r.winner,
            outcome: r.outcome,
            terminationReason: r.terminationReason,
            ticksRun: r.ticksRun,
            startTick: r.startTick,
            ticksPerSec: r.ticksPerSec,
            botTimeMs: r.botTimeMs,
            engineTimeMs: r.engineTimeMs,
            rclReached: r.rclReached,
            blueEnergyHarvested: r.blueEnergyHarvested,
            ownEnergyHarvested: r.ownEnergyHarvested,
            remoteEnergyHarvested: r.remoteEnergyHarvested,
            borderBounces: r.borderBounces,
            avgModelCpu: r.avgModelCpu,
            avgWallMs: r.avgWallMs,
            p95CpuMs: r.p95CpuMs,
            worstCpuMs: r.worstCpuMs,
            cpuBySeat: r.cpuBySeat,
            ...(r.opponents ? { opponents: r.opponents } : {}),
            containmentLevel: r.containmentLevel,
            nonDeterministic: r.nonDeterministic,
            pathfinderFallback: r.pathfinderFallback,
            ruleDiffsCount: r.ruleDiffsCount,
            botErrorsCount: r.botErrors.length,
            botConsoleBySeat: r.botConsoleLogsBySeat ?? {},
            botConsoleDropped: r.botConsoleDropped ?? 0,
            consoleResults: r.consoleResults ?? [],
            seatStats: r.seatStats,
            deaths: r.deaths ?? [],
            stateHash: r.stateHash,
            roomsLoaded: r.roomsLoaded,
            roomsLoadedNames: r.roomsLoadedNames,
            firstErrors: r.botErrors.slice(0, 10),
            netEfficiencyScore: r.netEfficiencyScore,
            failureDiagnosis: r.failureDiagnosis,
            snapshots: r.snapshots.map((s) => s.pngPath),
            ...(r.roomEconomy && r.roomEconomy.length > 0 ? { roomEconomy: r.roomEconomy } : {}),
            ...(r.cpuPeriods && r.cpuPeriods.length > 0 ? { cpuPeriods: r.cpuPeriods } : {}),
            ...(r.loadedStamp ? { loadedStamp: r.loadedStamp } : {}),
            ...(r.stampedSeats && r.stampedSeats.length > 0 ? { stampedSeats: r.stampedSeats } : {}),
            ...(r.terrainStitches && r.terrainStitches.length > 0 ? { terrainStitches: r.terrainStitches } : {}),
            ...(r.recordPath ? { recordPath: r.recordPath } : {}),
            ...(r.savedStatePath ? { savedStatePath: r.savedStatePath } : {}),
            ...(r.measuredValues ? { measuredValues: r.measuredValues } : {}),
          })),
      };
      db.finalizeExperiment(experimentId, summary);

      const firstStamp = results.find((r) => r.loadedStamp)?.loadedStamp;
      const stampLine = firstStamp
        ? `\nLoaded base: mapId=${firstStamp.mapId} (${firstStamp.centerRoom}, RCL ${firstStamp.rcl}) | base=${firstStamp.baseFile} | overlays=${firstStamp.overlayNames.join(",") || "none"} | counts=${JSON.stringify(firstStamp.structureCounts)}${firstStamp.skippedCount ? ` | skipped=${firstStamp.skippedCount} (${JSON.stringify(firstStamp.skippedByType)})` : ""}`
        : "";
      const skippedSeatLines = results
        .flatMap((r) => r.stampedSeats ?? [])
        .filter((s) => s.skippedCount > 0)
        .map(
          (s) =>
            `Stamped seat '${s.seatId}' (${s.roomName}): skipped ${s.skippedCount} structure(s) (${JSON.stringify(s.skippedByType)})`,
        );
      const skippedLine = skippedSeatLines.length > 0 ? `\n${skippedSeatLines.join("\n")}` : "";
      const stitches = results.flatMap((r) => r.terrainStitches ?? []);
      const stitchLine = stitches.length > 0 ? `\n${stitches.map((s) => `Terrain stitch: ${s.message}`).join("\n")}` : "";
      const recPaths = results.map((r) => r.recordPath).filter(Boolean) as string[];
      const recLine = recPaths.length > 0 ? `\nRecorded replay: ${recPaths.join(", ")}` : "";
      const savedPaths = results.map((r) => r.savedStatePath).filter(Boolean) as string[];
      const savedLine = savedPaths.length > 0 ? `\nSaved state: ${savedPaths.join(", ")}` : "";
      const consoleLine = consoleOutPath ? `\nConsole log: ${consoleOutPath}` : "";
      const mvFirst = results.find((r) => r.measuredValues)?.measuredValues;
      const mvLine = mvFirst ? `\nMeasures: ${JSON.stringify(mvFirst)}` : "";
      const econFirst = results.find((r) => r.roomEconomy && r.roomEconomy.length > 0)?.roomEconomy;
      const econLine = econFirst ? `\n${formatRoomEconomyTable(econFirst)}` : "";
      const cpuPeriodsFirst = results.find((r) => r.cpuPeriods && r.cpuPeriods.length > 0)?.cpuPeriods;
      const cpuPeriodsLine = cpuPeriodsFirst ? `\n${formatSeatCpuPeriodsTable(cpuPeriodsFirst)}` : "";
      const repeatLine = repeatCheck
        ? repeatCheck.passed
          ? `\nDeterminism check (repeat=${repeatCheck.repeat}): PASS (${repeatCheck.scenarios.map((s) => `${s.name}=${s.uniqueHashes[0]}`).join(", ")})`
          : `\nDeterminism check (repeat=${repeatCheck.repeat}): FAIL (${repeatCheck.mismatches} mismatch(es))\n${repeatCheck.scenarios
              .filter((s) => !s.deterministic)
              .map((s) => {
                const header = `  MISMATCH ${s.name} [mode=${s.executionMode}, containment=${s.containmentLevel}]: ${s.hashes.map((h, i) => `r${i + 1}=${h}`).join(" ")}`;
                if (!s.diffPaths || s.diffPaths.length === 0) return header;
                const pair = s.comparedRepeats ? `r${s.comparedRepeats[0]} vs r${s.comparedRepeats[1]}` : "r1 vs r2";
                const diffsText = s.diffPaths
                  .map((d) => `    ${d.path}: ${JSON.stringify(d.a)} !== ${JSON.stringify(d.b)}`)
                  .join("\n");
                return `${header}\n  First ${s.diffPaths.length} differing state path(s) (${pair}):\n${diffsText}`;
              })
              .join("\n")}`
        : "";
      outputJsonOrTable(
        asJson,
        summary,
        `\nExperiment #${experimentId} done: ${results.length} runs (${wins} blue wins) in ${(durationMs / 1000).toFixed(2)}s | ${avgTicksPerSec} t/s | bot ${totalBotMs}ms / engine ${totalEngineMs}ms | errors=${totalErrors} | rule_diffs=${totalRuleDiffs}${stampLine}${skippedLine}${stitchLine}${recLine}${savedLine}${consoleLine}${mvLine}${econLine}${cpuPeriodsLine}${repeatLine}`,
      );

      if ((failOnError && totalErrors > 0) || (failOnDiff && totalRuleDiffs > 0) || (repeatCheck && !repeatCheck.passed)) {
        process.exitCode = 1;
      }
    } finally {
      if (liveServer) await liveServer.close();
      db.close();
    }
    return;
  }

  if (cmd === "sweep") {
    validateFlags("sweep", flags, new Set(["workers", "ticks", "mode", "bot", "db", "json", "help"]));
    const cfgPath = positional[1];
    if (!cfgPath || !existsSync(resolve(cfgPath))) {
      throw new Error("Usage: npm run sim -- sweep <sweep-config.json>");
    }
    const cfg = JSON.parse(readFileSync(resolve(cfgPath), "utf8")) as SweepConfigFile;
    const mode = (strFlag(flags, "mode") ?? cfg.executionMode ?? "auto") as ExecutionMode;
    const workers = numFlag(flags, "workers") ?? defaultWorkerCount();
    const maxTicks = numFlag(flags, "ticks") ?? cfg.maxTicks;
    const weightsGrid = cfg.weightsGrid && cfg.weightsGrid.length > 0 ? cfg.weightsGrid : [undefined];
    const seeds = cfg.seeds && cfg.seeds.length > 0 ? cfg.seeds : [100];

    const scenarios: ScenarioSpec[] = [];
    for (const w of weightsGrid) {
      for (const seed of seeds) {
        const list = buildSuite(cfg.suite, {
          botPath: cfg.botPath ?? strFlag(flags, "bot"),
          opponentPaths: cfg.opponentPaths,
          mode,
          maxTicks,
          seed,
          weights: w,
          limit: 1,
        });
        for (const s of list) {
          if (w) s.variantLabel = `${s.variantLabel} | w=${JSON.stringify(w)}`;
          scenarios.push(s);
        }
      }
    }

    const db = new SimDatabase(dbPath);
    const experimentId = db.createExperiment({
      name: cfg.name,
      suite: cfg.suite,
      executionMode: mode,
      workers,
      config: cfg as unknown as Record<string, any>,
    });
    try {
      const { results, durationMs, ratePerMin } = await runBatchWithPool({
        experimentId,
        scenarios,
        workers,
        db,
        quiet: asJson,
      });
      const summary = {
        experimentId,
        name: cfg.name,
        totalRuns: results.length,
        durationMs,
        ratePerMin,
        topRuns: results
          .slice()
          .sort((a, b) => b.netEfficiencyScore - a.netEfficiencyScore)
          .slice(0, 10)
          .map((r) => ({
            runId: r.runId,
            variantLabel: r.variantLabel,
            netEfficiencyScore: r.netEfficiencyScore,
            failureDiagnosis: r.failureDiagnosis,
          })),
      };
      db.finalizeExperiment(experimentId, summary);
      outputJsonOrTable(asJson, summary);
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === "query") {
    validateFlags("query", flags, new Set(["experiment", "suite", "top", "sort", "sql", "db", "json", "help"]));
    const db = new SimDatabase(dbPath);
    try {
      const rawSql = strFlag(flags, "sql");
      if (rawSql) {
        const rows = db.runRawReadOnlyQuery(rawSql);
        outputJsonOrTable(asJson, rows);
        return;
      }
      const rows = db.queryRuns({
        experimentId: numFlag(flags, "experiment"),
        suite: strFlag(flags, "suite"),
        sort: strFlag(flags, "sort") ?? "net_efficiency_score",
        limit: numFlag(flags, "top") ?? 10,
      });
      outputJsonOrTable(
        asJson,
        rows,
        rows
          .map(
            (r) =>
              `#${r.id} [${r.suite}/${r.execution_mode}/${r.engine_mode}] ${r.variant_label} | ${r.winner} (${r.outcome}) | score=${r.net_efficiency_score} | t/s=${r.ticks_per_sec} | mcpu=${r.avg_model_cpu} | harv=${r.blue_energy_harvested}`,
          )
          .join("\n"),
      );
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === "compare") {
    validateFlags("compare", flags, new Set(["db", "json", "help"]));
    const expA = Number(positional[1]);
    const expB = Number(positional[2]);
    if (!Number.isFinite(expA) || !Number.isFinite(expB)) {
      throw new Error("Usage: npm run sim -- compare <expIdA> <expIdB> [--json]");
    }
    const db = new SimDatabase(dbPath);
    try {
      const diff = db.compareExperiments(expA, expB);
      if (diff.warnings?.length > 0 && !asJson) {
        for (const w of diff.warnings) process.stderr.write(`WARNING: ${w}\n`);
      }
      outputJsonOrTable(asJson, diff);
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === "snapshot") {
    validateFlags("snapshot", flags, new Set(["scenario", "bot", "tick", "out", "scripted-baseline", "json", "help"]));
    const target = strFlag(flags, "scenario") ?? "defense-matrix";
    const tick = numFlag(flags, "tick") ?? 80;
    const outDir = resolve(strFlag(flags, "out") ?? "sim/snapshots");
    const scenarios = await loadScenariosFromTarget(target, {
      botPath: strFlag(flags, "bot"),
      useScriptedBaseline: !strFlag(flags, "bot") || Boolean(flags["scripted-baseline"]),
      maxTicks: tick,
      limit: 1,
    });
    const res = await runMatch(scenarios[0], { snapshotEvery: tick, snapshotsDir: outDir });
    outputJsonOrTable(asJson, {
      scenario: res.scenarioName,
      ticksRun: res.ticksRun,
      snapshots: res.snapshots,
      diagnosis: res.failureDiagnosis,
    });
    return;
  }

  if (cmd === "snapshot-base") {
    validateFlags("snapshot-base", flags, new Set(["bot", "ticks", "room", "seed", "out", "json", "help"]));
    const botPath = strFlag(flags, "bot");
    if (!botPath) throw new Error("snapshot-base requires --bot <path to dist/main.js>");
    const ticks = numFlag(flags, "ticks") ?? 1000;
    const roomName = strFlag(flags, "room") ?? "W1N1";
    const seed = numFlag(flags, "seed") ?? 42;
    const outPath = resolve(strFlag(flags, "out") ?? `sim/maps/${roomName}_base.json`);

    const world = createWorldState(seed, { enableInvaders: false });
    world.factions["blue"] = createFactionState("blue", "Bot");
    loadRoomBlueprint(world, generateStandardRoom(roomName, seed, "blue", 1));
    const driver = new FastRealmDriver({ factionId: "blue", botPath, world, quiet: true });
    try {
      for (let t = 0; t < ticks; t++) {
        driver.runTick(world);
        resolveTick(world);
      }
    } finally {
      driver.dispose?.();
    }
    const bp = exportRoomBlueprint(world, roomName);
    const dir = dirname(outPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(outPath, JSON.stringify(bp, null, 2), "utf8");
    const ctrl = bp.structures.find((s) => s.structureType === "controller");
    outputJsonOrTable(asJson, { outPath, roomName, ticks, rcl: ctrl?.level ?? 0, structures: bp.structures.length });
    return;
  }

  if (cmd === "import-room") {
    if (flags.token !== undefined) {
      throw new Error("Do not pass API tokens on the command line; set the SCREEPS_TOKEN environment variable instead.");
    }
    validateFlags(
      "import-room",
      flags,
      new Set([
        "shard", "server", "neutral-id", "out-dir", "out-base", "out-ramparts",
        "out-terrain", "out-memory", "split-ramparts", "overlay-name",
        "with-creeps", "with-memory", "offline", "json", "help",
      ]),
    );
    const roomName = positional[1];
    if (!roomName) {
      throw new Error(
        "Usage: npm run sim -- import-room <roomName> [--shard shard3] [--neutral-id ID] [--out-dir DIR] [--out-base FILE] [--out-ramparts FILE] [--out-terrain FILE] [--out-memory FILE] [--split-ramparts] [--overlay-name NAME] [--with-creeps] [--with-memory] [--offline] [--json]",
      );
    }
    const outBasePath = strFlag(flags, "out-base");
    const outRampartsPath = strFlag(flags, "out-ramparts");
    const outTerrainPath = strFlag(flags, "out-terrain");
    const outMemoryPath = strFlag(flags, "out-memory");
    const outDirFlag = strFlag(flags, "out-dir");
    const outDir = outDirFlag ?? (!outBasePath && !outRampartsPath && !outTerrainPath && !outMemoryPath ? resolve(".sim-cache/imported") : undefined);
    const res = await importRoomFromScreeps({
      roomName,
      shard: strFlag(flags, "shard"),
      serverUrl: strFlag(flags, "server"),
      neutralId: strFlag(flags, "neutral-id"),
      splitRamparts: Boolean(flags["split-ramparts"]),
      overlayName: strFlag(flags, "overlay-name"),
      outDir,
      outBasePath,
      outRampartsPath,
      outTerrainPath,
      outMemoryPath,
      withCreeps: Boolean(flags["with-creeps"]),
      withMemory: Boolean(flags["with-memory"]),
      offline: Boolean(flags.offline),
    });
    outputJsonOrTable(asJson, {
      roomName: res.blueprint.roomName,
      mapId: res.baseStamp.room,
      roomType: res.blueprint.roomType,
      rcl: res.baseStamp.rcl,
      safeModes: res.baseStamp.safeModes ?? null,
      sources: res.blueprint.sources.length,
      minerals: res.blueprint.minerals.length,
      structures: res.blueprint.structures.length,
      baseStructures: res.baseStamp.structures.length,
      baseCreeps: res.baseStamp.creeps?.length ?? 0,
      hasMemory: Boolean(res.memory),
      overlayStructures: res.rampartOverlay?.structures.length ?? 0,
      stockSummary: res.stockSummary,
      outBasePath: res.outBasePath ?? null,
      outTerrainPath: res.outTerrainPath ?? null,
      outRampartsPath: res.outRampartsPath ?? null,
      outMemoryPath: res.outMemoryPath ?? null,
      cachePath: res.cachePath,
      fromCache: res.fromCache,
    });
    return;
  }

  if (cmd === "import-map") {
    if (flags.token !== undefined) {
      throw new Error("Do not pass API tokens on the command line; set the SCREEPS_TOKEN environment variable instead.");
    }
    validateFlags(
      "import-map",
      flags,
      new Set([
        "size", "shard", "server", "neutral-id", "out-dir", "api-cache-dir", "terrain-cache-dir",
        "objects-for", "dry-run", "rate-ms", "split-ramparts", "with-foreign", "with-creeps", "with-memory",
        "memory-mode", "memory-keys", "refresh", "offline", "json", "help",
      ]),
    );
    const center = positional[1];
    if (!center) {
      throw new Error(
        "Usage: npm run sim -- import-map <CENTER> [--size 1|3|5|7|9] [--shard shard3] [--neutral-id ID] [--out-dir DIR] [--api-cache-dir DIR] [--terrain-cache-dir DIR] [--objects-for owned|all|none] [--dry-run] [--rate-ms N] [--split-ramparts] [--with-foreign] [--with-creeps] [--with-memory] [--memory-mode strip|keys] [--memory-keys a,b,c] [--refresh] [--offline] [--json]",
      );
    }
    const rawObjectsFor = strFlag(flags, "objects-for");
    if (rawObjectsFor !== undefined && rawObjectsFor !== "owned" && rawObjectsFor !== "all" && rawObjectsFor !== "none") {
      throw new Error(`Invalid --objects-for '${rawObjectsFor}': expected 'owned', 'all', or 'none'`);
    }
    const rawMemMode = strFlag(flags, "memory-mode");
    if (rawMemMode !== undefined && rawMemMode !== "strip" && rawMemMode !== "keys") {
      throw new Error(`Invalid --memory-mode '${rawMemMode}': expected 'strip' or 'keys'`);
    }
    const memoryKeys = (multiFlags["memory-keys"] ?? [])
      .flatMap((v) => v.split(","))
      .map((s) => s.trim())
      .filter(Boolean);
    const dryRun = Boolean(flags["dry-run"]);
    const res = await importMapFromScreeps({
      center,
      size: numFlag(flags, "size"),
      shard: strFlag(flags, "shard"),
      serverUrl: strFlag(flags, "server"),
      neutralId: strFlag(flags, "neutral-id"),
      outDir: strFlag(flags, "out-dir"),
      apiCacheDir: strFlag(flags, "api-cache-dir"),
      terrainCacheDir: strFlag(flags, "terrain-cache-dir"),
      ...(rawObjectsFor ? { objectsFor: rawObjectsFor as ObjectsForMode } : {}),
      dryRun,
      onPlan: !asJson && !dryRun ? (p) => process.stdout.write(`${formatImportCallPlan(p)}\n`) : undefined,
      rateMs: numFlag(flags, "rate-ms"),
      splitRamparts: flags["split-ramparts"] === false ? false : true,
      withForeign: Boolean(flags["with-foreign"]),
      withCreeps: Boolean(flags["with-creeps"]),
      withMemory: Boolean(flags["with-memory"]),
      ...(rawMemMode ? { memoryMode: rawMemMode } : {}),
      ...(memoryKeys.length > 0 ? { memoryKeys } : {}),
      refresh: Boolean(flags.refresh),
      offline: Boolean(flags.offline),
    });
    if (res.dryRun) {
      outputJsonOrTable(
        asJson,
        {
          dryRun: true,
          mapId: res.manifest.mapId,
          shard: res.manifest.shard,
          center: res.manifest.center,
          size: res.manifest.size,
          objectsFor: res.manifest.objectsFor ?? "all",
          plan: res.plan ?? null,
          outDir: res.outDir,
          manifestPath: res.manifestPath,
          apiCacheDir: res.apiCacheDir,
          apiCalls: 0,
          roomsImported: 0,
          terrainCached: res.terrainCached ?? 0,
          terrainReusedFromShared: res.terrainReusedFromShared ?? 0,
          objectsSkipped: 0,
        },
        res.plan ? `${formatImportCallPlan(res.plan)}\n(dry-run: 0 API calls made, nothing written)` : "Dry run complete (0 API calls made, nothing written)",
      );
      return;
    }
    const idCheck = res.memoryIdCheck;
    const droppedText = idCheck?.outsideIdsDropped ? `, ${idCheck.outsideIdsDropped} outside-id entries dropped` : "";
    const idCheckText = idCheck
      ? ` | memoryIds=${idCheck.foundInWorld}/${idCheck.totalInMemory} (${idCheck.missingFromWorld} missing${droppedText})`
      : "";
    const missingPathsText =
      idCheck && idCheck.missingPaths && idCheck.missingPaths.length > 0
        ? `\nMissing memory IDs (up to 10): ${idCheck.missingPaths.map((m) => `${m.path} (${m.id})`).join(", ")}`
        : "";
    const warnText =
      res.warnings && res.warnings.length > 0
        ? `\n${res.warnings.map((w) => `WARNING: ${w}`).join("\n")}`
        : "";
    const cacheText = ` | terrainCached=${res.terrainCached ?? 0} (shared=${res.terrainReusedFromShared ?? 0}) | objectsSkipped=${res.objectsSkipped ?? 0}`;
    outputJsonOrTable(
      asJson,
      {
        mapId: res.manifest.mapId,
        shard: res.manifest.shard,
        center: res.manifest.center,
        size: res.manifest.size,
        objectsFor: res.manifest.objectsFor ?? "all",
        gameTime: res.manifest.gameTime ?? null,
        roomsImported: res.roomsImported,
        selfRooms: res.manifest.selfRooms,
        foreignOwners: res.manifest.foreignOwners,
        withForeign: res.manifest.withForeign,
        withCreeps: Boolean(flags["with-creeps"]),
        memoryMode: res.manifest.memoryMode ?? null,
        memoryKeys: res.manifest.memoryKeys ?? null,
        memoryPath: res.memoryPath ?? null,
        memoryIdCheck: idCheck ?? null,
        warnings: res.warnings ?? [],
        outDir: res.outDir,
        manifestPath: res.manifestPath,
        apiCacheDir: res.apiCacheDir,
        apiCalls: res.apiCalls,
        plan: res.plan ?? null,
        terrainCached: res.terrainCached ?? 0,
        terrainReusedFromShared: res.terrainReusedFromShared ?? 0,
        objectsSkipped: res.objectsSkipped ?? 0,
      },
      `Imported map '${res.manifest.mapId}' (${res.manifest.size}x${res.manifest.size}, ${res.roomsImported} rooms, center=${res.manifest.center}, objectsFor=${res.manifest.objectsFor ?? "all"}${res.manifest.gameTime !== undefined ? `, gameTime=${res.manifest.gameTime}` : ""}) -> ${res.manifestPath} | apiCalls=${res.apiCalls}${cacheText}${idCheckText}${missingPathsText}${warnText}`,
    );
    return;
  }

  if (cmd === "replay") {
    const sub = positional[1];
    const file = positional[2];
    if (sub === "trace") {
      validateFlags("replay trace", flags, new Set(["owner", "name-match", "room", "from", "to", "every", "json", "help"]));
      const owner = strFlag(flags, "owner");
      if (!file || !owner) {
        throw new Error(
          "Usage: npm run sim -- replay trace <FILE> --owner <SEAT> [--name-match TEXT] [--room R] [--from N] [--to M] [--every K] [--json]",
        );
      }
      const fromTick = numFlag(flags, "from");
      const toTick = numFlag(flags, "to");
      const every = numFlag(flags, "every");
      if (every !== undefined && (!Number.isInteger(every) || every < 1)) {
        throw new Error(`Invalid --every '${String(flags.every)}': expected integer >= 1`);
      }
      if (flags.from !== undefined && fromTick === undefined) {
        throw new Error(`Invalid --from '${String(flags.from)}': expected finite integer`);
      }
      if (flags.to !== undefined && toTick === undefined) {
        throw new Error(`Invalid --to '${String(flags.to)}': expected finite integer`);
      }
      const replay = loadReplayFile(file);
      const res = exportReplayTrace(replay, {
        owner,
        nameMatch: strFlag(flags, "name-match"),
        room: strFlag(flags, "room"),
        fromTick,
        toTick,
        every,
      });
      outputJsonOrTable(asJson, res, formatReplayTrace(res));
      return;
    }
    if (sub === "structure") {
      validateFlags("replay structure", flags, new Set(["room", "x", "y", "from", "to", "json", "help"]));
      const room = strFlag(flags, "room");
      const x = numFlag(flags, "x");
      const y = numFlag(flags, "y");
      if (
        !file ||
        !room ||
        x === undefined ||
        y === undefined ||
        !Number.isInteger(x) ||
        !Number.isInteger(y) ||
        x < 0 ||
        x > 49 ||
        y < 0 ||
        y > 49
      ) {
        throw new Error(
          "Usage: npm run sim -- replay structure <FILE> --room <R> --x <0..49> --y <0..49> [--from N] [--to M] [--json]",
        );
      }
      const fromTick = numFlag(flags, "from");
      const toTick = numFlag(flags, "to");
      if (flags.from !== undefined && fromTick === undefined) {
        throw new Error(`Invalid --from '${String(flags.from)}': expected finite integer`);
      }
      if (flags.to !== undefined && toTick === undefined) {
        throw new Error(`Invalid --to '${String(flags.to)}': expected finite integer`);
      }
      const replay = loadReplayFile(file);
      const res = exportReplayStructure(replay, { room, x, y, fromTick, toTick });
      outputJsonOrTable(asJson, res, formatReplayStructure(res));
      return;
    }
    if (sub === "export") {
      validateFlags("replay export", flags, new Set(["out", "title", "json", "help"]));
      const outFlag = strFlag(flags, "out");
      if (!file || !outFlag) {
        throw new Error(
          "Usage: npm run sim -- replay export <FILE> --out <DIR|FILE.html> [--title TEXT] [--json]\n(Warning: recordings, exported HTML replays, saved states, and .sim-cache hold real terrain and must stay out of the repository.)",
        );
      }
      const res = exportReplayHtml(file, {
        outDir: outFlag,
        title: strFlag(flags, "title"),
      });
      outputJsonOrTable(
        asJson,
        res,
        `Exported self-contained replay (${res.ticksRecorded} ticks, ${res.rooms.length} room(s), ${(res.bytesWritten / 1024).toFixed(1)} KB) -> ${res.outPath}`,
      );
      return;
    }
    throw new Error(`Unknown replay subcommand '${String(sub ?? "")}'. Expected 'trace', 'structure', or 'export'.`);
  }

  if (cmd === "rules") {
    validateFlags("rules", flags, new Set(["state", "json", "help"]));
    const rawState = strFlag(flags, "state");
    const validStates = new Set<RuleState>(["done", "partial", "excluded", "missing"]);
    if (rawState !== undefined && !validStates.has(rawState as RuleState)) {
      const nearest = findNearestName(rawState, validStates);
      throw new Error(
        `Invalid --state '${rawState}'.${nearest ? ` Did you mean '${nearest}'?` : " Expected 'done', 'partial', 'excluded', or 'missing'."}`,
      );
    }
    const stateFilter = rawState as RuleState | undefined;
    outputJsonOrTable(asJson, getRulesSummary(stateFilter), formatRulesTable(stateFilter));
    return;
  }

  throw new Error(`Unknown subcommand '${cmd}'. Run 'npm run sim -- --help' for usage.`);
}

main().catch((err) => {
  process.stderr.write(`Error: ${err?.message ?? err}\n`);
  process.exit(1);
});
