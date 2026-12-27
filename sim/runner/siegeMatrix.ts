// sim/runner/siegeMatrix.ts — Configurable siege-matrix runner with profiles, date rotation,
// holdout split, mirroring/seat swap, calibration ETA, resume, SQLite merge, and summary tables.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { SimDatabase, mergeDatabases } from "../db/database.ts";
import { loadBaseStamp, loadRampartOverlay, applyBaseStampAndOverlays } from "../maps/baseStamp.ts";
import { mirrorRoomBlueprint } from "../maps/mapGenerator.ts";
import { DEFAULT_MAP_POOL_PATH, loadMapPool, resolveMapFromPool, type MapPoolEntry } from "../maps/pool.ts";
import { buildAttackPlan, isAttackPlanName, type AttackPlanName, type BoostTier } from "../scenarios/attackPlans.ts";
import type { DefenderSupplySpec, FactionControllerSpec, ScenarioSpec } from "../scenarios/types.ts";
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
  poolPath?: string;
  mapPoolPath?: string;
  terrainDir?: string;
  mapIds?: string[];
  holdout?: boolean;
  resumeDb?: string;
  outDir?: string;
  dbPath?: string;
  snapshotsDir?: string;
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
  coreLostTick: number | null;
  lowestRampartHits: number | null;
  blueTowerEnergy: number;
  blueRepairEnergy: number;
  spawnEnergySpent: number;
  blueStructuresLost: number;
  safeModesUsed: number;
  attackerLosses: number;
  attackerEnergyCost: number;
  defenderCpuAvg: number;
  defenderCpuMax: number;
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
  medianBreachTick: number | null;
  medianTowerEnergy: number;
  medianStructuresLost: number;
  medianAttackerCost: number;
  medianScore: number;
}

export interface ShapeTagRow {
  tag: string;
  runs: number;
  held: number;
  medianScore: number;
  worstScore: number;
  medianStructuresLost: number;
  worstStructuresLost: number;
  earliestBreachTick: number | null;
}

export interface SiegeMatrixSummary {
  profile: string;
  date: string;
  totalPlanned: number;
  skippedResumed: number;
  executed: number;
  dbPath: string;
  snapshotsDir: string;
  estimate: {
    matches: number;
    totalTicks: number;
    calibratedTps: number | null;
    estimatedSeconds: number | null;
  };
  cells: VariantAttackCell[];
  shapeTags: ShapeTagRow[];
  holdoutSplit: {
    tuning: { runs: number; held: number; medianScore: number };
    holdout: { runs: number; held: number; medianScore: number };
  };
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
    coreLostTick: r.core_lost_tick ?? null,
    lowestRampartHits: r.lowest_rampart_hits ?? null,
    blueTowerEnergy: Number(r.blue_tower_energy ?? 0),
    blueRepairEnergy: Number(r.blue_repair_energy ?? 0),
    spawnEnergySpent: Number(r.spawn_energy_spent ?? 0),
    blueStructuresLost: Number(r.blue_structures_lost ?? 0),
    safeModesUsed: Number(r.safe_modes_used ?? 0),
    attackerLosses: Number(r.attacker_losses ?? 0),
    attackerEnergyCost: Number(attCost.energy ?? 0),
    defenderCpuAvg: Number(r.defender_cpu_avg ?? 0),
    defenderCpuMax: Number(r.defender_cpu_max ?? 0),
    netEfficiencyScore: Number(r.net_efficiency_score ?? 0),
    ticksRun: Number(r.ticks_run ?? 0),
    botErrorsCount: errCount,
    ruleDiffsCount: Number(r.rule_diffs_count ?? 0),
  };
}

function formatMatrixTable(
  cells: VariantAttackCell[],
  shapeRows: ShapeTagRow[],
  holdoutSplit: SiegeMatrixSummary["holdoutSplit"],
  candPrev?: SiegeMatrixSummary["candidateVsPrev"],
): string {
  const lines: string[] = [];
  lines.push("Variant x Attack (median over seeds):");
  lines.push(
    `  ${"Variant".padEnd(20)} ${"Attack".padEnd(18)} ${"Held".padEnd(7)} ${"Breach".padEnd(8)} ${"TowerE".padEnd(9)} ${"Lost".padEnd(6)} ${"AtkCost".padEnd(9)} Score`,
  );
  for (const c of cells) {
    lines.push(
      `  ${c.variant.slice(0, 20).padEnd(20)} ${c.attack.slice(0, 18).padEnd(18)} ${`${c.held}/${c.runs}`.padEnd(7)} ${String(c.medianBreachTick ?? "-").padEnd(8)} ${String(c.medianTowerEnergy).padEnd(9)} ${String(c.medianStructuresLost).padEnd(6)} ${String(c.medianAttackerCost).padEnd(9)} ${c.medianScore}`,
    );
  }
  if (shapeRows.length > 0) {
    lines.push("\nPer Shape Tag:");
    lines.push(
      `  ${"Tag".padEnd(22)} ${"Held".padEnd(7)} ${"MedScore".padEnd(10)} ${"WorstScore".padEnd(11)} ${"MedLost".padEnd(8)} ${"WorstLost".padEnd(10)} FirstBreach`,
    );
    for (const s of shapeRows) {
      lines.push(
        `  ${s.tag.padEnd(22)} ${`${s.held}/${s.runs}`.padEnd(7)} ${String(s.medianScore).padEnd(10)} ${String(s.worstScore).padEnd(11)} ${String(s.medianStructuresLost).padEnd(8)} ${String(s.worstStructuresLost).padEnd(10)} ${s.earliestBreachTick ?? "-"}`,
      );
    }
  }
  lines.push("\nTuning vs Holdout:");
  lines.push(
    `  tuning : held ${holdoutSplit.tuning.held}/${holdoutSplit.tuning.runs} | medianScore=${holdoutSplit.tuning.medianScore}`,
  );
  lines.push(
    `  holdout: held ${holdoutSplit.holdout.held}/${holdoutSplit.holdout.runs} | medianScore=${holdoutSplit.holdout.medianScore}`,
  );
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
    let candidates = mapPool.entries.filter((m) => includeHoldout || !m.holdout);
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

  // Build design variants: either rampart overlays, candidate vs prev bots, or single default defender.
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

  // Pre-resolve any `opponent:` targets & assert containment once up front.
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

  for (const variant of variants) {
    for (const attack of selectedAttacks) {
      for (const mapEntry of selectedMaps) {
        for (const seed of seeds) {
          const variantsMirror = opts.mirror ? [false, true] : [false];
          const variantsSwap = opts.swapSeats && attack.kind !== "attack-plan" ? [false, true] : [false];
          for (const mirrored of variantsMirror) {
            for (const swapped of variantsSwap) {
              const keyParts = [
                variant.label,
                attack.name,
                mapEntry.id,
                `s${seed}`,
                `t${ticks}`,
                `bt${boostTier}`,
                `sz${size}`,
              ];
              if (mirrored) keyParts.push("mirror");
              if (swapped) keyParts.push("swap");
              const matchKey = keyParts.join("|");
              allPlannedKeys.push(matchKey);

              let rooms;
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

              const defenderFaction: FactionControllerSpec = variant.defenderBotPath
                ? {
                    id: swapped ? "red" : "blue",
                    username: variant.label,
                    kind: "cjs",
                    botPath: resolve(variant.defenderBotPath),
                  }
                : {
                    id: swapped ? "red" : "blue",
                    username: "TowerOnly",
                    kind: "scripted",
                    behavior: "tower_only",
                  };

              let attackerFaction: FactionControllerSpec;
              let events: ScenarioSpec["events"] = [];
              if (attack.kind === "attack-plan") {
                const terr = rooms[0]?.terrainEncoded ?? "";
                const sideOpen = (s: "left" | "right" | "top" | "bottom"): boolean => {
                  if (terr.length < 2500) return true;
                  for (let k = 1; k < 49; k++) {
                    const ch =
                      s === "top" ? terr[k] :
                      s === "bottom" ? terr[49 * 50 + k] :
                      s === "left" ? terr[k * 50] :
                      terr[k * 50 + 49];
                    if (ch !== "1" && ch !== "3") return true;
                  }
                  return false;
                };
                const pref: Array<"left" | "right" | "top" | "bottom"> = mirrored
                  ? ["right", "bottom", "left", "top"]
                  : ["left", "top", "right", "bottom"];
                const openSides = pref.filter(sideOpen);
                const chosenSide = openSides[0] ?? (mirrored ? "right" : "left");
                const oppMap: Record<"left" | "right" | "top" | "bottom", "left" | "right" | "top" | "bottom"> = {
                  left: "right",
                  right: "left",
                  top: "bottom",
                  bottom: "top",
                };
                const secondarySide =
                  openSides.includes(oppMap[chosenSide])
                    ? oppMap[chosenSide]
                    : (openSides[1] ?? chosenSide);
                const plan = buildAttackPlan({
                  planName: attack.target as AttackPlanName,
                  targetRoom: centerRoom,
                  ownerId: swapped ? "blue" : "red",
                  boostTier,
                  size,
                  startTick: 1,
                  waves: 1,
                  entrySide: chosenSide,
                  secondaryEntrySide: secondarySide,
                });
                attackerFaction = {
                  id: swapped ? "blue" : "red",
                  username: attack.name,
                  kind: "cjs",
                  botPath: plan.bundlePath,
                  initialMemory: plan.initialMemory,
                };
                events = plan.events;
              } else {
                const isOpp = attack.kind === "opponent" || attack.target.startsWith("opponent:");
                const oppBundle = isOpp ? cachedOpponentBundles.get(attack.name)! : resolve(attack.target);
                attackerFaction = {
                  id: swapped ? "blue" : "red",
                  username: attack.name,
                  kind: "cjs",
                  botPath: oppBundle,
                  isOpponent: isOpp,
                };
              }

              const isHoldout = Boolean(mapEntry.holdout || attack.holdout);
              const factions = swapped ? [attackerFaction, defenderFaction] : [defenderFaction, attackerFaction];
              const useVm = factions.filter((f) => f.kind === "cjs").length >= 2 || factions.some((f) => f.isOpponent);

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

              scenarios.push({
                name: `${variant.label}_${attack.name}_${mapEntry.id}`,
                suite: "siege",
                variantLabel: `${variant.label} vs ${attack.name}`,
                subtitle: `${mapEntry.id} | tier ${boostTier} | seed ${seed}${mirrored ? " | mirror" : ""}${swapped ? " | swap" : ""}`,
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
                events,
                supply: scenarioSupply,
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
        includeHoldout,
        seeds,
      },
    });

    const batchOut = await runBatchWithPool({
      experimentId: expId,
      scenarios: pendingScenarios,
      workers,
      db,
      snapshotsDir,
      quiet: opts.quiet,
    });

    const allDbRows = db.getRunsByMatchKeys(allPlannedKeys);
    const rows = allDbRows.map(rowFromDb);
    rows.sort((a, b) => a.matchKey.localeCompare(b.matchKey));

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
        return {
          variant,
          attack,
          runs: grp.length,
          held: grp.filter((g) => g.winner === "blue").length,
          medianBreachTick: medianNullable(grp.map((g) => g.breachTick)),
          medianTowerEnergy: median(grp.map((g) => g.blueTowerEnergy)),
          medianStructuresLost: median(grp.map((g) => g.blueStructuresLost)),
          medianAttackerCost: median(grp.map((g) => g.attackerEnergyCost)),
          medianScore: median(grp.map((g) => g.netEfficiencyScore)),
        };
      });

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
          held: grp.filter((g) => g.winner === "blue").length,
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
        held: tuningRows.filter((r) => r.winner === "blue").length,
        medianScore: median(tuningRows.map((r) => r.netEfficiencyScore)),
      },
      holdout: {
        runs: holdoutRows.length,
        held: holdoutRows.filter((r) => r.winner === "blue").length,
        medianScore: median(holdoutRows.map((r) => r.netEfficiencyScore)),
      },
    };

    let candidateVsPrev: SiegeMatrixSummary["candidateVsPrev"];
    if (opts.candidatePath && opts.prevPath) {
      const byTuple = new Map<string, { cand?: MatrixRow; prev?: MatrixRow }>();
      for (const r of rows) {
        const tk = `${r.attackName}|${r.mapId}|${r.seed}`;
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
    const tableText = formatMatrixTable(cells, shapeTags, holdoutSplit, candidateVsPrev);

    const summary: SiegeMatrixSummary = {
      profile: opts.profile ?? "custom",
      date: dateStr,
      totalPlanned: scenarios.length,
      skippedResumed,
      executed: pendingScenarios.length,
      dbPath,
      snapshotsDir,
      estimate: {
        matches: pendingScenarios.length,
        totalTicks: pendingScenarios.length * ticks,
        calibratedTps,
        estimatedSeconds,
      },
      cells,
      shapeTags,
      holdoutSplit,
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
