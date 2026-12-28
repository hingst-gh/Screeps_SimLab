// sim/runner/siegeMatrix.ts — Configurable siege-matrix runner with profiles, date rotation,
// sustained reinforcements, safeMode control, weak-point targeting, calibration rows,
// identical-overlay diagnostics, holdout split, mirroring/seat swap, resume, merge, and summary tables.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { SimDatabase, mergeDatabases } from "../db/database.ts";
import { loadBaseStamp, loadRampartOverlay, applyBaseStampAndOverlays } from "../maps/baseStamp.ts";
import {
  encodeTerrain,
  generate3x3FromCenterBlueprint,
  mirrorRoomBlueprint,
  type RoomBlueprint,
} from "../maps/mapGenerator.ts";
import { DEFAULT_MAP_POOL_PATH, loadMapPool, resolveMapFromPool, type MapPoolEntry } from "../maps/pool.ts";
import {
  buildAttackPlan,
  formatWavesSpec,
  isAttackPlanName,
  parseWavesSpec,
  type AttackPlanName,
  type BoostTier,
} from "../scenarios/attackPlans.ts";
import { analyzeWeakPoints, compareOverlayGeometry, pickNukeTarget } from "../scenarios/weakPoint.ts";
import type { DefenderSupplySpec, FactionControllerSpec, ScenarioSpec, WavesSpec } from "../scenarios/types.ts";
import { ensureOpponentCached } from "../tools/opponents.ts";
import { assertOpponentContainment } from "../runtime/containment.ts";
import { runMatch } from "./matchRunner.ts";
import { resolvePoolMembers, type PoolMember } from "./opponentPool.ts";
import { defaultWorkerCount, runBatchWithPool } from "./pool.ts";

export const DEFAULT_PROFILES_PATH = resolve("sim/siege-profiles.json");

export interface SiegeProfileConfig {
  description?: string;
  designs: number | "all";
  opponents: number | "all";
  maps: number | "all";
  seeds: number;
  ticks: number;
  boostTier?: BoostTier;
  size?: number;
  waves?: string | number;
  safeModes?: number;
  includeHoldout: boolean;
  rotateByDate: boolean;
  workers: number | "all";
}

export interface SiegeMatrixOptions {
  profile?: string;
  profilesFile?: string;
  basePath?: string;
  rampartPaths?: string[];
  attacks?: string[];
  boostTier?: BoostTier;
  size?: number;
  waves?: WavesSpec | string | number;
  safeModes?: number;
  entryRank?: 1 | 2 | 3 | "all";
  stopOnCoreLost?: boolean;
  emitScenariosDir?: string;
  noCalibrationRow?: boolean;
  poolPath?: string;
  mapPoolPath?: string;
  terrainDir?: string;
  mapIds?: string[];
  holdout?: boolean;
  resumeDb?: string;
  outDir?: string;
  dbPath?: string;
  snapshotsDir?: string;
  recordDir?: string;
  recordMatch?: string[];
  recordPath?: string;
  workers?: number;
  candidatePath?: string;
  prevPath?: string;
  botPath?: string;
  date?: string;
  ticks?: number;
  seeds?: number;
  supply?: DefenderSupplySpec;
  mirror?: boolean;
  swapSeats?: boolean;
  shadowEvery?: number;
  failOnError?: boolean;
  failOnDiff?: boolean;
  offline?: boolean;
  unsafeOpponents?: boolean;
  noCalibrate?: boolean;
  quiet?: boolean;
}

export interface MatrixRow {
  matchKey: string;
  variantLabel: string;
  defenderLabel: string;
  attackName: string;
  mapId: string;
  shapeTags: string[];
  isHoldout: boolean;
  seed: number;
  mirrored: boolean;
  swapped: boolean;
  winner: string;
  outcome: string;
  breachTick: number | null;
  firstRampartLostTick: number | null;
  firstLineRampartLostTick: number | null;
  coreLostTick: number | null;
  firstCoreLostType?: string | null;
  spawnLostTick?: number | null;
  allSpawnsLostTick?: number | null;
  storageLostTick?: number | null;
  terminalLostTick?: number | null;
  lastTowerLostTick?: number | null;
  lowestRampartHits: number | null;
  lowestLineRampartHits: number | null;
  lowestBuiltRampartHits: number | null;
  blueTowerEnergy: number;
  blueRepairEnergy: number;
  spawnEnergySpent: number;
  blueStructuresLost: number;
  safeModesUsed: number;
  safeModeTicks: number;
  wavesSpawned: number;
  attackerLosses: number;
  attackerEnergyCost: number;
  defenderCpuAvg: number;
  defenderCpuMax: number;
  entryRank?: number | null;
  entryX: number | null;
  entryY: number | null;
  entryReason: string | null;
  secondaryEntryRank?: number | null;
  secondaryEntryX?: number | null;
  secondaryEntryY?: number | null;
  secondaryEntryReason?: string | null;
  netEfficiencyScore: number;
  ticksRun: number;
  botErrorsCount: number;
  ruleDiffsCount: number;
}

export interface VariantAttackCell {
  variant: string;
  attack: string;
  runs: number;
  held: number;
  breachedSurvived: number;
  medianBreachTick: number | null;
  medianCoreLostTick?: number | null;
  medianWaves: number;
  medianSafeModeTicks: number;
  medianTowerEnergy: number;
  medianRepairEnergy: number;
  medianLowestRampartHits: number | null;
  medianLowestLineRampartHits: number | null;
  medianLowestBuiltRampartHits: number | null;
  medianStructuresLost: number;
  medianAttackerCost: number;
  entrySummary: string;
  medianScore: number;
  calibrationWarning?: boolean;
}

export interface RankBreakdownRow {
  variant: string;
  attack: string;
  entryRank: number;
  entrySummary: string;
  runs: number;
  held: number;
  medianBreachTick: number | null;
  medianCoreLostTick: number | null;
  medianStructuresLost: number;
  medianScore: number;
}

export interface ShapeTagRow {
  tag: string;
  runs: number;
  held: number;
  breachedSurvived: number;
  medianScore: number;
  worstScore: number;
  medianStructuresLost: number;
  worstStructuresLost: number;
  earliestBreachTick: number | null;
}

export interface CalibrationRowResult {
  attack: string;
  passed: boolean;
  breachTick: number | null;
  coreLostTick: number | null;
  towerEnergy: number;
  controllerDowngradeDelta: number;
  controllerUpgradeBlocked: number;
  detail: string;
}

export interface SiegeMatrixSummary {
  profile: string;
  date: string;
  totalPlanned: number;
  skippedResumed: number;
  executed: number;
  dbPath: string;
  snapshotsDir: string;
  invalidSpawnInsideCount: number;
  invalidSpawnInsideRows: MatrixRow[];
  recordedReplays: string[];
  emittedScenarios?: string[];
  estimate: {
    matches: number;
    totalTicks: number;
    calibratedTps: number | null;
    estimatedSeconds: number | null;
  };
  calibration: CalibrationRowResult[];
  cells: VariantAttackCell[];
  rankRows?: RankBreakdownRow[];
  shapeTags: ShapeTagRow[];
  holdoutSplit: {
    tuning: { runs: number; held: number; breachedSurvived: number; medianScore: number };
    holdout: { runs: number; held: number; breachedSurvived: number; medianScore: number };
  };
  comparisonNotes: string[];
  candidateVsPrev?: Array<{
    attack: string;
    mapId: string;
    seed: number;
    candidateScore: number;
    prevScore: number;
    deltaScore: number;
    candidateWinner: string;
    prevWinner: string;
  }>;
  tableText: string;
  totalBotErrors: number;
  totalRuleDiffs: number;
}

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = vals.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : Number(((s[mid - 1] + s[mid]) / 2).toFixed(2));
}

function medianNullable(vals: Array<number | null>): number | null {
  const nums = vals.filter((v): v is number => v !== null && v !== undefined && Number.isFinite(v));
  if (nums.length === 0) return null;
  return median(nums);
}

function dateOffset(dateStr: string): number {
  const m = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return 0;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Math.max(0, Math.floor(ms / 86_400_000));
}

function rotateSlice<T>(items: T[], count: number | "all", offset: number): T[] {
  if (count === "all" || count >= items.length) return items.slice();
  if (items.length === 0 || count <= 0) return [];
  const start = offset % items.length;
  const out: T[] = [];
  for (let i = 0; i < count; i++) out.push(items[(start + i) % items.length]);
  return out;
}

function isHeldRow(g: MatrixRow): boolean {
  return g.breachTick === null && g.coreLostTick === null && g.winner === "blue";
}

function isBreachedSurvivedRow(g: MatrixRow): boolean {
  return (
    g.breachTick !== null &&
    g.coreLostTick === null &&
    g.outcome !== "core_lost" &&
    g.outcome !== "breached_spawn_lost"
  );
}

function matchesRecordPattern(
  pattern: string,
  variant: string,
  attack: string,
  seed: number,
  entryRank?: number | null,
): boolean {
  const parts = pattern.split(":");
  if (parts.length !== 3 && parts.length !== 4) {
    throw new Error(`Invalid --record-match pattern '${pattern}' (expected <variant>:<attack>:<seed>[:<rank>])`);
  }
  const [pVar, pAtk, pSeed, pRank] = parts.map((s) => s.trim());
  const okVar = pVar === "*" || pVar === variant;
  const okAtk = pAtk === "*" || pAtk === attack;
  const okSeed = pSeed === "*" || pSeed === String(seed);
  const okRank = pRank === undefined || pRank === "*" || pRank === String(entryRank ?? 1);
  return okVar && okAtk && okSeed && okRank;
}

function sanitizeFileSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function rowFromDb(r: any): MatrixRow {
  let shapeTags: string[] = [];
  try { shapeTags = JSON.parse(r.shape_tags_json || "[]"); } catch { shapeTags = []; }
  let attCost: any = {};
  try { attCost = JSON.parse(r.attacker_cost_json || "{}"); } catch { attCost = {}; }
  const parts = String(r.match_key ?? "").split("|");
  const mirrored = parts.includes("mirror");
  const swapped = parts.includes("swap");
  const [defenderLabel, attackName] = String(r.variant_label ?? "").split(" vs ");
  let errCount = 0;
  try { errCount = JSON.parse(r.bot_errors_json || "[]").length; } catch { errCount = 0; }
  return {
    matchKey: r.match_key ?? "",
    variantLabel: r.variant_label ?? "",
    defenderLabel: defenderLabel ?? r.variant_label ?? "base",
    attackName: attackName ?? r.scenario_name ?? "unknown",
    mapId: r.map_id ?? r.room_name ?? "unknown",
    shapeTags,
    isHoldout: Boolean(r.is_holdout),
    seed: Number(r.seed ?? 0),
    mirrored,
    swapped,
    winner: r.winner ?? "draw",
    outcome: r.outcome ?? "timeout",
    breachTick: r.breach_tick ?? null,
    firstRampartLostTick: r.first_rampart_lost_tick ?? null,
    firstLineRampartLostTick: r.first_line_rampart_lost_tick ?? r.first_rampart_lost_tick ?? null,
    coreLostTick: r.core_lost_tick ?? null,
    firstCoreLostType: r.first_core_lost_type ?? null,
    spawnLostTick: r.spawn_lost_tick ?? null,
    allSpawnsLostTick: r.all_spawns_lost_tick ?? null,
    storageLostTick: r.storage_lost_tick ?? null,
    terminalLostTick: r.terminal_lost_tick ?? null,
    lastTowerLostTick: r.last_tower_lost_tick ?? null,
    lowestRampartHits: r.lowest_rampart_hits ?? null,
    lowestLineRampartHits: r.lowest_line_rampart_hits ?? null,
    lowestBuiltRampartHits: r.lowest_built_rampart_hits ?? null,
    blueTowerEnergy: Number(r.blue_tower_energy ?? 0),
    blueRepairEnergy: Number(r.blue_repair_energy ?? 0),
    spawnEnergySpent: Number(r.spawn_energy_spent ?? 0),
    blueStructuresLost: Number(r.blue_structures_lost ?? 0),
    safeModesUsed: Number(r.safe_modes_used ?? 0),
    safeModeTicks: Number(r.safe_mode_ticks ?? 0),
    wavesSpawned: Number(attCost.wavesSpawned ?? 0),
    attackerLosses: Number(r.attacker_losses ?? 0),
    attackerEnergyCost: Number(attCost.energy ?? 0),
    defenderCpuAvg: Number(r.defender_cpu_avg ?? 0),
    defenderCpuMax: Number(r.defender_cpu_max ?? 0),
    entryRank: r.entry_rank ?? null,
    entryX: r.entry_x ?? null,
    entryY: r.entry_y ?? null,
    entryReason: r.entry_reason ?? null,
    secondaryEntryRank: r.secondary_entry_rank ?? null,
    secondaryEntryX: r.secondary_entry_x ?? null,
    secondaryEntryY: r.secondary_entry_y ?? null,
    secondaryEntryReason: r.secondary_entry_reason ?? null,
    netEfficiencyScore: Number(r.net_efficiency_score ?? 0),
    ticksRun: Number(r.ticks_run ?? 0),
    botErrorsCount: errCount,
    ruleDiffsCount: Number(r.rule_diffs_count ?? 0),
  };
}

export function formatMatrixTable(
  cells: VariantAttackCell[],
  shapeRows: ShapeTagRow[],
  holdoutSplit: SiegeMatrixSummary["holdoutSplit"],
  candPrev?: SiegeMatrixSummary["candidateVsPrev"],
  calibration?: CalibrationRowResult[],
  comparisonNotes?: string[],
  meta?: {
    invalidSpawnInsideCount?: number;
    invalidSpawnInsideRows?: MatrixRow[];
    singleMapId?: string | null;
    singleMapTags?: string[];
    recordedReplays?: string[];
    rankRows?: RankBreakdownRow[];
  },
): string {
  const failedCal = new Set<string>();
  const lines: string[] = [];

  const invalidCount = meta?.invalidSpawnInsideCount ?? meta?.invalidSpawnInsideRows?.length ?? 0;
  if (invalidCount > 0) {
    lines.push(
      `WARNING: ${invalidCount} invalid_spawn_inside match(es) excluded from tables below (hostile appeared inside an intact barrier line).`,
    );
    for (const bad of (meta?.invalidSpawnInsideRows ?? []).slice(0, 10)) {
      lines.push(`  INVALID: ${bad.defenderLabel} vs ${bad.attackName} (${bad.mapId}, s${bad.seed})`);
    }
    lines.push("");
  }

  if (calibration && calibration.length > 0) {
    lines.push("Calibration (RCL 4, 100k ramparts, 1 tower, 0 safe modes):");
    for (const cal of calibration) {
      if (!cal.passed) failedCal.add(cal.attack);
      lines.push(`  ${cal.attack.padEnd(18)} ${cal.passed ? "PASS" : "FAIL"}  ${cal.detail}`);
    }
    lines.push("");
  }

  lines.push("Variant x Attack (median over seeds):");
  lines.push(
    `  ${"Variant".padEnd(16)} ${"Attack".padEnd(17)} ${"Held".padEnd(13)} ${"BrchSurv".padEnd(9)} ${"Breach".padEnd(7)} ${"CoreLost".padEnd(8)} ${"Waves".padEnd(6)} ${"SMTicks".padEnd(8)} ${"TowerE".padEnd(8)} ${"RepE".padEnd(8)} ${"LineLow".padEnd(10)} ${"BotLow".padEnd(10)} ${"Lost".padEnd(5)} ${"AtkCost".padEnd(9)} ${"Entry".padEnd(9)} Score`,
  );
  for (const c of cells) {
    const heldCol = failedCal.has(c.attack) || c.calibrationWarning ? "WARN:cal_fail" : `${c.held}/${c.runs}`;
    const brchSurvCol = `${c.breachedSurvived}/${c.runs}`;
    lines.push(
      `  ${c.variant.slice(0, 16).padEnd(16)} ${c.attack.slice(0, 17).padEnd(17)} ${heldCol.padEnd(13)} ${brchSurvCol.padEnd(9)} ${String(c.medianBreachTick ?? "-").padEnd(7)} ${String(c.medianCoreLostTick ?? "-").padEnd(8)} ${String(c.medianWaves).padEnd(6)} ${String(c.medianSafeModeTicks).padEnd(8)} ${String(c.medianTowerEnergy).padEnd(8)} ${String(c.medianRepairEnergy).padEnd(8)} ${String(c.medianLowestLineRampartHits ?? "-").padEnd(10)} ${String(c.medianLowestBuiltRampartHits ?? "-").padEnd(10)} ${String(c.medianStructuresLost).padEnd(5)} ${String(c.medianAttackerCost).padEnd(9)} ${c.entrySummary.slice(0, 9).padEnd(9)} ${c.medianScore}`,
    );
  }
  if (meta?.rankRows && meta.rankRows.length > 0) {
    lines.push("\nPer Entry Rank:");
    lines.push(
      `  ${"Variant".padEnd(16)} ${"Attack".padEnd(17)} ${"Rank".padEnd(5)} ${"Entry".padEnd(9)} ${"Held".padEnd(7)} ${"Breach".padEnd(7)} ${"CoreLost".padEnd(8)} ${"Lost".padEnd(5)} Score`,
    );
    for (const rr of meta.rankRows) {
      lines.push(
        `  ${rr.variant.slice(0, 16).padEnd(16)} ${rr.attack.slice(0, 17).padEnd(17)} ${String(rr.entryRank).padEnd(5)} ${rr.entrySummary.slice(0, 9).padEnd(9)} ${`${rr.held}/${rr.runs}`.padEnd(7)} ${String(rr.medianBreachTick ?? "-").padEnd(7)} ${String(rr.medianCoreLostTick ?? "-").padEnd(8)} ${String(rr.medianStructuresLost).padEnd(5)} ${rr.medianScore}`,
      );
    }
  }
  if (shapeRows.length > 0) {
    const mapNote = meta?.singleMapId
      ? ` (single map: ${meta.singleMapId}; tags=[${(meta.singleMapTags ?? []).join(", ")}])`
      : "";
    lines.push(`\nPer Shape Tag${mapNote}:`);
    lines.push(
      `  ${"Tag".padEnd(22)} ${"Held".padEnd(7)} ${"BrchSurv".padEnd(9)} ${"MedScore".padEnd(10)} ${"WorstScore".padEnd(11)} ${"MedLost".padEnd(8)} ${"WorstLost".padEnd(10)} FirstBreach`,
    );
    for (const s of shapeRows) {
      lines.push(
        `  ${s.tag.padEnd(22)} ${`${s.held}/${s.runs}`.padEnd(7)} ${`${s.breachedSurvived}/${s.runs}`.padEnd(9)} ${String(s.medianScore).padEnd(10)} ${String(s.worstScore).padEnd(11)} ${String(s.medianStructuresLost).padEnd(8)} ${String(s.worstStructuresLost).padEnd(10)} ${s.earliestBreachTick ?? "-"}`,
      );
    }
  }
  lines.push("\nTuning vs Holdout:");
  lines.push(
    `  tuning : held ${holdoutSplit.tuning.held}/${holdoutSplit.tuning.runs} | brchSurv ${holdoutSplit.tuning.breachedSurvived}/${holdoutSplit.tuning.runs} | medianScore=${holdoutSplit.tuning.medianScore}`,
  );
  if (holdoutSplit.holdout.runs === 0) {
    lines.push("  holdout: n/a (no holdout maps in this run)");
  } else {
    lines.push(
      `  holdout: held ${holdoutSplit.holdout.held}/${holdoutSplit.holdout.runs} | brchSurv ${holdoutSplit.holdout.breachedSurvived}/${holdoutSplit.holdout.runs} | medianScore=${holdoutSplit.holdout.medianScore}`,
    );
  }
  if (comparisonNotes && comparisonNotes.length > 0) {
    lines.push("\nDesign Comparison Notes:");
    for (const note of comparisonNotes) {
      lines.push(`  - ${note}`);
    }
  }
  if (meta?.recordedReplays && meta.recordedReplays.length > 0) {
    lines.push("\nRecorded Replays:");
    for (const rp of meta.recordedReplays) {
      lines.push(`  - ${rp}`);
    }
  }
  if (candPrev && candPrev.length > 0) {
    lines.push("\nCandidate vs Prev:");
    for (const cp of candPrev) {
      lines.push(
        `  ${cp.attack.padEnd(18)} ${cp.mapId.padEnd(14)} s${cp.seed}: cand=${cp.candidateScore} (${cp.candidateWinner}) prev=${cp.prevScore} (${cp.prevWinner}) delta=${cp.deltaScore >= 0 ? "+" : ""}${cp.deltaScore}`,
      );
    }
  }
  return lines.join("\n");
}

function buildCalibrationBaseRooms(): RoomBlueprint[] {
  const t = new Uint8Array(2500);
  for (let i = 0; i < 50; i++) {
    if (i < 12 || i > 37) {
      t[0 * 50 + i] = 1;
      t[49 * 50 + i] = 1;
      t[i * 50 + 0] = 1;
      t[i * 50 + 49] = 1;
    }
  }
  const structs: RoomBlueprint["structures"] = [
    { structureType: "controller", x: 25, y: 10, ownerId: "blue", level: 4 },
    { structureType: "spawn", x: 25, y: 25, ownerId: "blue", hits: 5000, hitsMax: 5000, store: { energy: 300 }, name: "CalSpawn" },
    { structureType: "tower", x: 23, y: 25, ownerId: "blue", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
  ];
  for (let x = 21; x <= 27; x++) {
    structs.push({ structureType: "rampart", x, y: 22, ownerId: "blue", hits: 100_000, hitsMax: 3_000_000 });
    structs.push({ structureType: "rampart", x, y: 28, ownerId: "blue", hits: 100_000, hitsMax: 3_000_000 });
  }
  for (let y = 23; y <= 27; y++) {
    structs.push({ structureType: "rampart", x: 21, y, ownerId: "blue", hits: 100_000, hitsMax: 3_000_000 });
    structs.push({ structureType: "rampart", x: 27, y, ownerId: "blue", hits: 100_000, hitsMax: 3_000_000 });
  }
  const center: RoomBlueprint = {
    roomName: "W2N2",
    roomType: "normal",
    terrainEncoded: encodeTerrain(t),
    sources: [{ x: 12, y: 12, energyCapacity: 3000 }],
    minerals: [],
    structures: structs,
  };
  return generate3x3FromCenterBlueprint(center, 1);
}

export function loadSiegeProfile(
  profileName?: string,
  profilesFile: string = DEFAULT_PROFILES_PATH,
): SiegeProfileConfig | null {
  if (!profileName) return null;
  const abs = resolve(profilesFile);
  if (!existsSync(abs)) {
    throw new Error(`Siege profiles file not found: ${abs}`);
  }
  const raw = JSON.parse(readFileSync(abs, "utf8")) as Record<string, SiegeProfileConfig>;
  const cfg = raw[profileName];
  if (!cfg) {
    throw new Error(`Unknown siege profile '${profileName}' (available: ${Object.keys(raw).join(", ")})`);
  }
  return cfg;
}

export function runSiegeMerge(aPath: string, bPath: string, outPath?: string) {
  const dest = resolve(outPath ?? `sim/data/merged-${Date.now()}.sqlite`);
  return mergeDatabases(resolve(aPath), resolve(bPath), dest);
}

export async function runSiegeMatrix(opts: SiegeMatrixOptions): Promise<SiegeMatrixSummary> {
  const profileCfg = loadSiegeProfile(opts.profile, opts.profilesFile);
  const dateStr = opts.date ?? new Date().toISOString().slice(0, 10);
  const rotOffset = dateOffset(dateStr);
  const outDir = resolve(opts.outDir ?? "sim/data/siege");
  mkdirSync(outDir, { recursive: true });
  const dbPath = resolve(opts.resumeDb ?? opts.dbPath ?? join(outDir, "siege.sqlite"));
  const snapshotsDir = resolve(opts.snapshotsDir ?? join(outDir, "snapshots"));
  mkdirSync(snapshotsDir, { recursive: true });

  const includeHoldout = opts.holdout ?? profileCfg?.includeHoldout ?? false;
  const ticks = Math.max(1, Math.floor(opts.ticks ?? profileCfg?.ticks ?? 20000));
  const seedCount = Math.max(1, Math.floor(opts.seeds ?? profileCfg?.seeds ?? 3));
  const seeds = Array.from({ length: seedCount }, (_, i) => 100 + i);
  const boostTier: BoostTier = (opts.boostTier ?? profileCfg?.boostTier ?? 3) as BoostTier;
  const size = Math.max(1, Math.floor(opts.size ?? profileCfg?.size ?? 1));
  const wavesSpec: WavesSpec | null =
    opts.waves !== undefined
      ? (typeof opts.waves === "object" ? opts.waves : parseWavesSpec(opts.waves))
      : profileCfg?.waves !== undefined
        ? parseWavesSpec(profileCfg.waves)
        : null;
  const wavesTag = wavesSpec ? formatWavesSpec(wavesSpec) : "budget-def";
  const safeModes = opts.safeModes ?? profileCfg?.safeModes;
  const workers =
    opts.workers ??
    (profileCfg?.workers === "all"
      ? Math.max(1, availableParallelism())
      : typeof profileCfg?.workers === "number"
        ? profileCfg.workers
        : defaultWorkerCount());

  const mapPool = loadMapPool(opts.mapPoolPath ?? DEFAULT_MAP_POOL_PATH, opts.terrainDir);
  let selectedMaps: MapPoolEntry[];
  if (opts.mapIds && opts.mapIds.length > 0) {
    selectedMaps = opts.mapIds.map((id) => {
      const e = mapPool.byId.get(id);
      if (!e) throw new Error(`Unknown map id '${id}' in --maps`);
      return e;
    });
  } else if (opts.basePath) {
    const baseStamp = loadBaseStamp(opts.basePath);
    const entry = mapPool.byId.get(baseStamp.room);
    if (!entry) throw new Error(`Base stamp room '${baseStamp.room}' is not in the map pool`);
    selectedMaps = [entry];
  } else {
    const candidates = mapPool.entries.filter((m) => includeHoldout || !m.holdout);
    candidates.sort((a, b) => a.id.localeCompare(b.id));
    if (profileCfg?.rotateByDate) {
      selectedMaps = rotateSlice(candidates, profileCfg.maps, rotOffset);
    } else if (profileCfg) {
      selectedMaps = rotateSlice(candidates, profileCfg.maps, 0);
    } else {
      selectedMaps = candidates;
    }
  }

  let selectedAttacks: PoolMember[];
  if (opts.attacks && opts.attacks.length > 0) {
    selectedAttacks = opts.attacks.map((name) => {
      if (name.startsWith("opponent:")) {
        return { name, kind: "opponent", target: name, role: "attacker", holdout: false };
      }
      if (!isAttackPlanName(name)) {
        throw new Error(`Unknown attack '${name}'`);
      }
      return { name, kind: "attack-plan", target: name, role: "attacker", holdout: false };
    });
  } else {
    let members = resolvePoolMembers({ poolPath: opts.poolPath, includeDefaults: !opts.poolPath });
    members = members.filter((m) => (m.role === "attacker" || m.role === "both") && (includeHoldout || !m.holdout));
    members.sort((a, b) => a.name.localeCompare(b.name));
    if (profileCfg?.rotateByDate) {
      selectedAttacks = rotateSlice(members, profileCfg.opponents, rotOffset);
    } else if (profileCfg) {
      selectedAttacks = rotateSlice(members, profileCfg.opponents, 0);
    } else {
      selectedAttacks = members;
    }
  }

  type DesignVariant = {
    label: string;
    role: "overlay" | "candidate" | "prev" | "default";
    defenderBotPath?: string;
    rampartPath?: string;
  };
  let variants: DesignVariant[] = [];
  if (opts.rampartPaths && opts.rampartPaths.length > 0) {
    variants = opts.rampartPaths.map((rp) => {
      const ov = loadRampartOverlay(rp);
      return {
        label: ov.name,
        role: "overlay",
        defenderBotPath: opts.botPath ?? opts.candidatePath,
        rampartPath: rp,
      };
    });
  } else if (opts.candidatePath && opts.prevPath) {
    variants = [
      { label: "candidate", role: "candidate", defenderBotPath: opts.candidatePath },
      { label: "prev", role: "prev", defenderBotPath: opts.prevPath },
    ];
  } else if (opts.botPath || opts.candidatePath) {
    variants = [{ label: "defender", role: "default", defenderBotPath: opts.botPath ?? opts.candidatePath }];
  } else {
    variants = [{ label: "tower_only", role: "default" }];
  }
  if (profileCfg && profileCfg.designs !== "all" && variants.length > profileCfg.designs) {
    variants = variants.slice(0, profileCfg.designs);
  }

  const cachedOpponentBundles = new Map<string, string>();
  const usesOpponent = selectedAttacks.some((a) => a.kind === "opponent" || a.target.startsWith("opponent:"));
  if (usesOpponent) {
    assertOpponentContainment({
      mode: "vm",
      unsafeOpponents: opts.unsafeOpponents,
      onLog: opts.quiet ? undefined : (m) => process.stdout.write(`${m}\n`),
    });
    for (const a of selectedAttacks) {
      if (a.kind === "opponent" || a.target.startsWith("opponent:")) {
        const oppName = a.target.startsWith("opponent:") ? a.target.slice("opponent:".length) : a.name;
        const cached = ensureOpponentCached(oppName, {
          offline: opts.offline,
          onLog: opts.quiet ? undefined : (m) => process.stdout.write(`${m}\n`),
        });
        cachedOpponentBundles.set(a.name, cached.bundlePath);
      }
    }
  }

  const baseStamp = opts.basePath ? loadBaseStamp(opts.basePath) : null;
  const scenarios: ScenarioSpec[] = [];
  const allPlannedKeys: string[] = [];
  const overlayRoomBps = new Map<string, RoomBlueprint>();

  const entryRankOpt = opts.entryRank ?? "all";
  const stopOnCoreLost = Boolean(opts.stopOnCoreLost);
  const hashStartOff = (seed: number, planName: string): number => {
    const s = `${seed}:${planName}:start`;
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return 30 + ((h >>> 0) % 211);
  };

  for (const variant of variants) {
    for (const attack of selectedAttacks) {
      for (const mapEntry of selectedMaps) {
        for (let seedIdx = 0; seedIdx < seeds.length; seedIdx++) {
          const seed = seeds[seedIdx];
          const variantsMirror = opts.mirror ? [false, true] : [false];
          const variantsSwap = opts.swapSeats && attack.kind !== "attack-plan" ? [false, true] : [false];
          for (const mirrored of variantsMirror) {
            for (const swapped of variantsSwap) {
              let rooms: RoomBlueprint[];
              let centerRoom: string;
              if (baseStamp && baseStamp.room === mapEntry.id) {
                const overlays = variant.rampartPath ? [loadRampartOverlay(variant.rampartPath)] : [];
                const applied = applyBaseStampAndOverlays(mapPool, baseStamp, "blue", overlays);
                rooms = applied.rooms;
                centerRoom = applied.centerRoom;
              } else {
                const resolvedMap = resolveMapFromPool(mapPool, mapEntry.id);
                rooms = resolvedMap.rooms;
                centerRoom = resolvedMap.centerRoom;
              }
              if (mirrored) {
                rooms = rooms.map((r) => mirrorRoomBlueprint(r, "x"));
              }
              if (variant.role === "overlay" && !mirrored && !overlayRoomBps.has(variant.label)) {
                overlayRoomBps.set(variant.label, rooms[0]);
              }

              const defenderId = swapped ? "red" : "blue";
              const defenderFaction: FactionControllerSpec = variant.defenderBotPath
                ? {
                    id: defenderId,
                    username: variant.label,
                    kind: "cjs",
                    botPath: resolve(variant.defenderBotPath),
                    ...(safeModes !== undefined ? { safeModes } : {}),
                  }
                : {
                    id: defenderId,
                    username: "TowerOnly",
                    kind: "scripted",
                    behavior: "tower_only",
                    ...(safeModes !== undefined ? { safeModes } : {}),
                  };

              const isHoldout = Boolean(mapEntry.holdout || attack.holdout);
              const centerStructs = rooms[0]?.structures ?? [];
              const hasType = (st: string) => centerStructs.some((s) => s.structureType === st);
              const scenarioSupply: DefenderSupplySpec | undefined = opts.supply ?? (
                hasType("storage") || hasType("tower") || hasType("spawn") || hasType("extension")
                  ? {
                      ...(hasType("tower") ? { towers: "full" as const } : {}),
                      ...(hasType("spawn") ? { spawns: "full" as const } : {}),
                      ...(hasType("extension") ? { extensions: "full" as const } : {}),
                      ...(hasType("storage") ? { storage: { energy: 500000 } } : {}),
                      income: { kind: "closed" as const },
                    }
                  : undefined
              );

              if (attack.kind === "attack-plan") {
                const planName = attack.target as AttackPlanName;
                const weakPoints = analyzeWeakPoints(rooms[0], {
                  defenderId,
                  planName,
                  maxCandidates: 3,
                  seed,
                });
                const nukePos = planName === "nuke-squad" ? pickNukeTarget(rooms[0], defenderId) : undefined;
                const startTick = seedIdx === 0 ? 1 : 1 + Math.min(Math.floor(ticks * 0.08), hashStartOff(seed, planName));

                const rankPairs: Array<{ primaryIdx: number; secondaryIdx: number }> = [];
                if (entryRankOpt === "all") {
                  if (planName === "dual-squad" && weakPoints.length >= 2) {
                    const seenUnordered = new Set<string>();
                    for (let idx = 0; idx < weakPoints.length; idx++) {
                      let secIdx = weakPoints.findIndex((c, i) => i !== idx && c.side !== weakPoints[idx].side);
                      if (secIdx < 0) secIdx = (idx + 1) % weakPoints.length;
                      const pKey = `${Math.min(idx, secIdx)}:${Math.max(idx, secIdx)}`;
                      if (seenUnordered.has(pKey)) continue;
                      seenUnordered.add(pKey);
                      rankPairs.push({ primaryIdx: idx, secondaryIdx: secIdx });
                    }
                  } else {
                    for (let idx = 0; idx < weakPoints.length; idx++) {
                      rankPairs.push({ primaryIdx: idx, secondaryIdx: -1 });
                    }
                  }
                } else {
                  const clampedIdx = Math.max(0, Math.min(weakPoints.length - 1, entryRankOpt - 1));
                  if (planName === "dual-squad") {
                    let secIdx = weakPoints.findIndex((c, i) => i !== clampedIdx && c.side !== weakPoints[clampedIdx].side);
                    if (secIdx < 0) secIdx = weakPoints.length > 1 ? (clampedIdx === 0 ? 1 : 0) : clampedIdx;
                    rankPairs.push({ primaryIdx: clampedIdx, secondaryIdx: secIdx });
                  } else {
                    rankPairs.push({ primaryIdx: clampedIdx, secondaryIdx: -1 });
                  }
                }

                for (const pair of rankPairs) {
                  const actualRank = pair.primaryIdx + 1;
                  const wp = weakPoints[pair.primaryIdx];
                  const altWp = pair.secondaryIdx >= 0
                    ? weakPoints[pair.secondaryIdx]
                    : (weakPoints.find((cand, i) => i !== pair.primaryIdx && cand.side !== wp.side) ?? weakPoints[0]);
                  const altRank = weakPoints.indexOf(altWp) + 1;
                  const rotated = [
                    wp,
                    ...weakPoints.slice(0, pair.primaryIdx),
                    ...weakPoints.slice(pair.primaryIdx + 1),
                  ];

                  const keyParts = [
                    variant.label,
                    attack.name,
                    mapEntry.id,
                    `s${seed}`,
                    `t${ticks}`,
                    `bt${boostTier}`,
                    `sz${size}`,
                    `w${wavesTag}`,
                    `sm${safeModes ?? "def"}`,
                    `r${actualRank}`,
                  ];
                  if (stopOnCoreLost) keyParts.push("sc1");
                  if (mirrored) keyParts.push("mirror");
                  if (swapped) keyParts.push("swap");
                  const matchKey = keyParts.join("|");
                  allPlannedKeys.push(matchKey);

                  const positions =
                    planName === "ranged-quad"
                      ? (wp.quadSpawnPositions.length >= 4 * size
                          ? wp.quadSpawnPositions.slice(0, 4 * size)
                          : wp.spawnPositions)
                      : wp.spawnPositions;
                  const basePlanOpts = {
                    planName,
                    targetRoom: centerRoom,
                    ownerId: swapped ? "blue" : "red",
                    boostTier,
                    size,
                    seed,
                    startTick,
                    entrySide: wp.side,
                    secondaryEntrySide: altWp.side,
                    positions,
                    ...(planName === "dual-squad" ? { secondaryPositions: altWp.spawnPositions } : {}),
                    ...(nukePos ? { nukePos: { x: nukePos.x, y: nukePos.y } } : {}),
                    targetPos: { x: wp.x, y: wp.y },
                    standPos: { x: wp.standX, y: wp.standY },
                    ...(planName === "dual-squad"
                      ? {
                          secondaryTargetPos: { x: altWp.x, y: altWp.y },
                          secondaryStandPos: { x: altWp.standX, y: altWp.standY },
                        }
                      : {}),
                    entryReason: wp.reason,
                    respectSafeMode: true,
                    rankedTargets: rotated,
                    stageInNeighbor: rooms.length > 1,
                    escortBreacher: planName === "controller-attack" && !wp.reason.startsWith("exposed_controller"),
                  };
                  const effectiveWavesMode: WavesSpec =
                    wavesSpec ?? {
                      kind: "budget",
                      energy: buildAttackPlan(basePlanOpts).defaultBudgetEnergy,
                    };
                  const plan = buildAttackPlan({
                    ...basePlanOpts,
                    wavesMode: effectiveWavesMode,
                  });
                  const attackerFaction: FactionControllerSpec = {
                    id: swapped ? "blue" : "red",
                    username: attack.name,
                    kind: "cjs",
                    botPath: plan.bundlePath,
                    initialMemory: plan.initialMemory,
                  };
                  const factions = swapped ? [attackerFaction, defenderFaction] : [defenderFaction, attackerFaction];
                  const useVm = factions.filter((f) => f.kind === "cjs").length >= 2 || factions.some((f) => f.isOpponent);

                  scenarios.push({
                    name: `${variant.label}_${attack.name}_${mapEntry.id}`,
                    suite: "siege",
                    variantLabel: `${variant.label} vs ${attack.name}`,
                    subtitle: `${mapEntry.id} | r${actualRank} | tier ${boostTier} | sz ${size} | w=${wavesTag} | seed ${seed}${mirrored ? " | mirror" : ""}${swapped ? " | swap" : ""}`,
                    roomName: centerRoom,
                    seed,
                    maxTicks: ticks,
                    goal: "defense",
                    executionMode: useVm ? "vm" : "fast",
                    engineMode: "fast",
                    shadowEvery: opts.shadowEvery,
                    enableDecay: false,
                    rooms,
                    factions,
                    creeps: [],
                    events: plan.events,
                    reinforcements: plan.reinforcement ? [plan.reinforcement] : undefined,
                    supply: scenarioSupply,
                    stopOnCoreLost,
                    ...(safeModes !== undefined ? { safeModes } : {}),
                    unsafeOpponents: opts.unsafeOpponents,
                    matchKey,
                    mapIdLabel: mapEntry.id,
                    shapeTags: [...mapEntry.tags],
                    isHoldout,
                    entryRank: actualRank,
                    entryX: wp.x,
                    entryY: wp.y,
                    entryReason: wp.reason,
                    ...(planName === "dual-squad"
                      ? {
                          secondaryEntryRank: altRank,
                          secondaryEntryX: altWp.x,
                          secondaryEntryY: altWp.y,
                          secondaryEntryReason: altWp.reason,
                        }
                      : {}),
                  });
                }
              } else {
                const keyParts = [
                  variant.label,
                  attack.name,
                  mapEntry.id,
                  `s${seed}`,
                  `t${ticks}`,
                  `bt${boostTier}`,
                  `sz${size}`,
                  `w${wavesTag}`,
                  `sm${safeModes ?? "def"}`,
                ];
                if (stopOnCoreLost) keyParts.push("sc1");
                if (mirrored) keyParts.push("mirror");
                if (swapped) keyParts.push("swap");
                const matchKey = keyParts.join("|");
                allPlannedKeys.push(matchKey);

                const isOpp = attack.kind === "opponent" || attack.target.startsWith("opponent:");
                const oppBundle = isOpp ? cachedOpponentBundles.get(attack.name)! : resolve(attack.target);
                const attackerFaction: FactionControllerSpec = {
                  id: swapped ? "blue" : "red",
                  username: attack.name,
                  kind: "cjs",
                  botPath: oppBundle,
                  isOpponent: isOpp,
                };
                const factions = swapped ? [attackerFaction, defenderFaction] : [defenderFaction, attackerFaction];
                const useVm = factions.filter((f) => f.kind === "cjs").length >= 2 || factions.some((f) => f.isOpponent);

                scenarios.push({
                  name: `${variant.label}_${attack.name}_${mapEntry.id}`,
                  suite: "siege",
                  variantLabel: `${variant.label} vs ${attack.name}`,
                  subtitle: `${mapEntry.id} | tier ${boostTier} | sz ${size} | w=${wavesTag} | seed ${seed}${mirrored ? " | mirror" : ""}${swapped ? " | swap" : ""}`,
                  roomName: centerRoom,
                  seed,
                  maxTicks: ticks,
                  goal: "defense",
                  executionMode: useVm ? "vm" : "fast",
                  engineMode: "fast",
                  shadowEvery: opts.shadowEvery,
                  enableDecay: false,
                  rooms,
                  factions,
                  creeps: [],
                  events: [],
                  supply: scenarioSupply,
                  stopOnCoreLost,
                  ...(safeModes !== undefined ? { safeModes } : {}),
                  unsafeOpponents: opts.unsafeOpponents,
                  matchKey,
                  mapIdLabel: mapEntry.id,
                  shapeTags: [...mapEntry.tags],
                  isHoldout,
                });
              }
            }
          }
        }
      }
    }
  }

  const emittedScenarios: string[] = [];
  if (opts.emitScenariosDir) {
    const emitDir = resolve(opts.emitScenariosDir);
    mkdirSync(emitDir, { recursive: true });
    for (let i = 0; i < scenarios.length; i++) {
      const sp = scenarios[i];
      const fname = `${String(i + 1).padStart(3, "0")}_${sanitizeFileSegment(sp.matchKey ?? sp.name)}.json`;
      const outPath = join(emitDir, fname);
      writeFileSync(outPath, JSON.stringify({ schemaVersion: 1, ...sp }, null, 2), "utf8");
      emittedScenarios.push(outPath);
    }
  }

  // Point 4.7: Calibration row per unique attack-plan against weak RCL 4 tower_only base.
  const calibration: CalibrationRowResult[] = [];
  if (!opts.noCalibrationRow) {
    const uniquePlanNames = Array.from(
      new Set(
        selectedAttacks
          .filter((a) => a.kind === "attack-plan")
          .map((a) => a.target as AttackPlanName),
      ),
    ).sort();
    const calRooms = buildCalibrationBaseRooms();
    for (const planName of uniquePlanNames) {
      const weakPoints = analyzeWeakPoints(calRooms[0], { defenderId: "blue", planName, maxCandidates: 2 });
      const wp = weakPoints[0];
      const altWp = weakPoints.find((c) => c.side !== wp.side) ?? weakPoints[1] ?? wp;
      const nukePos = planName === "nuke-squad" ? pickNukeTarget(calRooms[0], "blue") : undefined;
      const positions =
        planName === "ranged-quad"
          ? (wp.quadSpawnPositions.length >= 4 * size ? wp.quadSpawnPositions.slice(0, 4 * size) : wp.spawnPositions)
          : wp.spawnPositions;
      const plan = buildAttackPlan({
        planName,
        targetRoom: "W2N2",
        ownerId: "red",
        boostTier,
        size,
        startTick: 1,
        wavesMode: { kind: "continuous" },
        entrySide: wp.side,
        secondaryEntrySide: altWp.side,
        positions,
        ...(planName === "dual-squad" ? { secondaryPositions: altWp.spawnPositions } : {}),
        ...(nukePos ? { nukePos: { x: nukePos.x, y: nukePos.y } } : {}),
        targetPos: { x: wp.x, y: wp.y },
        standPos: { x: wp.standX, y: wp.standY },
        ...(planName === "dual-squad"
          ? { secondaryTargetPos: { x: altWp.x, y: altWp.y }, secondaryStandPos: { x: altWp.standX, y: altWp.standY } }
          : {}),
        entryReason: wp.reason,
        respectSafeMode: true,
        rankedTargets: weakPoints,
        stageInNeighbor: calRooms.length > 1,
        escortBreacher: planName === "controller-attack" && !wp.reason.startsWith("exposed_controller"),
      });
      const calRes = await runMatch({
        name: `calibration_${planName}`,
        suite: "siege",
        variantLabel: `calibration vs ${planName}`,
        subtitle: "RCL 4 | 100k ramparts | 1 tower | 0 safeModes",
        roomName: "W2N2",
        seed: 1,
        maxTicks: 2500,
        goal: "defense",
        executionMode: "fast",
        engineMode: "fast",
        enableDecay: false,
        stopOnCoreLost: true,
        rooms: calRooms,
        factions: [
          { id: "blue", username: "TowerOnly", kind: "scripted", behavior: "tower_only", safeModes: 0 },
          { id: "red", username: planName, kind: "cjs", botPath: plan.bundlePath, initialMemory: plan.initialMemory },
        ],
        creeps: [],
        events: plan.events,
        reinforcements: plan.reinforcement ? [plan.reinforcement] : undefined,
        supply: { towers: "full", spawns: "full", income: { kind: "closed" } },
        safeModes: 0,
        entryRank: 1,
        entryX: wp.x,
        entryY: wp.y,
        entryReason: wp.reason,
      });
      const downgradeDelta = calRes.controllerDowngradeDelta ?? 0;
      const upgradeBlocked = calRes.controllerUpgradeBlocked ?? 0;
      let passed = false;
      let detail = "";
      if (planName === "tower-drain") {
        passed = calRes.blueTowerEnergy >= 200;
        detail = `towerEnergy=${calRes.blueTowerEnergy} (need >=200)`;
      } else if (planName === "controller-attack") {
        passed = downgradeDelta >= 1500 || upgradeBlocked > 0;
        detail = `downgradeDelta=${downgradeDelta} upgradeBlocked=${upgradeBlocked}`;
      } else {
        passed = calRes.breachTick !== null || calRes.coreLostTick !== null;
        detail = `breach=${calRes.breachTick ?? "-"} coreLost=${calRes.coreLostTick ?? "-"}`;
      }
      calibration.push({
        attack: planName,
        passed,
        breachTick: calRes.breachTick ?? null,
        coreLostTick: calRes.coreLostTick ?? null,
        towerEnergy: calRes.blueTowerEnergy,
        controllerDowngradeDelta: downgradeDelta,
        controllerUpgradeBlocked: upgradeBlocked,
        detail,
      });
    }
  }
  const failedCalAttacks = new Set(calibration.filter((c) => !c.passed).map((c) => c.attack));

  const recordPatterns = (opts.recordMatch ?? []).flatMap((p) => p.split(",")).map((s) => s.trim()).filter(Boolean);
  for (const pat of recordPatterns) {
    const plen = pat.split(":").length;
    if (plen !== 3 && plen !== 4) {
      throw new Error(`Invalid --record-match pattern '${pat}' (expected <variant>:<attack>:<seed>[:<rank>])`);
    }
  }
  const rankCountByKey = new Map<string, number>();
  for (const sp of scenarios) {
    const [vl = "", al = ""] = sp.variantLabel.split(" vs ");
    const rk = `${vl}||${al}||${sp.mapIdLabel ?? sp.roomName}||${sp.seed}`;
    rankCountByKey.set(rk, (rankCountByKey.get(rk) ?? 0) + 1);
  }
  const recordDirAbs = opts.recordDir ? resolve(opts.recordDir) : undefined;
  if (recordDirAbs) mkdirSync(recordDirAbs, { recursive: true });
  const recordedReplays: string[] = [];

  const db = new SimDatabase(dbPath);
  try {
    const completedKeys = opts.resumeDb ? db.getCompletedMatchKeys() : new Set<string>();
    const pendingScenarios = opts.resumeDb
      ? scenarios.filter((s) => !s.matchKey || !completedKeys.has(s.matchKey))
      : scenarios;
    const skippedResumed = scenarios.length - pendingScenarios.length;

    let calibratedTps: number | null = null;
    let estimatedSeconds: number | null = null;
    if (!opts.noCalibrate && pendingScenarios.length > 0) {
      const sampleSpec: ScenarioSpec = {
        ...pendingScenarios[0],
        maxTicks: Math.min(200, pendingScenarios[0].maxTicks),
        shadowEvery: 0,
      };
      const calRes = await runMatch(sampleSpec);
      calibratedTps = Math.max(1, calRes.ticksPerSec);
      const totalTicks = pendingScenarios.length * ticks;
      estimatedSeconds = Number((totalTicks / (calibratedTps * Math.max(1, workers))).toFixed(1));
      if (!opts.quiet) {
        process.stdout.write(
          `[siege-matrix] plan: ${pendingScenarios.length} matches (${skippedResumed} resumed), ${totalTicks.toLocaleString()} max ticks | cal=${calibratedTps} t/s on 1 worker | est <= ${estimatedSeconds}s across ${workers} worker(s)\n`,
        );
      }
    }

    const expId = db.createExperiment({
      name: `siege_${opts.profile ?? "custom"}_${dateStr}`,
      suite: "siege",
      executionMode: "auto",
      workers,
      config: {
        profile: opts.profile ?? "custom",
        date: dateStr,
        ticks,
        boostTier,
        size,
        waves: wavesTag,
        safeModes: safeModes ?? null,
        entryRank: entryRankOpt,
        stopOnCoreLost,
        includeHoldout,
        seeds,
      },
    });

    const recordForScenario =
      recordDirAbs || opts.recordPath
        ? (spec: ScenarioSpec) => {
            const [variantLabel = "", attackLabel = ""] = spec.variantLabel.split(" vs ");
            if (recordPatterns.length > 0) {
              const matched = recordPatterns.some((pat) =>
                matchesRecordPattern(pat, variantLabel, attackLabel, spec.seed, spec.entryRank),
              );
              if (!matched) return undefined;
            }
            const rk = `${variantLabel}||${attackLabel}||${spec.mapIdLabel ?? spec.roomName}||${spec.seed}`;
            const multiRank = (rankCountByKey.get(rk) ?? 1) > 1;
            const rankSuffix =
              spec.entryRank !== undefined && (multiRank || spec.entryRank > 1)
                ? `__r${spec.entryRank}`
                : "";
            if (recordDirAbs) {
              const file = join(
                recordDirAbs,
                `${sanitizeFileSegment(variantLabel)}__${sanitizeFileSegment(attackLabel)}__${sanitizeFileSegment(spec.mapIdLabel ?? spec.roomName)}__s${spec.seed}${rankSuffix}.jsonl`,
              );
              return { path: file };
            }
            if (opts.recordPath) {
              if (recordPatterns.length > 0 || pendingScenarios.length === 1) {
                return { path: resolve(opts.recordPath) };
              }
              const basePath = resolve(opts.recordPath);
              const stem = basePath.endsWith(".jsonl") ? basePath.slice(0, -6) : basePath;
              return {
                path: `${stem}.${sanitizeFileSegment(variantLabel)}__${sanitizeFileSegment(attackLabel)}__s${spec.seed}${rankSuffix}.jsonl`,
              };
            }
            return undefined;
          }
        : undefined;

    const batchOut = await runBatchWithPool({
      experimentId: expId,
      scenarios: pendingScenarios,
      workers,
      db,
      snapshotsDir,
      recordForScenario,
      quiet: opts.quiet,
    });
    for (const r of batchOut.results) {
      if (r.recordPath) recordedReplays.push(r.recordPath);
    }

    const allDbRows = db.getRunsByMatchKeys(allPlannedKeys);
    const allRows = allDbRows.map(rowFromDb);
    allRows.sort((a, b) => a.matchKey.localeCompare(b.matchKey));

    const invalidSpawnInsideRows = allRows.filter((r) => r.outcome === "invalid_spawn_inside");
    const rows = allRows.filter((r) => r.outcome !== "invalid_spawn_inside");

    // Variant x Attack median table
    const cellGroups = new Map<string, MatrixRow[]>();
    for (const r of rows) {
      const k = `${r.defenderLabel}||${r.attackName}`;
      const list = cellGroups.get(k);
      if (list) list.push(r);
      else cellGroups.set(k, [r]);
    }
    const cells: VariantAttackCell[] = Array.from(cellGroups.keys())
      .sort()
      .map((k) => {
        const [variant, attack] = k.split("||");
        const grp = cellGroups.get(k)!;
        const uniqueEntries = Array.from(
          new Set(
            grp
              .filter((g) => g.entryX !== null && g.entryY !== null)
              .map((g) => `${g.entryX},${g.entryY}`),
          ),
        );
        return {
          variant,
          attack,
          runs: grp.length,
          held: grp.filter(isHeldRow).length,
          breachedSurvived: grp.filter(isBreachedSurvivedRow).length,
          medianBreachTick: medianNullable(grp.map((g) => g.breachTick)),
          medianCoreLostTick: medianNullable(grp.map((g) => g.coreLostTick)),
          medianWaves: median(grp.map((g) => g.wavesSpawned)),
          medianSafeModeTicks: median(grp.map((g) => g.safeModeTicks)),
          medianTowerEnergy: median(grp.map((g) => g.blueTowerEnergy)),
          medianRepairEnergy: median(grp.map((g) => g.blueRepairEnergy)),
          medianLowestRampartHits: medianNullable(grp.map((g) => g.lowestRampartHits)),
          medianLowestLineRampartHits: medianNullable(grp.map((g) => g.lowestLineRampartHits)),
          medianLowestBuiltRampartHits: medianNullable(grp.map((g) => g.lowestBuiltRampartHits)),
          medianStructuresLost: median(grp.map((g) => g.blueStructuresLost)),
          medianAttackerCost: median(grp.map((g) => g.attackerEnergyCost)),
          entrySummary: uniqueEntries.length === 0 ? "-" : uniqueEntries.length === 1 ? uniqueEntries[0] : `${uniqueEntries.length}pts`,
          medianScore: median(grp.map((g) => g.netEfficiencyScore)),
          ...(failedCalAttacks.has(attack) ? { calibrationWarning: true } : {}),
        };
      });

    const distinctRanks = new Set(rows.map((r) => r.entryRank).filter((x): x is number => x !== null && x !== undefined));
    const rankRows: RankBreakdownRow[] = [];
    if (distinctRanks.size > 1) {
      const rankGroups = new Map<string, MatrixRow[]>();
      for (const r of rows) {
        if (r.entryRank === null || r.entryRank === undefined) continue;
        const k = `${r.defenderLabel}||${r.attackName}||${String(r.entryRank).padStart(2, "0")}`;
        const list = rankGroups.get(k);
        if (list) list.push(r);
        else rankGroups.set(k, [r]);
      }
      for (const k of Array.from(rankGroups.keys()).sort()) {
        const [variant, attack, rankStr] = k.split("||");
        const grp = rankGroups.get(k)!;
        const uniqueEntries = Array.from(
          new Set(
            grp
              .filter((g) => g.entryX !== null && g.entryY !== null)
              .map((g) => `${g.entryX},${g.entryY}`),
          ),
        );
        rankRows.push({
          variant,
          attack,
          entryRank: Number(rankStr),
          entrySummary: uniqueEntries.length === 0 ? "-" : uniqueEntries.length === 1 ? uniqueEntries[0] : `${uniqueEntries.length}pts`,
          runs: grp.length,
          held: grp.filter(isHeldRow).length,
          medianBreachTick: medianNullable(grp.map((g) => g.breachTick)),
          medianCoreLostTick: medianNullable(grp.map((g) => g.coreLostTick)),
          medianStructuresLost: median(grp.map((g) => g.blueStructuresLost)),
          medianScore: median(grp.map((g) => g.netEfficiencyScore)),
        });
      }
    }

    // Identical-overlay diagnostic (Point 4.4)
    const comparisonNotes: string[] = [];
    for (const c of cells) {
      if (c.attack === "tower-drain" && c.medianTowerEnergy < 500 && c.medianStructuresLost === 0 && c.medianBreachTick === null) {
        comparisonNotes.push(
          `${c.variant} vs tower-drain: low drain (${c.medianTowerEnergy} E) with 0 structures lost; defender held fire or refused bait.`,
        );
      }
    }
    if (variants.filter((v) => v.role === "overlay").length >= 2) {
      const sigByVariant = new Map<string, string>();
      const entriesByVariant = new Map<string, string[]>();
      for (const v of variants) {
        if (v.role !== "overlay") continue;
        const vCells = cells.filter((c) => c.variant === v.label);
        const sig = vCells
          .map(
            (c) =>
              `${c.attack}:${c.held}/${c.breachedSurvived}/${c.runs}:${c.medianBreachTick}:${c.medianCoreLostTick}:${c.medianWaves}:${c.medianTowerEnergy}:${c.medianRepairEnergy}:${c.medianLowestLineRampartHits}:${c.medianLowestBuiltRampartHits}:${c.medianStructuresLost}:${c.medianAttackerCost}:${c.medianScore}`,
          )
          .join(";");
        sigByVariant.set(v.label, sig);
        entriesByVariant.set(
          v.label,
          Array.from(new Set(rows.filter((r) => r.defenderLabel === v.label && r.entryX !== null).map((r) => `${r.entryX},${r.entryY}`))).sort(),
        );
      }
      const overlayLabels = Array.from(sigByVariant.keys()).sort();
      for (let i = 0; i < overlayLabels.length; i++) {
        for (let j = i + 1; j < overlayLabels.length; j++) {
          const a = overlayLabels[i];
          const b = overlayLabels[j];
          if (sigByVariant.get(a) !== sigByVariant.get(b)) continue;
          const bpA = overlayRoomBps.get(a);
          const bpB = overlayRoomBps.get(b);
          if (bpA && bpB) {
            const cmp = compareOverlayGeometry(bpA, bpB, "blue");
            if (cmp.identicalAll) {
              comparisonNotes.push(`${a} == ${b}: overlays are tile-identical (0 barrier diffs).`);
            } else if (cmp.identicalOuter) {
              comparisonNotes.push(
                `${a} == ${b}: identical outer barrier line (${cmp.outerCountA} outer tiles); ${cmp.interiorDiffCount} interior-only diff(s) [${cmp.sampleInteriorDiffs.join(", ")}].`,
              );
            } else {
              const pts = entriesByVariant.get(a)?.join("/") || "-";
              comparisonNotes.push(
                `${a} == ${b}: ${cmp.outerDiffCount} outer diff(s) exist [${cmp.sampleOuterDiffs.join(", ")}], but both shared attacked spot(s) ${pts} across ${seedCount} seed(s).`,
              );
            }
          } else {
            comparisonNotes.push(`${a} == ${b}: produced identical summary rows across all attacks.`);
          }
        }
      }
    }

    // Per-shape-tag table
    const tagGroups = new Map<string, MatrixRow[]>();
    for (const r of rows) {
      for (const tag of r.shapeTags) {
        const list = tagGroups.get(tag);
        if (list) list.push(r);
        else tagGroups.set(tag, [r]);
      }
    }
    const shapeTags: ShapeTagRow[] = Array.from(tagGroups.keys())
      .sort()
      .map((tag) => {
        const grp = tagGroups.get(tag)!;
        const breaches = grp.map((g) => g.breachTick).filter((b): b is number => b !== null);
        return {
          tag,
          runs: grp.length,
          held: grp.filter(isHeldRow).length,
          breachedSurvived: grp.filter(isBreachedSurvivedRow).length,
          medianScore: median(grp.map((g) => g.netEfficiencyScore)),
          worstScore: Math.min(...grp.map((g) => g.netEfficiencyScore)),
          medianStructuresLost: median(grp.map((g) => g.blueStructuresLost)),
          worstStructuresLost: Math.max(...grp.map((g) => g.blueStructuresLost)),
          earliestBreachTick: breaches.length > 0 ? Math.min(...breaches) : null,
        };
      });

    const tuningRows = rows.filter((r) => !r.isHoldout);
    const holdoutRows = rows.filter((r) => r.isHoldout);
    const holdoutSplit = {
      tuning: {
        runs: tuningRows.length,
        held: tuningRows.filter(isHeldRow).length,
        breachedSurvived: tuningRows.filter(isBreachedSurvivedRow).length,
        medianScore: median(tuningRows.map((r) => r.netEfficiencyScore)),
      },
      holdout: {
        runs: holdoutRows.length,
        held: holdoutRows.filter(isHeldRow).length,
        breachedSurvived: holdoutRows.filter(isBreachedSurvivedRow).length,
        medianScore: median(holdoutRows.map((r) => r.netEfficiencyScore)),
      },
    };

    let candidateVsPrev: SiegeMatrixSummary["candidateVsPrev"];
    if (opts.candidatePath && opts.prevPath) {
      const byTuple = new Map<string, { cand?: MatrixRow; prev?: MatrixRow }>();
      for (const r of rows) {
        const tk = `${r.attackName}|${r.mapId}|${r.seed}|r${r.entryRank ?? 1}`;
        const slot = byTuple.get(tk) ?? {};
        if (r.defenderLabel === "candidate") slot.cand = r;
        else if (r.defenderLabel === "prev") slot.prev = r;
        byTuple.set(tk, slot);
      }
      candidateVsPrev = [];
      for (const tk of Array.from(byTuple.keys()).sort()) {
        const { cand, prev } = byTuple.get(tk)!;
        if (!cand || !prev) continue;
        candidateVsPrev.push({
          attack: cand.attackName,
          mapId: cand.mapId,
          seed: cand.seed,
          candidateScore: cand.netEfficiencyScore,
          prevScore: prev.netEfficiencyScore,
          deltaScore: Number((cand.netEfficiencyScore - prev.netEfficiencyScore).toFixed(2)),
          candidateWinner: cand.winner,
          prevWinner: prev.winner,
        });
      }
    }

    const totalBotErrors = batchOut.results.reduce((a, r) => a + r.botErrors.length, 0);
    const totalRuleDiffs = batchOut.results.reduce((a, r) => a + r.ruleDiffsCount, 0);
    const singleMapId = selectedMaps.length === 1 ? selectedMaps[0].id : null;
    const singleMapTags = selectedMaps.length === 1 ? [...selectedMaps[0].tags] : undefined;
    const tableText = formatMatrixTable(
      cells,
      shapeTags,
      holdoutSplit,
      candidateVsPrev,
      calibration,
      comparisonNotes,
      {
        invalidSpawnInsideCount: invalidSpawnInsideRows.length,
        invalidSpawnInsideRows,
        singleMapId,
        singleMapTags,
        recordedReplays,
        ...(rankRows.length > 0 ? { rankRows } : {}),
      },
    );

    const summary: SiegeMatrixSummary = {
      profile: opts.profile ?? "custom",
      date: dateStr,
      totalPlanned: scenarios.length,
      skippedResumed,
      executed: pendingScenarios.length,
      dbPath,
      snapshotsDir,
      invalidSpawnInsideCount: invalidSpawnInsideRows.length,
      invalidSpawnInsideRows,
      recordedReplays,
      ...(emittedScenarios.length > 0 ? { emittedScenarios } : {}),
      estimate: {
        matches: pendingScenarios.length,
        totalTicks: pendingScenarios.length * ticks,
        calibratedTps,
        estimatedSeconds,
      },
      calibration,
      cells,
      ...(rankRows.length > 0 ? { rankRows } : {}),
      shapeTags,
      holdoutSplit,
      comparisonNotes,
      ...(candidateVsPrev ? { candidateVsPrev } : {}),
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
