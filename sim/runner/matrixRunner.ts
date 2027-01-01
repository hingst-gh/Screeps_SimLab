// sim/runner/matrixRunner.ts — Generic cross-product scenario matrix runner.
// Expands any ScenarioSpec across arbitrary axes (bots, maps, levels, overlays, stock, seeds, etc.),
// executes matches in parallel via runBatchWithPool, persists to SQLite with --resume support,
// and summarizes chosen measures per cell.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { SimDatabase, mergeMultipleDatabases } from "../db/database.ts";
import { extractMeasures, resolveScenarioSpec, validateMeasureNames, type ResolveScenarioOptions } from "../scenarios/loader.ts";
import { validateMatrixConfig, validateScenarioSpecInput } from "../scenarios/validation.ts";
import type { ScenarioSpec, ScenarioSpecInput } from "../scenarios/types.ts";
import type { ExecutionMode } from "../runtime/botDrivers.ts";
import type { EngineMode } from "../scenarios/types.ts";
import { defaultWorkerCount, runBatchWithPool } from "./pool.ts";

export type MatrixAxisKind = "base" | "overlay" | "ramparts" | "state" | "fromState" | "bot" | "scenario";

export interface MatrixAxisValue {
  label: string;
  value?: any;
  patch?: Record<string, any>;
  file?: string | string[] | null;
}

export interface MatrixAxis {
  name: string;
  path?: string;
  kind?: MatrixAxisKind;
  seat?: string;
  roomName?: string;
  values: Array<MatrixAxisValue | string | number | boolean | null>;
}

export interface MatrixConfig {
  name: string;
  suite?: string;
  baseScenario: string | ScenarioSpecInput;
  axes?: MatrixAxis[];
  seeds?: number[];
  measures?: string[];
  groupBy?: string[];
  maxTicks?: number;
  executionMode?: ExecutionMode;
  engineMode?: EngineMode;
  shadowEvery?: number;
}

export interface MatrixRunOptions {
  workers?: number;
  maxTicks?: number;
  outDir?: string;
  dbPath?: string;
  resume?: boolean;
  resumeDb?: string;
  measures?: string[];
  groupBy?: string[];
  emitScenariosDir?: string;
  executionMode?: ExecutionMode;
  engineMode?: EngineMode;
  shadowEvery?: number;
  offline?: boolean;
  unsafeOpponents?: boolean;
  opponentManifestPath?: string;
  opponentCacheDir?: string;
  quiet?: boolean;
}

export interface MatrixRowRecord {
  matchKey: string;
  axisValues: Record<string, string>;
  measures: Record<string, any>;
  botErrorsCount: number;
  ruleDiffsCount: number;
}

export interface MatrixCellSummary {
  groupKey: string;
  groupValues: Record<string, string>;
  runs: number;
  measures: Record<string, number | string | null>;
}

export interface MatrixMeasureRow {
  groupKey: string;
  groupValues: Record<string, string>;
  runs: number;
  count: number;
  numeric: boolean;
  mean: number | null;
  min: number | null;
  max: number | null;
  valuesSummary: string | null;
}

export interface MatrixMeasureTable {
  measure: string;
  numeric: boolean;
  rows: MatrixMeasureRow[];
  text: string;
  csv: string;
}

export interface MatrixSummary {
  name: string;
  totalPlanned: number;
  skippedResumed: number;
  executed: number;
  dbPath: string;
  measures: string[];
  groupBy: string[];
  cells: MatrixCellSummary[];
  measureTables: MatrixMeasureTable[];
  summaryCsv: string;
  summaryTextPath: string;
  summaryCsvPath: string;
  measureCsvPaths: Record<string, string>;
  rows: MatrixRowRecord[];
  emittedScenarios: string[];
  tableText: string;
  totalBotErrors: number;
  totalRuleDiffs: number;
}

export interface MatrixMergeSummary {
  name: string;
  dbPath: string;
  inputDbs: string[];
  experimentsCopied: number;
  runsCopied: number;
  duplicatesSkipped: number;
  measures: string[];
  groupBy: string[];
  cells: MatrixCellSummary[];
  measureTables: MatrixMeasureTable[];
  summaryCsv: string;
  summaryTextPath: string;
  summaryCsvPath: string;
  measureCsvPaths: Record<string, string>;
  rows: MatrixRowRecord[];
  tableText: string;
}

function deepClone<T>(val: T): T {
  return JSON.parse(JSON.stringify(val));
}

function isPlainObject(v: unknown): v is Record<string, any> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function deepMerge(target: Record<string, any>, patch: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...target };
  for (const [k, v] of Object.entries(patch)) {
    if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = deepClone(v);
    }
  }
  return out;
}

function resolveAxisFilePath(p: string, baseDir?: string): string {
  if (p.startsWith("opponent:")) return p;
  if (baseDir && existsSync(resolve(baseDir, p))) return resolve(baseDir, p);
  return resolve(p);
}

function ensureSeatEntry(specInput: Record<string, any>, seatId?: string): Record<string, any> {
  const key = Array.isArray(specInput.factions) ? "factions" : Array.isArray(specInput.seats) ? "seats" : "factions";
  if (!Array.isArray(specInput[key])) specInput[key] = [];
  const list = specInput[key] as Array<Record<string, any>>;
  if (!seatId) {
    if (list.length === 0) {
      const created = { id: "blue", username: "Blue", kind: "cjs" };
      list.push(created);
      return created;
    }
    return list[0];
  }
  const existing = list.find((s) => s && s.id === seatId);
  if (existing) return existing;
  const created = { id: seatId, username: seatId, kind: "cjs" };
  list.push(created);
  return created;
}

function applyFileAxis(
  specInput: Record<string, any>,
  axis: MatrixAxis,
  val: MatrixAxisValue,
  baseDir?: string,
): Record<string, any> {
  const kind = axis.kind!;
  const rawFile = val.file !== undefined ? val.file : val.value;
  if (kind === "scenario") {
    if (typeof rawFile !== "string" || !rawFile.trim()) {
      throw new Error(`Matrix axis '${axis.name}' (kind='scenario') value '${val.label}' requires a scenario file path`);
    }
    const filePath = resolveAxisFilePath(rawFile, baseDir);
    if (!existsSync(filePath)) throw new Error(`Matrix scenario axis file not found: ${filePath}`);
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    const patch = Array.isArray(parsed) ? parsed[0] : parsed;
    return deepMerge(specInput, patch);
  }
  if (kind === "state" || kind === "fromState") {
    if (rawFile === null || rawFile === undefined || rawFile === "") {
      delete specInput.fromState;
    } else if (typeof rawFile === "string") {
      specInput.fromState = resolveAxisFilePath(rawFile, baseDir);
    } else {
      throw new Error(`Matrix axis '${axis.name}' (kind='${kind}') value '${val.label}' expects a file path string or null`);
    }
    return specInput;
  }
  if (kind === "bot") {
    if (typeof rawFile !== "string" || !rawFile.trim()) {
      throw new Error(`Matrix axis '${axis.name}' (kind='bot') value '${val.label}' requires a bot bundle path`);
    }
    const seat = ensureSeatEntry(specInput, axis.seat);
    seat.kind = "cjs";
    seat.botPath = resolveAxisFilePath(rawFile, baseDir);
    return specInput;
  }
  if (kind === "base") {
    const resolvedPath =
      rawFile === null || rawFile === undefined || rawFile === ""
        ? null
        : typeof rawFile === "string"
          ? resolveAxisFilePath(rawFile, baseDir)
          : (() => {
              throw new Error(`Matrix axis '${axis.name}' (kind='base') value '${val.label}' expects a file path string or null`);
            })();
    if (axis.seat) {
      const seat = ensureSeatEntry(specInput, axis.seat);
      if (axis.roomName && Array.isArray(seat.rooms)) {
        const rm = seat.rooms.find((r: any) => r && r.roomName === axis.roomName);
        if (!rm) throw new Error(`Matrix axis '${axis.name}': seat '${axis.seat}' has no room '${axis.roomName}'`);
        if (resolvedPath === null) delete rm.basePath;
        else rm.basePath = resolvedPath;
      } else {
        if (resolvedPath === null) delete seat.basePath;
        else seat.basePath = resolvedPath;
      }
    } else {
      if (resolvedPath === null) delete specInput.base;
      else specInput.base = resolvedPath;
    }
    return specInput;
  }
  if (kind === "overlay" || kind === "ramparts") {
    const resolvedOverlay =
      rawFile === null || rawFile === undefined || rawFile === ""
        ? null
        : Array.isArray(rawFile)
          ? rawFile.map((p) => resolveAxisFilePath(String(p), baseDir))
          : typeof rawFile === "string"
            ? resolveAxisFilePath(rawFile, baseDir)
            : (() => {
                throw new Error(`Matrix axis '${axis.name}' (kind='${kind}') value '${val.label}' expects a path string, array of strings, or null`);
              })();
    if (axis.seat) {
      const seat = ensureSeatEntry(specInput, axis.seat);
      if (axis.roomName && Array.isArray(seat.rooms)) {
        const rm = seat.rooms.find((r: any) => r && r.roomName === axis.roomName);
        if (!rm) throw new Error(`Matrix axis '${axis.name}': seat '${axis.seat}' has no room '${axis.roomName}'`);
        if (resolvedOverlay === null) delete rm.rampartsPath;
        else rm.rampartsPath = resolvedOverlay;
      } else {
        if (resolvedOverlay === null) delete seat.rampartsPath;
        else seat.rampartsPath = resolvedOverlay;
      }
    } else {
      if (resolvedOverlay === null) delete specInput.ramparts;
      else specInput.ramparts = resolvedOverlay;
    }
    return specInput;
  }
  return specInput;
}

/**
 * Sets a dotted field path on a ScenarioSpec object.
 * Supports numeric array indices (e.g. "factions.0.botPath") AND seat-id lookup
 * on "factions" / "seats" arrays (e.g. "factions.blue.botPath").
 */
export function setScenarioPath(root: Record<string, any>, path: string, value: any): void {
  const parts = path.split(".").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) throw new Error(`Invalid empty axis path '${path}'`);
  let cur: any = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    const nextSeg = parts[i + 1];
    if (Array.isArray(cur)) {
      if (/^\d+$/.test(seg)) {
        const idx = Number(seg);
        if (cur[idx] === undefined || cur[idx] === null) {
          cur[idx] = /^\d+$/.test(nextSeg) ? [] : {};
        }
        cur = cur[idx];
      } else {
        const byId = cur.findIndex((item) => item && typeof item === "object" && item.id === seg);
        if (byId >= 0) {
          cur = cur[byId];
        } else {
          const created: Record<string, any> = { id: seg, username: seg, kind: "cjs" };
          cur.push(created);
          cur = created;
        }
      }
    } else {
      if (cur[seg] === undefined || cur[seg] === null || typeof cur[seg] !== "object") {
        cur[seg] = /^\d+$/.test(nextSeg) ? [] : {};
      }
      cur = cur[seg];
    }
  }
  const leaf = parts[parts.length - 1];
  if (Array.isArray(cur) && /^\d+$/.test(leaf)) {
    cur[Number(leaf)] = deepClone(value);
  } else {
    cur[leaf] = deepClone(value);
  }
}

function normalizeAxisValue(entry: MatrixAxisValue | string | number | boolean | null): MatrixAxisValue {
  if (entry !== null && typeof entry === "object" && !Array.isArray(entry) && "label" in entry) {
    return entry;
  }
  return {
    label: entry === null ? "null" : String(entry),
    value: entry,
  };
}

function median(vals: number[]): number {
  const s = vals.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : Number(((s[mid - 1] + s[mid]) / 2).toFixed(2));
}

function formatMeasureScalar(v: any): string {
  if (Array.isArray(v)) {
    if (v.length === 0) return "[]";
    if (v.every((x) => x === null || typeof x === "string" || typeof x === "number" || typeof x === "boolean")) {
      return v.join(",");
    }
    return `[${v.length} pts]`;
  }
  if (v && typeof v === "object") {
    const s = JSON.stringify(v);
    return s.length > 60 ? `${s.slice(0, 57)}...` : s;
  }
  return String(v);
}

function aggregateMeasure(vals: any[]): number | string | null {
  const present = vals.filter((v) => v !== undefined && v !== null);
  if (present.length === 0) return null;
  if (present.every((v) => typeof v === "number" && Number.isFinite(v))) {
    return median(present as number[]);
  }
  const counts = new Map<string, number>();
  for (const v of present) {
    const k = formatMeasureScalar(v);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const sorted = Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (sorted.length === 1) {
    return sorted[0][1] === vals.length ? sorted[0][0] : `${sorted[0][0]}(${sorted[0][1]}/${vals.length})`;
  }
  return sorted.slice(0, 2).map(([k, cnt]) => `${k}:${cnt}`).join(",");
}

function sanitizeSeg(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function parseMatchKeyAxes(matchKey: string): Record<string, string> {
  const out: Record<string, string> = {};
  const parts = matchKey.split("|");
  for (let i = 2; i < parts.length; i++) {
    const eq = parts[i].indexOf("=");
    if (eq > 0) {
      out[parts[i].slice(0, eq)] = parts[i].slice(eq + 1);
    }
  }
  return out;
}

function readMeasuresFromDbRow(row: any, measures: string[]): Record<string, any> {
  let stats: any = {};
  try { stats = JSON.parse(row.final_stats_json || "{}"); } catch { stats = {}; }
  if (stats.measuredValues && typeof stats.measuredValues === "object") {
    const out: Record<string, any> = {};
    for (const m of measures) {
      if (m in stats.measuredValues) out[m] = stats.measuredValues[m];
      else out[m] = row[m] ?? null;
    }
    return out;
  }
  const mapped: Record<string, any> = {
    winner: row.winner,
    outcome: row.outcome,
    terminationReason: row.termination_reason,
    ticksRun: row.ticks_run,
    stateHash: stats.stateHash ?? null,
    roomsLoaded: stats.roomsLoaded ?? 0,
    roomsLoadedNames: stats.roomsLoadedNames ?? [],
    rclReached: row.rcl_reached,
    rclProgress: row.rcl_progress,
    blueEnergyHarvested: row.blue_energy_harvested,
    ownEnergyHarvested: row.own_energy_harvested,
    remoteEnergyHarvested: row.remote_energy_harvested,
    blueMineralsHarvested: row.blue_minerals_harvested,
    blueBodyCost: row.blue_body_cost,
    blueBoostCost: row.blue_boost_cost,
    blueTowerEnergy: row.blue_tower_energy,
    blueTowerAttackEnergy: stats.blueTowerAttackEnergy ?? 0,
    blueTowerHealEnergy: stats.blueTowerHealEnergy ?? 0,
    blueTowerRepairEnergy: stats.blueTowerRepairEnergy ?? 0,
    blueRepairEnergy: row.blue_repair_energy,
    blueDamageDealt: row.blue_damage_dealt,
    blueDamageTaken: row.damage_taken,
    blueHealingDone: row.healing_done,
    blueStructuresLost: row.blue_structures_lost,
    redBodyCost: row.red_body_cost,
    redDamageDealt: row.red_damage_dealt,
    borderBounces: row.border_bounces,
    spawnBusyTicks: row.spawn_busy_ticks,
    ordersCount: row.orders_count,
    memoryBytesLast: row.memory_bytes_last,
    netEfficiencyScore: row.net_efficiency_score,
    avgModelCpu: row.avg_model_cpu,
    avgWallMs: row.avg_wall_ms,
    avgCpuMs: row.avg_cpu_ms,
    p95CpuMs: row.p95_cpu_ms,
    worstCpuMs: stats.worstCpuMs ?? 0,
    cpuBySeat: stats.cpuBySeat ?? {},
    opponents: stats.opponents ?? null,
    containmentLevel:
      typeof stats.containmentLevel === "string" && stats.containmentLevel
        ? stats.containmentLevel
        : (row.execution_mode === "vm" ? "vm context only" : "fast, shared context"),
    startTick: stats.startTick ?? 1,
    ticksPerSec: row.ticks_per_sec,
    ruleDiffsCount: row.rule_diffs_count,
    breachTick: stats.breachTick ?? row.breach_tick ?? null,
    firstLineRampartLostTick: stats.firstLineRampartLostTick ?? row.first_line_rampart_lost_tick ?? null,
    firstRampartLostTick: stats.firstRampartLostTick ?? row.first_rampart_lost_tick ?? null,
    coreLostTick: stats.coreLostTick ?? row.core_lost_tick ?? null,
    firstCoreLostType: stats.firstCoreLostType ?? row.first_core_lost_type ?? null,
    spawnLostTick: stats.spawnLostTick ?? row.spawn_lost_tick ?? null,
    allSpawnsLostTick: stats.allSpawnsLostTick ?? row.all_spawns_lost_tick ?? null,
    storageLostTick: stats.storageLostTick ?? row.storage_lost_tick ?? null,
    terminalLostTick: stats.terminalLostTick ?? row.terminal_lost_tick ?? null,
    lastTowerLostTick: stats.lastTowerLostTick ?? row.last_tower_lost_tick ?? null,
    lowestRampartHits: stats.lowestRampartHits ?? row.lowest_rampart_hits ?? null,
    lowestLineRampartHits: stats.lowestLineRampartHits ?? row.lowest_line_rampart_hits ?? null,
    lowestBuiltRampartHits: stats.lowestBuiltRampartHits ?? row.lowest_built_rampart_hits ?? null,
    spawnEnergySpent: stats.spawnEnergySpent ?? row.spawn_energy_spent ?? 0,
    safeModesUsed: stats.safeModesUsed ?? row.safe_modes_used ?? 0,
    safeModeTicks: stats.safeModeTicks ?? row.safe_mode_ticks ?? 0,
    attackerLosses: stats.attackerLosses ?? row.attacker_losses ?? 0,
    entryRank: stats.entryRank ?? row.entry_rank ?? null,
    entryX: stats.entryX ?? row.entry_x ?? null,
    entryY: stats.entryY ?? row.entry_y ?? null,
    entryReason: stats.entryReason ?? row.entry_reason ?? null,
    secondaryEntryRank: stats.secondaryEntryRank ?? row.secondary_entry_rank ?? null,
    secondaryEntryX: stats.secondaryEntryX ?? row.secondary_entry_x ?? null,
    secondaryEntryY: stats.secondaryEntryY ?? row.secondary_entry_y ?? null,
    secondaryEntryReason: stats.secondaryEntryReason ?? row.secondary_entry_reason ?? null,
    controllerDowngradeDelta: stats.controllerDowngradeDelta ?? 0,
    controllerUpgradeBlocked: stats.controllerUpgradeBlocked ?? 0,
    firstLostTickByType: stats.firstLostTickByType ?? {},
    finalStorageEnergy: stats.finalStorageEnergy ?? 0,
    finalSpawnEnergy: stats.finalSpawnEnergy ?? 0,
    finalTowerEnergy: stats.finalTowerEnergy ?? 0,
    minStorageEnergy: stats.minStorageEnergy ?? null,
    minSpawnEnergy: stats.minSpawnEnergy ?? null,
    minTowerEnergy: stats.minTowerEnergy ?? null,
    samples: stats.samples ?? null,
    roomEconomy: stats.roomEconomy ?? null,
    cpuPeriods: stats.cpuPeriods ?? null,
  };
  let botErrs: any[] = [];
  try { botErrs = JSON.parse(row.bot_errors_json || "[]"); } catch { botErrs = []; }
  mapped.botErrors = botErrs;
  mapped.seatStats = stats.seatStats ?? {};
  mapped.attackerSupplyCost = stats.attackerSupplyCost ?? {};
  mapped.defenderCpu = stats.defenderCpu ?? {};
  return extractMeasures(mapped as any, measures);
}

function roundStat(n: number): number {
  return Number(n.toFixed(4));
}

function csvEscape(val: unknown): string {
  if (val === null || val === undefined) return "";
  const s = String(val);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function buildMatrixMeasureTables(
  rows: MatrixRowRecord[],
  groupBy: string[],
  measures: string[],
): MatrixMeasureTable[] {
  const groups = new Map<string, MatrixRowRecord[]>();
  for (const r of rows) {
    const gk = groupBy.map((g) => `${g}=${r.axisValues[g] ?? "-"}`).join("|");
    const list = groups.get(gk);
    if (list) list.push(r);
    else groups.set(gk, [r]);
  }
  const sortedKeys = Array.from(groups.keys()).sort();

  return measures.map((measure) => {
    const rowStats: MatrixMeasureRow[] = sortedKeys.map((gk) => {
      const grp = groups.get(gk)!;
      const groupValues: Record<string, string> = {};
      for (const g of groupBy) groupValues[g] = grp[0].axisValues[g] ?? "-";
      const vals = grp.map((r) => r.measures[measure]);
      const present = vals.filter((v) => v !== undefined && v !== null);
      const numeric = present.length > 0 && present.every((v) => typeof v === "number" && Number.isFinite(v));
      if (numeric) {
        const nums = present as number[];
        const sum = nums.reduce((a, b) => a + b, 0);
        return {
          groupKey: gk,
          groupValues,
          runs: grp.length,
          count: nums.length,
          numeric: true,
          mean: roundStat(sum / nums.length),
          min: roundStat(Math.min(...nums)),
          max: roundStat(Math.max(...nums)),
          valuesSummary: null,
        };
      }
      const agg = aggregateMeasure(vals);
      return {
        groupKey: gk,
        groupValues,
        runs: grp.length,
        count: present.length,
        numeric: false,
        mean: null,
        min: null,
        max: null,
        valuesSummary: agg === null ? null : String(agg),
      };
    });

    const tableNumeric = rowStats.some((r) => r.numeric) && rowStats.every((r) => r.numeric || r.count === 0);
    const cols = tableNumeric ? [...groupBy, "runs", "mean", "min", "max"] : [...groupBy, "runs", "values"];
    const textRows = rowStats.map((r) => {
      const out = groupBy.map((g) => String(r.groupValues[g] ?? "-"));
      out.push(String(r.runs));
      if (tableNumeric) {
        out.push(r.mean === null ? "-" : String(r.mean));
        out.push(r.min === null ? "-" : String(r.min));
        out.push(r.max === null ? "-" : String(r.max));
      } else {
        out.push(r.valuesSummary === null ? "-" : r.valuesSummary);
      }
      return out;
    });
    const widths = cols.map((col, idx) => Math.max(col.length, ...textRows.map((tr) => tr[idx].length), 4));
    const lines: string[] = [
      `Measure: ${measure}`,
      "  " + cols.map((c, i) => c.padEnd(widths[i])).join("  "),
      ...textRows.map((tr) => "  " + tr.map((v, i) => v.padEnd(widths[i])).join("  ")),
    ];

    const csvLines: string[] = [cols.map(csvEscape).join(",")];
    for (const r of rowStats) {
      const csvRow: unknown[] = groupBy.map((g) => r.groupValues[g] ?? "-");
      csvRow.push(r.runs);
      if (tableNumeric) {
        csvRow.push(r.mean, r.min, r.max);
      } else {
        csvRow.push(r.valuesSummary);
      }
      csvLines.push(csvRow.map(csvEscape).join(","));
    }

    return {
      measure,
      numeric: tableNumeric,
      rows: rowStats,
      text: lines.join("\n"),
      csv: csvLines.join("\n"),
    };
  });
}

export function buildCombinedMatrixCsv(measureTables: MatrixMeasureTable[], groupBy: string[]): string {
  const header = ["measure", ...groupBy, "runs", "count", "mean", "min", "max", "values"];
  const lines: string[] = [header.map(csvEscape).join(",")];
  for (const mt of measureTables) {
    for (const r of mt.rows) {
      const row: unknown[] = [
        mt.measure,
        ...groupBy.map((g) => r.groupValues[g] ?? "-"),
        r.runs,
        r.count,
        r.mean,
        r.min,
        r.max,
        r.valuesSummary,
      ];
      lines.push(row.map(csvEscape).join(","));
    }
  }
  return lines.join("\n");
}

function writeMatrixSummaryFiles(
  dbPath: string,
  tableText: string,
  summaryCsv: string,
  measureTables: MatrixMeasureTable[],
): { summaryTextPath: string; summaryCsvPath: string; measureCsvPaths: Record<string, string> } {
  const dir = dirname(dbPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const stem = dbPath.replace(/\.sqlite$/i, "");
  const summaryTextPath = `${stem}.summary.txt`;
  const summaryCsvPath = `${stem}.summary.csv`;
  const measureCsvPaths: Record<string, string> = {};
  writeFileSync(summaryTextPath, `${tableText}\n`, "utf8");
  writeFileSync(summaryCsvPath, `${summaryCsv}\n`, "utf8");
  for (const mt of measureTables) {
    const p = `${stem}.${sanitizeSeg(mt.measure)}.csv`;
    writeFileSync(p, `${mt.csv}\n`, "utf8");
    measureCsvPaths[mt.measure] = p;
  }
  return { summaryTextPath, summaryCsvPath, measureCsvPaths };
}

export function formatGenericMatrixTable(summary: {
  name: string;
  groupBy: string[];
  measures: string[];
  cells: MatrixCellSummary[];
  measureTables?: MatrixMeasureTable[];
}): string {
  if (summary.measureTables && summary.measureTables.length > 0) {
    const header = `Matrix: ${summary.name} (grouped by ${summary.groupBy.join(", ") || "all"})`;
    return [header, ...summary.measureTables.map((t) => t.text)].join("\n\n");
  }
  const cols = [...summary.groupBy, "runs", ...summary.measures];
  const rows = summary.cells.map((c) => {
    const out: string[] = [];
    for (const g of summary.groupBy) out.push(String(c.groupValues[g] ?? "-"));
    out.push(String(c.runs));
    for (const m of summary.measures) {
      const v = c.measures[m];
      out.push(v === null || v === undefined ? "-" : String(v));
    }
    return out;
  });
  const widths = cols.map((col, idx) =>
    Math.max(col.length, ...rows.map((r) => r[idx].length), 4),
  );
  const lines: string[] = [];
  lines.push(`Matrix: ${summary.name} (grouped by ${summary.groupBy.join(", ") || "all"})`);
  lines.push("  " + cols.map((c, i) => c.padEnd(widths[i])).join("  "));
  for (const r of rows) {
    lines.push("  " + r.map((v, i) => v.padEnd(widths[i])).join("  "));
  }
  return lines.join("\n");
}

function buildMatrixCells(rows: MatrixRowRecord[], groupBy: string[], measures: string[]): MatrixCellSummary[] {
  const groups = new Map<string, MatrixRowRecord[]>();
  for (const r of rows) {
    const gk = groupBy.map((g) => `${g}=${r.axisValues[g] ?? "-"}`).join("|");
    const list = groups.get(gk);
    if (list) list.push(r);
    else groups.set(gk, [r]);
  }
  return Array.from(groups.keys())
    .sort()
    .map((gk) => {
      const grp = groups.get(gk)!;
      const groupValues: Record<string, string> = {};
      for (const g of groupBy) groupValues[g] = grp[0].axisValues[g] ?? "-";
      const aggMeasures: Record<string, number | string | null> = {};
      for (const m of measures) {
        aggMeasures[m] = aggregateMeasure(grp.map((r) => r.measures[m]));
      }
      return { groupKey: gk, groupValues, runs: grp.length, measures: aggMeasures };
    });
}

export async function runMatrix(
  cfgOrPath: MatrixConfig | string,
  opts: MatrixRunOptions = {},
): Promise<MatrixSummary> {
  let cfg: MatrixConfig;
  let baseDir: string | undefined;
  if (typeof cfgOrPath === "string") {
    const abs = resolve(cfgOrPath);
    if (!existsSync(abs)) {
      throw new Error(`Matrix config file not found: ${abs}`);
    }
    cfg = JSON.parse(readFileSync(abs, "utf8")) as MatrixConfig;
    baseDir = dirname(abs);
  } else {
    cfg = cfgOrPath;
  }

  validateMatrixConfig(cfg);

  if (!cfg || typeof cfg.name !== "string" || !cfg.name.trim()) {
    throw new Error("Matrix config requires a non-empty 'name'");
  }
  if (cfg.axes !== undefined && !Array.isArray(cfg.axes)) {
    throw new Error("Matrix config 'axes' must be an array");
  }
  const baseAxes = Array.isArray(cfg.axes) ? cfg.axes : [];
  if (baseAxes.length === 0 && (!Array.isArray(cfg.seeds) || cfg.seeds.length === 0)) {
    throw new Error("Matrix config requires an 'axes' array or a non-empty 'seeds' array");
  }

  let baseScenario: ScenarioSpecInput;
  let scenarioBaseDir = baseDir;
  if (typeof cfg.baseScenario === "string") {
    const scPath = baseDir && existsSync(resolve(baseDir, cfg.baseScenario))
      ? resolve(baseDir, cfg.baseScenario)
      : resolve(cfg.baseScenario);
    if (!existsSync(scPath)) {
      throw new Error(`Matrix baseScenario file not found: ${scPath}`);
    }
    const parsed = JSON.parse(readFileSync(scPath, "utf8"));
    baseScenario = Array.isArray(parsed) ? parsed[0] : parsed;
    validateScenarioSpecInput(baseScenario, "baseScenario");
    scenarioBaseDir = dirname(scPath);
  } else {
    baseScenario = cfg.baseScenario;
  }

  const outDir = resolve(opts.outDir ?? "sim/data/matrix");
  mkdirSync(outDir, { recursive: true });
  const dbPath = resolve(opts.resumeDb ?? opts.dbPath ?? join(outDir, `${sanitizeSeg(cfg.name)}.sqlite`));
  const shouldResume = Boolean(opts.resume || opts.resumeDb);
  const workers = Math.max(1, opts.workers ?? defaultWorkerCount());
  const measures = (opts.measures && opts.measures.length > 0)
    ? opts.measures
    : (cfg.measures && cfg.measures.length > 0)
      ? cfg.measures
      : (baseScenario.measures && baseScenario.measures.length > 0)
        ? baseScenario.measures
        : ["outcome", "winner", "ticksRun", "rclReached", "blueEnergyHarvested", "netEfficiencyScore"];

  validateMeasureNames(measures);

  const effectiveAxes: MatrixAxis[] = [...baseAxes];
  if (Array.isArray(cfg.seeds) && cfg.seeds.length > 0) {
    effectiveAxes.push({ name: "seed", path: "seed", values: cfg.seeds });
  }
  const axisNames = effectiveAxes.map((a) => a.name);
  const groupBy = (opts.groupBy && opts.groupBy.length > 0)
    ? opts.groupBy
    : (cfg.groupBy && cfg.groupBy.length > 0)
      ? cfg.groupBy
      : axisNames.filter((n) => n !== "seed");

  // Compute Cartesian product across all axes.
  let combos: Array<Array<{ axis: MatrixAxis; val: MatrixAxisValue }>> = [[]];
  for (const axis of effectiveAxes) {
    if (!Array.isArray(axis.values) || axis.values.length === 0) {
      throw new Error(`Matrix axis '${axis.name}' must have at least one value`);
    }
    const next: Array<Array<{ axis: MatrixAxis; val: MatrixAxisValue }>> = [];
    for (const prefix of combos) {
      for (const rawVal of axis.values) {
        next.push([...prefix, { axis, val: normalizeAxisValue(rawVal) }]);
      }
    }
    combos = next;
  }

  const emitDir = opts.emitScenariosDir ? resolve(opts.emitScenariosDir) : undefined;
  if (emitDir) mkdirSync(emitDir, { recursive: true });
  const emittedScenarios: string[] = [];

  const planned: Array<{ matchKey: string; axisValues: Record<string, string>; input: ScenarioSpecInput }> = [];
  for (let i = 0; i < combos.length; i++) {
    const combo = combos[i];
    let specInput: Record<string, any> = deepClone(baseScenario);
    const axisValues: Record<string, string> = {};
    const keyParts: string[] = [];
    for (const { axis, val } of combo) {
      axisValues[axis.name] = val.label;
      keyParts.push(`${axis.name}=${val.label}`);
      if (axis.kind) {
        specInput = applyFileAxis(specInput, axis, val, baseDir);
      } else if (axis.path && val.value !== undefined) {
        setScenarioPath(specInput, axis.path, val.value);
      }
      if (val.patch) {
        specInput = deepMerge(specInput, val.patch);
      }
    }
    const resolvedSeed =
      typeof specInput.seed === "number" && Number.isFinite(specInput.seed)
        ? Math.floor(specInput.seed)
        : 100;
    if (!("seed" in axisValues)) {
      keyParts.push(`seed=${resolvedSeed}`);
    }
    const matchKey = `matrix|${cfg.name}|${keyParts.join("|")}`;
    specInput.name = `${cfg.name}_${i + 1}`;
    specInput.suite = cfg.suite ?? baseScenario.suite ?? "matrix";
    specInput.variantLabel = keyParts.join(", ") || cfg.name;
    specInput.subtitle = keyParts.join(" | ");
    specInput.matchKey = matchKey;
    specInput.measures = measures;
    if (opts.maxTicks !== undefined || cfg.maxTicks !== undefined) {
      specInput.maxTicks = opts.maxTicks ?? cfg.maxTicks;
    }
    if (opts.executionMode !== undefined || cfg.executionMode !== undefined) {
      specInput.executionMode = opts.executionMode ?? cfg.executionMode;
    }
    if (opts.engineMode !== undefined || cfg.engineMode !== undefined) {
      specInput.engineMode = opts.engineMode ?? cfg.engineMode;
    }
    if (opts.shadowEvery !== undefined || cfg.shadowEvery !== undefined) {
      specInput.shadowEvery = opts.shadowEvery ?? cfg.shadowEvery;
    }
    if (emitDir) {
      const file = join(emitDir, `${String(i + 1).padStart(3, "0")}_${sanitizeSeg(keyParts.join("__") || cfg.name)}.json`);
      writeFileSync(file, JSON.stringify(specInput, null, 2), "utf8");
      emittedScenarios.push(file);
    }
    planned.push({ matchKey, axisValues, input: specInput as ScenarioSpecInput });
  }

  const db = new SimDatabase(dbPath);
  try {
    const completedKeys = shouldResume ? db.getCompletedMatchKeys() : new Set<string>();
    const pendingItems = shouldResume
      ? planned.filter((p) => !completedKeys.has(p.matchKey))
      : planned;
    const skippedResumed = planned.length - pendingItems.length;

    const resolveOpts: ResolveScenarioOptions = {
      baseDir: scenarioBaseDir,
      offline: opts.offline,
      unsafeOpponents: opts.unsafeOpponents,
      opponentManifestPath: opts.opponentManifestPath,
      opponentCacheDir: opts.opponentCacheDir,
      onLog: opts.quiet ? () => {} : (m) => process.stdout.write(`${m}\n`),
    };
    const pendingScenarios: ScenarioSpec[] = [];
    for (let pi = 0; pi < pendingItems.length; pi++) {
      const item = pendingItems[pi];
      validateScenarioSpecInput(item.input, `matrix.cell[${pi}]`);
      pendingScenarios.push(await resolveScenarioSpec(item.input, resolveOpts));
    }

    const expId = db.createExperiment({
      name: cfg.name,
      suite: cfg.suite ?? "matrix",
      executionMode: opts.executionMode ?? cfg.executionMode ?? "auto",
      workers,
      config: { matrix: cfg, measures, groupBy },
    });

    const batchOut = await runBatchWithPool({
      experimentId: expId,
      scenarios: pendingScenarios,
      workers,
      db,
      quiet: opts.quiet,
    });

    const dbRows = db.getRunsByMatchKeys(planned.map((p) => p.matchKey));
    const axisByKey = new Map(planned.map((p) => [p.matchKey, p.axisValues]));
    const rows: MatrixRowRecord[] = dbRows.map((r) => {
      let errCount = 0;
      try { errCount = JSON.parse(r.bot_errors_json || "[]").length; } catch { errCount = 0; }
      return {
        matchKey: r.match_key ?? "",
        axisValues: axisByKey.get(r.match_key ?? "") ?? parseMatchKeyAxes(r.match_key ?? ""),
        measures: readMeasuresFromDbRow(r, measures),
        botErrorsCount: errCount,
        ruleDiffsCount: Number(r.rule_diffs_count ?? 0),
      };
    });

    const cells = buildMatrixCells(rows, groupBy, measures);
    const measureTables = buildMatrixMeasureTables(rows, groupBy, measures);
    const totalBotErrors = batchOut.results.reduce((a, r) => a + r.botErrors.length, 0);
    const totalRuleDiffs = batchOut.results.reduce((a, r) => a + r.ruleDiffsCount, 0);
    const tableText = formatGenericMatrixTable({ name: cfg.name, groupBy, measures, cells, measureTables });
    const summaryCsv = buildCombinedMatrixCsv(measureTables, groupBy);
    const written = writeMatrixSummaryFiles(dbPath, tableText, summaryCsv, measureTables);

    const summary: MatrixSummary = {
      name: cfg.name,
      totalPlanned: planned.length,
      skippedResumed,
      executed: pendingScenarios.length,
      dbPath,
      measures,
      groupBy,
      cells,
      measureTables,
      summaryCsv,
      summaryTextPath: written.summaryTextPath,
      summaryCsvPath: written.summaryCsvPath,
      measureCsvPaths: written.measureCsvPaths,
      rows,
      emittedScenarios,
      tableText,
      totalBotErrors,
      totalRuleDiffs,
    };
    db.finalizeExperiment(expId, summary);
    return summary;
  } finally {
    db.close();
  }
}

export function runMatrixMerge(
  dbPaths: string[],
  opts: { outPath?: string; measures?: string[]; groupBy?: string[]; name?: string } = {},
): MatrixMergeSummary {
  if (dbPaths.length < 2) {
    throw new Error("matrix merge requires at least two input SQLite database paths");
  }
  const absInputs = dbPaths.map((p) => resolve(p));
  for (const p of absInputs) {
    if (!existsSync(p)) {
      throw new Error(`Input SQLite database not found: ${p}`);
    }
  }
  const dest = resolve(opts.outPath ?? `sim/data/matrix/merged-${Date.now()}.sqlite`);
  const merged = mergeMultipleDatabases(absInputs, dest);

  const db = new SimDatabase(dest);
  try {
    let runRows = db.runRawReadOnlyQuery("SELECT * FROM runs WHERE match_key LIKE 'matrix|%' ORDER BY id ASC");
    if (runRows.length === 0) {
      runRows = db.runRawReadOnlyQuery("SELECT * FROM runs ORDER BY id ASC");
    }
    const exps = db.runRawReadOnlyQuery("SELECT * FROM experiments ORDER BY id ASC");
    let inferredMeasures: string[] | undefined;
    let inferredGroupBy: string[] | undefined;
    let inferredName: string | undefined;
    for (const e of exps) {
      try {
        const c = JSON.parse(e.config_json || "{}");
        if (!inferredMeasures && Array.isArray(c.measures) && c.measures.length > 0) inferredMeasures = c.measures;
        if (!inferredGroupBy && Array.isArray(c.groupBy) && c.groupBy.length > 0) inferredGroupBy = c.groupBy;
        if (!inferredName && typeof c.matrix?.name === "string" && c.matrix.name) inferredName = c.matrix.name;
      } catch {
        // ignore invalid experiment config
      }
    }
    const measures = (opts.measures && opts.measures.length > 0)
      ? opts.measures
      : (inferredMeasures ?? ["outcome", "winner", "ticksRun", "rclReached", "blueEnergyHarvested", "netEfficiencyScore"]);
    validateMeasureNames(measures);

    const seenAxes = new Set<string>();
    const rows: MatrixRowRecord[] = runRows.map((r) => {
      const av = parseMatchKeyAxes(r.match_key ?? "");
      for (const k of Object.keys(av)) seenAxes.add(k);
      let errCount = 0;
      try { errCount = JSON.parse(r.bot_errors_json || "[]").length; } catch { errCount = 0; }
      return {
        matchKey: r.match_key ?? "",
        axisValues: av,
        measures: readMeasuresFromDbRow(r, measures),
        botErrorsCount: errCount,
        ruleDiffsCount: Number(r.rule_diffs_count ?? 0),
      };
    });
    const groupBy = (opts.groupBy && opts.groupBy.length > 0)
      ? opts.groupBy
      : (inferredGroupBy ?? Array.from(seenAxes).filter((n) => n !== "seed"));
    const name = opts.name ?? inferredName ?? "merged-matrix";
    const cells = buildMatrixCells(rows, groupBy, measures);
    const measureTables = buildMatrixMeasureTables(rows, groupBy, measures);
    const tableText = formatGenericMatrixTable({ name, groupBy, measures, cells, measureTables });
    const summaryCsv = buildCombinedMatrixCsv(measureTables, groupBy);
    const written = writeMatrixSummaryFiles(dest, tableText, summaryCsv, measureTables);
    return {
      name,
      dbPath: dest,
      inputDbs: absInputs,
      experimentsCopied: merged.experimentsCopied,
      runsCopied: merged.runsCopied,
      duplicatesSkipped: merged.duplicatesSkipped,
      measures,
      groupBy,
      cells,
      measureTables,
      summaryCsv,
      summaryTextPath: written.summaryTextPath,
      summaryCsvPath: written.summaryCsvPath,
      measureCsvPaths: written.measureCsvPaths,
      rows,
      tableText,
    };
  } finally {
    db.close();
  }
}
