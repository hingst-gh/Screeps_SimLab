// sim/scenarios/loader.ts — Unified declarative ScenarioSpec loader, resolver, and measure extractor.

import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { loadSnapshotFile, restoreWorldSnapshot } from "../engine/snapshot.ts";
import { applyBaseStampAndOverlays, loadBaseStamp, loadRampartOverlay } from "../maps/baseStamp.ts";
import {
  exportRoomBlueprint,
  generate3x3FromCenterBlueprint,
  generateShapedRoom,
  generateStandardRoom,
  mirrorRoomBlueprint,
  type RoomBlueprint,
} from "../maps/mapGenerator.ts";
import { DEFAULT_MAP_POOL_PATH, loadMapPool, loadTerrainFile, resolveMapFromPool } from "../maps/pool.ts";
import { importRoomFromScreeps } from "../maps/roomImporter.ts";
import { mergeDefenderSupply, parseStockFlag } from "../runner/events.ts";
import type { MatchResult } from "../runner/matchRunner.ts";
import { assertOpponentContainment } from "../runtime/containment.ts";
import { ensureOpponentCached } from "../tools/opponents.ts";
import { buildAttackPlan, parseWavesSpec } from "./attackPlans.ts";
import { analyzeWeakPoints, pickNukeTarget } from "./weakPoint.ts";
import type {
  DefenderSupplySpec,
  FactionControllerSpec,
  ScenarioRoomSpec,
  ScenarioSpec,
  ScenarioSpecInput,
  WavesSpec,
} from "./types.ts";

export interface ResolveScenarioOptions {
  baseDir?: string;
  offline?: boolean;
  unsafeOpponents?: boolean;
  opponentManifestPath?: string;
  opponentCacheDir?: string;
  onLog?: (msg: string) => void;
}

export const KNOWN_MEASURES: Record<string, string> = {
  winner: "winner",
  outcome: "outcome",
  terminationReason: "terminationReason",
  termination_reason: "terminationReason",
  ticksRun: "ticksRun",
  ticks_run: "ticksRun",
  rclReached: "rclReached",
  rcl_reached: "rclReached",
  rclProgress: "rclProgress",
  rcl_progress: "rclProgress",
  blueEnergyHarvested: "blueEnergyHarvested",
  blue_energy_harvested: "blueEnergyHarvested",
  ownEnergyHarvested: "ownEnergyHarvested",
  own_energy_harvested: "ownEnergyHarvested",
  remoteEnergyHarvested: "remoteEnergyHarvested",
  remote_energy_harvested: "remoteEnergyHarvested",
  remoteEnergyDelivered: "remoteEnergyDelivered",
  remote_energy_delivered: "remoteEnergyDelivered",
  blueMineralsHarvested: "blueMineralsHarvested",
  blue_minerals_harvested: "blueMineralsHarvested",
  blueBodyCost: "blueBodyCost",
  blue_body_cost: "blueBodyCost",
  blueBoostCost: "blueBoostCost",
  blue_boost_cost: "blueBoostCost",
  blueTowerEnergy: "blueTowerEnergy",
  blue_tower_energy: "blueTowerEnergy",
  blueRepairEnergy: "blueRepairEnergy",
  blue_repair_energy: "blueRepairEnergy",
  blueDamageDealt: "blueDamageDealt",
  blue_damage_dealt: "blueDamageDealt",
  blueDamageTaken: "blueDamageTaken",
  blue_damage_taken: "blueDamageTaken",
  blueHealingDone: "blueHealingDone",
  blue_healing_done: "blueHealingDone",
  blueStructuresLost: "blueStructuresLost",
  blue_structures_lost: "blueStructuresLost",
  redBodyCost: "redBodyCost",
  red_body_cost: "redBodyCost",
  redDamageDealt: "redDamageDealt",
  red_damage_dealt: "redDamageDealt",
  borderBounces: "borderBounces",
  border_bounces: "borderBounces",
  spawnBusyTicks: "spawnBusyTicks",
  spawn_busy_ticks: "spawnBusyTicks",
  ordersCount: "ordersCount",
  orders_count: "ordersCount",
  memoryBytesLast: "memoryBytesLast",
  memory_bytes_last: "memoryBytesLast",
  netEfficiencyScore: "netEfficiencyScore",
  net_efficiency_score: "netEfficiencyScore",
  avgModelCpu: "avgModelCpu",
  avg_model_cpu: "avgModelCpu",
  avgWallMs: "avgWallMs",
  avg_wall_ms: "avgWallMs",
  avgCpuMs: "avgCpuMs",
  avg_cpu_ms: "avgCpuMs",
  p95CpuMs: "p95CpuMs",
  p95_cpu_ms: "p95CpuMs",
  ticksPerSec: "ticksPerSec",
  ticks_per_sec: "ticksPerSec",
  botErrorsCount: "botErrors.length",
  bot_errors_count: "botErrors.length",
  ruleDiffsCount: "ruleDiffsCount",
  rule_diffs_count: "ruleDiffsCount",
  breachTick: "breachTick",
  breach_tick: "breachTick",
  firstLineRampartLostTick: "firstLineRampartLostTick",
  first_line_rampart_lost_tick: "firstLineRampartLostTick",
  firstRampartLostTick: "firstRampartLostTick",
  first_rampart_lost_tick: "firstRampartLostTick",
  coreLostTick: "coreLostTick",
  core_lost_tick: "coreLostTick",
  firstCoreLostType: "firstCoreLostType",
  first_core_lost_type: "firstCoreLostType",
  spawnLostTick: "spawnLostTick",
  spawn_lost_tick: "spawnLostTick",
  allSpawnsLostTick: "allSpawnsLostTick",
  all_spawns_lost_tick: "allSpawnsLostTick",
  storageLostTick: "storageLostTick",
  storage_lost_tick: "storageLostTick",
  terminalLostTick: "terminalLostTick",
  terminal_lost_tick: "terminalLostTick",
  lastTowerLostTick: "lastTowerLostTick",
  last_tower_lost_tick: "lastTowerLostTick",
  lowestRampartHits: "lowestRampartHits",
  lowest_rampart_hits: "lowestRampartHits",
  lowestLineRampartHits: "lowestLineRampartHits",
  lowest_line_rampart_hits: "lowestLineRampartHits",
  lowestBuiltRampartHits: "lowestBuiltRampartHits",
  lowest_built_rampart_hits: "lowestBuiltRampartHits",
  spawnEnergySpent: "spawnEnergySpent",
  spawn_energy_spent: "spawnEnergySpent",
  safeModesUsed: "safeModesUsed",
  safe_modes_used: "safeModesUsed",
  safeModeTicks: "safeModeTicks",
  safe_mode_ticks: "safeModeTicks",
  attackerLosses: "attackerLosses",
  attacker_losses: "attackerLosses",
  entryRank: "entryRank",
  entry_rank: "entryRank",
  entryX: "entryX",
  entry_x: "entryX",
  entryY: "entryY",
  entry_y: "entryY",
  entryReason: "entryReason",
  entry_reason: "entryReason",
  secondaryEntryRank: "secondaryEntryRank",
  secondary_entry_rank: "secondaryEntryRank",
  secondaryEntryX: "secondaryEntryX",
  secondary_entry_x: "secondaryEntryX",
  secondaryEntryY: "secondaryEntryY",
  secondary_entry_y: "secondaryEntryY",
  secondaryEntryReason: "secondaryEntryReason",
  secondary_entry_reason: "secondaryEntryReason",
  controllerDowngradeDelta: "controllerDowngradeDelta",
  controller_downgrade_delta: "controllerDowngradeDelta",
  controllerUpgradeBlocked: "controllerUpgradeBlocked",
  controller_upgrade_blocked: "controllerUpgradeBlocked",
};

export function resolveScenarioPath(p: string, baseDir?: string): string {
  if (isAbsolute(p)) return p;
  if (baseDir) {
    const relToBase = resolve(baseDir, p);
    if (existsSync(relToBase)) return relToBase;
  }
  return resolve(p);
}

function resolveOutputPath(p: string, baseDir?: string): string {
  if (isAbsolute(p)) return p;
  return baseDir ? resolve(baseDir, p) : resolve(p);
}

function resolveStockList(stock?: string | string[], supply?: DefenderSupplySpec): DefenderSupplySpec | undefined {
  let out: DefenderSupplySpec | undefined;
  if (stock) {
    const items = Array.isArray(stock) ? stock : [stock];
    for (const item of items) {
      out = parseStockFlag(item, out);
    }
  }
  return mergeDefenderSupply(out, supply);
}

function mergeUniqueRooms(existing: RoomBlueprint[], incoming: RoomBlueprint[]): RoomBlueprint[] {
  const map = new Map<string, RoomBlueprint>();
  for (const r of existing) map.set(r.roomName, r);
  for (const r of incoming) map.set(r.roomName, r);
  return Array.from(map.values());
}

async function materializeRoomSpec(
  rs: ScenarioRoomSpec,
  defaultSeed: number,
  opts: ResolveScenarioOptions,
): Promise<{ rooms: RoomBlueprint[]; centerRoom: string; mapIdLabel?: string; shapeTags?: string[] }> {
  if (rs.kind === "generated") {
    const seed = rs.seed ?? defaultSeed;
    const center =
      rs.tags && rs.tags.length > 0
        ? generateShapedRoom(rs.roomName, seed, rs.tags)
        : generateStandardRoom(rs.roomName, seed, rs.ownerId, rs.rcl ?? 1);
    if (rs.tags && rs.tags.length > 0 && rs.ownerId) {
      const ctrl = center.structures.find((s) => s.structureType === "controller");
      if (ctrl) {
        ctrl.ownerId = rs.ownerId;
        ctrl.level = rs.rcl ?? 1;
      }
    }
    const rooms = rs.autoNeighbors ? generate3x3FromCenterBlueprint(center, seed) : [center];
    return { rooms, centerRoom: rs.roomName, shapeTags: rs.tags ? [...rs.tags] : undefined };
  }
  if (rs.kind === "terrain-file") {
    const loaded = loadTerrainFile(resolveScenarioPath(rs.terrainFile, opts.baseDir), {
      centerRoom: rs.roomName,
      seed: rs.seed ?? defaultSeed,
      sources: rs.sources,
      controller: rs.controller ? { x: rs.controller.x, y: rs.controller.y } : undefined,
    });
    if (rs.controller && (rs.controller.ownerId || rs.controller.level !== undefined)) {
      const ctrl = loaded.centerBlueprint.structures.find((s) => s.structureType === "controller");
      if (ctrl) {
        if (rs.controller.ownerId) ctrl.ownerId = rs.controller.ownerId;
        if (rs.controller.level !== undefined) ctrl.level = rs.controller.level;
      }
    }
    const rooms = rs.autoNeighbors === false ? [loaded.centerBlueprint] : loaded.rooms;
    return { rooms, centerRoom: loaded.centerRoom, mapIdLabel: loaded.id };
  }
  if (rs.kind === "pool") {
    const pool = loadMapPool(
      rs.mapPoolPath ? resolveScenarioPath(rs.mapPoolPath, opts.baseDir) : DEFAULT_MAP_POOL_PATH,
      rs.terrainDir ? resolveScenarioPath(rs.terrainDir, opts.baseDir) : undefined,
    );
    const resolved = resolveMapFromPool(pool, rs.mapId, { centerRoom: rs.roomName });
    const rooms = rs.autoNeighbors === false ? [resolved.rooms[0]] : resolved.rooms;
    return {
      rooms,
      centerRoom: resolved.centerRoom,
      mapIdLabel: resolved.entry.id,
      shapeTags: [...resolved.entry.tags],
    };
  }
  if (rs.kind === "import") {
    const imported = await importRoomFromScreeps({
      roomName: rs.roomName,
      shard: rs.shard,
      serverUrl: rs.serverUrl,
      cacheDir: rs.cacheDir ? resolveScenarioPath(rs.cacheDir, opts.baseDir) : undefined,
      offline: opts.offline,
    });
    const bp: RoomBlueprint = {
      ...imported.blueprint,
      roomName: rs.targetRoomName ?? imported.blueprint.roomName,
      structures: imported.blueprint.structures.map((s) => ({
        ...s,
        ...(rs.ownerId && s.ownerId ? { ownerId: rs.ownerId } : {}),
      })),
    };
    const rooms = rs.autoNeighbors ? generate3x3FromCenterBlueprint(bp, defaultSeed) : [bp];
    return { rooms, centerRoom: bp.roomName, mapIdLabel: rs.roomName };
  }
  const bp = rs.blueprint;
  const rooms = rs.autoNeighbors ? generate3x3FromCenterBlueprint(bp, defaultSeed) : [bp];
  return { rooms, centerRoom: bp.roomName };
}

function getDotMetric(root: any, path: string): any {
  const parts = path.split(".");
  let cur: any = root;
  for (let i = 0; i < parts.length; i++) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[parts[i]];
  }
  return cur;
}

export function extractMeasures(result: MatchResult, measures: string[]): Record<string, any> {
  const out: Record<string, any> = {};
  for (const rawKey of measures) {
    const key = rawKey.trim();
    if (!key) continue;
    const mapped = KNOWN_MEASURES[key] ?? key;
    out[key] = getDotMetric(result, mapped) ?? null;
  }
  return out;
}

export async function resolveScenarioSpec(
  raw: ScenarioSpecInput,
  opts: ResolveScenarioOptions = {},
): Promise<ScenarioSpec> {
  const baseDir = opts.baseDir;
  const seed = raw.seed ?? 100;
  const endConditions = raw.endConditions;
  const maxTicks = raw.maxTicks ?? endConditions?.maxTicks ?? 1000;
  const offline = raw.offline ?? opts.offline ?? false;
  const unsafeOpponents = raw.unsafeOpponents ?? opts.unsafeOpponents ?? false;
  const executionMode = raw.executionMode ?? "auto";

  const rawFactions = raw.factions ?? raw.seats ?? [];
  const factions: FactionControllerSpec[] = rawFactions.map((f) => {
    const next: FactionControllerSpec = { ...f };
    if (next.kind === "cjs" && next.botPath) {
      if (next.botPath.startsWith("opponent:")) {
        assertOpponentContainment({
          mode: executionMode,
          unsafeOpponents,
          onLog: opts.onLog,
        });
        const oppName = next.botPath.slice("opponent:".length).trim();
        const cached = ensureOpponentCached(oppName, {
          manifestPath: opts.opponentManifestPath,
          cacheDir: opts.opponentCacheDir,
          offline,
          onLog: opts.onLog,
        });
        next.botPath = cached.bundlePath;
        next.isOpponent = true;
      } else {
        next.botPath = resolveScenarioPath(next.botPath, baseDir);
      }
    }
    if (next.basePath) next.basePath = resolveScenarioPath(next.basePath, baseDir);
    if (next.rampartsPath) {
      next.rampartsPath = Array.isArray(next.rampartsPath)
        ? next.rampartsPath.map((rp) => resolveScenarioPath(rp, baseDir))
        : resolveScenarioPath(next.rampartsPath, baseDir);
    }
    if (next.stock || next.supply) {
      next.supply = resolveStockList(next.stock, next.supply);
    }
    return next;
  });

  const base = raw.base ? resolveScenarioPath(raw.base, baseDir) : undefined;
  const ramparts = raw.ramparts
    ? Array.isArray(raw.ramparts)
      ? raw.ramparts.map((p) => resolveScenarioPath(p, baseDir))
      : resolveScenarioPath(raw.ramparts, baseDir)
    : undefined;
  const mapPoolPath = raw.mapPoolPath ? resolveScenarioPath(raw.mapPoolPath, baseDir) : undefined;
  const terrainDir = raw.terrainDir ? resolveScenarioPath(raw.terrainDir, baseDir) : undefined;
  const fromState = raw.fromState ? resolveScenarioPath(raw.fromState, baseDir) : undefined;
  const saveState = raw.saveState
    ? {
        ...raw.saveState,
        path: resolveOutputPath(raw.saveState.path, baseDir),
      }
    : undefined;

  let rooms: RoomBlueprint[] = raw.rooms ? raw.rooms.slice() : [];
  let effectiveRoomName = raw.roomName ?? "";
  let mapIdLabel = raw.mapIdLabel;
  let shapeTags = raw.shapeTags ? [...raw.shapeTags] : undefined;

  if (raw.roomSpecs && raw.roomSpecs.length > 0) {
    for (let i = 0; i < raw.roomSpecs.length; i++) {
      const mat = await materializeRoomSpec(raw.roomSpecs[i], seed, { ...opts, offline });
      rooms = mergeUniqueRooms(rooms, mat.rooms);
      if (i === 0 && !effectiveRoomName) effectiveRoomName = mat.centerRoom;
      if (i === 0 && !mapIdLabel && mat.mapIdLabel) mapIdLabel = mat.mapIdLabel;
      if (i === 0 && !shapeTags && mat.shapeTags) shapeTags = mat.shapeTags;
    }
  }

  let snapTime: number | undefined;
  let centerBpForPlan: RoomBlueprint | undefined = rooms.find((r) => !effectiveRoomName || r.roomName === effectiveRoomName) ?? rooms[0];

  let materializedFromBaseOrPool = false;
  if (fromState && !centerBpForPlan) {
    const snap = loadSnapshotFile(fromState);
    snapTime = snap.time;
    const restored = restoreWorldSnapshot(snap);
    const snapRoom = effectiveRoomName && restored.rooms[effectiveRoomName]
      ? effectiveRoomName
      : Object.keys(restored.rooms)[0];
    if (snapRoom) {
      if (!effectiveRoomName) effectiveRoomName = snapRoom;
      centerBpForPlan = exportRoomBlueprint(restored, snapRoom);
    }
  } else if ((raw.attackPlan || raw.mirrorX) && !centerBpForPlan && (base || raw.mapId)) {
    const pool = loadMapPool(mapPoolPath ?? DEFAULT_MAP_POOL_PATH, terrainDir);
    const defenderId = raw.attackPlan?.defenderId ?? factions[0]?.id ?? "blue";
    if (base) {
      const baseStamp = loadBaseStamp(base);
      const overlayPaths = ramparts ? (Array.isArray(ramparts) ? ramparts : [ramparts]) : [];
      const overlays = overlayPaths.map((p) => loadRampartOverlay(p));
      const applied = applyBaseStampAndOverlays(pool, baseStamp, defenderId, overlays, {
        centerRoom: effectiveRoomName || factions[0]?.roomName,
      });
      rooms = applied.rooms;
      effectiveRoomName = applied.centerRoom;
      mapIdLabel = mapIdLabel ?? applied.mapId;
      centerBpForPlan = rooms[0];
      materializedFromBaseOrPool = true;
      const defFac = factions.find((f) => f.id === defenderId) ?? factions[0];
      if (defFac) {
        if (applied.memory && !defFac.initialMemory) {
          defFac.initialMemory = applied.memory;
        }
        if (applied.segments) {
          defFac.initialSegments = { ...applied.segments, ...(defFac.initialSegments ?? {}) };
        }
      }
    } else if (raw.mapId) {
      const resolved = resolveMapFromPool(pool, raw.mapId, {
        centerRoom: effectiveRoomName || factions[0]?.roomName,
      });
      rooms = resolved.rooms;
      effectiveRoomName = resolved.centerRoom;
      mapIdLabel = mapIdLabel ?? resolved.entry.id;
      shapeTags = shapeTags ?? [...resolved.entry.tags];
      centerBpForPlan = rooms[0];
      materializedFromBaseOrPool = true;
    }
  }

  if (raw.mirrorX && rooms.length > 0) {
    rooms = rooms.map((r) => mirrorRoomBlueprint(r, "x"));
    centerBpForPlan = rooms.find((r) => r.roomName === effectiveRoomName) ?? rooms[0];
  }

  if (!effectiveRoomName) {
    effectiveRoomName = rooms[0]?.roomName ?? factions.find((f) => f.roomName)?.roomName ?? "W2N2";
  }

  let events = raw.events ? raw.events.slice() : undefined;
  let reinforcements = raw.reinforcements ? raw.reinforcements.slice() : undefined;
  let entryRank = raw.entryRank;
  let entryX = raw.entryX;
  let entryY = raw.entryY;
  let entryReason = raw.entryReason;
  let secondaryEntryRank = raw.secondaryEntryRank;
  let secondaryEntryX = raw.secondaryEntryX;
  let secondaryEntryY = raw.secondaryEntryY;
  let secondaryEntryReason = raw.secondaryEntryReason;

  if (raw.attackPlan) {
    if (!centerBpForPlan) {
      throw new Error(`Scenario '${raw.name}' specifies attackPlan '${raw.attackPlan.planName}', but no room blueprint or base could be resolved.`);
    }
    const ap = raw.attackPlan;
    const defenderId = ap.defenderId ?? factions.find((f) => f.id === "blue")?.id ?? factions[0]?.id ?? "blue";
    const ownerId = ap.ownerId ?? "red";
    const planSeed = ap.seed ?? seed;
    const weakPoints = analyzeWeakPoints(centerBpForPlan, {
      defenderId,
      planName: ap.planName,
      maxCandidates: 3,
      seed: planSeed,
    });
    const requestedRank = ap.entryRank ?? 1;
    const clampedIdx = Math.max(0, Math.min(weakPoints.length - 1, requestedRank - 1));
    const wp = weakPoints[clampedIdx];
    const rotated = [wp, ...weakPoints.slice(0, clampedIdx), ...weakPoints.slice(clampedIdx + 1)];
    const altIdx = rotated.findIndex((c, i) => i > 0 && c.side !== wp.side);
    const altWp = altIdx >= 0 ? rotated[altIdx] : (rotated[1] ?? wp);
    const altRank = altIdx >= 0
      ? weakPoints.indexOf(altWp) + 1
      : weakPoints.indexOf(altWp) + 1;
    const nukePos = ap.planName === "nuke-squad" ? pickNukeTarget(centerBpForPlan, defenderId) : undefined;
    const wavesMode: WavesSpec | undefined =
      ap.waves !== undefined
        ? (typeof ap.waves === "object" ? ap.waves : parseWavesSpec(ap.waves))
        : undefined;
    const size = Math.max(1, Math.floor(ap.size ?? 1));
    const positions =
      ap.planName === "ranged-quad"
        ? (wp.quadSpawnPositions.length >= 4 * size ? wp.quadSpawnPositions.slice(0, 4 * size) : wp.spawnPositions)
        : wp.spawnPositions;
    const built = buildAttackPlan({
      planName: ap.planName,
      targetRoom: ap.targetRoom ?? effectiveRoomName,
      ownerId,
      boostTier: ap.boostTier ?? 3,
      size,
      startTick: ap.startTick ?? snapTime ?? 1,
      waveInterval: ap.waveInterval,
      travelDistance: ap.travelDistance,
      retreatThreshold: ap.retreatThreshold,
      wavesMode,
      entrySide: ap.entrySide ?? wp.side,
      secondaryEntrySide: ap.secondaryEntrySide ?? altWp.side,
      positions,
      ...(ap.planName === "dual-squad" ? { secondaryPositions: altWp.spawnPositions } : {}),
      ...(nukePos ? { nukePos: { x: nukePos.x, y: nukePos.y } } : {}),
      targetPos: { x: wp.x, y: wp.y },
      standPos: { x: wp.standX, y: wp.standY },
      ...(ap.planName === "dual-squad"
        ? {
            secondaryTargetPos: { x: altWp.x, y: altWp.y },
            secondaryStandPos: { x: altWp.standX, y: altWp.standY },
          }
        : {}),
      entryReason: wp.reason,
      respectSafeMode: ap.respectSafeMode ?? true,
      rankedTargets: rotated,
      stageInNeighbor: ap.stageInNeighbor ?? rooms.length > 1,
      escortBreacher: ap.planName === "controller-attack" && !wp.reason.startsWith("exposed_controller"),
      seed: planSeed,
    });
    const attIdx = factions.findIndex((f) => f.id === ownerId);
    const attSpec: FactionControllerSpec = {
      id: ownerId,
      username: ap.planName,
      kind: "cjs",
      botPath: built.bundlePath,
      initialMemory: built.initialMemory,
    };
    if (attIdx >= 0) factions[attIdx] = { ...factions[attIdx], ...attSpec };
    else factions.push(attSpec);

    events = [...(events ?? []), ...built.events];
    if (built.reinforcement) reinforcements = [...(reinforcements ?? []), built.reinforcement];
    entryRank = clampedIdx + 1;
    entryX = wp.x;
    entryY = wp.y;
    entryReason = wp.reason;
    if (ap.planName === "dual-squad") {
      secondaryEntryRank = altRank;
      secondaryEntryX = altWp.x;
      secondaryEntryY = altWp.y;
      secondaryEntryReason = altWp.reason;
    }
  }

  const supply = resolveStockList(raw.stock, raw.supply);
  const effectiveExecutionMode =
    executionMode === "auto" && factions.some((f) => f.isOpponent) ? "vm" : executionMode;
  const effectiveGoal = raw.goal ?? (raw.attackPlan ? "defense" : "economy");

  const { base: _dropBase, mapId: _dropMapId, ...rawRest } = raw;
  return {
    ...(materializedFromBaseOrPool ? rawRest : raw),
    schemaVersion: 1,
    name: raw.name,
    suite: raw.suite ?? (raw.attackPlan ? "siege" : "custom"),
    variantLabel: raw.variantLabel ?? raw.name,
    subtitle: raw.subtitle ?? "",
    roomName: effectiveRoomName,
    seed,
    maxTicks,
    goal: effectiveGoal,
    executionMode: effectiveExecutionMode,
    engineMode: raw.engineMode ?? "fast",
    cpuMode: raw.cpuMode ?? "model",
    rooms,
    factions,
    creeps: raw.creeps ? raw.creeps.slice() : [],
    ...(!materializedFromBaseOrPool && base ? { base } : {}),
    ...(ramparts ? { ramparts } : {}),
    ...(mapPoolPath ? { mapPoolPath } : {}),
    ...(terrainDir ? { terrainDir } : {}),
    ...(fromState ? { fromState } : {}),
    ...(saveState ? { saveState } : {}),
    ...(supply ? { supply } : {}),
    ...(events ? { events } : {}),
    ...(reinforcements ? { reinforcements } : {}),
    ...(endConditions ? { endConditions } : {}),
    ...(raw.stopOnCoreLost !== undefined || endConditions?.stopOnCoreLost !== undefined
      ? { stopOnCoreLost: raw.stopOnCoreLost ?? endConditions?.stopOnCoreLost }
      : {}),
    ...(raw.disableEarlyStop !== undefined || endConditions?.disableEarlyStop !== undefined
      ? { disableEarlyStop: raw.disableEarlyStop ?? endConditions?.disableEarlyStop }
      : {}),
    ...(raw.defenseQuietTicks !== undefined || endConditions?.quietTicks !== undefined
      ? { defenseQuietTicks: raw.defenseQuietTicks ?? endConditions?.quietTicks }
      : {}),
    ...(mapIdLabel ? { mapIdLabel } : {}),
    ...(shapeTags ? { shapeTags } : {}),
    ...(entryRank !== undefined ? { entryRank } : {}),
    ...(entryX !== undefined ? { entryX } : {}),
    ...(entryY !== undefined ? { entryY } : {}),
    ...(entryReason !== undefined ? { entryReason } : {}),
    ...(secondaryEntryRank !== undefined ? { secondaryEntryRank } : {}),
    ...(secondaryEntryX !== undefined ? { secondaryEntryX } : {}),
    ...(secondaryEntryY !== undefined ? { secondaryEntryY } : {}),
    ...(secondaryEntryReason !== undefined ? { secondaryEntryReason } : {}),
    offline,
    unsafeOpponents,
  };
}

export async function loadScenarioFile(
  filePath: string,
  opts: ResolveScenarioOptions = {},
): Promise<ScenarioSpec[]> {
  const abs = resolve(filePath);
  if (!existsSync(abs)) {
    throw new Error(`Scenario file not found: ${abs}`);
  }
  const parsed = JSON.parse(readFileSync(abs, "utf8"));
  const list: ScenarioSpecInput[] = Array.isArray(parsed) ? parsed : [parsed];
  const baseDir = opts.baseDir ?? dirname(abs);
  const out: ScenarioSpec[] = [];
  for (const item of list) {
    out.push(await resolveScenarioSpec(item, { ...opts, baseDir }));
  }
  return out;
}
