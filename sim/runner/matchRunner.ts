// sim/runner/matchRunner.ts — Executes a single ScenarioSpec deterministically.
// Supports --engine fast|reference, --shadow N differential checking against
// @screeps/engine@4.4.4, --cpu model|wall, and ~100-tick batched watchdogs (U2).

import { createHash } from "node:crypto";
import { mkdirSync, existsSync, writeFileSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import {
  calcBodyCost,
  createEmptyDeliveredBreakdown,
  createFactionState,
  createWorldState,
  getStructureMaxHits,
  getStructureStoreCapacity,
  isFriendly,
  isIndestructibleStructure,
  spawnCreepRecord,
  type CombatBeam,
  type CreepDamageHistoryTick,
  type CreepDeathCause,
  type CreepDeathRecord,
  type EnergyDeliveredBreakdown,
  type StructureState,
  type WorldState,
} from "../engine/worldState.ts";
import { getAdjacentRoomName, getRoomLinearDistance } from "../engine/coords.ts";
import { resolveForeignSegments, resolveTick } from "../engine/tickResolver.ts";
import type { CpuMode } from "../engine/apiFactory.ts";
import { CPU_MODEL_VERSION } from "../engine/cpuModel.ts";
import { isUsingPathfinderFallback } from "../engine/pathfinder.ts";
import {
  buildWorldStateHashPayload,
  captureWorldSnapshot,
  computeWorldStateHash,
  loadSnapshotFile,
  restoreWorldSnapshot,
  saveSnapshotFile,
  type WorldSnapshot,
} from "../engine/snapshot.ts";
import { extractMeasures } from "../scenarios/loader.ts";
import { expandBodySpec } from "../scenarios/bodySpec.ts";
import {
  applyInterRoomMoves,
  applyRefereeObjectsToWorld,
  diffRoomStates,
  extractRefereeBeams,
  getLastRefereeEventLog,
  runRefereeMarketTick,
  runRefereePowerTick,
  runRefereeTickForRoom,
  type InterRoomMove,
  type RuleDiff,
} from "../referee/converter.ts";
import {
  createMatchedNeighborBlueprint,
  exportRoomBlueprint,
  loadRoomBlueprint,
  stitchAdjacentPinnedRooms,
  validateWorldIntegrity,
  type TerrainStitchReport,
} from "../maps/mapGenerator.ts";
import { DEFAULT_MAP_POOL_PATH, loadMapPool, resolveMapFromPool, type LoadedMapPool } from "../maps/pool.ts";
import {
  applyBaseStampAndOverlays,
  loadBaseStamp,
  loadRampartOverlay,
  type BaseStampCreepInput,
  type SkippedStampStructure,
} from "../maps/baseStamp.ts";
import { computeDefenderInteriorMask, computeOutsideReachableForWorld } from "../maps/reachability.ts";
import {
  applyDefenderSupply,
  EventScheduler,
  type AttackerSupplyCost,
  type ConsoleEventResult,
} from "./events.ts";
import { MatchRecorder, type RecordOptions } from "./recorder.ts";
import {
  DEFAULT_WATCHDOG_MS,
  FastRealmDriver,
  VmSandboxDriver,
  ScriptedActorDriver,
  mergeCreepMemoryIntoRaw,
  resolveExecutionMode,
  runTicksWithWatchdog,
  type BotDriver,
  type ResolvedExecutionMode,
  type TickRunResult,
} from "../runtime/botDrivers.ts";
import { assertOpponentContainment } from "../runtime/containment.ts";
import { IsolatedSeatDriver } from "../runtime/isolatedSeatDriver.ts";
import {
  extractCameraFrame,
  renderRoomPng,
  renderRoomSvg,
  type CameraFrame,
} from "../visuals/renderer.ts";
import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import type { EngineMode, OpponentRunMeta, ScenarioSpec, SeatSpawnSpec, SeatStructureSpec } from "../scenarios/types.ts";

export interface SavedSnapshot {
  tick: number;
  roomName: string;
  label: string;
  pngPath: string;
  svgPath: string;
}

export interface SeatStampSummary {
  seatId: string;
  roomName: string;
  baseFile?: string;
  rcl: number;
  structureCounts: Record<string, number>;
  skippedCount: number;
  skippedByType: Record<string, number>;
  skippedStructures: SkippedStampStructure[];
}

export interface StampedLoadInfo {
  mapId: string;
  centerRoom: string;
  rcl: number;
  baseFile: string;
  overlayNames: string[];
  overlayFiles: string[];
  structureCounts: Record<string, number>;
  skippedCount?: number;
  skippedByType?: Record<string, number>;
  skippedStructures?: SkippedStampStructure[];
}

export interface DefenderCpuSummary {
  mean: number;
  p95: number;
  worst: number;
  avgModel: number;
  p95Model: number;
  maxModel: number;
  avgWall: number;
  p95Wall: number;
  maxWall: number;
}

export interface SeatCpuSummary {
  mode: CpuMode;
  limit: number;
  initialBucket: number;
  finalBucket: number;
  minBucket: number;
  mean: number;
  p95: number;
  worst: number;
  meanModel: number;
  p95Model: number;
  worstModel: number;
  meanWall: number;
  p95Wall: number;
  worstWall: number;
  tickLimitExceededTicks: number;
}

export interface TileSamplePoint {
  tick: number;
  hits: number;
}

export interface RoomEnergySamplePoint {
  tick: number;
  storage: number;
  terminal: number;
  spawns: number;
  extensions: number;
  towers: number;
}

export interface RoomEconomyPeriodRow {
  roomName: string;
  seatId: string;
  ownerId: string;
  periodStart: number;
  periodEnd: number;
  energyHarvested: number;
  energyDelivered: number;
  deliveredTo: EnergyDeliveredBreakdown;
  energyPickedUp: number;
  spawnEnergySpent: number;
  buildEnergySpent: number;
  upgradeEnergySpent: number;
  repairEnergySpent: number;
  storageEnergy: number;
  storageTotal: number;
  storageContents: Record<string, number>;
  creepCount: number;
}

export function formatRoomEconomyTable(rows: RoomEconomyPeriodRow[]): string {
  if (!rows || rows.length === 0) return "";
  const cols = ["room", "seat", "owner", "period", "harvest", "delivered", "deliv(sp/ex/tw/st/tm/lk)", "pickedUp", "spawn", "build", "upgrade", "repair", "storageE", "storageTot", "creeps"];
  const body = rows.map((r) => {
    const d = r.deliveredTo ?? createEmptyDeliveredBreakdown();
    return [
      r.roomName,
      r.seatId,
      r.ownerId,
      `${r.periodStart}-${r.periodEnd}`,
      String(r.energyHarvested),
      String(r.energyDelivered),
      `${d.spawn}/${d.extension}/${d.tower}/${d.storage}/${d.terminal}/${d.link}`,
      String(r.energyPickedUp),
      String(r.spawnEnergySpent),
      String(r.buildEnergySpent),
      String(r.upgradeEnergySpent),
      String(r.repairEnergySpent),
      String(r.storageEnergy),
      String(r.storageTotal),
      String(r.creepCount),
    ];
  });
  const widths = cols.map((c, i) => Math.max(c.length, ...body.map((b) => b[i].length), 4));
  const lines = ["Room economy periods:"];
  lines.push("  " + cols.map((c, i) => c.padEnd(widths[i])).join("  "));
  for (const b of body) {
    lines.push("  " + b.map((v, i) => v.padEnd(widths[i])).join("  "));
  }
  return lines.join("\n");
}

export interface SeatCpuPeriodRow {
  seatId: string;
  periodStart: number;
  periodEnd: number;
  ticks: number;
  mode: CpuMode;
  mean: number;
  p95: number;
  worst: number;
  meanModel: number;
  p95Model: number;
  worstModel: number;
  meanWall: number;
  p95Wall: number;
  worstWall: number;
  minBucket: number;
  tickLimitExceededTicks: number;
}

export function formatSeatCpuPeriodsTable(rows: SeatCpuPeriodRow[]): string {
  if (!rows || rows.length === 0) return "";
  const cols = ["seat", "period", "ticks", "mode", "mean", "p95", "worst", "model(m/p95/w)", "wallMs(m/p95/w)", "minBucket", "overLim"];
  const body = rows.map((r) => [
    r.seatId,
    `${r.periodStart}-${r.periodEnd}`,
    String(r.ticks),
    r.mode,
    r.mean.toFixed(4),
    r.p95.toFixed(4),
    r.worst.toFixed(4),
    `${r.meanModel.toFixed(2)}/${r.p95Model.toFixed(2)}/${r.worstModel.toFixed(2)}`,
    `${r.meanWall.toFixed(2)}/${r.p95Wall.toFixed(2)}/${r.worstWall.toFixed(2)}`,
    String(r.minBucket),
    String(r.tickLimitExceededTicks),
  ]);
  const widths = cols.map((c, i) => Math.max(c.length, ...body.map((b) => b[i].length), 4));
  const lines = ["Seat CPU periods:"];
  lines.push("  " + cols.map((c, i) => c.padEnd(widths[i])).join("  "));
  for (const b of body) {
    lines.push("  " + b.map((v, i) => v.padEnd(widths[i])).join("  "));
  }
  return lines.join("\n");
}

export interface MatchSamples {
  every: number;
  firstTileLostTick: Record<string, number | null>;
  tileHits: Record<string, TileSamplePoint[]>;
  energyOverTime: Record<string, RoomEnergySamplePoint[]>;
  economyPeriods: RoomEconomyPeriodRow[];
  economyByRoom: Record<string, RoomEconomyPeriodRow[]>;
  cpuPeriods: SeatCpuPeriodRow[];
  cpuPeriodsBySeat: Record<string, SeatCpuPeriodRow[]>;
}

export interface SeatSiegeStats {
  seatId: string;
  username: string;
  roomName?: string;
  ownedRooms: string[];
  rclReached: number;
  rclProgress: number;
  energyHarvested: number;
  ownEnergyHarvested: number;
  remoteEnergyHarvested: number;
  mineralsHarvested: number;
  structuresLost: number;
  structuresLostByType: Record<string, number>;
  firstLostTickByType: Record<string, number>;
  lowestRampartHits: number | null;
  rampartsInitial: number;
  rampartsRemaining: number;
  towerEnergySpent: number;
  towerAttackEnergy: number;
  towerHealEnergy: number;
  towerRepairEnergy: number;
  repairEnergySpent: number;
  creepBodyEnergyCost: number;
  creepBoostMineralCost: number;
  creepSpawnEnergySpent: number;
  creepsSpawned: number;
  creepsLost: number;
  creepsKilled: number;
  creepsExpired: number;
  creepsRecycled: number;
  damageDealt: number;
  damageDealtCreeps: number;
  damageDealtStructures: number;
  damageTaken: number;
  healingDone: number;
  safeModesUsed: number;
  safeModeTicks: number;
  spawnsInitial: number;
  spawnsRemaining: number;
  coreLostTick: number | null;
  firstCoreLostType?: string | null;
  spawnLostTick?: number | null;
  allSpawnsLostTick?: number | null;
  storageLostTick?: number | null;
  terminalLostTick?: number | null;
  lastTowerLostTick?: number | null;
  breachTick: number | null;
  borderBounces: number;
  spawnBusyTicks: number;
  ordersCount: number;
  memoryBytesLast: number;
  avgModelCpu: number;
  p95ModelCpu: number;
  worstModelCpu: number;
  avgWallMs: number;
  p95WallMs: number;
  worstWallMs: number;
  p95Cpu: number;
  worstCpu: number;
  cpuLimit: number;
  finalBucket: number;
  minBucket: number;
  tickLimitExceededTicks: number;
  cpu: SeatCpuSummary;
  opponent?: OpponentRunMeta;
  botErrorsCount: number;
}

export interface MatchResult {
  scenarioName: string;
  suite: string;
  variantLabel: string;
  roomName: string;
  seed: number;
  executionMode: ResolvedExecutionMode;
  engineMode: EngineMode;
  cpuModelVersion: string;
  ticksRun: number;
  startTick?: number;
  durationMs: number;
  ticksPerSec: number;
  botTimeMs: number;
  engineTimeMs: number;
  winner: string;
  outcome: string;
  terminationReason: string;
  failureDiagnosis: string;
  stateHash: string;
  stateHashPayload?: Record<string, any>;
  roomsLoaded: number;
  roomsLoadedNames: string[];
  blueBodyCost: number;
  blueBoostCost: number;
  blueTowerEnergy: number;
  blueTowerAttackEnergy: number;
  blueTowerHealEnergy: number;
  blueTowerRepairEnergy: number;
  blueRepairEnergy: number;
  blueEnergyHarvested: number;
  ownEnergyHarvested: number;
  remoteEnergyHarvested: number;
  blueMineralsHarvested: number;
  blueDamageDealt: number;
  blueDamageTaken: number;
  blueHealingDone: number;
  blueStructuresLost: number;
  redBodyCost: number;
  redDamageDealt: number;
  borderBounces: number;
  spawnBusyTicks: number;
  ordersCount: number;
  memoryBytesLast: number;
  netEfficiencyScore: number;
  rclReached: number;
  rclProgress: number;
  avgCpuMs: number;
  avgModelCpu: number;
  avgWallMs: number;
  p95CpuMs: number;
  worstCpuMs: number;
  cpuBySeat: Record<string, SeatCpuSummary>;
  opponents?: Record<string, OpponentRunMeta>;
  nonDeterministic: boolean;
  pathfinderFallback: boolean;
  ruleDiffs: RuleDiff[];
  ruleDiffsCount: number;
  botConsoleLogs: Array<{ tick: number; level: string; text: string; seat?: string }>;
  botConsoleLogsBySeat: Record<string, { lines: Array<{ tick: number; level: string; text: string }>; dropped: number }>;
  botConsoleDropped: number;
  botErrors: Array<{ tick: number; message: string; stack?: string }>;
  notifyCalls: Array<{ tick: number; message: string; groupInterval?: number }>;
  finalStatsJson: string;
  timeseries: Array<{ tick: number; metrics: Record<string, any> }>;
  snapshots: SavedSnapshot[];
  errors: string[];
  attackerSupplyCost?: AttackerSupplyCost;
  remoteEnergyDelivered?: number;
  consoleResults?: ConsoleEventResult[];
  loadedStamp?: StampedLoadInfo;
  stampedSeats?: SeatStampSummary[];
  terrainStitches?: TerrainStitchReport[];
  seatStats: Record<string, SeatSiegeStats>;
  deaths: CreepDeathRecord[];
  recordPath?: string;
  breachTick?: number | null;
  coreLostTick?: number | null;
  firstCoreLostType?: string | null;
  spawnLostTick?: number | null;
  allSpawnsLostTick?: number | null;
  storageLostTick?: number | null;
  terminalLostTick?: number | null;
  lastTowerLostTick?: number | null;
  structuresLostByType?: Record<string, number>;
  firstLostTickByType?: Record<string, number>;
  finalStorageEnergy?: number;
  finalSpawnEnergy?: number;
  finalTowerEnergy?: number;
  minStorageEnergy?: number | null;
  minSpawnEnergy?: number | null;
  minTowerEnergy?: number | null;
  samples?: MatchSamples;
  roomEconomy?: RoomEconomyPeriodRow[];
  cpuPeriods?: SeatCpuPeriodRow[];
  warmupTicks?: number;
  lowestRampartHits?: number | null;
  lowestLineRampartHits?: number | null;
  lowestBuiltRampartHits?: number | null;
  spawnEnergySpent?: number;
  safeModesUsed?: number;
  attackerLosses?: number;
  defenderCpu?: DefenderCpuSummary;
  matchKey?: string | null;
  mapId?: string | null;
  shapeTags?: string[];
  isHoldout?: boolean;
  safeModeTicks?: number;
  firstRampartLostTick?: number | null;
  firstLineRampartLostTick?: number | null;
  invalidSpawnInside?: boolean;
  invalidSpawnInsideDetail?: string | null;
  entryRank?: number | null;
  entryX?: number | null;
  entryY?: number | null;
  entryReason?: string | null;
  secondaryEntryRank?: number | null;
  secondaryEntryX?: number | null;
  secondaryEntryY?: number | null;
  secondaryEntryReason?: string | null;
  controllerDowngradeDelta?: number;
  controllerUpgradeBlocked?: number;
  containmentLevel: string;
  savedStatePath?: string;
  measuredValues?: Record<string, any>;
}

export interface RunMatchOptions {
  workerId?: number;
  runIndex?: number;
  totalRuns?: number;
  snapshotEvery?: number;
  snapshotsDir?: string;
  record?: RecordOptions;
  onCameraFrame?: (frame: CameraFrame) => void;
  liveFrameInterval?: number;
}

function p95(samples: number[]): number {
  if (samples.length === 0) return 0;
  const s = samples.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
}

function calcBoostCountCost(body: string[], boosts?: Record<string, string>): number {
  if (!boosts) return 0;
  let total = 0;
  for (const part of body) {
    if (boosts[part]) total += C.LAB_BOOST_MINERAL;
  }
  return total;
}

function computeInteriorMask(world: WorldState, roomName: string, defenderId: string): { mask: Uint8Array; hasInterior: boolean } {
  const r = computeDefenderInteriorMask(world, roomName, defenderId);
  return { mask: r.interior, hasInterior: r.hasInterior };
}

function cloneActiveRoomsForShadow(
  w: WorldState,
  roomNames: Set<string>,
): { clone: WorldState; preCreepsByRoom: Map<string, Set<string>> } {
  const c = createWorldState(w.seed, w.config);
  c.time = w.time;
  for (const [k, f] of Object.entries(w.factions)) {
    c.factions[k] = { ...f, observedRoomsNextTick: new Set() };
  }
  const preCreepsByRoom = new Map<string, Set<string>>();
  for (const rn of roomNames) {
    const r = w.rooms[rn];
    if (r) c.rooms[rn] = { ...r, terrain: r.terrain, eventLog: [], visuals: {} };
    preCreepsByRoom.set(rn, new Set());
  }
  for (const [id, cr] of Object.entries(w.creeps)) {
    if (roomNames.has(cr.pos.roomName)) {
      c.creeps[id] = { ...cr, pos: { ...cr.pos }, body: cr.body.map((p) => ({ ...p })), store: { ...cr.store }, effects: cr.effects.map((e) => ({ ...e })) };
      preCreepsByRoom.get(cr.pos.roomName)!.add(id);
    }
  }
  for (const [id, pc] of Object.entries(w.powerCreeps)) {
    if (pc.pos && roomNames.has(pc.pos.roomName)) {
      const powersCopy: Record<number, { level: number; cooldown: number }> = {};
      for (const pw of Object.keys(pc.powers)) {
        const k = Number(pw);
        powersCopy[k] = { ...pc.powers[k] };
      }
      c.powerCreeps[id] = {
        ...pc,
        pos: { ...pc.pos },
        store: { ...pc.store },
        powers: powersCopy,
        effects: pc.effects.map((e) => ({ ...e })),
      };
    }
  }
  for (const [id, s] of Object.entries(w.structures)) {
    if (roomNames.has(s.pos.roomName)) {
      c.structures[id] = {
        ...s, pos: { ...s.pos }, store: { ...s.store }, effects: s.effects.map((e) => ({ ...e })),
        spawning: s.spawning ? { ...s.spawning } : s.spawning,
        reservation: s.reservation ? { ...s.reservation } : s.reservation,
      };
    }
  }
  for (const [id, s] of Object.entries(w.sources)) {
    if (roomNames.has(s.pos.roomName)) c.sources[id] = { ...s, pos: { ...s.pos }, effects: s.effects.map((e) => ({ ...e })) };
  }
  for (const [id, m] of Object.entries(w.minerals)) {
    if (roomNames.has(m.pos.roomName)) c.minerals[id] = { ...m, pos: { ...m.pos }, effects: m.effects.map((e) => ({ ...e })) };
  }
  for (const [id, d] of Object.entries(w.deposits)) {
    if (roomNames.has(d.pos.roomName)) c.deposits[id] = { ...d, pos: { ...d.pos } };
  }
  for (const [id, cs] of Object.entries(w.constructionSites)) {
    if (roomNames.has(cs.pos.roomName)) c.constructionSites[id] = { ...cs, pos: { ...cs.pos } };
  }
  for (const [id, r] of Object.entries(w.resources)) {
    if (roomNames.has(r.pos.roomName)) c.resources[id] = { ...r, pos: { ...r.pos } };
  }
  for (const [id, t] of Object.entries(w.tombstones)) {
    if (roomNames.has(t.pos.roomName)) c.tombstones[id] = { ...t, pos: { ...t.pos }, store: { ...t.store } };
  }
  for (const [id, ru] of Object.entries(w.ruins)) {
    if (roomNames.has(ru.pos.roomName)) c.ruins[id] = { ...ru, pos: { ...ru.pos }, store: { ...ru.store } };
  }
  for (const [id, nk] of Object.entries(w.nukes)) {
    if (roomNames.has(nk.pos.roomName)) c.nukes[id] = { ...nk, pos: { ...nk.pos } };
  }
  return { clone: c, preCreepsByRoom };
}

function normalizeGcl(
  val: number | { level: number; progress?: number; progressTotal?: number },
): { level: number; progress: number; progressTotal: number } {
  if (typeof val === "number") {
    const level = Math.max(1, Math.floor(val));
    return { level, progress: 0, progressTotal: Math.floor(Math.pow(level, C.GCL_POW) * C.GCL_MULTIPLY) };
  }
  const level = Math.max(1, Math.floor(val.level));
  return {
    level,
    progress: val.progress ?? 0,
    progressTotal: val.progressTotal ?? Math.floor(Math.pow(level, C.GCL_POW) * C.GCL_MULTIPLY),
  };
}

function normalizeGpl(
  val: number | { level: number; progress?: number; progressTotal?: number },
): { level: number; progress: number; progressTotal: number } {
  if (typeof val === "number") {
    const level = Math.max(0, Math.floor(val));
    return {
      level,
      progress: 0,
      progressTotal: Math.floor(Math.pow(Math.max(1, level), C.POWER_LEVEL_POW) * C.POWER_LEVEL_MULTIPLY),
    };
  }
  const level = Math.max(0, Math.floor(val.level));
  return {
    level,
    progress: val.progress ?? 0,
    progressTotal:
      val.progressTotal ?? Math.floor(Math.pow(Math.max(1, level), C.POWER_LEVEL_POW) * C.POWER_LEVEL_MULTIPLY),
  };
}

export async function runMatch(spec: ScenarioSpec, opts: RunMatchOptions = {}): Promise<MatchResult> {
  const startWall = performance.now();
  const cjsCount = spec.factions.filter((f) => f.kind === "cjs").length;
  const hasOpponent = spec.factions.some((f) => Boolean(f.isOpponent));
  const execMode = resolveExecutionMode(spec.executionMode, cjsCount, hasOpponent);
  const engineMode: EngineMode = spec.engineMode ?? "fast";
  const cpuMode = spec.cpuMode ?? "model";
  const watchdogMs = spec.watchdogMs ?? DEFAULT_WATCHDOG_MS;
  const shadowEvery = spec.shadowEvery && spec.shadowEvery > 0 ? spec.shadowEvery : 0;

  let loadedSnap: WorldSnapshot | null = null;
  let world: WorldState;
  if (spec.fromState) {
    loadedSnap = loadSnapshotFile(spec.fromState);
    world = restoreWorldSnapshot(loadedSnap);
    if (spec.enableInvaders !== undefined) world.config.enableInvaders = spec.enableInvaders;
    if (spec.enableKeepers !== undefined) world.config.enableKeepers = spec.enableKeepers;
    if (spec.enableDecay !== undefined) world.config.enableDecay = spec.enableDecay;
    world.config.idleRoomFastPath = true;
  } else {
    world = createWorldState(spec.seed, {
      enableInvaders: spec.enableInvaders ?? false,
      enableKeepers: spec.enableKeepers ?? false,
      enableDecay: spec.enableDecay ?? false,
      idleRoomFastPath: true,
    });
    if (spec.startTick !== undefined && Number.isFinite(spec.startTick) && spec.startTick >= 1) {
      world.time = Math.floor(spec.startTick);
    }
  }
  const startTime = world.time;
  const tickOriginOffset = spec.fromState ? 0 : Math.max(0, startTime - 1);

  // Create factions first so room loading / base stamps can reference faction metadata cleanly.
  const defenderFaction = spec.factions.find((f) => f.id === "blue") ?? spec.factions[0];
  const defenderId = defenderFaction?.id ?? "blue";
  const seededMemoryByFaction = new Map<string, Record<string, any>>();
  const initialBucketBySeat = new Map<string, number>();
  for (const f of spec.factions) {
    if (!world.factions[f.id]) {
      world.factions[f.id] = createFactionState(f.id, f.username, {
        allyIds: f.allyIds,
        cpuLimit: f.cpuLimit,
      });
    } else {
      const existing = world.factions[f.id];
      existing.username = f.username;
      if (f.allyIds !== undefined) existing.allyIds = [...f.allyIds];
      if (f.cpuLimit !== undefined) existing.cpuLimit = f.cpuLimit;
    }
    const fac = world.factions[f.id];
    if (f.cpuBucket !== undefined) fac.cpuBucket = f.cpuBucket;
    initialBucketBySeat.set(f.id, fac.cpuBucket);
    fac.ledger.minBucket = fac.cpuBucket;
    if (f.gcl !== undefined) fac.gcl = normalizeGcl(f.gcl);
    if (f.gpl !== undefined) fac.gpl = normalizeGpl(f.gpl);
    if (f.initialSegments) {
      for (const [segId, val] of Object.entries(f.initialSegments)) {
        fac.segments[Number(segId)] = String(val);
      }
    }
    if (f.initialMemory) {
      seededMemoryByFaction.set(f.id, f.initialMemory);
    }
  }

  let effectiveRoomName = spec.roomName || Object.keys(world.rooms)[0] || "W2N2";
  const inferredCreepRoom = spec.creeps.find((c) => Boolean(c.roomName))?.roomName;
  let loadedStamp: StampedLoadInfo | undefined;
  const stampedSeats: SeatStampSummary[] = [];
  const needsPool =
    !loadedSnap &&
    Boolean(
      spec.base ||
        spec.mapId ||
        spec.factions.some((f) => Boolean(f.basePath) || Boolean(f.rooms?.some((rm) => Boolean(rm.basePath)))),
    );
  const pool: LoadedMapPool | null = needsPool
    ? loadMapPool(spec.mapPoolPath ?? DEFAULT_MAP_POOL_PATH, spec.terrainDir)
    : null;

  const pinnedRooms = new Set<string>();
  const stampedRooms = new Set<string>();
  const strippedRooms = new Set<string>();
  const neighborSeeds = new Map<string, number>();
  const stampedCreeps: Array<{ ownerId: string; roomName: string; creep: BaseStampCreepInput; nudgeOnWall?: boolean }> = [];
  const record3x3Neighbors = (centerRoom: string, baseSeed: number) => {
    const n = getAdjacentRoomName(centerRoom, 1);
    const e = getAdjacentRoomName(centerRoom, 3);
    const s = getAdjacentRoomName(centerRoom, 5);
    const w = getAdjacentRoomName(centerRoom, 7);
    const candidates = [
      n,
      e,
      s,
      w,
      n ? getAdjacentRoomName(n, 3) : null,
      s ? getAdjacentRoomName(s, 3) : null,
      s ? getAdjacentRoomName(s, 7) : null,
      n ? getAdjacentRoomName(n, 7) : null,
    ];
    for (let i = 0; i < candidates.length; i++) {
      const rn = candidates[i];
      if (!rn || neighborSeeds.has(rn)) continue;
      neighborSeeds.set(rn, (baseSeed + (i + 1) * 7919) >>> 0);
    }
  };
  const hashFactionSeed = (baseSeed: number, id: string): number => {
    let h = baseSeed >>> 0;
    for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619) >>> 0;
    return h;
  };

  // Phase A: Load all explicit / stamped rooms (clearing any prior objects in the target room).
  if (loadedSnap) {
    for (const rn of Object.keys(world.rooms)) pinnedRooms.add(rn);
    for (const bp of spec.rooms) {
      if (!world.rooms[bp.roomName]) {
        loadRoomBlueprint(world, bp, { clearExisting: true });
        pinnedRooms.add(bp.roomName);
      }
    }
  } else {
    for (const bp of spec.rooms) {
      loadRoomBlueprint(world, bp, { clearExisting: true });
      pinnedRooms.add(bp.roomName);
    }
    const KEEP_WHEN_STRIPPED = new Set(["controller", "keeperLair", "portal", "invaderCore"]);
    if (spec.stripStructures === true) {
      for (const rn of Object.keys(world.rooms)) strippedRooms.add(rn);
    }
    for (const rs of spec.roomSpecs ?? []) {
      if ("stripStructures" in rs && rs.stripStructures === true) {
        if ("roomName" in rs && typeof rs.roomName === "string") strippedRooms.add(rs.roomName);
        if ("targetRoomName" in rs && typeof rs.targetRoomName === "string") strippedRooms.add(rs.targetRoomName);
        if (rs.kind === "map" && rs.rooms) {
          for (const rn of rs.rooms) strippedRooms.add(rn);
        } else if (rs.kind === "map") {
          for (const rn of Object.keys(world.rooms)) strippedRooms.add(rn);
        } else if (rs.kind === "blueprint") {
          strippedRooms.add(rs.blueprint.roomName);
        }
      } else if (rs.kind === "map" && Array.isArray(rs.stripStructures)) {
        for (const rn of rs.stripStructures) strippedRooms.add(rn);
      }
    }
    for (const f of spec.factions) {
      if (f.stripStructures === true) {
        if (f.roomName) strippedRooms.add(f.roomName);
        for (const rm of f.rooms ?? []) {
          if (rm.roomName) strippedRooms.add(rm.roomName);
        }
      }
      for (const rm of f.rooms ?? []) {
        if (rm.stripStructures === true && rm.roomName) strippedRooms.add(rm.roomName);
      }
    }
    if (strippedRooms.size > 0) {
      for (const id of Object.keys(world.structures)) {
        const s = world.structures[id];
        if (strippedRooms.has(s.pos.roomName) && !KEEP_WHEN_STRIPPED.has(s.structureType)) {
          delete world.structures[id];
        }
      }
      for (const id of Object.keys(world.constructionSites)) {
        if (strippedRooms.has(world.constructionSites[id].pos.roomName)) delete world.constructionSites[id];
      }
      for (const id of Object.keys(world.resources)) {
        if (strippedRooms.has(world.resources[id].pos.roomName)) delete world.resources[id];
      }
      for (const id of Object.keys(world.tombstones)) {
        if (strippedRooms.has(world.tombstones[id].pos.roomName)) delete world.tombstones[id];
      }
      for (const id of Object.keys(world.ruins)) {
        if (strippedRooms.has(world.ruins[id].pos.roomName)) delete world.ruins[id];
      }
      for (const key of Object.keys(world.flags)) {
        if (strippedRooms.has(world.flags[key].pos.roomName)) delete world.flags[key];
      }
    }
    if (spec.base) {
      const baseStamp = loadBaseStamp(spec.base);
      const rampartPaths = spec.ramparts
        ? Array.isArray(spec.ramparts)
          ? spec.ramparts
          : [spec.ramparts]
        : [];
      const overlays = rampartPaths.map((p) => loadRampartOverlay(p));
      const existingTarget = defenderFaction?.roomName && world.rooms[defenderFaction.roomName]
        ? defenderFaction.roomName
        : world.rooms[baseStamp.room]
          ? baseStamp.room
          : undefined;
      const existingBlueprint = existingTarget ? exportRoomBlueprint(world, existingTarget) : undefined;
      const baseSkipWallTiles = defenderFaction?.skipWallTiles ?? Boolean(existingBlueprint);
      const applied = applyBaseStampAndOverlays(pool, baseStamp, defenderId, overlays, {
        centerRoom: defenderFaction?.roomName ?? (spec.rooms.length === 0 ? (spec.roomName || inferredCreepRoom) : undefined),
        skipWallTiles: baseSkipWallTiles,
        ...(existingBlueprint ? { existingBlueprint } : {}),
      });
      loadRoomBlueprint(world, applied.rooms[0], { clearExisting: true });
      pinnedRooms.add(applied.centerRoom);
      stampedRooms.add(applied.centerRoom);
      if (!existingBlueprint) {
        record3x3Neighbors(applied.centerRoom, (spec.seed + 13) >>> 0);
      }
      effectiveRoomName = applied.centerRoom;
      const rawCounts: Record<string, number> = { ...applied.counts };
      const hasCenterCtrl = Object.values(world.structures).some(
        (s) => s.pos.roomName === applied.centerRoom && s.structureType === "controller",
      );
      if (hasCenterCtrl && rawCounts.controller === undefined) rawCounts.controller = 1;
      const sortedCounts: Record<string, number> = {};
      for (const key of Object.keys(rawCounts).sort()) sortedCounts[key] = rawCounts[key];
      loadedStamp = {
        mapId: applied.mapId,
        centerRoom: applied.centerRoom,
        rcl: applied.rcl,
        baseFile: spec.base,
        overlayNames: [...applied.appliedOverlayNames],
        overlayFiles: [...rampartPaths],
        structureCounts: sortedCounts,
        skippedCount: applied.skippedCount,
        skippedByType: applied.skippedByType,
        skippedStructures: applied.skippedStructures,
      };
      stampedSeats.push({
        seatId: defenderId,
        roomName: applied.centerRoom,
        baseFile: spec.base,
        rcl: applied.rcl,
        structureCounts: sortedCounts,
        skippedCount: applied.skippedCount,
        skippedByType: applied.skippedByType,
        skippedStructures: applied.skippedStructures,
      });
      if (applied.creeps) {
        for (const cr of applied.creeps) {
          stampedCreeps.push({ ownerId: defenderId, roomName: applied.centerRoom, creep: cr, nudgeOnWall: baseSkipWallTiles });
        }
      }
      if (applied.memory && !seededMemoryByFaction.has(defenderId)) {
        seededMemoryByFaction.set(defenderId, applied.memory);
      }
      if (applied.segments && world.factions[defenderId]) {
        for (const [segId, val] of Object.entries(applied.segments)) {
          const key = Number(segId);
          if (!(key in world.factions[defenderId].segments)) {
            world.factions[defenderId].segments[key] = String(val);
          }
        }
      }
      if (baseStamp.controllerProgress !== undefined) {
        for (const s of Object.values(world.structures)) {
          if (s.pos.roomName === applied.centerRoom && s.structureType === "controller" && s.ownerId === defenderId) {
            s.progress = baseStamp.controllerProgress;
          }
        }
      }
    } else if (spec.mapId && pool && spec.rooms.length === 0) {
      const resolved = resolveMapFromPool(pool, spec.mapId, {
        centerRoom: defenderFaction?.roomName ?? (spec.roomName || inferredCreepRoom),
      });
      loadRoomBlueprint(world, resolved.rooms[0], { clearExisting: true });
      pinnedRooms.add(resolved.centerRoom);
      stampedRooms.add(resolved.centerRoom);
      record3x3Neighbors(resolved.centerRoom, resolved.entry.seed ?? spec.seed);
      effectiveRoomName = resolved.centerRoom;
    }
  }

  const stampFactionRoom = (
    ownerId: string,
    targetRoomName: string | undefined,
    basePath: string,
    rampartsPath: string | string[] | undefined,
    seedKey: string,
    allowSetEffective: boolean,
    explicitSkipWallTiles?: boolean,
  ) => {
    const fBase = loadBaseStamp(basePath);
    const fRampPaths = rampartsPath
      ? Array.isArray(rampartsPath)
        ? rampartsPath
        : [rampartsPath]
      : [];
    const fOverlays = fRampPaths.map((rp) => loadRampartOverlay(rp));
    const existingTarget = targetRoomName && world.rooms[targetRoomName]
      ? targetRoomName
      : world.rooms[fBase.room]
        ? fBase.room
        : undefined;
    const existingBlueprint = existingTarget ? exportRoomBlueprint(world, existingTarget) : undefined;
    const fSkipWallTiles = explicitSkipWallTiles ?? Boolean(existingBlueprint);
    const applied = applyBaseStampAndOverlays(pool, fBase, ownerId, fOverlays, {
      centerRoom: targetRoomName,
      skipWallTiles: fSkipWallTiles,
      ...(existingBlueprint ? { existingBlueprint } : {}),
    });
    loadRoomBlueprint(world, applied.rooms[0], { clearExisting: true });
    pinnedRooms.add(applied.centerRoom);
    stampedRooms.add(applied.centerRoom);
    if (!existingBlueprint) {
      record3x3Neighbors(applied.centerRoom, hashFactionSeed(spec.seed, seedKey));
    }
    const rawCounts: Record<string, number> = { ...applied.counts };
    const hasCtrl = Object.values(world.structures).some(
      (s) => s.pos.roomName === applied.centerRoom && s.structureType === "controller",
    );
    if (hasCtrl && rawCounts.controller === undefined) rawCounts.controller = 1;
    const sortedCounts: Record<string, number> = {};
    for (const key of Object.keys(rawCounts).sort()) sortedCounts[key] = rawCounts[key];
    stampedSeats.push({
      seatId: ownerId,
      roomName: applied.centerRoom,
      baseFile: basePath,
      rcl: applied.rcl,
      structureCounts: sortedCounts,
      skippedCount: applied.skippedCount,
      skippedByType: applied.skippedByType,
      skippedStructures: applied.skippedStructures,
    });
    if (applied.creeps) {
      for (const cr of applied.creeps) {
        stampedCreeps.push({ ownerId, roomName: applied.centerRoom, creep: cr, nudgeOnWall: fSkipWallTiles });
      }
    }
    if (applied.memory && !seededMemoryByFaction.has(ownerId)) {
      seededMemoryByFaction.set(ownerId, applied.memory);
    }
    if (applied.segments && world.factions[ownerId]) {
      for (const [segId, val] of Object.entries(applied.segments)) {
        const key = Number(segId);
        if (!(key in world.factions[ownerId].segments)) {
          world.factions[ownerId].segments[key] = String(val);
        }
      }
    }
    if (fBase.controllerProgress !== undefined) {
      for (const s of Object.values(world.structures)) {
        if (s.pos.roomName === applied.centerRoom && s.structureType === "controller" && s.ownerId === ownerId) {
          s.progress = fBase.controllerProgress;
        }
      }
    }
    if (allowSetEffective && !spec.base && !spec.mapId && spec.rooms.length === 0 && ownerId === defenderId) {
      effectiveRoomName = applied.centerRoom;
    }
  };

  for (const f of spec.factions) {
    if (loadedSnap) continue;
    if (f.basePath) {
      stampFactionRoom(f.id, f.roomName, f.basePath, f.rampartsPath, f.id, true, f.skipWallTiles);
    }
    if (f.rooms && f.rooms.length > 0) {
      for (let ri = 0; ri < f.rooms.length; ri++) {
        const rm = f.rooms[ri];
        if (rm.basePath) {
          stampFactionRoom(f.id, rm.roomName, rm.basePath, rm.rampartsPath, `${f.id}:${rm.roomName}`, ri === 0, rm.skipWallTiles ?? f.skipWallTiles);
        }
      }
    }
  }

  // Remap imported-map "self" and "foreign_*" ownership to seats claiming those rooms.
  if (!loadedSnap) {
    const explicitSeatIds = new Set(spec.factions.map((f) => f.id));
    const roomToSeat = new Map<string, string>();
    for (const f of spec.factions) {
      if (f.roomName && !roomToSeat.has(f.roomName)) roomToSeat.set(f.roomName, f.id);
      for (const rm of f.rooms ?? []) {
        if (rm.roomName && !roomToSeat.has(rm.roomName)) roomToSeat.set(rm.roomName, f.id);
      }
    }
    const isImportedOwner = (oid?: string): boolean =>
      Boolean(oid && (oid === "self" || oid.startsWith("foreign_")) && !explicitSeatIds.has(oid));

    const claimedByOwner = new Map<string, Set<string>>();
    for (const s of Object.values(world.structures)) {
      if (!isImportedOwner(s.ownerId)) continue;
      const claimingSeat = roomToSeat.get(s.pos.roomName);
      if (!claimingSeat) continue;
      let set = claimedByOwner.get(s.ownerId!);
      if (!set) {
        set = new Set<string>();
        claimedByOwner.set(s.ownerId!, set);
      }
      set.add(claimingSeat);
    }
    const ownerToSeat = new Map<string, string>();
    for (const [origId, seatSet] of claimedByOwner.entries()) {
      if (seatSet.size === 1) {
        ownerToSeat.set(origId, Array.from(seatSet)[0]);
      }
    }
    const anyForeignClaimed = Array.from(claimedByOwner.keys()).some((k) => k.startsWith("foreign_"));
    if (!claimedByOwner.has("self") && !anyForeignClaimed && !explicitSeatIds.has("self")) {
      ownerToSeat.set("self", defenderId);
    }
    for (const s of Object.values(world.structures)) {
      if (isImportedOwner(s.ownerId)) {
        const target = roomToSeat.get(s.pos.roomName) ?? ownerToSeat.get(s.ownerId!);
        if (target) s.ownerId = target;
      }
      if (isImportedOwner(s.reservation?.ownerId)) {
        const mapped = roomToSeat.get(s.pos.roomName) ?? ownerToSeat.get(s.reservation!.ownerId);
        if (mapped) {
          s.reservation = {
            ownerId: mapped,
            username: world.factions[mapped]?.username ?? mapped,
            ticksToEnd: s.reservation!.ticksToEnd,
          };
        }
      }
    }
    for (const cs of Object.values(world.constructionSites)) {
      if (isImportedOwner(cs.ownerId)) {
        const target = roomToSeat.get(cs.pos.roomName) ?? ownerToSeat.get(cs.ownerId);
        if (target) cs.ownerId = target;
      }
    }
    for (const t of Object.values(world.tombstones)) {
      if (isImportedOwner(t.ownerId)) {
        const target = roomToSeat.get(t.pos.roomName) ?? ownerToSeat.get(t.ownerId);
        if (target) t.ownerId = target;
      }
    }
    for (const ru of Object.values(world.ruins)) {
      if (isImportedOwner(ru.ownerId)) {
        const target = roomToSeat.get(ru.pos.roomName) ?? ownerToSeat.get(ru.ownerId!);
        if (target) ru.ownerId = target;
      }
    }
    const flagEntries = Object.entries(world.flags);
    for (const [oldKey, fl] of flagEntries) {
      if (!isImportedOwner(fl.ownerId)) continue;
      const target = roomToSeat.get(fl.pos.roomName) ?? ownerToSeat.get(fl.ownerId);
      if (!target || target === fl.ownerId) continue;
      delete world.flags[oldKey];
      fl.ownerId = target;
      world.flags[`${target}:${fl.name}`] = fl;
    }

    // Reset controllers in stripped, unstamped rooms to RCL 1 (if owned by an active seat) or unowned.
    for (const rn of strippedRooms) {
      if (stampedRooms.has(rn)) continue;
      for (const s of Object.values(world.structures)) {
        if (s.structureType !== "controller" || s.pos.roomName !== rn) continue;
        s.reservation = undefined;
        if (s.ownerId && explicitSeatIds.has(s.ownerId)) {
          s.level = 1;
          s.progress = 0;
          s.progressTotal = C.CONTROLLER_LEVELS[1] ?? 200;
          s.ticksToDowngrade = C.CONTROLLER_DOWNGRADE[1] ?? 20000;
        } else {
          s.ownerId = undefined;
          s.level = 0;
          s.progress = 0;
          s.progressTotal = 0;
          s.ticksToDowngrade = undefined;
          s.safeModeAvailable = 0;
        }
      }
    }

    // Apply explicit seat.rcl / seat.rooms[].rcl overrides (0 unclaims the controller; 1..8 assigns & sets RCL).
    const applyCtrlRcl = (roomName: string, ownerId: string, rclVal: number) => {
      for (const s of Object.values(world.structures)) {
        if (s.structureType !== "controller" || s.pos.roomName !== roomName) continue;
        if (rclVal === 0) {
          s.ownerId = undefined;
          s.level = 0;
          s.progress = 0;
          s.progressTotal = 0;
          s.ticksToDowngrade = undefined;
        } else {
          s.ownerId = ownerId;
          s.level = rclVal;
          s.progress = 0;
          s.progressTotal = C.CONTROLLER_LEVELS[rclVal] ?? 0;
          s.ticksToDowngrade = C.CONTROLLER_DOWNGRADE[rclVal] ?? 20000;
        }
      }
    };
    for (const f of spec.factions) {
      if (f.rcl !== undefined && f.roomName) {
        applyCtrlRcl(f.roomName, f.id, f.rcl);
      }
      for (const rm of f.rooms ?? []) {
        if (rm.rcl !== undefined) {
          applyCtrlRcl(rm.roomName, f.id, rm.rcl);
        }
      }
    }

    if (!world.rooms[effectiveRoomName]) {
      effectiveRoomName = Object.keys(world.rooms)[0] ?? effectiveRoomName;
    }

    const placeSeatStartingStructures = (
      ownerId: string,
      targetRoom: string | undefined,
      spawnSpec?: SeatSpawnSpec,
      structSpecs?: SeatStructureSpec[],
      explicitRcl?: number,
      skipWallTiles?: boolean,
    ) => {
      if (!spawnSpec && (!structSpecs || structSpecs.length === 0)) return;
      const rn = targetRoom ?? effectiveRoomName;
      const room = world.rooms[rn];
      if (!room) {
        throw new Error(`Seat '${ownerId}' starting spawn/structures target room '${rn}', which is not loaded`);
      }
      let ctrl = Object.values(world.structures).find(
        (s) => s.structureType === "controller" && s.pos.roomName === rn,
      );
      if (ctrl && !ctrl.ownerId && explicitRcl !== 0) {
        const level = Math.max(1, Math.min(8, Math.floor(explicitRcl ?? 1)));
        ctrl.ownerId = ownerId;
        ctrl.level = level;
        ctrl.progress = 0;
        ctrl.progressTotal = C.CONTROLLER_LEVELS[level] ?? 0;
        ctrl.ticksToDowngrade = C.CONTROLLER_DOWNGRADE[level] ?? 20000;
        ctrl.reservation = undefined;
      }
      const rcl = ctrl?.level && ctrl.level > 0 ? ctrl.level : Math.max(1, Math.min(8, Math.floor(explicitRcl ?? 1)));
      const items: Array<SeatStructureSpec & { _isExplicitSpawn?: boolean }> = [];
      if (spawnSpec) {
        items.push({
          type: "spawn",
          x: spawnSpec.x,
          y: spawnSpec.y,
          name: spawnSpec.name,
          energy: spawnSpec.energy,
          hits: spawnSpec.hits,
          _isExplicitSpawn: true,
        });
      }
      if (structSpecs) {
        for (const st of structSpecs) items.push(st);
      }
      const placedCounts: Record<string, number> = {};
      const skipped: SkippedStampStructure[] = [];
      const skippedByType: Record<string, number> = {};
      let spawnIdx = 1;
      for (const item of items) {
        if (!(item.type in C.CONTROLLER_STRUCTURES) && !C.CONSTRUCTION_COST[item.type]) {
          throw new Error(`Seat '${ownerId}': unknown starting structure type '${item.type}'`);
        }
        const tile = room.terrain[item.y * 50 + item.x];
        if ((tile & 1) !== 0 && item.type !== "road" && item.type !== "extractor") {
          if (!item._isExplicitSpawn && skipWallTiles) {
            skipped.push({ type: item.type, x: item.x, y: item.y, reason: "wall" });
            skippedByType[item.type] = (skippedByType[item.type] ?? 0) + 1;
            continue;
          }
          throw new Error(`Seat '${ownerId}' ${item.type} at (${item.x}, ${item.y}) in ${rn} lands on a natural wall tile`);
        }
        const indestr = isIndestructibleStructure({ structureType: item.type });
        const hitsMax = indestr ? 0 : getStructureMaxHits(item.type, rcl);
        const hits = indestr ? 0 : item.hits !== undefined ? item.hits : hitsMax;
        const storeCap = getStructureStoreCapacity(item.type, rcl);
        let store: Record<string, number> | undefined;
        if (item.store) {
          store = { ...item.store };
        } else if (item.type === "spawn") {
          store = { energy: item.energy ?? C.SPAWN_ENERGY_CAPACITY };
        } else if (item.type === "extension") {
          store = { energy: item.energy ?? (C.EXTENSION_ENERGY_CAPACITY[rcl] ?? 50) };
        } else if (item.type === "tower") {
          store = { energy: item.energy ?? C.TOWER_CAPACITY };
        } else if (storeCap > 0) {
          store = { energy: item.energy ?? 0 };
        }
        if (store && item.energy !== undefined) {
          store.energy = item.energy;
        }
        const id = world.ids.nextId();
        const stOwner =
          item.type === "road" || item.type === "container" || item.type === "constructedWall"
            ? undefined
            : ownerId;
        const rec: StructureState = {
          id,
          structureType: item.type,
          pos: { x: item.x, y: item.y, roomName: rn },
          ownerId: stOwner,
          hits,
          hitsMax: indestr ? 0 : Math.max(hitsMax, hits),
          store: store ?? {},
          storeCapacity: storeCap > 0 ? storeCap : 0,
          name: item.type === "spawn" ? (item.name ?? `Spawn${spawnIdx++}`) : item.name,
          isPublic: item.type === "rampart" ? Boolean(item.isPublic) : undefined,
          notifyWhenAttacked: true,
          effects: [],
        };
        world.structures[id] = rec;
        placedCounts[item.type] = (placedCounts[item.type] ?? 0) + 1;
      }
      if (Object.keys(placedCounts).length > 0 || skipped.length > 0) {
        const sortedCounts: Record<string, number> = {};
        for (const k of Object.keys(placedCounts).sort()) sortedCounts[k] = placedCounts[k];
        const sortedSkipped: Record<string, number> = {};
        for (const k of Object.keys(skippedByType).sort()) sortedSkipped[k] = skippedByType[k];
        stampedSeats.push({
          seatId: ownerId,
          roomName: rn,
          rcl,
          structureCounts: sortedCounts,
          skippedCount: skipped.length,
          skippedByType: sortedSkipped,
          skippedStructures: skipped,
        });
      }
    };

    for (const f of spec.factions) {
      if (f.spawn || (f.structures && f.structures.length > 0)) {
        placeSeatStartingStructures(f.id, f.roomName, f.spawn, f.structures, f.rcl, f.skipWallTiles);
      }
      for (const rm of f.rooms ?? []) {
        if (rm.spawn || (rm.structures && rm.structures.length > 0)) {
          placeSeatStartingStructures(f.id, rm.roomName, rm.spawn, rm.structures, rm.rcl ?? f.rcl, rm.skipWallTiles ?? f.skipWallTiles);
        }
      }
    }
  }

  // Phase B: Stitch any mismatched shared edges involving at least one stamped/pooled room.
  const terrainStitches = stampedRooms.size > 0 ? stitchAdjacentPinnedRooms(world, pinnedRooms, stampedRooms) : [];

  // Phase C: Generate / regenerate non-pinned neighbors matching all adjacent pinned edges.
  for (const rn of Array.from(neighborSeeds.keys()).sort()) {
    if (pinnedRooms.has(rn)) continue;
    const topRn = getAdjacentRoomName(rn, 1);
    const rightRn = getAdjacentRoomName(rn, 3);
    const bottomRn = getAdjacentRoomName(rn, 5);
    const leftRn = getAdjacentRoomName(rn, 7);
    const nbBp = createMatchedNeighborBlueprint(rn, neighborSeeds.get(rn)!, {
      top: topRn ? world.rooms[topRn]?.terrain : undefined,
      right: rightRn ? world.rooms[rightRn]?.terrain : undefined,
      bottom: bottomRn ? world.rooms[bottomRn]?.terrain : undefined,
      left: leftRn ? world.rooms[leftRn]?.terrain : undefined,
    });
    loadRoomBlueprint(world, nbBp, { clearExisting: true });
  }

  // Disambiguate duplicate spawn names per owner so Game.spawns exposes all spawns across multi-room seats.
  const spawnsByOwner = new Map<string, Map<string, number>>();
  const spawnNamesUsed = new Map<string, Set<string>>();
  for (const s of Object.values(world.structures)) {
    if (s.structureType !== "spawn" || !s.ownerId) continue;
    if (!s.name) s.name = "Spawn1";
    let used = spawnNamesUsed.get(s.ownerId);
    if (!used) {
      used = new Set<string>();
      spawnNamesUsed.set(s.ownerId, used);
    }
    let cntMap = spawnsByOwner.get(s.ownerId);
    if (!cntMap) {
      cntMap = new Map<string, number>();
      spawnsByOwner.set(s.ownerId, cntMap);
    }
    if (!used.has(s.name)) {
      used.add(s.name);
      cntMap.set(s.name, 1);
    } else {
      let candidate = `${s.name}_${s.pos.roomName}`;
      let suffix = 2;
      while (used.has(candidate)) {
        candidate = `${s.name}_${s.pos.roomName}_${suffix++}`;
      }
      s.name = candidate;
      used.add(candidate);
    }
  }

  // Phase D: Verify no duplicate controllers and every exit tile faces a walkable tile.
  validateWorldIntegrity(world);

  // Register passive faction entries for any remaining unmapped self or foreign_* owners loaded from imported maps.
  const ensurePassiveOwner = (oid?: string) => {
    if (oid && (oid === "self" || oid.startsWith("foreign_")) && !world.factions[oid]) {
      world.factions[oid] = createFactionState(oid, oid, { isNpc: false });
    }
  };
  for (const s of Object.values(world.structures)) {
    ensurePassiveOwner(s.ownerId);
    ensurePassiveOwner(s.reservation?.ownerId);
  }
  for (const cs of Object.values(world.constructionSites)) ensurePassiveOwner(cs.ownerId);
  for (const t of Object.values(world.tombstones)) ensurePassiveOwner(t.ownerId);
  for (const ru of Object.values(world.ruins)) ensurePassiveOwner(ru.ownerId);
  for (const fl of Object.values(world.flags)) ensurePassiveOwner(fl.ownerId);

  if (spec.roomStatus) {
    for (const [rn, st] of Object.entries(spec.roomStatus)) {
      const r = world.rooms[rn];
      if (r) r.status = { status: st.status, timestamp: st.timestamp ?? null };
    }
  }

  for (const f of spec.factions) {
    if (f.safeModes !== undefined) {
      const sm = Math.max(0, Math.floor(f.safeModes));
      for (const s of Object.values(world.structures)) {
        if (s.structureType !== "controller" || s.ownerId !== f.id) continue;
        if (f.roomName && (!f.rooms || f.rooms.length === 0) && s.pos.roomName !== f.roomName) continue;
        s.safeModeAvailable = sm;
      }
    }
    for (const rm of f.rooms ?? []) {
      if (rm.safeModes === undefined) continue;
      const sm = Math.max(0, Math.floor(rm.safeModes));
      for (const s of Object.values(world.structures)) {
        if (s.structureType === "controller" && s.ownerId === f.id && s.pos.roomName === rm.roomName) {
          s.safeModeAvailable = sm;
        }
      }
    }
  }
  if (spec.safeModes !== undefined && defenderFaction?.safeModes === undefined) {
    const sm = Math.max(0, Math.floor(spec.safeModes));
    for (const s of Object.values(world.structures)) {
      if (s.structureType === "controller" && s.ownerId === defenderId) {
        s.safeModeAvailable = sm;
      }
    }
  }

  const warmupTicks = Math.max(0, Math.floor(spec.warmupTicks ?? 0));
  const totalTicks = warmupTicks + spec.maxTicks;
  const scheduler = new EventScheduler({
    defaultRoomName: effectiveRoomName,
    events: spec.events,
    reinforcements: spec.reinforcements,
    tickOffset: spec.fromState ? 0 : tickOriginOffset + warmupTicks,
    tickOriginOffset: spec.fromState ? 0 : tickOriginOffset,
  });

  if (spec.supply) {
    applyDefenderSupply(world, effectiveRoomName, defenderId, spec.supply);
    scheduler.addIncomeFromSupply(defenderId, effectiveRoomName, spec.supply);
  }
  for (const f of spec.factions) {
    if (f.supply) {
      const targetRoom = f.roomName ?? effectiveRoomName;
      applyDefenderSupply(world, targetRoom, f.id, f.supply);
      scheduler.addIncomeFromSupply(f.id, targetRoom, f.supply);
    }
    for (const rm of f.rooms ?? []) {
      if (!rm.supply) continue;
      applyDefenderSupply(world, rm.roomName, f.id, rm.supply);
      scheduler.addIncomeFromSupply(f.id, rm.roomName, rm.supply);
    }
  }

  const outsideCache = new Map<string, Uint8Array>();
  const findOpenTileNear = (rn: string, x: number, y: number, ownerId: string, hostile: boolean): { x: number; y: number } => {
    const room = world.rooms[rn];
    if (!room) return { x, y };
    let outside: Uint8Array | null = null;
    if (hostile) {
      const ck = `${rn}|${ownerId}`;
      outside = outsideCache.get(ck) ?? null;
      if (!outside) {
        outside = computeOutsideReachableForWorld(world, rn, ownerId).outside;
        outsideCache.set(ck, outside);
      }
    }
    const okTile = (nx: number, ny: number): boolean => {
      if (nx < 0 || nx > 49 || ny < 0 || ny > 49) return false;
      if ((room.terrain[ny * 50 + nx] & 1) !== 0) return false;
      if (outside && outside[ny * 50 + nx] !== 1) return false;
      return true;
    };
    if (okTile(x, y)) return { x, y };
    for (let rad = 1; rad <= 10; rad++) {
      for (let dy = -rad; dy <= rad; dy++) {
        for (let dx = -rad; dx <= rad; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== rad) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 1 || nx > 48 || ny < 1 || ny > 48) continue;
          if (okTile(nx, ny)) return { x: nx, y: ny };
        }
      }
    }
    if (outside) {
      for (let i = 0; i < 2500; i++) {
        const bx = i % 50;
        const by = (i - bx) / 50;
        if ((bx === 0 || bx === 49 || by === 0 || by === 49) && okTile(bx, by)) {
          return { x: bx, y: by };
        }
      }
      for (let i = 0; i < 2500; i++) {
        if (outside[i] === 1 && (room.terrain[i] & 1) === 0) {
          return { x: i % 50, y: Math.floor(i / 50) };
        }
      }
    }
    return { x, y };
  };

  const mergeSeededCreepMem = (ownerId: string, creepName: string, mem: Record<string, any>) => {
    const clonedCreepMem = JSON.parse(JSON.stringify(mem));
    if (seededMemoryByFaction.has(ownerId)) {
      const curMem = JSON.parse(JSON.stringify(seededMemoryByFaction.get(ownerId)!));
      if (!curMem.creeps || typeof curMem.creeps !== "object" || Array.isArray(curMem.creeps)) {
        curMem.creeps = {};
      }
      const prevCreepMem = curMem.creeps[creepName];
      curMem.creeps[creepName] =
        prevCreepMem && typeof prevCreepMem === "object" && !Array.isArray(prevCreepMem)
          ? { ...clonedCreepMem, ...prevCreepMem }
          : clonedCreepMem;
      seededMemoryByFaction.set(ownerId, curMem);
    } else {
      mergeCreepMemoryIntoRaw(world, ownerId, creepName, clonedCreepMem, false);
    }
  };

  for (let ci = 0; ci < spec.creeps.length; ci++) {
    const cs = spec.creeps[ci];
    const body = expandBodySpec(cs.body, `creeps[${ci}].body`);
    const remap = !world.rooms[cs.roomName] && cs.roomName === spec.roomName && Boolean(world.rooms[effectiveRoomName]);
    const targetRn = remap ? effectiveRoomName : cs.roomName;
    if (!world.rooms[targetRn]) {
      const loaded = Object.keys(world.rooms).sort().join(", ") || "none";
      throw new Error(
        `creeps[${ci}] ('${cs.name}') targets room '${targetRn}', which is not loaded in this scenario (loaded rooms: ${loaded})`,
      );
    }
    const hostile = !isFriendly(world, defenderId, cs.ownerId);
    const posXY = remap ? findOpenTileNear(targetRn, cs.x, cs.y, cs.ownerId, hostile) : { x: cs.x, y: cs.y };
    const spawned = spawnCreepRecord(world, {
      ...(cs.id ? { id: cs.id } : {}),
      name: cs.name,
      ownerId: cs.ownerId,
      pos: { x: posXY.x, y: posXY.y, roomName: targetRn },
      body,
      boosts: cs.boosts,
      roleHint: cs.roleHint,
    });
    if (cs.ticksToLive !== undefined && Number.isFinite(cs.ticksToLive) && cs.ticksToLive >= 1) {
      spawned.ticksToLive = Math.floor(cs.ticksToLive);
    }
    if (cs.store && typeof cs.store === "object") {
      spawned.store = { ...cs.store };
    }
    if (cs.memory && typeof cs.memory === "object") {
      mergeSeededCreepMem(cs.ownerId, cs.name, cs.memory);
    }
    const fac = world.factions[cs.ownerId];
    if (fac) {
      fac.ledger.bodyEnergyCost += calcBodyCost(body);
      fac.ledger.boostMineralCost += calcBoostCountCost(body, cs.boosts);
      fac.ledger.creepsSpawned++;
    }
  }

  // Spawn creeps attached to base stamps (Control 4).
  const existingCreepNames = new Set(Object.values(world.creeps).map((c) => c.name));
  for (let si = 0; si < stampedCreeps.length; si++) {
    const { ownerId, roomName, creep, nudgeOnWall } = stampedCreeps[si];
    const room = world.rooms[roomName];
    if (!room) continue;
    const body = expandBodySpec(creep.body, `stampedCreeps[${si}].body`);
    let finalName = creep.name;
    let suffix = 2;
    while (existingCreepNames.has(finalName)) {
      finalName = `${creep.name}_${suffix++}`;
    }
    existingCreepNames.add(finalName);
    const onWall = (room.terrain[creep.y * 50 + creep.x] & 1) !== 0;
    const posXY = nudgeOnWall && onWall ? findOpenTileNear(roomName, creep.x, creep.y, ownerId, false) : { x: creep.x, y: creep.y };
    const spawned = spawnCreepRecord(world, {
      ...(creep.id ? { id: creep.id } : {}),
      name: finalName,
      ownerId,
      pos: { x: posXY.x, y: posXY.y, roomName },
      body,
      boosts: creep.boosts,
    });
    if (creep.ticksToLive !== undefined && Number.isFinite(creep.ticksToLive) && creep.ticksToLive >= 1) {
      spawned.ticksToLive = Math.floor(creep.ticksToLive);
    }
    if (creep.store && typeof creep.store === "object") {
      spawned.store = { ...creep.store };
    }
    if (creep.memory && typeof creep.memory === "object") {
      mergeSeededCreepMem(ownerId, finalName, creep.memory);
    }
    const fac = world.factions[ownerId];
    if (fac) {
      fac.ledger.bodyEnergyCost += calcBodyCost(body);
      fac.ledger.boostMineralCost += calcBoostCountCost(body, creep.boosts);
      fac.ledger.creepsSpawned++;
    }
  }

  const drivers: BotDriver[] = [];
  const driversByFaction = new Map<string, BotDriver>();
  let containmentLevel: string | undefined;
  for (const f of spec.factions) {
    const initMem = seededMemoryByFaction.get(f.id);
    const initRngState = typeof loadedSnap?.meta?.driverRngStates?.[f.id] === "number"
      ? loadedSnap.meta.driverRngStates[f.id]
      : undefined;
    const shiftedResetTicks =
      f.globalResetAtTicks && tickOriginOffset > 0
        ? f.globalResetAtTicks.map((rt) => rt + tickOriginOffset)
        : f.globalResetAtTicks;
    let drv: BotDriver;
    if (f.kind === "cjs") {
      if (!f.botPath) throw new Error(`Faction ${f.id} kind=cjs missing botPath`);
      if (f.isOpponent) {
        const probe = assertOpponentContainment({
          mode: spec.executionMode,
          unsafeOpponents: spec.unsafeOpponents,
        });
        containmentLevel = probe.level;
        drv = new IsolatedSeatDriver({
          factionId: f.id,
          botPath: f.botPath,
          world,
          containment: probe,
          weights: f.weights,
          initialMemory: initMem,
          initialRngState: initRngState,
          timeoutMs: watchdogMs,
          cpuMode,
          deterministicClock: spec.deterministicClock,
          deterministicCpuStep: spec.deterministicCpuStep,
          globalResetAtTicks: shiftedResetTicks,
          consoleMaxLines: spec.consoleMaxLines,
          consoleMaxChars: spec.consoleMaxChars,
        });
      } else if (execMode === "fast") {
        drv = new FastRealmDriver({
          factionId: f.id,
          botPath: f.botPath,
          world,
          weights: f.weights,
          initialMemory: initMem,
          initialRngState: initRngState,
          quiet: true,
          cpuMode,
          deterministicClock: spec.deterministicClock,
          deterministicCpuStep: spec.deterministicCpuStep,
          globalResetAtTicks: shiftedResetTicks,
          consoleMaxLines: spec.consoleMaxLines,
          consoleMaxChars: spec.consoleMaxChars,
        });
      } else {
        drv = new VmSandboxDriver({
          factionId: f.id,
          botPath: f.botPath,
          world,
          weights: f.weights,
          initialMemory: initMem,
          initialRngState: initRngState,
          quiet: true,
          timeoutMs: watchdogMs,
          cpuMode,
          deterministicClock: spec.deterministicClock,
          deterministicCpuStep: spec.deterministicCpuStep,
          globalResetAtTicks: shiftedResetTicks,
          consoleMaxLines: spec.consoleMaxLines,
          consoleMaxChars: spec.consoleMaxChars,
        });
      }
    } else {
      drv = new ScriptedActorDriver({
        factionId: f.id,
        behavior: f.behavior ?? "raider_pack",
        world,
        targetRoom: effectiveRoomName,
      });
    }
    drivers.push(drv);
    driversByFaction.set(f.id, drv);
  }
  const resolvedContainmentLevel =
    containmentLevel ??
    (cjsCount === 0
      ? "scripted only"
      : execMode === "vm"
        ? "vm context only"
        : "fast, shared context");

  const snapshots: SavedSnapshot[] = [];
  const timeseries: Array<{ tick: number; metrics: Record<string, any> }> = [];
  const errors: string[] = [];
  const ruleDiffs: RuleDiff[] = [];
  let ruleDiffsTotalCount = 0;
  const lastShadowDiffVal = new Map<string, string>();
  const deaths: CreepDeathRecord[] = [];
  const creepCombatHistory = new Map<string, CreepDamageHistoryTick[]>();

  const recordCombatBeamsForTick = (
    beams: CombatBeam[],
    resolvedTick: number,
    validCreepIds: Set<string>,
  ) => {
    const perCreep = new Map<string, CreepDamageHistoryTick>();
    const ensureEntry = (cid: string): CreepDamageHistoryTick => {
      let e = perCreep.get(cid);
      if (!e) {
        e = { tick: resolvedTick, tower: {}, melee: {}, ranged: {}, heal: 0 };
        perCreep.set(cid, e);
      }
      return e;
    };
    for (let i = 0; i < beams.length; i++) {
      const b = beams[i];
      if (!b.toId || !validCreepIds.has(b.toId)) continue;
      const amt = typeof b.amount === "number" ? b.amount : 0;
      if (amt <= 0) continue;
      const srcOwner = b.fromOwner ?? "unknown";
      if (b.kind === "tower_attack") {
        const e = ensureEntry(b.toId);
        e.tower[srcOwner] = (e.tower[srcOwner] ?? 0) + amt;
      } else if (b.kind === "attack") {
        const e = ensureEntry(b.toId);
        e.melee[srcOwner] = (e.melee[srcOwner] ?? 0) + amt;
      } else if (b.kind === "ranged" || b.kind === "ranged_mass") {
        const e = ensureEntry(b.toId);
        e.ranged[srcOwner] = (e.ranged[srcOwner] ?? 0) + amt;
      } else if (b.kind === "heal" || b.kind === "ranged_heal" || b.kind === "tower_heal") {
        const e = ensureEntry(b.toId);
        e.heal += amt;
      }
    }
    const minTick = resolvedTick - 2;
    for (const [cid, entry] of perCreep.entries()) {
      let hist = creepCombatHistory.get(cid);
      if (!hist) {
        hist = [];
        creepCombatHistory.set(cid, hist);
      }
      hist.push(entry);
      while (hist.length > 0 && hist[0].tick < minTick) hist.shift();
    }
  };

  const attachRecentCombatAndPush = (d: CreepDeathRecord) => {
    if (d.cause === "killed") {
      const rawHist = creepCombatHistory.get(d.id) ?? [];
      const hist = rawHist.filter((h) => h.tick >= d.tick - 2 && h.tick <= d.tick);
      const damageBySource: { tower: Record<string, number>; melee: Record<string, number>; ranged: Record<string, number> } = {
        tower: {},
        melee: {},
        ranged: {},
      };
      let healingReceived = 0;
      for (const h of hist) {
        for (const [k, v] of Object.entries(h.tower)) damageBySource.tower[k] = (damageBySource.tower[k] ?? 0) + v;
        for (const [k, v] of Object.entries(h.melee)) damageBySource.melee[k] = (damageBySource.melee[k] ?? 0) + v;
        for (const [k, v] of Object.entries(h.ranged)) damageBySource.ranged[k] = (damageBySource.ranged[k] ?? 0) + v;
        healingReceived += h.heal;
      }
      d.recentCombat = hist.map((h) => ({
        tick: h.tick,
        tower: { ...h.tower },
        melee: { ...h.melee },
        ranged: { ...h.ranged },
        heal: h.heal,
      }));
      d.damageBySource = damageBySource;
      d.healingReceived = healingReceived;
    }
    creepCombatHistory.delete(d.id);
    deaths.push(d);
  };
  const hostileFactions = spec.factions.filter((f) => !isFriendly(world, defenderId, f.id));
  const primaryAttackerId = spec.factions.find((f) => f.id === "red")?.id ?? hostileFactions[0]?.id ?? "red";

  interface SeatTracker {
    id: string;
    username: string;
    homeRoom?: string;
    ownedRooms: Set<string>;
    interiorMasks: Map<string, { mask: Uint8Array; hasInterior: boolean }>;
    interiorMask: Uint8Array | null;
    hasInterior: boolean;
    initialStructTypes: Map<string, string>;
    trackedStructTypes: Map<string, string>;
    trackedStructRooms: Map<string, string>;
    firstLostTickByType: Record<string, number>;
    initialSpawns: number;
    initialRamparts: number;
    initialLineRampartIds: Set<string>;
    initialBarrierIds: Set<string>;
    initialCoreIds: Set<string>;
    initialCoreTypes: Map<string, string>;
    initialSpawnIds: Set<string>;
    initialStorageIds: Set<string>;
    initialTerminalIds: Set<string>;
    initialTowerIds: Set<string>;
    initialBodyCost: number;
    initialSafeModeAvailByRoom: Map<string, number>;
    prevSafeModeActiveByRoom: Map<string, boolean>;
    safeModesUsedByRoom: Map<string, number>;
    spawnsRemaining: number;
    rampartsRemaining: number;
    lowestRampartHits: number | null;
    firstLineRampartLostTick: number | null;
    lowestLineRampartHits: number | null;
    lowestBuiltRampartHits: number | null;
    anyInitialBarrierLost: boolean;
    anyRampartEverPublic: boolean;
    safeModesUsed: number;
    safeModeTicks: number;
    coreLostTick: number | null;
    firstCoreLostType: string | null;
    spawnLostTick: number | null;
    allSpawnsLostTick: number | null;
    storageLostTick: number | null;
    terminalLostTick: number | null;
    lastTowerLostTick: number | null;
    breachTick: number | null;
  }

  const seatTrackers = new Map<string, SeatTracker>();
  for (const f of spec.factions) {
    const ownedRooms = new Set<string>();
    if (f.roomName) ownedRooms.add(f.roomName);
    for (const rm of f.rooms ?? []) {
      if (rm.roomName) ownedRooms.add(rm.roomName);
    }
    for (const id in world.structures) {
      const s = world.structures[id];
      if (s.ownerId === f.id && s.structureType === "controller") {
        ownedRooms.add(s.pos.roomName);
      }
    }
    let homeRoom = f.roomName ?? f.rooms?.[0]?.roomName ?? (f.id === defenderId ? effectiveRoomName : undefined);
    if (!homeRoom && ownedRooms.size > 0) {
      homeRoom = Array.from(ownedRooms).sort()[0];
    }
    if (homeRoom && world.structures && Object.values(world.structures).some((s) => s.ownerId === f.id && s.structureType === "controller" && s.pos.roomName === homeRoom)) {
      ownedRooms.add(homeRoom);
    }
    const interiorMasks = new Map<string, { mask: Uint8Array; hasInterior: boolean }>();
    for (const rn of ownedRooms) {
      if (world.rooms[rn]) interiorMasks.set(rn, computeInteriorMask(world, rn, f.id));
    }
    const homeMask = homeRoom ? interiorMasks.get(homeRoom) : undefined;
    seatTrackers.set(f.id, {
      id: f.id,
      username: f.username,
      homeRoom,
      ownedRooms,
      interiorMasks,
      interiorMask: homeMask?.mask ?? null,
      hasInterior: homeMask?.hasInterior ?? false,
      initialStructTypes: new Map(),
      trackedStructTypes: new Map(),
      trackedStructRooms: new Map(),
      firstLostTickByType: {},
      initialSpawns: 0,
      initialRamparts: 0,
      initialLineRampartIds: new Set(),
      initialBarrierIds: new Set(),
      initialCoreIds: new Set(),
      initialCoreTypes: new Map(),
      initialSpawnIds: new Set(),
      initialStorageIds: new Set(),
      initialTerminalIds: new Set(),
      initialTowerIds: new Set(),
      initialBodyCost: world.factions[f.id]?.ledger.bodyEnergyCost ?? 0,
      initialSafeModeAvailByRoom: new Map(),
      prevSafeModeActiveByRoom: new Map(),
      safeModesUsedByRoom: new Map(),
      spawnsRemaining: 0,
      rampartsRemaining: 0,
      lowestRampartHits: null,
      firstLineRampartLostTick: null,
      lowestLineRampartHits: null,
      lowestBuiltRampartHits: null,
      anyInitialBarrierLost: false,
      anyRampartEverPublic: false,
      safeModesUsed: 0,
      safeModeTicks: 0,
      coreLostTick: null,
      firstCoreLostType: null,
      spawnLostTick: null,
      allSpawnsLostTick: null,
      storageLostTick: null,
      terminalLostTick: null,
      lastTowerLostTick: null,
      breachTick: null,
    });
  }

  let initialCtrlLevel = 0;
  let initialCtrlDowngrade = 0;
  for (const id in world.structures) {
    const s = world.structures[id];
    if (s.structureType === "constructedWall") {
      for (const tr of seatTrackers.values()) {
        if (tr.ownedRooms.has(s.pos.roomName) || (tr.homeRoom && s.pos.roomName === tr.homeRoom)) {
          tr.initialBarrierIds.add(id);
          tr.trackedStructTypes.set(id, s.structureType);
          tr.trackedStructRooms.set(id, s.pos.roomName);
        }
      }
    }
    const tr = s.ownerId ? seatTrackers.get(s.ownerId) : undefined;
    if (!tr) continue;
    tr.initialStructTypes.set(id, s.structureType);
    tr.trackedStructTypes.set(id, s.structureType);
    tr.trackedStructRooms.set(id, s.pos.roomName);
    const inTrackedRoom = tr.ownedRooms.size === 0 || tr.ownedRooms.has(s.pos.roomName) || (tr.homeRoom !== undefined && s.pos.roomName === tr.homeRoom);
    if (s.structureType === "spawn") {
      tr.initialSpawns++;
      tr.spawnsRemaining++;
      tr.initialCoreIds.add(id);
      tr.initialCoreTypes.set(id, "spawn");
      tr.initialSpawnIds.add(id);
    } else if (s.structureType === "storage") {
      tr.initialCoreIds.add(id);
      tr.initialCoreTypes.set(id, "storage");
      tr.initialStorageIds.add(id);
    } else if (s.structureType === "terminal") {
      tr.initialCoreIds.add(id);
      tr.initialCoreTypes.set(id, "terminal");
      tr.initialTerminalIds.add(id);
    } else if (s.structureType === "tower") {
      if (inTrackedRoom) tr.initialTowerIds.add(id);
    } else if (s.structureType === "rampart") {
      tr.initialRamparts++;
      tr.rampartsRemaining++;
      if (inTrackedRoom) {
        tr.initialLineRampartIds.add(id);
        tr.initialBarrierIds.add(id);
        if (s.isPublic) tr.anyRampartEverPublic = true;
      }
    } else if (s.structureType === "controller" && inTrackedRoom) {
      tr.initialSafeModeAvailByRoom.set(s.pos.roomName, s.safeModeAvailable ?? 0);
      tr.prevSafeModeActiveByRoom.set(s.pos.roomName, (s.safeMode ?? 0) > 0);
      tr.safeModesUsedByRoom.set(s.pos.roomName, 0);
      if (tr.id === defenderId && s.pos.roomName === effectiveRoomName) {
        initialCtrlLevel = s.level ?? 0;
        initialCtrlDowngrade = s.ticksToDowngrade ?? 0;
      }
    }
  }
  for (const tr of seatTrackers.values()) {
    if (tr.initialRamparts > 0) tr.lowestRampartHits = 0;
  }

  const defTracker = seatTrackers.get(defenderId);
  const initialBlueSpawns = defTracker?.initialSpawns ?? 0;
  const initialBlueRamparts = defTracker?.initialRamparts ?? 0;
  const initialRedSpawns = seatTrackers.get(primaryAttackerId)?.initialSpawns ?? 0;

  const hasScriptedWaveSource = Boolean(
    (spec.reinforcements && spec.reinforcements.length > 0) ||
      spec.events?.some((e) => e.kind === "spawn_wave" || e.kind === "spawn_power_creep" || e.kind === "spawn_nuke") ||
      spec.creeps.some((c) => !isFriendly(world, defenderId, c.ownerId)),
  );
  const hasBotOpponent = hostileFactions.some(
    (f) => f.kind === "cjs" && (Boolean(f.basePath) || (seatTrackers.get(f.id)?.initialSpawns ?? 0) > 0 || !hasScriptedWaveSource),
  );
  let hostileFirstEntryTick: number | null = null;
  let lastHostileInDefenderRoomTick: number | null = null;

  let firstBreachTick: number | null = null;
  let firstRampartLostTick: number | null = null;
  let firstLineRampartLostTick: number | null = null;
  let coreLostTick: number | null = null;
  let firstCoreLostType: string | null = null;
  let spawnLostTick: number | null = null;
  let allSpawnsLostTick: number | null = null;
  let storageLostTick: number | null = null;
  let terminalLostTick: number | null = null;
  let lastTowerLostTick: number | null = null;
  let towerDepletedTick: number | null = null;
  let safeModesUsed = 0;
  let safeModeTicks = 0;
  let lastLowestRampartHits: number | null = initialBlueRamparts > 0 ? 0 : null;
  let lastLowestLineRampartHits: number | null = (defTracker?.initialLineRampartIds.size ?? 0) > 0 ? 0 : null;
  let lastLowestBuiltRampartHits: number | null = null;
  let invalidSpawnInside = false;
  let invalidSpawnInsideDetail: string | null = null;
  let maxDefenderModelCpu = 0;
  let maxDefenderWallMs = 0;
  let winner = "draw";
  let outcome = "timeout";
  let terminationReason = `max_ticks_${spec.maxTicks}`;
  const liveEvery = opts.liveFrameInterval ?? 2;
  const workerId = opts.workerId ?? 1;
  const runIndex = opts.runIndex ?? 1;
  const totalRuns = opts.totalRuns ?? 1;
  let engineTimeMs = 0;
  let savedStatePath: string | undefined;

  const captureAndSaveState = (): void => {
    if (!spec.saveState?.path || savedStatePath) return;
    const driverRngStates: Record<string, number> = {};
    for (const drv of drivers) {
      drv.flushMemory?.(world);
      const rs = drv.getRngState?.();
      if (typeof rs === "number") driverRngStates[drv.factionId] = rs;
    }
    const omitLedger = Boolean(spec.saveState.omitLedger);
    const snap = captureWorldSnapshot(
      world,
      {
        scenarioName: spec.name,
        roomName: effectiveRoomName,
        savedAfterTick: world.time - 1,
        driverRngStates,
      },
      { omitLedger },
    );
    savedStatePath = saveSnapshotFile(spec.saveState.path, snap);
    if (spec.saveState.ledgerPath) {
      const absLedger = resolve(spec.saveState.ledgerPath);
      const dir = dirname(absLedger);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const ledgers: Record<string, any> = {};
      for (const k of Object.keys(world.factions).sort()) {
        ledgers[k] = world.factions[k].ledger;
      }
      writeFileSync(
        absLedger,
        JSON.stringify({
          version: 1,
          time: world.time,
          scenarioName: spec.name,
          ledgers,
        }),
        "utf8",
      );
    }
  };

  const effectiveRecord: RecordOptions | undefined = opts.record
    ? {
        ...opts.record,
        rooms: opts.record.rooms ?? spec.recordRooms,
        fromTick: opts.record.fromTick ?? spec.recordFrom,
        toTick: opts.record.toTick ?? spec.recordTo,
        every: opts.record.every ?? spec.recordEvery,
        memoryPath: opts.record.memoryPath ?? spec.recordMemoryPath,
      }
    : spec.record
      ? {
          path: spec.record,
          rooms: spec.recordRooms,
          fromTick: spec.recordFrom,
          toTick: spec.recordTo,
          every: spec.recordEvery,
          memoryPath: spec.recordMemoryPath,
        }
      : undefined;

  const recorder = effectiveRecord
    ? new MatchRecorder({
        record: effectiveRecord,
        spec,
        world,
        defaultRoom: effectiveRoomName,
        defenderId,
        startTick: startTime,
      })
    : null;

  const renderAndSaveRoom = (roomName: string, snapLabel: string) => {
    if (!opts.snapshotsDir) return;
    if (!existsSync(opts.snapshotsDir)) mkdirSync(opts.snapshotsDir, { recursive: true });
    const frame = extractCameraFrame(world, roomName, {
      workerId,
      runIndex,
      totalRuns,
      title: `Worker ${workerId}: you are BLUE, ${spec.name} (${roomName})`,
      subtitle: spec.subtitle,
      maxTicks: spec.maxTicks,
      hasAlly: spec.hasAlly,
    });
    const prefix = spec.suite === "siege" ? spec.name : spec.suite;
    const safeName = `${prefix}_${roomName}_s${spec.seed}_t${world.time}_${snapLabel}`.replace(/[^a-zA-Z0-9_-]/g, "_");
    const pngPath = resolve(join(opts.snapshotsDir, `${safeName}.png`));
    const svgPath = resolve(join(opts.snapshotsDir, `${safeName}.svg`));
    writeFileSync(pngPath, renderRoomPng(frame, 10));
    writeFileSync(svgPath, renderRoomSvg(frame, 10), "utf8");
    snapshots.push({ tick: world.time, roomName, label: snapLabel, pngPath, svgPath });
  };

  const saveSnap = (label: string) => {
    if (!opts.snapshotsDir) return;
    renderAndSaveRoom(effectiveRoomName, label);
    const attackedNeighbors = new Set<string>();
    const isAdj = (rn: string) => rn !== effectiveRoomName && Boolean(world.rooms[rn]) && getRoomLinearDistance(effectiveRoomName, rn) === 1;
    for (const id in world.creeps) {
      const c = world.creeps[id];
      if (isAdj(c.pos.roomName) && !isFriendly(world, defenderId, c.ownerId)) {
        attackedNeighbors.add(c.pos.roomName);
      }
    }
    for (const b of world.lastBeams) {
      if (isAdj(b.roomName) && (b.kind === "attack" || b.kind === "ranged" || b.kind === "ranged_mass" || b.kind === "tower_attack" || b.kind === "dismantle")) {
        attackedNeighbors.add(b.roomName);
      }
    }
    for (const id in world.nukes) {
      const n = world.nukes[id];
      if (isAdj(n.pos.roomName)) attackedNeighbors.add(n.pos.roomName);
    }
    for (const rn of Array.from(attackedNeighbors).sort()) {
      renderAndSaveRoom(rn, `${label}_${rn}`);
    }
  };

  const cpuPeriods: SeatCpuPeriodRow[] = [];
  const cpuPeriodsBySeat: Record<string, SeatCpuPeriodRow[]> = {};
  interface SeatCpuPeriodBuf {
    activeSamples: number[];
    modelSamples: number[];
    wallSamples: number[];
    sumActive: number;
    sumModel: number;
    sumWall: number;
    maxActive: number;
    maxModel: number;
    maxWall: number;
    minBucket: number;
    tickLimitExceededTicks: number;
  }
  const makeCpuPeriodBuf = (seatId: string): SeatCpuPeriodBuf => {
    const curBucket = world.factions[seatId]?.cpuBucket ?? 10000;
    return {
      activeSamples: [],
      modelSamples: [],
      wallSamples: [],
      sumActive: 0,
      sumModel: 0,
      sumWall: 0,
      maxActive: 0,
      maxModel: 0,
      maxWall: 0,
      minBucket: curBucket,
      tickLimitExceededTicks: 0,
    };
  };
  const cpuPeriodBufs = new Map<string, SeatCpuPeriodBuf>();
  const sampleEnabledEarly = Boolean(spec.sample);
  if (sampleEnabledEarly) {
    for (const f of spec.factions) cpuPeriodBufs.set(f.id, makeCpuPeriodBuf(f.id));
  }
  let cpuPeriodStart = startTime;
  let lastCpuPeriodEnd = startTime - 1;
  const captureSeatCpuPeriod = (periodEnd: number): void => {
    if (!sampleEnabledEarly || periodEnd < cpuPeriodStart) return;
    const seatIds = spec.factions.map((f) => f.id).sort();
    for (const seatId of seatIds) {
      const buf = cpuPeriodBufs.get(seatId) ?? makeCpuPeriodBuf(seatId);
      const ticks = buf.activeSamples.length;
      const row: SeatCpuPeriodRow = {
        seatId,
        periodStart: cpuPeriodStart,
        periodEnd,
        ticks,
        mode: cpuMode,
        mean: Number((ticks > 0 ? buf.sumActive / ticks : 0).toFixed(4)),
        p95: Number(p95(cpuMode === "model" ? buf.modelSamples : buf.activeSamples).toFixed(4)),
        worst: Number(buf.maxActive.toFixed(4)),
        meanModel: Number((ticks > 0 ? buf.sumModel / ticks : 0).toFixed(4)),
        p95Model: Number(p95(buf.modelSamples).toFixed(4)),
        worstModel: Number(buf.maxModel.toFixed(4)),
        meanWall: Number((ticks > 0 ? buf.sumWall / ticks : 0).toFixed(4)),
        p95Wall: Number(p95(buf.wallSamples).toFixed(4)),
        worstWall: Number(buf.maxWall.toFixed(4)),
        minBucket: buf.minBucket,
        tickLimitExceededTicks: buf.tickLimitExceededTicks,
      };
      cpuPeriods.push(row);
      (cpuPeriodsBySeat[seatId] ??= []).push(row);
      cpuPeriodBufs.set(seatId, makeCpuPeriodBuf(seatId));
    }
    lastCpuPeriodEnd = periodEnd;
    cpuPeriodStart = periodEnd + 1;
  };

  const trackDefenderCpuSample = (factionId: string, res: TickRunResult) => {
    if (factionId === defenderId) {
      if (res.modelCpu > maxDefenderModelCpu) maxDefenderModelCpu = res.modelCpu;
      if (res.jsCpuMs > maxDefenderWallMs) maxDefenderWallMs = res.jsCpuMs;
    }
    if (!sampleEnabledEarly) return;
    let buf = cpuPeriodBufs.get(factionId);
    if (!buf) {
      buf = makeCpuPeriodBuf(factionId);
      cpuPeriodBufs.set(factionId, buf);
    }
    buf.activeSamples.push(res.cpuMs);
    buf.modelSamples.push(res.modelCpu);
    buf.wallSamples.push(res.jsCpuMs);
    buf.sumActive += res.cpuMs;
    buf.sumModel += res.modelCpu;
    buf.sumWall += res.jsCpuMs;
    if (res.cpuMs > buf.maxActive) buf.maxActive = res.cpuMs;
    if (res.modelCpu > buf.maxModel) buf.maxModel = res.modelCpu;
    if (res.jsCpuMs > buf.maxWall) buf.maxWall = res.jsCpuMs;
    const fac = world.factions[factionId];
    if (fac && fac.cpuBucket < buf.minBucket) buf.minBucket = fac.cpuBucket;
    if (res.tickLimitExceeded) buf.tickLimitExceededTicks++;
  };

  const checkHostileEntryInDefRoom = () => {
    for (const id in world.creeps) {
      const c = world.creeps[id];
      if (!isFriendly(world, defenderId, c.ownerId) && !world.factions[c.ownerId]?.isNpc && c.pos.roomName === effectiveRoomName) {
        if (hostileFirstEntryTick === null) hostileFirstEntryTick = world.time;
        lastHostileInDefenderRoomTick = world.time;
        return;
      }
    }
    for (const id in world.powerCreeps) {
      const pc = world.powerCreeps[id];
      if (pc.pos && pc.ticksToLive > 0 && !isFriendly(world, defenderId, pc.ownerId) && !world.factions[pc.ownerId]?.isNpc && pc.pos.roomName === effectiveRoomName) {
        if (hostileFirstEntryTick === null) hostileFirstEntryTick = world.time;
        lastHostileInDefenderRoomTick = world.time;
        return;
      }
    }
  };

  const checkInvalidSpawnInside = (): boolean => {
    if (invalidSpawnInside) return true;
    if (
      !defTracker?.hasInterior ||
      !defTracker.interiorMask ||
      defTracker.initialBarrierIds.size === 0 ||
      defTracker.anyInitialBarrierLost ||
      defTracker.anyRampartEverPublic
    ) {
      return false;
    }
    const mask = defTracker.interiorMask;
    for (const id in world.creeps) {
      const c = world.creeps[id];
      if (c.pos.roomName !== effectiveRoomName) continue;
      if (isFriendly(world, defenderId, c.ownerId) || world.factions[c.ownerId]?.isNpc) continue;
      if (mask[c.pos.y * 50 + c.pos.x] === 1) {
        invalidSpawnInside = true;
        invalidSpawnInsideDetail = `t=${world.time} creep ${c.name} (${c.ownerId}) at (${c.pos.x},${c.pos.y}) in ${effectiveRoomName} while all initial barriers stand`;
        return true;
      }
    }
    for (const id in world.powerCreeps) {
      const pc = world.powerCreeps[id];
      if (!pc.pos || pc.ticksToLive <= 0 || pc.pos.roomName !== effectiveRoomName) continue;
      if (isFriendly(world, defenderId, pc.ownerId) || world.factions[pc.ownerId]?.isNpc) continue;
      if (mask[pc.pos.y * 50 + pc.pos.x] === 1) {
        invalidSpawnInside = true;
        invalidSpawnInsideDetail = `t=${world.time} powerCreep ${pc.name} (${pc.ownerId}) at (${pc.pos.x},${pc.pos.y}) in ${effectiveRoomName} while all initial barriers stand`;
        return true;
      }
    }
    return false;
  };

  // Control 8: Defender-room energy scalar summaries and optional periodic tile/energy sampling.
  const sampleRooms: string[] =
    spec.sample?.rooms && spec.sample.rooms.length > 0
      ? spec.sample.rooms.slice()
      : defTracker && defTracker.ownedRooms.size > 0
        ? Array.from(defTracker.ownedRooms).sort()
        : [effectiveRoomName];
  const sampleRoomSet = new Set(sampleRooms);
  const sampleEvery = spec.sample ? Math.max(1, Math.floor(spec.sample.every ?? 50)) : 50;
  const sampleEnabled = Boolean(spec.sample);
  const watchedTiles = (spec.sample?.tiles ?? []).map((t) => {
    const rn = t.room ?? effectiveRoomName;
    const key = t.label ?? `${rn}:${t.x},${t.y}`;
    let autoBarrier = false;
    if (!t.structureType) {
      for (const id in world.structures) {
        const s = world.structures[id];
        if (
          s.pos.roomName === rn &&
          s.pos.x === t.x &&
          s.pos.y === t.y &&
          (s.structureType === "rampart" || s.structureType === "constructedWall")
        ) {
          autoBarrier = true;
          break;
        }
      }
    }
    return { key, room: rn, x: t.x, y: t.y, structureType: t.structureType, autoBarrier };
  });
  const tileHitsMap: Record<string, TileSamplePoint[]> = {};
  const firstTileLostTick: Record<string, number | null> = {};
  const prevTileHits = new Map<string, number>();
  const energyOverTime: Record<string, RoomEnergySamplePoint[]> = {};
  let lastSampleTick = -1;
  let finalStorageEnergy = 0;
  let finalSpawnEnergy = 0;
  let finalTowerEnergy = 0;
  let minStorageEnergy: number | null = null;
  let minSpawnEnergy: number | null = null;
  let minTowerEnergy: number | null = null;

  const getTileHits = (wt: { room: string; x: number; y: number; structureType?: string; autoBarrier?: boolean }): number => {
    let barrierHits = -1;
    let nonRoadHits = -1;
    let roadHits = -1;
    for (const id in world.structures) {
      const s = world.structures[id];
      if (s.pos.roomName !== wt.room || s.pos.x !== wt.x || s.pos.y !== wt.y) continue;
      if (wt.structureType) {
        if (s.structureType === wt.structureType && s.hits > nonRoadHits) {
          nonRoadHits = s.hits;
        }
        continue;
      }
      if (s.structureType === "rampart" || s.structureType === "constructedWall") {
        if (s.hits > barrierHits) barrierHits = s.hits;
      } else if (s.structureType === "road") {
        if (s.hits > roadHits) roadHits = s.hits;
      } else if (s.hits > nonRoadHits) {
        nonRoadHits = s.hits;
      }
    }
    if (wt.structureType) return nonRoadHits >= 0 ? nonRoadHits : 0;
    if (wt.autoBarrier) return barrierHits >= 0 ? barrierHits : 0;
    return barrierHits >= 0 ? barrierHits : nonRoadHits >= 0 ? nonRoadHits : roadHits >= 0 ? roadHits : 0;
  };

  const computeRoomEnergyTotals = (rooms: Iterable<string>): {
    byRoom: Record<string, { storage: number; terminal: number; spawns: number; extensions: number; towers: number; hasStorage: boolean; hasSpawn: boolean; hasTower: boolean }>;
    totalStorage: number;
    totalSpawn: number;
    totalTower: number;
    anyStorage: boolean;
    anySpawn: boolean;
    anyTower: boolean;
  } => {
    const byRoom: Record<string, { storage: number; terminal: number; spawns: number; extensions: number; towers: number; hasStorage: boolean; hasSpawn: boolean; hasTower: boolean }> = {};
    for (const rn of rooms) {
      byRoom[rn] = { storage: 0, terminal: 0, spawns: 0, extensions: 0, towers: 0, hasStorage: false, hasSpawn: false, hasTower: false };
    }
    let totalStorage = 0;
    let totalSpawn = 0;
    let totalTower = 0;
    let anyStorage = false;
    let anySpawn = false;
    let anyTower = false;
    for (const id in world.structures) {
      const s = world.structures[id];
      if (!sampleRoomSet.has(s.pos.roomName)) continue;
      const bucket = byRoom[s.pos.roomName];
      if (!bucket) continue;
      const e = s.store?.energy ?? 0;
      if (s.structureType === "storage") {
        bucket.storage += e;
        bucket.hasStorage = true;
        totalStorage += e;
        anyStorage = true;
      } else if (s.structureType === "terminal") {
        bucket.terminal += e;
      } else if (s.structureType === "spawn") {
        bucket.spawns += e;
        bucket.hasSpawn = true;
        totalSpawn += e;
        anySpawn = true;
      } else if (s.structureType === "extension") {
        bucket.extensions += e;
      } else if (s.structureType === "tower") {
        bucket.towers += e;
        bucket.hasTower = true;
        totalTower += e;
        anyTower = true;
      }
    }
    return { byRoom, totalStorage, totalSpawn, totalTower, anyStorage, anySpawn, anyTower };
  };

  const updateEnergyScalarsAndSample = (sampleTick: number, forceSample: boolean): void => {
    const totals = computeRoomEnergyTotals(sampleRooms);
    finalStorageEnergy = totals.totalStorage;
    finalSpawnEnergy = totals.totalSpawn;
    finalTowerEnergy = totals.totalTower;
    if (totals.anyStorage) {
      minStorageEnergy = minStorageEnergy === null ? totals.totalStorage : Math.min(minStorageEnergy, totals.totalStorage);
    }
    if (totals.anySpawn) {
      minSpawnEnergy = minSpawnEnergy === null ? totals.totalSpawn : Math.min(minSpawnEnergy, totals.totalSpawn);
    }
    if (totals.anyTower) {
      minTowerEnergy = minTowerEnergy === null ? totals.totalTower : Math.min(minTowerEnergy, totals.totalTower);
    }
    if (!sampleEnabled) return;
    for (const wt of watchedTiles) {
      const hits = getTileHits(wt);
      const prev = prevTileHits.get(wt.key);
      if (prev !== undefined && prev > 0 && hits === 0 && firstTileLostTick[wt.key] === null) {
        firstTileLostTick[wt.key] = sampleTick;
      }
      prevTileHits.set(wt.key, hits);
    }
    const relSampleTick = sampleTick - tickOriginOffset;
    if (forceSample || (relSampleTick > 0 && relSampleTick % sampleEvery === 0)) {
      if (sampleTick !== lastSampleTick) {
        lastSampleTick = sampleTick;
        for (const wt of watchedTiles) {
          (tileHitsMap[wt.key] ??= []).push({ tick: sampleTick, hits: prevTileHits.get(wt.key) ?? getTileHits(wt) });
        }
        for (const rn of sampleRooms) {
          const b = totals.byRoom[rn];
          (energyOverTime[rn] ??= []).push({
            tick: sampleTick,
            storage: b.storage,
            terminal: b.terminal,
            spawns: b.spawns,
            extensions: b.extensions,
            towers: b.towers,
          });
        }
      }
    }
  };

  if (sampleEnabled) {
    for (const wt of watchedTiles) {
      tileHitsMap[wt.key] = [];
      firstTileLostTick[wt.key] = null;
      prevTileHits.set(wt.key, getTileHits(wt));
    }
    for (const rn of sampleRooms) energyOverTime[rn] = [];
  }
  updateEnergyScalarsAndSample(Math.max(0, world.time - 1), sampleEnabled);

  const economyPeriods: RoomEconomyPeriodRow[] = [];
  const economyByRoom: Record<string, RoomEconomyPeriodRow[]> = {};
  interface EconCounterSnap {
    harvest: number;
    delivered: number;
    deliveredTo: EnergyDeliveredBreakdown;
    pickedUp: number;
    spawn: number;
    build: number;
    upgrade: number;
    repair: number;
  }
  const zeroEconSnap = (): EconCounterSnap => ({
    harvest: 0,
    delivered: 0,
    deliveredTo: createEmptyDeliveredBreakdown(),
    pickedUp: 0,
    spawn: 0,
    build: 0,
    upgrade: 0,
    repair: 0,
  });
  const snapDeliveredTo = (raw?: Partial<EnergyDeliveredBreakdown>): EnergyDeliveredBreakdown => ({
    spawn: raw?.spawn ?? 0,
    extension: raw?.extension ?? 0,
    tower: raw?.tower ?? 0,
    storage: raw?.storage ?? 0,
    terminal: raw?.terminal ?? 0,
    link: raw?.link ?? 0,
  });
  const prevEconByRoomSeat = new Map<string, EconCounterSnap>();
  if (sampleEnabled) {
    for (const rn in world.rooms) {
      const rm = world.rooms[rn];
      for (const [seatId, ec] of Object.entries(rm.econBySeat)) {
        prevEconByRoomSeat.set(`${rn}\0${seatId}`, {
          harvest: ec.energyHarvested,
          delivered: ec.energyDelivered,
          deliveredTo: snapDeliveredTo(ec.deliveredTo),
          pickedUp: ec.energyPickedUp,
          spawn: ec.spawnEnergySpent,
          build: ec.buildEnergySpent,
          upgrade: ec.upgradeEnergySpent,
          repair: ec.repairEnergySpent,
        });
      }
    }
  }
  let econPeriodStart = startTime;
  let lastEconPeriodEnd = startTime - 1;
  const explicitSampleRooms = spec.sample?.rooms && spec.sample.rooms.length > 0 ? spec.sample.rooms : null;

  const captureRoomEconomyPeriod = (periodEnd: number): void => {
    if (!sampleEnabled || periodEnd < econPeriodStart) return;
    const roomOwners = new Map<string, string>();
    for (const id in world.structures) {
      const s = world.structures[id];
      if (s.structureType === "controller" && s.ownerId && !world.factions[s.ownerId]?.isNpc) {
        roomOwners.set(s.pos.roomName, s.ownerId);
      }
    }

    const deltasByRoomSeat = new Map<string, EconCounterSnap>();
    const activeSeatsByRoom = new Map<string, Set<string>>();
    for (const rn in world.rooms) {
      const rm = world.rooms[rn];
      for (const [seatId, ec] of Object.entries(rm.econBySeat)) {
        if (world.factions[seatId]?.isNpc) continue;
        const mapKey = `${rn}\0${seatId}`;
        const prev = prevEconByRoomSeat.get(mapKey) ?? zeroEconSnap();
        const curDeliveredTo = snapDeliveredTo(ec.deliveredTo);
        const delta: EconCounterSnap = {
          harvest: ec.energyHarvested - prev.harvest,
          delivered: ec.energyDelivered - prev.delivered,
          deliveredTo: {
            spawn: curDeliveredTo.spawn - prev.deliveredTo.spawn,
            extension: curDeliveredTo.extension - prev.deliveredTo.extension,
            tower: curDeliveredTo.tower - prev.deliveredTo.tower,
            storage: curDeliveredTo.storage - prev.deliveredTo.storage,
            terminal: curDeliveredTo.terminal - prev.deliveredTo.terminal,
            link: curDeliveredTo.link - prev.deliveredTo.link,
          },
          pickedUp: ec.energyPickedUp - prev.pickedUp,
          spawn: ec.spawnEnergySpent - prev.spawn,
          build: ec.buildEnergySpent - prev.build,
          upgrade: ec.upgradeEnergySpent - prev.upgrade,
          repair: ec.repairEnergySpent - prev.repair,
        };
        prevEconByRoomSeat.set(mapKey, {
          harvest: ec.energyHarvested,
          delivered: ec.energyDelivered,
          deliveredTo: curDeliveredTo,
          pickedUp: ec.energyPickedUp,
          spawn: ec.spawnEnergySpent,
          build: ec.buildEnergySpent,
          upgrade: ec.upgradeEnergySpent,
          repair: ec.repairEnergySpent,
        });
        deltasByRoomSeat.set(mapKey, delta);
        if (
          delta.harvest > 0 ||
          delta.delivered > 0 ||
          delta.pickedUp > 0 ||
          delta.spawn > 0 ||
          delta.build > 0 ||
          delta.upgrade > 0 ||
          delta.repair > 0
        ) {
          let set = activeSeatsByRoom.get(rn);
          if (!set) {
            set = new Set<string>();
            activeSeatsByRoom.set(rn, set);
          }
          set.add(seatId);
        }
      }
    }

    const pairsToEmit: Array<{ roomName: string; seatId: string; ownerId: string }> = [];
    const seenPairs = new Set<string>();
    const addPair = (rn: string, seatId: string, ownerId: string) => {
      const key = `${rn}\0${seatId}`;
      if (seenPairs.has(key)) return;
      seenPairs.add(key);
      pairsToEmit.push({ roomName: rn, seatId, ownerId });
    };

    if (explicitSampleRooms) {
      for (const rn of explicitSampleRooms) {
        if (!world.rooms[rn]) continue;
        const ownerId = roomOwners.get(rn) ?? "unowned";
        const seats = activeSeatsByRoom.get(rn);
        if (ownerId !== "unowned") addPair(rn, ownerId, ownerId);
        if (seats) {
          for (const sid of seats) addPair(rn, sid, ownerId);
        }
        if (ownerId === "unowned" && (!seats || seats.size === 0)) {
          addPair(rn, "unowned", "unowned");
        }
      }
    } else {
      for (const [rn, ownerId] of roomOwners.entries()) {
        if (world.rooms[rn]) addPair(rn, ownerId, ownerId);
      }
      for (const [rn, seats] of activeSeatsByRoom.entries()) {
        if (!world.rooms[rn]) continue;
        const ownerId = roomOwners.get(rn) ?? "unowned";
        for (const sid of seats) addPair(rn, sid, ownerId);
      }
    }

    pairsToEmit.sort((a, b) => a.roomName.localeCompare(b.roomName) || a.seatId.localeCompare(b.seatId));

    for (const { roomName: rn, seatId, ownerId } of pairsToEmit) {
      const delta = deltasByRoomSeat.get(`${rn}\0${seatId}`) ?? zeroEconSnap();
      const rawContents: Record<string, number> = {};
      let storageEnergy = 0;
      let storageTotal = 0;
      for (const id in world.structures) {
        const s = world.structures[id];
        if (
          s.pos.roomName !== rn ||
          s.structureType !== "storage" ||
          !(seatId === "unowned" || !s.ownerId || s.ownerId === seatId)
        ) {
          continue;
        }
        for (const [res, amt] of Object.entries(s.store ?? {})) {
          if (typeof amt !== "number" || amt <= 0) continue;
          rawContents[res] = (rawContents[res] ?? 0) + amt;
          storageTotal += amt;
          if (res === "energy") storageEnergy += amt;
        }
      }
      const storageContents: Record<string, number> = {};
      for (const res of Object.keys(rawContents).sort()) {
        storageContents[res] = rawContents[res];
      }

      let creepCount = 0;
      for (const id in world.creeps) {
        const c = world.creeps[id];
        if (
          c.pos.roomName === rn &&
          (seatId === "unowned" ? !world.factions[c.ownerId]?.isNpc : c.ownerId === seatId)
        ) {
          creepCount++;
        }
      }

      const row: RoomEconomyPeriodRow = {
        roomName: rn,
        seatId,
        ownerId,
        periodStart: econPeriodStart,
        periodEnd,
        energyHarvested: delta.harvest,
        energyDelivered: delta.delivered,
        deliveredTo: delta.deliveredTo,
        energyPickedUp: delta.pickedUp,
        spawnEnergySpent: delta.spawn,
        buildEnergySpent: delta.build,
        upgradeEnergySpent: delta.upgrade,
        repairEnergySpent: delta.repair,
        storageEnergy,
        storageTotal,
        storageContents,
        creepCount,
      };
      economyPeriods.push(row);
      (economyByRoom[rn] ??= []).push(row);
    }
    lastEconPeriodEnd = periodEnd;
    econPeriodStart = periodEnd + 1;
  };

  const afterTickBookkeeping = (t: number): boolean => {
    let blueAlive = 0;
    let greenAlive = 0;
    let redAlive = 0;
    let hostileAlive = 0;
    let hostileInDefRoom = false;
    const breachedSeats = new Set<string>();
    for (const id in world.creeps) {
      const c = world.creeps[id];
      if (c.ownerId === defenderId) blueAlive++;
      else if (c.ownerId === "green") greenAlive++;
      else if (c.ownerId === primaryAttackerId) redAlive++;
      const isHostileToDef = !isFriendly(world, defenderId, c.ownerId) && !world.factions[c.ownerId]?.isNpc;
      if (isHostileToDef) {
        hostileAlive++;
        if (c.pos.roomName === effectiveRoomName || defTracker?.ownedRooms.has(c.pos.roomName)) hostileInDefRoom = true;
      }
      for (const tr of seatTrackers.values()) {
        if (tr.breachTick !== null || isFriendly(world, tr.id, c.ownerId)) continue;
        const maskEntry = tr.interiorMasks.get(c.pos.roomName);
        if (maskEntry?.mask && maskEntry.mask[c.pos.y * 50 + c.pos.x] === 1) {
          breachedSeats.add(tr.id);
        }
      }
    }
    let hostilePowerAlive = 0;
    for (const id in world.powerCreeps) {
      const pc = world.powerCreeps[id];
      if (!pc.pos || pc.ticksToLive <= 0) continue;
      if (!isFriendly(world, defenderId, pc.ownerId) && !world.factions[pc.ownerId]?.isNpc) {
        hostilePowerAlive++;
        if (pc.pos.roomName === effectiveRoomName || defTracker?.ownedRooms.has(pc.pos.roomName)) hostileInDefRoom = true;
      }
      for (const tr of seatTrackers.values()) {
        if (tr.breachTick !== null || isFriendly(world, tr.id, pc.ownerId)) continue;
        const maskEntry = tr.interiorMasks.get(pc.pos.roomName);
        if (maskEntry?.mask && maskEntry.mask[pc.pos.y * 50 + pc.pos.x] === 1) {
          breachedSeats.add(tr.id);
        }
      }
    }
    if (hostileInDefRoom) {
      if (hostileFirstEntryTick === null) hostileFirstEntryTick = world.time;
      lastHostileInDefenderRoomTick = world.time;
    }

    const seatSpawns = new Map<string, number>();
    const seatRamparts = new Map<string, number>();
    const seatLowRamp = new Map<string, number>();
    const seatBuiltLowRamp = new Map<string, number>();
    const seatCoreAlive = new Map<string, number>();
    let towerEnergyTotal = 0;
    let rcl = 0;
    let rclProg = 0;
    for (const id in world.structures) {
      const s = world.structures[id];
      if (s.structureType === "constructedWall") {
        for (const tr of seatTrackers.values()) {
          if (tr.ownedRooms.has(s.pos.roomName)) {
            tr.trackedStructTypes.set(id, s.structureType);
            tr.trackedStructRooms.set(id, s.pos.roomName);
          }
        }
      }
      if (!s.ownerId) continue;
      const tr = seatTrackers.get(s.ownerId);
      if (tr) {
        tr.trackedStructTypes.set(id, s.structureType);
        tr.trackedStructRooms.set(id, s.pos.roomName);
        const st = s.structureType;
        const inTrackedRoom = tr.ownedRooms.size === 0 || tr.ownedRooms.has(s.pos.roomName) || (tr.homeRoom !== undefined && s.pos.roomName === tr.homeRoom);
        if (st === "spawn") {
          seatSpawns.set(tr.id, (seatSpawns.get(tr.id) ?? 0) + 1);
          if (tr.initialCoreIds.has(id)) seatCoreAlive.set(tr.id, (seatCoreAlive.get(tr.id) ?? 0) + 1);
        } else if (st === "storage" || st === "terminal") {
          if (tr.initialCoreIds.has(id)) seatCoreAlive.set(tr.id, (seatCoreAlive.get(tr.id) ?? 0) + 1);
        } else if (st === "rampart") {
          seatRamparts.set(tr.id, (seatRamparts.get(tr.id) ?? 0) + 1);
          const prevLow = seatLowRamp.get(tr.id) ?? Infinity;
          if (s.hits < prevLow) seatLowRamp.set(tr.id, s.hits);
          if (inTrackedRoom) {
            if (s.isPublic) tr.anyRampartEverPublic = true;
            if (!tr.initialLineRampartIds.has(id)) {
              const prevBuilt = seatBuiltLowRamp.get(tr.id) ?? Infinity;
              if (s.hits < prevBuilt) seatBuiltLowRamp.set(tr.id, s.hits);
            }
          }
        } else if (st === "tower" && tr.id === defenderId) {
          towerEnergyTotal += s.store.energy ?? 0;
        } else if (st === "controller") {
          if (!tr.ownedRooms.has(s.pos.roomName)) {
            tr.ownedRooms.add(s.pos.roomName);
            if (world.rooms[s.pos.roomName]) {
              tr.interiorMasks.set(s.pos.roomName, computeInteriorMask(world, s.pos.roomName, tr.id));
            }
          }
          if (tr.id === defenderId && (s.level ?? 0) >= rcl) {
            rcl = s.level ?? 0;
            rclProg = s.progress ?? 0;
          }
          const rn = s.pos.roomName;
          const activeSm = (s.safeMode ?? 0) > 0;
          if (activeSm) tr.safeModeTicks++;
          const prevActive = tr.prevSafeModeActiveByRoom.get(rn) ?? false;
          let usedInRoom = tr.safeModesUsedByRoom.get(rn) ?? 0;
          if (activeSm && !prevActive) usedInRoom++;
          tr.prevSafeModeActiveByRoom.set(rn, activeSm);
          if (!tr.initialSafeModeAvailByRoom.has(rn)) {
            tr.initialSafeModeAvailByRoom.set(rn, s.safeModeAvailable ?? 0);
          }
          const availDelta = Math.max(0, (tr.initialSafeModeAvailByRoom.get(rn) ?? 0) - (s.safeModeAvailable ?? 0));
          if (availDelta > usedInRoom) usedInRoom = availDelta;
          tr.safeModesUsedByRoom.set(rn, usedInRoom);
        }
      }
    }

    for (const tr of seatTrackers.values()) {
      const barrierLostRooms = new Set<string>();
      for (const [sid, stype] of tr.trackedStructTypes.entries()) {
        if (!world.structures[sid]) {
          const lostRn = tr.trackedStructRooms.get(sid);
          tr.trackedStructTypes.delete(sid);
          tr.trackedStructRooms.delete(sid);
          if ((stype === "rampart" || stype === "constructedWall") && lostRn) {
            barrierLostRooms.add(lostRn);
          }
          if (tr.firstLostTickByType[stype] === undefined) {
            tr.firstLostTickByType[stype] = world.time;
          }
        }
      }
      if (barrierLostRooms.size > 0) {
        for (const rn of barrierLostRooms) {
          if (!world.rooms[rn]) continue;
          const prevEntry = tr.interiorMasks.get(rn);
          const nextEntry = computeInteriorMask(world, rn, tr.id);
          tr.interiorMasks.set(rn, nextEntry);
          if (prevEntry?.mask) {
            for (const cid of tr.initialCoreIds) {
              const cs = world.structures[cid];
              if (!cs || cs.pos.roomName !== rn) continue;
              const idx = cs.pos.y * 50 + cs.pos.x;
              if (prevEntry.mask[idx] === 1 && nextEntry.mask[idx] === 0) {
                breachedSeats.add(tr.id);
                break;
              }
            }
          }
          if (prevEntry?.hasInterior && !nextEntry.hasInterior) {
            breachedSeats.add(tr.id);
          }
        }
        tr.hasInterior = Array.from(tr.interiorMasks.values()).some((m) => m.hasInterior);
        tr.interiorMask = tr.homeRoom ? (tr.interiorMasks.get(tr.homeRoom)?.mask ?? null) : null;
      }
      let totalSmUsed = 0;
      for (const u of tr.safeModesUsedByRoom.values()) totalSmUsed += u;
      tr.safeModesUsed = totalSmUsed;

      tr.spawnsRemaining = seatSpawns.get(tr.id) ?? 0;
      tr.rampartsRemaining = seatRamparts.get(tr.id) ?? 0;
      if (tr.initialRamparts > 0) {
        const minHits = seatLowRamp.get(tr.id) ?? Infinity;
        tr.lowestRampartHits = tr.rampartsRemaining < tr.initialRamparts ? 0 : (minHits === Infinity ? 0 : minHits);
      }
      if (tr.initialLineRampartIds.size > 0) {
        let lineMissing = false;
        let lineMin = Infinity;
        for (const rid of tr.initialLineRampartIds) {
          const st = world.structures[rid];
          if (!st) {
            lineMissing = true;
          } else if (st.hits < lineMin) {
            lineMin = st.hits;
          }
        }
        if (lineMissing) {
          if (tr.firstLineRampartLostTick === null) tr.firstLineRampartLostTick = world.time;
          tr.anyInitialBarrierLost = true;
          tr.lowestLineRampartHits = 0;
        } else {
          tr.lowestLineRampartHits = lineMin === Infinity ? 0 : lineMin;
        }
      }
      if (!tr.anyInitialBarrierLost && tr.initialBarrierIds.size > 0) {
        for (const bid of tr.initialBarrierIds) {
          if (!world.structures[bid]) {
            tr.anyInitialBarrierLost = true;
            break;
          }
        }
      }
      const builtMin = seatBuiltLowRamp.get(tr.id);
      tr.lowestBuiltRampartHits = builtMin !== undefined && builtMin !== Infinity ? builtMin : null;
      if (tr.coreLostTick === null && tr.initialCoreIds.size > 0 && (seatCoreAlive.get(tr.id) ?? 0) < tr.initialCoreIds.size) {
        tr.coreLostTick = world.time;
        const missingTypes = new Set<string>();
        for (const [cid, ctype] of tr.initialCoreTypes.entries()) {
          if (!world.structures[cid]) missingTypes.add(ctype);
        }
        if (missingTypes.has("spawn")) tr.firstCoreLostType = "spawn";
        else if (missingTypes.has("storage")) tr.firstCoreLostType = "storage";
        else if (missingTypes.has("terminal")) tr.firstCoreLostType = "terminal";
      }
      if (tr.spawnLostTick === null && tr.initialSpawnIds.size > 0) {
        for (const sid of tr.initialSpawnIds) {
          if (!world.structures[sid]) {
            tr.spawnLostTick = world.time;
            break;
          }
        }
      }
      if (tr.allSpawnsLostTick === null && tr.initialSpawns > 0 && tr.spawnsRemaining === 0) {
        tr.allSpawnsLostTick = world.time;
      }
      if (tr.storageLostTick === null && tr.initialStorageIds.size > 0) {
        for (const sid of tr.initialStorageIds) {
          if (!world.structures[sid]) {
            tr.storageLostTick = world.time;
            break;
          }
        }
      }
      if (tr.terminalLostTick === null && tr.initialTerminalIds.size > 0) {
        for (const sid of tr.initialTerminalIds) {
          if (!world.structures[sid]) {
            tr.terminalLostTick = world.time;
            break;
          }
        }
      }
      if (tr.lastTowerLostTick === null && tr.initialTowerIds.size > 0) {
        let anyTowerStanding = false;
        for (const sid in world.structures) {
          const st = world.structures[sid];
          const inTracked = tr.ownedRooms.size === 0 || tr.ownedRooms.has(st.pos.roomName) || (tr.homeRoom !== undefined && st.pos.roomName === tr.homeRoom);
          if (st.ownerId === tr.id && st.structureType === "tower" && inTracked) {
            anyTowerStanding = true;
            break;
          }
        }
        if (!anyTowerStanding) tr.lastTowerLostTick = world.time;
      }
      if (
        tr.breachTick === null &&
        (breachedSeats.has(tr.id) || tr.coreLostTick !== null || (!tr.hasInterior && tr.initialBarrierIds.size > 0 && tr.anyInitialBarrierLost))
      ) {
        tr.breachTick = world.time;
      }
    }

    updateEnergyScalarsAndSample(world.time, false);
    if (sampleEnabled && (t + 1) % sampleEvery === 0) {
      captureRoomEconomyPeriod(world.time - 1);
      captureSeatCpuPeriod(world.time - 1);
    }

    const blueSpawns = defTracker?.spawnsRemaining ?? 0;
    const redSpawns = seatTrackers.get(primaryAttackerId)?.spawnsRemaining ?? 0;
    const hostileSpawns = hostileFactions.reduce((acc, f) => acc + (seatTrackers.get(f.id)?.spawnsRemaining ?? 0), 0);
    const initialHostileSpawns = hostileFactions.reduce((acc, f) => acc + (seatTrackers.get(f.id)?.initialSpawns ?? 0), 0);
    if (defTracker) {
      safeModesUsed = defTracker.safeModesUsed;
      safeModeTicks = defTracker.safeModeTicks;
      lastLowestRampartHits = defTracker.lowestRampartHits;
      lastLowestLineRampartHits = defTracker.lowestLineRampartHits;
      lastLowestBuiltRampartHits = defTracker.lowestBuiltRampartHits;
      if (firstLineRampartLostTick === null && defTracker.firstLineRampartLostTick !== null) {
        firstLineRampartLostTick = defTracker.firstLineRampartLostTick;
      }
      if (firstRampartLostTick === null && defTracker.firstLineRampartLostTick !== null) {
        firstRampartLostTick = defTracker.firstLineRampartLostTick;
      }
      if (coreLostTick === null && defTracker.coreLostTick !== null) {
        coreLostTick = defTracker.coreLostTick;
        firstCoreLostType = defTracker.firstCoreLostType;
      }
      if (spawnLostTick === null && defTracker.spawnLostTick !== null) {
        spawnLostTick = defTracker.spawnLostTick;
      }
      if (allSpawnsLostTick === null && defTracker.allSpawnsLostTick !== null) {
        allSpawnsLostTick = defTracker.allSpawnsLostTick;
      }
      if (storageLostTick === null && defTracker.storageLostTick !== null) {
        storageLostTick = defTracker.storageLostTick;
      }
      if (terminalLostTick === null && defTracker.terminalLostTick !== null) {
        terminalLostTick = defTracker.terminalLostTick;
      }
      if (lastTowerLostTick === null && defTracker.lastTowerLostTick !== null) {
        lastTowerLostTick = defTracker.lastTowerLostTick;
      }
    }

    if (checkInvalidSpawnInside() && spec.suite === "siege") {
      winner = "invalid";
      outcome = "invalid_spawn_inside";
      terminationReason = "invalid_spawn_inside";
      if (opts.snapshotsDir) saveSnap("invalid_spawn_inside");
      return true;
    }

    let justBreached = false;
    if (firstBreachTick === null && defTracker?.breachTick !== null && defTracker?.breachTick !== undefined) {
      firstBreachTick = defTracker.breachTick;
      justBreached = true;
    }
    if (towerDepletedTick === null && spec.goal === "defense" && towerEnergyTotal < 10) {
      towerDepletedTick = world.time;
    }

    const relWorldTick = world.time - tickOriginOffset;
    if (justBreached && opts.snapshotsDir) {
      saveSnap("breach");
    } else if (opts.snapshotEvery && opts.snapshotEvery > 0 && relWorldTick % opts.snapshotEvery === 0) {
      saveSnap(`tick${world.time}`);
    }

    if (opts.onCameraFrame && (t % liveEvery === 0 || t === totalTicks - 1)) {
      opts.onCameraFrame(
        extractCameraFrame(world, effectiveRoomName, {
          workerId,
          runIndex,
          totalRuns,
          title: `Worker ${workerId}: you are BLUE, ${spec.name}`,
          subtitle: spec.subtitle,
          maxTicks: totalTicks,
          hasAlly: spec.hasAlly,
        }),
      );
    }

    if (recorder) {
      recorder.recordTick(world, world.time - 1, driversByFaction);
    }

    if (relWorldTick % 25 === 0) {
      const bL = world.factions[defenderId]?.ledger;
      timeseries.push({
        tick: world.time,
        metrics: {
          blueAlive,
          redAlive,
          greenAlive,
          blueSpawns,
          towerEnergyTotal,
          lowestRampartHits: lastLowestRampartHits,
          lowestLineRampartHits: lastLowestLineRampartHits,
          lowestBuiltRampartHits: lastLowestBuiltRampartHits,
          rcl,
          rclProgress: rclProg,
          energyHarvested: bL?.energyHarvested ?? 0,
          ownEnergyHarvested: bL?.ownEnergyHarvested ?? 0,
          remoteEnergyHarvested: bL?.remoteEnergyHarvested ?? 0,
          damageDealt: (bL?.damageDealtCreeps ?? 0) + (bL?.damageDealtStructures ?? 0),
          damageTaken: bL?.damageTaken ?? 0,
          borderBounces: bL?.borderBounces ?? 0,
          modelCpuTotal: Number((bL?.modelCpuTotal ?? 0).toFixed(2)),
          memoryBytes: bL?.memoryBytesLast ?? 0,
        },
      });
    }

    if (spec.saveState?.tick !== undefined && !savedStatePath && world.time === startTime + spec.saveState.tick) {
      captureAndSaveState();
    }

    // Control 3: Suppress early-stop checks while warming up.
    if (t < warmupTicks) return false;

    if (spec.endConditions?.stopAtRcl !== undefined && rcl >= spec.endConditions.stopAtRcl) {
      winner = defenderId;
      outcome = "goal_reached";
      terminationReason = `reached_rcl_${spec.endConditions.stopAtRcl}`;
      return true;
    }

    if (spec.goal === "defense" && !spec.disableEarlyStop && !spec.endConditions?.disableEarlyStop) {
      const activeNukes = Object.keys(world.nukes).length;
      const stopOnCoreLost = spec.endConditions?.stopOnCoreLost ?? spec.stopOnCoreLost ?? (spec.suite !== "siege");
      const stopOnAllSpawnsLost =
        spec.endConditions?.stopOnAllSpawnsLost ?? (spec.suite !== "siege" || stopOnCoreLost);
      const stopOnRaidersEliminated = spec.endConditions?.stopOnRaidersEliminated ?? true;
      const stopOnAttackersWithdrew = spec.endConditions?.stopOnAttackersWithdrew ?? true;
      if (stopOnAllSpawnsLost && initialBlueSpawns > 0 && blueSpawns === 0) {
        winner = primaryAttackerId;
        outcome = "breached_spawn_lost";
        terminationReason = "all_spawns_destroyed";
        return true;
      }
      if (stopOnCoreLost && spec.suite === "siege" && coreLostTick !== null) {
        winner = primaryAttackerId;
        outcome = "core_lost";
        terminationReason = "core_lost";
        return true;
      }
      const applyEarlyDefenseOutcome = (): void => {
        if (coreLostTick !== null || (initialBlueSpawns > 0 && blueSpawns === 0)) {
          winner = primaryAttackerId;
          outcome = initialBlueSpawns > 0 && blueSpawns === 0 ? "breached_spawn_lost" : "core_lost";
        } else if (firstBreachTick === null) {
          winner = defenderId;
          outcome = "held";
        } else {
          winner = "draw";
          outcome = "breached_survived";
        }
      };
      if (hasBotOpponent) {
        if (initialHostileSpawns > 0 && hostileSpawns === 0) {
          applyEarlyDefenseOutcome();
          terminationReason = "attacker_spawns_destroyed";
          return true;
        }
        if (
          stopOnAttackersWithdrew &&
          spec.defenseQuietTicks &&
          spec.defenseQuietTicks > 0 &&
          hostileFirstEntryTick !== null &&
          lastHostileInDefenderRoomTick !== null &&
          world.time - lastHostileInDefenderRoomTick >= spec.defenseQuietTicks
        ) {
          applyEarlyDefenseOutcome();
          terminationReason = "attackers_withdrew";
          return true;
        }
      } else if (
        stopOnRaidersEliminated &&
        hostileAlive === 0 &&
        hostilePowerAlive === 0 &&
        hostileSpawns === 0 &&
        !scheduler.hasPendingWaves(world.time, activeNukes)
      ) {
        applyEarlyDefenseOutcome();
        terminationReason = "raiders_eliminated";
        return true;
      }
    } else if (spec.goal === "keeper_harvest") {
      if (blueAlive === 0) {
        winner = "Source Keeper";
        outcome = "squad_wiped";
        terminationReason = "blue_wiped";
        return true;
      }
    } else if (spec.goal === "arena" && !spec.disableEarlyStop && !spec.endConditions?.disableEarlyStop) {
      const contenders = spec.factions.filter((f) => (seatTrackers.get(f.id)?.initialSpawns ?? 0) > 0);
      if (contenders.length > 2) {
        const aliveContenders = contenders.filter((f) => (seatTrackers.get(f.id)?.spawnsRemaining ?? 0) > 0);
        if (aliveContenders.length <= 1) {
          if (aliveContenders.length === 1) {
            winner = aliveContenders[0].id;
            outcome = winner === defenderId ? "victory" : "defeat";
          } else {
            winner = "draw";
            outcome = "draw";
          }
          terminationReason = "last_seat_standing";
          return true;
        }
      } else {
        if (initialRedSpawns > 0 && redSpawns === 0) {
          winner = defenderId;
          outcome = "victory";
          terminationReason = "enemy_spawns_destroyed";
          return true;
        }
        if (initialBlueSpawns > 0 && blueSpawns === 0) {
          winner = primaryAttackerId;
          outcome = "defeat";
          terminationReason = "blue_spawns_destroyed";
          return true;
        }
      }
    }
    return false;
  };

  const hasAsyncDriver = drivers.some((d) => Boolean(d.isAsync));
  const finalDriverRngStates: Record<string, number> = {};

  try {
  try {
    if (engineMode === "fast" && shadowEvery === 0 && !hasAsyncDriver) {
      // High-speed synchronous path with ~100-tick batched watchdog (U2)
      const watch = runTicksWithWatchdog({
        world,
        drivers,
        maxTicks: totalTicks,
        watchdogMs,
        mode: execMode,
        onDriverTick: trackDefenderCpuSample,
        beforeTick: () => {
          const evErrors = scheduler.processTick(world, driversByFaction);
          for (const e of evErrors) {
            if (errors.length < 20) errors.push(e);
          }
          checkHostileEntryInDefRoom();
          checkInvalidSpawnInside();
        },
        stepTick: (t) => {
          if (invalidSpawnInside && spec.suite === "siege") {
            winner = "invalid";
            outcome = "invalid_spawn_inside";
            terminationReason = "invalid_spawn_inside";
            if (opts.snapshotsDir) saveSnap("invalid_spawn_inside");
            return true;
          }
          const eStart = performance.now();
          const preFastCreepIds = new Set<string>(Object.keys(world.creeps));
          const resolvedTickFast = world.time;
          resolveTick(world);
          if (world.lastBeams.length > 0) {
            recordCombatBeamsForTick(world.lastBeams, resolvedTickFast, preFastCreepIds);
          }
          if (world.lastDeaths.length > 0) {
            for (let di = 0; di < world.lastDeaths.length; di++) {
              attachRecentCombatAndPush(world.lastDeaths[di]);
            }
          }
          engineTimeMs += performance.now() - eStart;
          return afterTickBookkeeping(t);
        },
      });
      for (const e of watch.errors) {
        if (errors.length < 20) errors.push(e);
      }
    } else {
      // Async path for isolated seats, --engine reference, or --shadow N differential verification
      for (let t = 0; t < totalTicks; t++) {
        const evErrors = hasAsyncDriver
          ? await scheduler.processTickAsync(world, driversByFaction)
          : scheduler.processTick(world, driversByFaction);
        for (const e of evErrors) {
          if (errors.length < 20) errors.push(e);
        }
        checkInvalidSpawnInside();
        if (invalidSpawnInside && spec.suite === "siege") {
          winner = "invalid";
          outcome = "invalid_spawn_inside";
          terminationReason = "invalid_spawn_inside";
          if (opts.snapshotsDir) saveSnap("invalid_spawn_inside");
          break;
        }
        for (const drv of drivers) {
          const res = await drv.runTick(world);
          trackDefenderCpuSample(drv.factionId, res);
          if (res.error && errors.length < 20) errors.push(`t=${world.time} [${drv.factionId}]: ${res.error}`);
        }
        checkHostileEntryInDefRoom();
        const eStart = performance.now();
        if (engineMode === "reference") {
          const intentsCopy = world.intents.slice();
          world.intents = [];
          for (let i = 0; i < intentsCopy.length; i++) {
            const it = intentsCopy[i];
            const f = world.factions[it.factionId];
            if (f) f.ledger.ordersCount++;
            if (it.kind === "create_flag") {
              const key = `${it.factionId}:${it.args.name}`;
              if (!world.flags[key]) {
                world.flags[key] = {
                  id: world.ids.nextId(),
                  name: it.args.name,
                  ownerId: it.factionId,
                  pos: { x: it.args.x, y: it.args.y, roomName: it.actorId },
                  color: it.args.color ?? C.COLOR_WHITE,
                  secondaryColor: it.args.secondaryColor ?? C.COLOR_WHITE,
                };
              }
            } else if (it.kind === "remove_flag") {
              delete world.flags[`${it.factionId}:${it.actorId}`];
            } else if (it.kind === "flag_color") {
              const fl = world.flags[`${it.factionId}:${it.actorId}`];
              if (fl) { fl.color = it.args.color; fl.secondaryColor = it.args.secondaryColor; }
            } else if (it.kind === "flag_pos") {
              const fl = world.flags[`${it.factionId}:${it.actorId}`];
              if (fl && it.args.pos) fl.pos = { ...it.args.pos };
            }
          }
          const activeRooms = new Set<string>();
          for (const c of Object.values(world.creeps)) activeRooms.add(c.pos.roomName);
          for (const pc of Object.values(world.powerCreeps)) {
            if (pc.pos) activeRooms.add(pc.pos.roomName);
          }
          for (const s of Object.values(world.structures)) {
            if (
              s.ownerId ||
              s.structureType === "road" ||
              s.structureType === "container" ||
              s.structureType === "rampart" ||
              s.structureType === "keeperLair" ||
              s.structureType === "invaderCore" ||
              (s.structureType === "controller" && (s.reservation || s.safeMode || s.upgradeBlocked || s.ownerId))
            ) {
              activeRooms.add(s.pos.roomName);
            }
          }
          for (const cs of Object.values(world.constructionSites)) activeRooms.add(cs.pos.roomName);
          for (const r of Object.values(world.resources)) activeRooms.add(r.pos.roomName);
          for (const tb of Object.values(world.tombstones)) activeRooms.add(tb.pos.roomName);
          for (const ru of Object.values(world.ruins)) activeRooms.add(ru.pos.roomName);
          for (const nk of Object.values(world.nukes)) activeRooms.add(nk.pos.roomName);
          for (const src of Object.values(world.sources)) {
            if (src.energy < src.energyCapacity) activeRooms.add(src.pos.roomName);
          }
          for (const mn of Object.values(world.minerals)) {
            if (mn.mineralAmount <= 0) activeRooms.add(mn.pos.roomName);
          }
          for (const it of intentsCopy) {
            if (world.rooms[it.actorId]) activeRooms.add(it.actorId);
            if (it.kind === "terminal_send" && it.args?.destination && world.rooms[it.args.destination]) {
              activeRooms.add(it.args.destination);
            }
          }
          world.lastBeams = [];
          const preRefCreeps = new Map<string, { name: string; ownerId: string; room: string; x: number; y: number; ttl: number }>();
          const preNukeRooms = new Set<string>();
          for (const id in world.nukes) {
            if (world.nukes[id].timeToLand === 1) preNukeRooms.add(world.nukes[id].pos.roomName);
          }
          const refResults: Array<{
            rn: string;
            refObjects: Record<string, any>;
            eventLog: any[];
            preObjMeta: Map<string, { x: number; y: number; type: string; owner?: string }>;
          }> = [];
          for (const rn of activeRooms) {
            const preObjMeta = new Map<string, { x: number; y: number; type: string; owner?: string }>();
            for (const id in world.creeps) {
              const c = world.creeps[id];
              if (c.pos.roomName === rn) {
                preObjMeta.set(id, { x: c.pos.x, y: c.pos.y, type: "creep", owner: c.ownerId });
                preRefCreeps.set(id, { name: c.name, ownerId: c.ownerId, room: rn, x: c.pos.x, y: c.pos.y, ttl: c.ticksToLive });
              }
            }
            for (const id in world.powerCreeps) {
              const pc = world.powerCreeps[id];
              if (pc.pos && pc.pos.roomName === rn) preObjMeta.set(id, { x: pc.pos.x, y: pc.pos.y, type: "powerCreep", owner: pc.ownerId });
            }
            for (const id in world.structures) {
              const s = world.structures[id];
              if (s.pos.roomName === rn) preObjMeta.set(id, { x: s.pos.x, y: s.pos.y, type: s.structureType, owner: s.ownerId });
            }
            for (const id in world.constructionSites) {
              const cs = world.constructionSites[id];
              if (cs.pos.roomName === rn) preObjMeta.set(id, { x: cs.pos.x, y: cs.pos.y, type: "constructionSite", owner: cs.ownerId });
            }
            const refObjects = await runRefereeTickForRoom(world, rn, intentsCopy);
            const eventLog = getLastRefereeEventLog();
            refResults.push({ rn, refObjects, eventLog, preObjMeta });
          }
          runRefereeMarketTick(refResults.map((r) => r.refObjects), world.time, Object.keys(world.rooms));
          runRefereePowerTick(refResults.map((r) => r.refObjects), world.time);
          const resolvedTickRef = world.time;
          world.time += 1;
          const allInterRoom: InterRoomMove[] = [];
          const validRefCreepIds = new Set<string>(preRefCreeps.keys());
          for (const { rn, refObjects, eventLog, preObjMeta } of refResults) {
            const moves = applyRefereeObjectsToWorld(world, rn, refObjects, intentsCopy);
            for (const m of moves) allInterRoom.push(m);
            if (eventLog.length > 0) {
              if (world.rooms[rn]) world.rooms[rn].eventLog = eventLog;
              const beams = extractRefereeBeams(world, rn, preObjMeta, eventLog);
              for (let bi = 0; bi < beams.length; bi++) world.lastBeams.push(beams[bi]);
            }
          }
          if (allInterRoom.length > 0) applyInterRoomMoves(world, allInterRoom);
          recordCombatBeamsForTick(world.lastBeams, resolvedTickRef, validRefCreepIds);
          for (const [cid, pre] of preRefCreeps.entries()) {
            if (world.creeps[cid]) continue;
            let cause: CreepDeathCause = "killed";
            if (intentsCopy.some((it) => it.kind === "suicide" && it.actorId === cid)) {
              cause = "suicide";
            } else if (intentsCopy.some((it) => it.kind === "recycle_creep" && it.args?.targetId === cid)) {
              cause = "recycled";
            } else if (preNukeRooms.has(pre.room)) {
              cause = "nuke";
            } else if (pre.ttl <= 1) {
              cause = "expired";
            }
            attachRecentCombatAndPush({
              tick: resolvedTickRef,
              id: cid,
              name: pre.name,
              owner: pre.ownerId,
              room: pre.room,
              x: pre.x,
              y: pre.y,
              cause,
            });
          }
          for (const f of Object.values(world.factions)) f.rawMemorySetThisTick = false;
          resolveForeignSegments(world);
        } else {
          const doShadow = shadowEvery > 0 && (world.time - tickOriginOffset) % shadowEvery === 0;
          let shadowData: { clone: WorldState; preCreepsByRoom: Map<string, Set<string>> } | null = null;
          let intentsCopy: typeof world.intents = [];
          if (doShadow) {
            const activeRooms = new Set<string>();
            for (const c of Object.values(world.creeps)) activeRooms.add(c.pos.roomName);
            for (const pc of Object.values(world.powerCreeps)) {
              if (pc.pos) activeRooms.add(pc.pos.roomName);
            }
            for (const nk of Object.values(world.nukes)) activeRooms.add(nk.pos.roomName);
            for (const s of Object.values(world.structures)) {
              if (s.ownerId || s.structureType === "road" || s.structureType === "container" || s.structureType === "rampart") {
                activeRooms.add(s.pos.roomName);
              }
            }
            for (const tb of Object.values(world.tombstones)) activeRooms.add(tb.pos.roomName);
            for (const r of Object.values(world.resources)) activeRooms.add(r.pos.roomName);
            for (const it of world.intents) {
              if (it.kind === "terminal_send" && it.args?.destination && world.rooms[it.args.destination]) {
                activeRooms.add(it.args.destination);
              }
            }
            shadowData = cloneActiveRoomsForShadow(world, activeRooms);
            intentsCopy = world.intents.slice();
          }
          const preFastCreepIds = new Set<string>(Object.keys(world.creeps));
          const resolvedTickFast = world.time;
          resolveTick(world);
          if (world.lastBeams.length > 0) {
            recordCombatBeamsForTick(world.lastBeams, resolvedTickFast, preFastCreepIds);
          }
          if (world.lastDeaths.length > 0) {
            for (let di = 0; di < world.lastDeaths.length; di++) {
              attachRecentCombatAndPush(world.lastDeaths[di]);
            }
          }
          if (shadowData) {
            const refResults: Array<{ rn: string; refObjects: Record<string, any> }> = [];
            for (const rn of Object.keys(shadowData.clone.rooms)) {
              const refObjects = await runRefereeTickForRoom(shadowData.clone, rn, intentsCopy);
              refResults.push({ rn, refObjects });
            }
            runRefereeMarketTick(refResults.map((r) => r.refObjects), shadowData.clone.time, Object.keys(world.rooms));
            runRefereePowerTick(refResults.map((r) => r.refObjects), shadowData.clone.time);
            for (const { rn, refObjects } of refResults) {
              const diffs = diffRoomStates(
                world,
                refObjects,
                rn,
                shadowData.clone.time,
                shadowData.preCreepsByRoom.get(rn),
                intentsCopy,
              );
              for (const d of diffs) {
                ruleDiffsTotalCount++;
                const key = `${d.roomName}|${d.objectId}|${d.field}`;
                const valSig = `${JSON.stringify(d.fastValue)}=>${JSON.stringify(d.refValue)}`;
                if (lastShadowDiffVal.get(key) === valSig) continue;
                lastShadowDiffVal.set(key, valSig);
                if (ruleDiffs.length < 500) ruleDiffs.push(d);
              }
            }
          }
        }
        engineTimeMs += performance.now() - eStart;
        if (afterTickBookkeeping(t)) break;
      }
    }

    updateEnergyScalarsAndSample(world.time, sampleEnabled);
    if (sampleEnabled && world.time - 1 > lastEconPeriodEnd) {
      captureRoomEconomyPeriod(world.time - 1);
    }
    if (sampleEnabled && world.time - 1 > lastCpuPeriodEnd) {
      captureSeatCpuPeriod(world.time - 1);
    }

    if (opts.snapshotsDir) {
      if (spec.goal === "defense") {
        saveSnap("end");
      } else if (snapshots.length === 0) {
        saveSnap("final");
      }
    }
    if (spec.saveState && !savedStatePath && spec.saveState.tick === undefined) {
      captureAndSaveState();
    }
  } finally {
    for (const drv of drivers) {
      try {
        drv.flushMemory?.(world);
        const rs = drv.getRngState?.();
        if (typeof rs === "number") finalDriverRngStates[drv.factionId] = rs;
      } catch {
        // ignore flush errors during teardown
      }
      drv.dispose?.();
    }
  }

  const stateHashPayload = spec.captureStateForDiff
    ? buildWorldStateHashPayload(world, finalDriverRngStates)
    : undefined;
  const stateHash = stateHashPayload
    ? createHash("sha256").update(JSON.stringify(stateHashPayload)).digest("hex")
    : computeWorldStateHash(world, finalDriverRngStates);
  const durationMs = Number((performance.now() - startWall).toFixed(2));
  const ticksRun = Math.max(0, world.time - startTime);
  const ticksPerSec = Number((ticksRun / Math.max(0.001, durationMs / 1000)).toFixed(1));
  const blue = world.factions[defenderId];
  const red = world.factions[primaryAttackerId];
  const bL = blue?.ledger;
  const rL = red?.ledger;
  const blueDmg = (bL?.damageDealtCreeps ?? 0) + (bL?.damageDealtStructures ?? 0);
  const redDmg = (rL?.damageDealtCreeps ?? 0) + (rL?.damageDealtStructures ?? 0);
  const blueBodyCost = bL?.bodyEnergyCost ?? 0;
  const spawnEnergySpent = Math.max(0, blueBodyCost - (defTracker?.initialBodyCost ?? 0));
  const blueBoostCost = bL?.boostMineralCost ?? 0;
  const blueTowerEnergy = bL?.towerEnergySpent ?? 0;
  const blueTowerAttackEnergy = bL?.towerAttackEnergy ?? 0;
  const blueTowerHealEnergy = bL?.towerHealEnergy ?? 0;
  const blueTowerRepairEnergy = bL?.towerRepairEnergy ?? 0;
  const blueHarvested = bL?.energyHarvested ?? 0;
  const blueMinerals = bL?.mineralsHarvested ?? 0;
  const blueStructLost = bL?.structuresLost ?? 0;

  const seatCtrlBest = new Map<string, { level: number; progress: number }>();
  for (const s of Object.values(world.structures)) {
    if (s.structureType !== "controller" || !s.ownerId) continue;
    const lvl = s.level ?? 0;
    const prog = s.progress ?? 0;
    const prev = seatCtrlBest.get(s.ownerId);
    if (!prev || lvl > prev.level || (lvl === prev.level && prog > prev.progress)) {
      seatCtrlBest.set(s.ownerId, { level: lvl, progress: prog });
    }
  }

  const seatStats: Record<string, SeatSiegeStats> = {};
  const cpuBySeat: Record<string, SeatCpuSummary> = {};
  const opponentsMap: Record<string, OpponentRunMeta> = {};
  for (const f of spec.factions) {
    const tr = seatTrackers.get(f.id)!;
    const fac = world.factions[f.id];
    const led = fac?.ledger;
    const lostByType: Record<string, number> = {};
    let lostTotal = 0;
    for (const [sid, st] of tr.initialStructTypes.entries()) {
      if (!world.structures[sid]) {
        lostByType[st] = (lostByType[st] ?? 0) + 1;
        lostTotal++;
      }
    }
    const bodyCost = led?.bodyEnergyCost ?? 0;
    const ctrl = seatCtrlBest.get(f.id);
    const dmgCreeps = led?.damageDealtCreeps ?? 0;
    const dmgStructs = led?.damageDealtStructures ?? 0;
    const activeSamples = led?.cpuSamplesMs ?? [];
    const modelSamplesSeat = led?.modelCpuSamples ?? [];
    const wallSamplesSeat = led?.wallCpuSamplesMs ?? [];
    const meanModel = Number((ticksRun > 0 ? (led?.modelCpuTotal ?? 0) / ticksRun : 0).toFixed(4));
    const p95Model = Number(p95(modelSamplesSeat).toFixed(4));
    const worstModel = Number((led?.maxModelCpu ?? 0).toFixed(4));
    const meanWall = Number((ticksRun > 0 ? (led?.jsCpuTotalMs ?? 0) / ticksRun : 0).toFixed(4));
    const p95Wall = Number(p95(wallSamplesSeat).toFixed(4));
    const worstWall = Number((led?.maxWallMs ?? 0).toFixed(4));
    const meanActive = Number((ticksRun > 0 ? (led?.cpuUsedTotalMs ?? 0) / ticksRun : 0).toFixed(4));
    const p95Active = Number(p95(cpuMode === "model" ? modelSamplesSeat : activeSamples).toFixed(4));
    const worstActive = Number((led?.maxCpuMs ?? 0).toFixed(4));
    const initialBucket = initialBucketBySeat.get(f.id) ?? fac?.cpuBucket ?? 0;
    const finalBucket = fac?.cpuBucket ?? initialBucket;
    const minBucket = Math.min(initialBucket, finalBucket, led?.minBucket ?? finalBucket);
    const cpuLimit = fac?.cpuLimit ?? f.cpuLimit ?? 20;
    const tickLimitExceededTicks = led?.tickLimitExceededTicks ?? 0;
    const cpuSummary: SeatCpuSummary = {
      mode: cpuMode,
      limit: cpuLimit,
      initialBucket,
      finalBucket,
      minBucket,
      mean: meanActive,
      p95: p95Active,
      worst: worstActive,
      meanModel,
      p95Model,
      worstModel,
      meanWall,
      p95Wall,
      worstWall,
      tickLimitExceededTicks,
    };
    cpuBySeat[f.id] = cpuSummary;
    if (f.opponentMeta) {
      opponentsMap[f.id] = f.opponentMeta;
    }
    seatStats[f.id] = {
      seatId: f.id,
      username: f.username,
      ...(tr.homeRoom ? { roomName: tr.homeRoom } : {}),
      ownedRooms: Array.from(tr.ownedRooms).sort(),
      rclReached: ctrl?.level ?? 0,
      rclProgress: ctrl?.progress ?? 0,
      energyHarvested: led?.energyHarvested ?? 0,
      ownEnergyHarvested: led?.ownEnergyHarvested ?? 0,
      remoteEnergyHarvested: led?.remoteEnergyHarvested ?? 0,
      mineralsHarvested: led?.mineralsHarvested ?? 0,
      structuresLost: Math.max(lostTotal, led?.structuresLost ?? 0),
      structuresLostByType: lostByType,
      firstLostTickByType: { ...tr.firstLostTickByType },
      lowestRampartHits: tr.lowestRampartHits,
      rampartsInitial: tr.initialRamparts,
      rampartsRemaining: tr.rampartsRemaining,
      towerEnergySpent: led?.towerEnergySpent ?? 0,
      towerAttackEnergy: led?.towerAttackEnergy ?? 0,
      towerHealEnergy: led?.towerHealEnergy ?? 0,
      towerRepairEnergy: led?.towerRepairEnergy ?? 0,
      repairEnergySpent: led?.repairEnergySpent ?? 0,
      creepBodyEnergyCost: bodyCost,
      creepBoostMineralCost: led?.boostMineralCost ?? 0,
      creepSpawnEnergySpent: Math.max(0, bodyCost - tr.initialBodyCost),
      creepsSpawned: led?.creepsSpawned ?? 0,
      creepsLost: led?.creepsLost ?? 0,
      creepsKilled: led?.creepsKilled ?? 0,
      creepsExpired: led?.creepsExpired ?? 0,
      creepsRecycled: led?.creepsRecycled ?? 0,
      damageDealt: dmgCreeps + dmgStructs,
      damageDealtCreeps: dmgCreeps,
      damageDealtStructures: dmgStructs,
      damageTaken: led?.damageTaken ?? 0,
      healingDone: led?.healingDone ?? 0,
      safeModesUsed: tr.safeModesUsed,
      safeModeTicks: tr.safeModeTicks,
      spawnsInitial: tr.initialSpawns,
      spawnsRemaining: tr.spawnsRemaining,
      coreLostTick: tr.coreLostTick,
      firstCoreLostType: tr.firstCoreLostType,
      spawnLostTick: tr.spawnLostTick,
      allSpawnsLostTick: tr.allSpawnsLostTick,
      storageLostTick: tr.storageLostTick,
      terminalLostTick: tr.terminalLostTick,
      lastTowerLostTick: tr.lastTowerLostTick,
      breachTick: tr.breachTick,
      borderBounces: led?.borderBounces ?? 0,
      spawnBusyTicks: led?.spawnBusyTicks ?? 0,
      ordersCount: led?.ordersCount ?? 0,
      memoryBytesLast: led?.memoryBytesLast ?? 0,
      avgModelCpu: meanModel,
      p95ModelCpu: p95Model,
      worstModelCpu: worstModel,
      avgWallMs: meanWall,
      p95WallMs: p95Wall,
      worstWallMs: worstWall,
      p95Cpu: p95Active,
      worstCpu: worstActive,
      cpuLimit,
      finalBucket,
      minBucket,
      tickLimitExceededTicks,
      cpu: cpuSummary,
      ...(f.opponentMeta ? { opponent: f.opponentMeta } : {}),
      botErrorsCount: fac?.botErrors.length ?? 0,
    };
  }
  const hasOpponents = Object.keys(opponentsMap).length > 0;
  const structuresLostByType: Record<string, number> = seatStats[defenderId]?.structuresLostByType ?? {};
  const firstLostTickByType: Record<string, number> = seatStats[defenderId]?.firstLostTickByType ?? {};
  const matchSamples: MatchSamples | undefined = sampleEnabled
    ? {
        every: sampleEvery,
        firstTileLostTick,
        tileHits: tileHitsMap,
        energyOverTime,
        economyPeriods,
        economyByRoom,
        cpuPeriods,
        cpuPeriodsBySeat,
      }
    : undefined;
  const attackerLosses = Object.values(world.factions)
    .filter((f) => !f.isNpc && !isFriendly(world, defenderId, f.id))
    .reduce((acc, f) => acc + f.ledger.creepsLost, 0);

  let rclReached = 0;
  let rclProgress = 0;
  let finalCtrlLevel = 0;
  let finalCtrlDowngrade = 0;
  let controllerUpgradeBlocked = 0;
  let foundCenterCtrl = false;
  for (const s of Object.values(world.structures)) {
    if (s.ownerId === defenderId && s.structureType === "controller") {
      if ((s.level ?? 0) >= rclReached) {
        rclReached = s.level ?? 0;
        rclProgress = s.progress ?? 0;
      }
      if (s.pos.roomName === effectiveRoomName) {
        foundCenterCtrl = true;
        finalCtrlLevel = s.level ?? 0;
        finalCtrlDowngrade = s.ticksToDowngrade ?? 0;
        controllerUpgradeBlocked = s.upgradeBlocked ?? 0;
      }
    }
  }
  const controllerDowngradeDelta = foundCenterCtrl
    ? Math.max(0, (initialCtrlLevel - finalCtrlLevel) * 20000 + (initialCtrlDowngrade - finalCtrlDowngrade) - ticksRun)
    : 0;

  const allBotErrors = Object.values(world.factions).flatMap((f) => f.botErrors);
  const botConsoleLogsBySeat: Record<string, { lines: Array<{ tick: number; level: string; text: string }>; dropped: number }> = {};
  const allBotLogs: Array<{ tick: number; level: string; text: string; seat?: string }> = [];
  let botConsoleDropped = 0;
  for (const f of Object.values(world.factions)) {
    if (!f.isNpc || f.botConsoleLogs.length > 0 || f.botConsoleDropped > 0) {
      botConsoleLogsBySeat[f.id] = {
        lines: f.botConsoleLogs,
        dropped: f.botConsoleDropped,
      };
      botConsoleDropped += f.botConsoleDropped;
      for (let i = 0; i < f.botConsoleLogs.length; i++) {
        const l = f.botConsoleLogs[i];
        allBotLogs.push({ ...l, seat: f.id });
      }
    }
  }
  allBotLogs.sort((a, b) => a.tick - b.tick);
  const allNotifies = Object.values(world.factions).flatMap((f) => f.notifyCalls);
  const nonDeterministic = Object.values(world.factions).some((f) => f.nonDeterministic);

  let netEfficiencyScore = 0;
  let failureDiagnosis = "";
  const totalCost = blueBodyCost + blueBoostCost + blueTowerEnergy;

  if (spec.goal === "defense") {
    if (outcome === "invalid_spawn_inside" || (invalidSpawnInside && spec.suite === "siege")) {
      winner = "invalid";
      outcome = "invalid_spawn_inside";
      terminationReason = "invalid_spawn_inside";
      netEfficiencyScore = 0;
      failureDiagnosis = `INVALID: ${invalidSpawnInsideDetail ?? "hostile appeared inside an intact barrier line"}`;
    } else {
      const endBlueSpawns = defTracker?.spawnsRemaining ?? 0;
      if (winner === "draw" && outcome === "timeout") {
        if (coreLostTick === null && firstBreachTick === null && endBlueSpawns > 0) {
          winner = defenderId;
          outcome = "held";
          terminationReason = "held_max_ticks";
        } else if (coreLostTick === null && firstBreachTick !== null && endBlueSpawns > 0) {
          winner = "draw";
          outcome = "breached_survived";
          terminationReason = "breached_survived_max_ticks";
        } else {
          winner = primaryAttackerId;
          outcome = endBlueSpawns === 0 ? "breached_spawn_lost" : "core_lost";
        }
      }
      if (outcome === "held" && winner === defenderId) {
        netEfficiencyScore = Number((1000 - blueStructLost * 150 - blueTowerEnergy * 0.05 - spawnEnergySpent * 0.1).toFixed(2));
        failureDiagnosis =
          terminationReason === "held_max_ticks"
            ? `Held room for ${ticksRun} ticks (lost ${blueStructLost} structures, spent ${blueTowerEnergy} tower energy).`
            : `Held room; ${terminationReason === "attackers_withdrew" ? "attackers withdrew" : terminationReason === "attacker_spawns_destroyed" ? "attacker spawns destroyed" : "raiders eliminated"} at tick ${world.time} (lost ${blueStructLost} structures, spent ${blueTowerEnergy} tower energy).`;
      } else if (winner === primaryAttackerId) {
        netEfficiencyScore = Number((-500 - blueStructLost * 100 - redDmg * 0.001).toFixed(2));
        const breachNote = firstBreachTick ? `Rampart breached at tick ${firstBreachTick}; ` : "";
        const towerNote = towerDepletedTick ? `tower energy depleted at tick ${towerDepletedTick}; ` : "";
        const endNote =
          outcome === "core_lost"
            ? `core lost (${firstCoreLostType ?? "core"}) at tick ${coreLostTick ?? world.time}.`
            : `all spawns destroyed at tick ${allSpawnsLostTick ?? world.time}.`;
        failureDiagnosis = `${breachNote}${towerNote}${endNote}`;
      } else {
        netEfficiencyScore = Number((100 + blueDmg * 0.01 - blueStructLost * 150 - blueTowerEnergy * 0.05).toFixed(2));
        failureDiagnosis = `${firstBreachTick ? `Breached at tick ${firstBreachTick}; ` : "Walls held; "}core survived to tick ${world.time} (${terminationReason}).`;
      }
    }
  } else if (spec.goal === "keeper_harvest") {
    const resourceValue = blueHarvested + blueMinerals * 5;
    netEfficiencyScore = Number((resourceValue - blueBodyCost - blueBoostCost * 2).toFixed(2));
    if (winner === "Source Keeper") {
      failureDiagnosis = `SK squad wiped at tick ${world.time}.`;
    } else {
      winner = defenderId;
      outcome = allBotErrors.length === 0 ? "survived" : "completed_with_errors";
      failureDiagnosis = `Cleared/held SK room for ${ticksRun} ticks; harvested ${blueHarvested}E + ${blueMinerals}M.`;
    }
  } else if (spec.goal === "economy") {
    winner = defenderId;
    outcome = allBotErrors.length === 0 ? "completed" : "completed_with_errors";
    netEfficiencyScore = Number((rclReached * 1000 + blueHarvested - blueBodyCost * 0.1).toFixed(2));
    failureDiagnosis =
      allBotErrors.length > 0
        ? `Ran ${ticksRun} ticks with ${allBotErrors.length} bot error(s); first: t=${allBotErrors[0].tick} ${allBotErrors[0].message}`
        : `Reached RCL ${rclReached}, harvested ${blueHarvested}E (own ${bL?.ownEnergyHarvested ?? 0}, remote ${bL?.remoteEnergyHarvested ?? 0}) across ${ticksRun} ticks.`;
  } else {
    if (allBotErrors.length > 0 && outcome === "timeout") outcome = "completed_with_errors";
    netEfficiencyScore = Number(((winner === defenderId ? 1000 : 0) + blueDmg * 0.05 - redDmg * 0.05 - totalCost * 0.05).toFixed(2));
    failureDiagnosis =
      winner === defenderId
        ? `Defeated opponent at tick ${world.time}.`
        : winner === primaryAttackerId
          ? `Lost spawns to opponent at tick ${world.time}.`
          : `Timed out at tick ${world.time} (blue dmg ${blueDmg} vs red dmg ${redDmg}).`;
  }

  if (recorder) {
    recorder.finish({ tick: world.time - 1, winner, outcome, terminationReason, deaths });
  }

  const samples = bL?.cpuSamplesMs ?? [];
  const modelSamples = bL?.modelCpuSamples ?? [];
  const wallSamples = bL?.wallCpuSamplesMs ?? [];
  const avgModelCpu = ticksRun > 0 ? (bL?.modelCpuTotal ?? 0) / ticksRun : 0;
  const avgWallMs = ticksRun > 0 ? (bL?.jsCpuTotalMs ?? 0) / ticksRun : 0;
  const avgCpuMs = ticksRun > 0 ? (bL?.cpuUsedTotalMs ?? 0) / ticksRun : 0;
  const p95CpuVal = Number(p95(cpuMode === "model" ? modelSamples : samples).toFixed(4));
  const worstCpuVal = Number((bL?.maxCpuMs ?? 0).toFixed(4));
  const p95ModelVal = Number(p95(modelSamples).toFixed(4));
  const p95WallVal = Number(p95(wallSamples).toFixed(4));
  if (maxDefenderModelCpu === 0 && (bL?.maxModelCpu ?? 0) > 0) {
    maxDefenderModelCpu = bL!.maxModelCpu;
  } else if (maxDefenderModelCpu === 0 && modelSamples.length > 0) {
    for (const s of modelSamples) if (s > maxDefenderModelCpu) maxDefenderModelCpu = s;
  }
  if (maxDefenderWallMs === 0 && (bL?.maxWallMs ?? 0) > 0) {
    maxDefenderWallMs = bL!.maxWallMs;
  } else if (maxDefenderWallMs === 0 && wallSamples.length > 0) {
    for (const s of wallSamples) if (s > maxDefenderWallMs) maxDefenderWallMs = s;
  }
  const defenderCpu: DefenderCpuSummary = {
    mean: Number(avgCpuMs.toFixed(4)),
    p95: p95CpuVal,
    worst: worstCpuVal,
    avgModel: Number(avgModelCpu.toFixed(4)),
    p95Model: p95ModelVal,
    maxModel: Number(maxDefenderModelCpu.toFixed(4)),
    avgWall: Number(avgWallMs.toFixed(4)),
    p95Wall: p95WallVal,
    maxWall: Number(maxDefenderWallMs.toFixed(4)),
  };
  const botTimeMs = Number(
    Object.values(world.factions).reduce((acc, f) => acc + f.ledger.jsCpuTotalMs, 0).toFixed(2),
  );

  const result: MatchResult = {
    scenarioName: spec.name,
    suite: spec.suite,
    variantLabel: spec.variantLabel,
    roomName: effectiveRoomName,
    seed: spec.seed,
    executionMode: execMode,
    engineMode,
    cpuModelVersion: CPU_MODEL_VERSION,
    ticksRun,
    startTick: startTime,
    durationMs,
    ticksPerSec,
    botTimeMs,
    engineTimeMs: Number(engineTimeMs.toFixed(2)),
    winner,
    outcome,
    terminationReason,
    failureDiagnosis,
    stateHash,
    ...(stateHashPayload ? { stateHashPayload } : {}),
    roomsLoaded: Object.keys(world.rooms).length,
    roomsLoadedNames: Object.keys(world.rooms).sort(),
    blueBodyCost,
    blueBoostCost,
    blueTowerEnergy,
    blueTowerAttackEnergy,
    blueTowerHealEnergy,
    blueTowerRepairEnergy,
    blueRepairEnergy: bL?.repairEnergySpent ?? 0,
    blueEnergyHarvested: blueHarvested,
    ownEnergyHarvested: bL?.ownEnergyHarvested ?? 0,
    remoteEnergyHarvested: bL?.remoteEnergyHarvested ?? 0,
    blueMineralsHarvested: blueMinerals,
    blueDamageDealt: blueDmg,
    blueDamageTaken: bL?.damageTaken ?? 0,
    blueHealingDone: bL?.healingDone ?? 0,
    blueStructuresLost: blueStructLost,
    redBodyCost: rL?.bodyEnergyCost ?? 0,
    redDamageDealt: redDmg,
    borderBounces: bL?.borderBounces ?? 0,
    spawnBusyTicks: bL?.spawnBusyTicks ?? 0,
    ordersCount: bL?.ordersCount ?? 0,
    memoryBytesLast: bL?.memoryBytesLast ?? 0,
    netEfficiencyScore,
    rclReached,
    rclProgress,
    avgCpuMs: Number(avgCpuMs.toFixed(4)),
    avgModelCpu: Number(avgModelCpu.toFixed(4)),
    avgWallMs: Number(avgWallMs.toFixed(4)),
    p95CpuMs: p95CpuVal,
    worstCpuMs: worstCpuVal,
    cpuBySeat,
    ...(hasOpponents ? { opponents: opponentsMap } : {}),
    nonDeterministic,
    pathfinderFallback: isUsingPathfinderFallback(),
    ruleDiffs,
    ruleDiffsCount: ruleDiffsTotalCount,
    botConsoleLogs: allBotLogs,
    botConsoleLogsBySeat,
    botConsoleDropped,
    botErrors: allBotErrors.slice(0, 50),
    notifyCalls: allNotifies.slice(0, 50),
    finalStatsJson: JSON.stringify({
      startTick: startTime,
      cpuBreakdown: {
        cpuModelVersion: CPU_MODEL_VERSION,
        modelCpuTotal: Number((bL?.modelCpuTotal ?? 0).toFixed(4)),
        jsCpuTotalMs: Number((bL?.jsCpuTotalMs ?? 0).toFixed(4)),
        intentCpuTotal: Number((bL?.intentCpuTotal ?? 0).toFixed(4)),
        intentCountTotal: bL?.intentCountTotal ?? 0,
      },
      p95CpuMs: p95CpuVal,
      worstCpuMs: worstCpuVal,
      cpuBySeat,
      ...(hasOpponents ? { opponents: opponentsMap } : {}),
      stateHash,
      roomsLoaded: Object.keys(world.rooms).length,
      roomsLoadedNames: Object.keys(world.rooms).sort(),
      blueTowerAttackEnergy,
      blueTowerHealEnergy,
      blueTowerRepairEnergy,
      ruleDiffsTotalCount,
      ruleDiffsStoredCount: ruleDiffs.length,
      first10Errors: allBotErrors.slice(0, 10),
      first10Console: allBotLogs.slice(0, 10),
      botConsoleDropped,
      attackerSupplyCost: scheduler.attackerSupplyCost,
      remoteEnergyDelivered: scheduler.remoteEnergyDelivered,
      consoleResults: scheduler.consoleResults,
      flagsPlaced: scheduler.flagsPlaced,
      seatStats,
      deaths,
      breachTick: firstBreachTick,
      firstRampartLostTick,
      firstLineRampartLostTick,
      coreLostTick,
      firstCoreLostType,
      spawnLostTick,
      allSpawnsLostTick,
      storageLostTick,
      terminalLostTick,
      lastTowerLostTick,
      structuresLostByType,
      firstLostTickByType,
      finalStorageEnergy,
      finalSpawnEnergy,
      finalTowerEnergy,
      minStorageEnergy,
      minSpawnEnergy,
      minTowerEnergy,
      ...(matchSamples ? { samples: matchSamples } : {}),
      ...(economyPeriods.length > 0 ? { roomEconomy: economyPeriods } : {}),
      ...(cpuPeriods.length > 0 ? { cpuPeriods } : {}),
      ...(warmupTicks > 0 ? { warmupTicks } : {}),
      lowestRampartHits: lastLowestRampartHits,
      lowestLineRampartHits: lastLowestLineRampartHits,
      lowestBuiltRampartHits: lastLowestBuiltRampartHits,
      invalidSpawnInside,
      invalidSpawnInsideDetail,
      spawnEnergySpent,
      safeModesUsed,
      safeModeTicks,
      attackerLosses,
      defenderCpu,
      entryRank: spec.entryRank ?? null,
      entryX: spec.entryX ?? null,
      entryY: spec.entryY ?? null,
      entryReason: spec.entryReason ?? null,
      secondaryEntryRank: spec.secondaryEntryRank ?? null,
      secondaryEntryX: spec.secondaryEntryX ?? null,
      secondaryEntryY: spec.secondaryEntryY ?? null,
      secondaryEntryReason: spec.secondaryEntryReason ?? null,
      controllerDowngradeDelta,
      controllerUpgradeBlocked,
      ...(terrainStitches.length > 0 ? { terrainStitches } : {}),
      ...(recorder ? { recordPath: recorder.filePath } : {}),
      ...(savedStatePath ? { savedStatePath } : {}),
      containmentLevel: resolvedContainmentLevel,
      ...(loadedStamp ? { loadedStamp } : {}),
      ...(stampedSeats.length > 0 ? { stampedSeats } : {}),
    }),
    timeseries,
    snapshots,
    errors,
    attackerSupplyCost: scheduler.attackerSupplyCost,
    remoteEnergyDelivered: scheduler.remoteEnergyDelivered,
    consoleResults: scheduler.consoleResults,
    seatStats,
    deaths,
    ...(terrainStitches.length > 0 ? { terrainStitches } : {}),
    ...(recorder ? { recordPath: recorder.filePath } : {}),
    ...(savedStatePath ? { savedStatePath } : {}),
    breachTick: firstBreachTick,
    firstRampartLostTick,
    firstLineRampartLostTick,
    coreLostTick,
    firstCoreLostType,
    spawnLostTick,
    allSpawnsLostTick,
    storageLostTick,
    terminalLostTick,
    lastTowerLostTick,
    structuresLostByType,
    firstLostTickByType,
    finalStorageEnergy,
    finalSpawnEnergy,
    finalTowerEnergy,
    minStorageEnergy,
    minSpawnEnergy,
    minTowerEnergy,
    ...(matchSamples ? { samples: matchSamples } : {}),
    ...(economyPeriods.length > 0 ? { roomEconomy: economyPeriods } : {}),
    ...(cpuPeriods.length > 0 ? { cpuPeriods } : {}),
    ...(warmupTicks > 0 ? { warmupTicks } : {}),
    lowestRampartHits: lastLowestRampartHits,
    lowestLineRampartHits: lastLowestLineRampartHits,
    lowestBuiltRampartHits: lastLowestBuiltRampartHits,
    invalidSpawnInside,
    invalidSpawnInsideDetail,
    spawnEnergySpent,
    safeModesUsed,
    safeModeTicks,
    attackerLosses,
    defenderCpu,
    entryRank: spec.entryRank ?? null,
    entryX: spec.entryX ?? null,
    entryY: spec.entryY ?? null,
    entryReason: spec.entryReason ?? null,
    secondaryEntryRank: spec.secondaryEntryRank ?? null,
    secondaryEntryX: spec.secondaryEntryX ?? null,
    secondaryEntryY: spec.secondaryEntryY ?? null,
    secondaryEntryReason: spec.secondaryEntryReason ?? null,
    controllerDowngradeDelta,
    controllerUpgradeBlocked,
    matchKey: spec.matchKey ?? null,
    mapId: spec.mapIdLabel ?? loadedStamp?.mapId ?? spec.mapId ?? null,
    shapeTags: spec.shapeTags ?? [],
    isHoldout: Boolean(spec.isHoldout),
    containmentLevel: resolvedContainmentLevel,
    ...(loadedStamp ? { loadedStamp } : {}),
    ...(stampedSeats.length > 0 ? { stampedSeats } : {}),
  };
  if (spec.measures && spec.measures.length > 0) {
    const mv = extractMeasures(result, spec.measures);
    result.measuredValues = mv;
    const parsedStats = JSON.parse(result.finalStatsJson);
    parsedStats.measuredValues = mv;
    result.finalStatsJson = JSON.stringify(parsedStats);
  }
  return result;
  } finally {
    recorder?.close();
  }
}
