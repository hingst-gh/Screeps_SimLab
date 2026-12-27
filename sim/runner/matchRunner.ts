// sim/runner/matchRunner.ts — Executes a single ScenarioSpec deterministically.
// Supports --engine fast|reference, --shadow N differential checking against
// @screeps/engine@4.4.4, --cpu model|wall, and ~100-tick batched watchdogs (U2).

import { mkdirSync, existsSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import {
  calcBodyCost,
  createFactionState,
  createWorldState,
  isFriendly,
  spawnCreepRecord,
  type WorldState,
} from "../engine/worldState.ts";
import { getRoomLinearDistance } from "../engine/coords.ts";
import { resolveForeignSegments, resolveTick } from "../engine/tickResolver.ts";
import { CPU_MODEL_VERSION } from "../engine/cpuModel.ts";
import { isUsingPathfinderFallback } from "../engine/pathfinder.ts";
import {
  applyInterRoomMoves,
  applyRefereeObjectsToWorld,
  diffRoomStates,
  runRefereeMarketTick,
  runRefereeTickForRoom,
  type InterRoomMove,
  type RuleDiff,
} from "../referee/converter.ts";
import { loadRoomBlueprint } from "../maps/mapGenerator.ts";
import { DEFAULT_MAP_POOL_PATH, loadMapPool, resolveMapFromPool, type LoadedMapPool } from "../maps/pool.ts";
import { applyBaseStampAndOverlays, loadBaseStamp, loadRampartOverlay } from "../maps/baseStamp.ts";
import {
  applyDefenderSupply,
  EventScheduler,
  type AttackerSupplyCost,
  type ConsoleEventResult,
} from "./events.ts";
import {
  DEFAULT_WATCHDOG_MS,
  FastRealmDriver,
  VmSandboxDriver,
  ScriptedActorDriver,
  resolveExecutionMode,
  runTicksWithWatchdog,
  type BotDriver,
  type ResolvedExecutionMode,
} from "../runtime/botDrivers.ts";
import {
  extractCameraFrame,
  renderRoomPng,
  renderRoomSvg,
  type CameraFrame,
} from "../visuals/renderer.ts";
import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import type { EngineMode, ScenarioSpec } from "../scenarios/types.ts";

export interface SavedSnapshot {
  tick: number;
  roomName: string;
  label: string;
  pngPath: string;
  svgPath: string;
}

export interface StampedLoadInfo {
  mapId: string;
  centerRoom: string;
  rcl: number;
  baseFile: string;
  overlayNames: string[];
  overlayFiles: string[];
  structureCounts: Record<string, number>;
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
  durationMs: number;
  ticksPerSec: number;
  botTimeMs: number;
  engineTimeMs: number;
  winner: string;
  outcome: string;
  terminationReason: string;
  failureDiagnosis: string;
  blueBodyCost: number;
  blueBoostCost: number;
  blueTowerEnergy: number;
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
  nonDeterministic: boolean;
  pathfinderFallback: boolean;
  ruleDiffs: RuleDiff[];
  ruleDiffsCount: number;
  botConsoleLogs: Array<{ tick: number; level: string; text: string }>;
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
}

export interface RunMatchOptions {
  workerId?: number;
  runIndex?: number;
  totalRuns?: number;
  snapshotEvery?: number;
  snapshotsDir?: string;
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

  const world = createWorldState(spec.seed, {
    enableInvaders: spec.enableInvaders ?? false,
    enableKeepers: spec.enableKeepers ?? false,
    enableDecay: spec.enableDecay ?? false,
  });

  // Create factions first so room loading / base stamps can reference faction metadata cleanly.
  const defenderFaction = spec.factions.find((f) => f.id === "blue") ?? spec.factions[0];
  const defenderId = defenderFaction?.id ?? "blue";
  const seededMemoryByFaction = new Map<string, Record<string, any>>();
  for (const f of spec.factions) {
    world.factions[f.id] = createFactionState(f.id, f.username, {
      allyIds: f.allyIds,
      cpuLimit: f.cpuLimit,
    });
    const fac = world.factions[f.id];
    if (f.cpuBucket !== undefined) fac.cpuBucket = f.cpuBucket;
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

  let effectiveRoomName = spec.roomName;
  let loadedStamp: StampedLoadInfo | undefined;
  const needsPool = Boolean(spec.base || spec.mapId || spec.factions.some((f) => f.basePath));
  const pool: LoadedMapPool | null = needsPool
    ? loadMapPool(spec.mapPoolPath ?? DEFAULT_MAP_POOL_PATH, spec.terrainDir)
    : null;

  if (spec.base && pool) {
    const baseStamp = loadBaseStamp(spec.base);
    const rampartPaths = spec.ramparts
      ? Array.isArray(spec.ramparts)
        ? spec.ramparts
        : [spec.ramparts]
      : [];
    const overlays = rampartPaths.map((p) => loadRampartOverlay(p));
    const applied = applyBaseStampAndOverlays(pool, baseStamp, defenderId, overlays);
    for (const bp of applied.rooms) {
      loadRoomBlueprint(world, bp);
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
    };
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
  } else if (spec.mapId && pool) {
    const resolved = resolveMapFromPool(pool, spec.mapId);
    for (const bp of resolved.rooms) {
      loadRoomBlueprint(world, bp);
    }
    effectiveRoomName = resolved.centerRoom;
  } else {
    for (const bp of spec.rooms) {
      loadRoomBlueprint(world, bp);
    }
  }

  for (const f of spec.factions) {
    if (!f.basePath || !pool) continue;
    const fBase = loadBaseStamp(f.basePath);
    const fOverlays = f.rampartsPath ? [loadRampartOverlay(f.rampartsPath)] : [];
    const applied = applyBaseStampAndOverlays(pool, fBase, f.id, fOverlays);
    const targetRoom = f.roomName ?? applied.centerRoom;
    for (let i = 0; i < applied.rooms.length; i++) {
      const bp = applied.rooms[i];
      if (i === 0 && targetRoom !== bp.roomName) {
        loadRoomBlueprint(world, { ...bp, roomName: targetRoom });
      } else if (!world.rooms[bp.roomName]) {
        loadRoomBlueprint(world, bp);
      }
    }
    if (applied.memory && !seededMemoryByFaction.has(f.id)) {
      seededMemoryByFaction.set(f.id, applied.memory);
    }
    if (applied.segments && world.factions[f.id]) {
      for (const [segId, val] of Object.entries(applied.segments)) {
        const key = Number(segId);
        if (!(key in world.factions[f.id].segments)) {
          world.factions[f.id].segments[key] = String(val);
        }
      }
    }
  }

  if (spec.roomStatus) {
    for (const [rn, st] of Object.entries(spec.roomStatus)) {
      const r = world.rooms[rn];
      if (r) r.status = { status: st.status, timestamp: st.timestamp ?? null };
    }
  }

  const scheduler = new EventScheduler({
    defaultRoomName: effectiveRoomName,
    events: spec.events,
  });

  if (spec.supply) {
    applyDefenderSupply(world, effectiveRoomName, defenderId, spec.supply);
    scheduler.addIncomeFromSupply(defenderId, effectiveRoomName, spec.supply);
  }
  for (const f of spec.factions) {
    if (!f.supply) continue;
    const targetRoom = f.roomName ?? effectiveRoomName;
    applyDefenderSupply(world, targetRoom, f.id, f.supply);
    scheduler.addIncomeFromSupply(f.id, targetRoom, f.supply);
  }

  const findOpenTileNear = (rn: string, x: number, y: number): { x: number; y: number } => {
    const room = world.rooms[rn];
    if (!room || (room.terrain[y * 50 + x] & 1) === 0) return { x, y };
    for (let rad = 1; rad <= 10; rad++) {
      for (let dy = -rad; dy <= rad; dy++) {
        for (let dx = -rad; dx <= rad; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== rad) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 1 || nx > 48 || ny < 1 || ny > 48) continue;
          if ((room.terrain[ny * 50 + nx] & 1) === 0) return { x: nx, y: ny };
        }
      }
    }
    return { x, y };
  };

  for (const cs of spec.creeps) {
    const remap = !world.rooms[cs.roomName] && cs.roomName === spec.roomName && Boolean(world.rooms[effectiveRoomName]);
    const targetRn = remap ? effectiveRoomName : cs.roomName;
    const posXY = remap ? findOpenTileNear(targetRn, cs.x, cs.y) : { x: cs.x, y: cs.y };
    spawnCreepRecord(world, {
      name: cs.name,
      ownerId: cs.ownerId,
      pos: { x: posXY.x, y: posXY.y, roomName: targetRn },
      body: cs.body,
      boosts: cs.boosts,
      roleHint: cs.roleHint,
    });
    const fac = world.factions[cs.ownerId];
    if (fac) {
      fac.ledger.bodyEnergyCost += calcBodyCost(cs.body);
      fac.ledger.boostMineralCost += calcBoostCountCost(cs.body, cs.boosts);
      fac.ledger.creepsSpawned++;
    }
  }

  const drivers: BotDriver[] = [];
  const driversByFaction = new Map<string, BotDriver>();
  for (const f of spec.factions) {
    const initMem = seededMemoryByFaction.get(f.id);
    let drv: BotDriver;
    if (f.kind === "cjs") {
      if (!f.botPath) throw new Error(`Faction ${f.id} kind=cjs missing botPath`);
      if (execMode === "fast") {
        drv = new FastRealmDriver({
          factionId: f.id,
          botPath: f.botPath,
          world,
          weights: f.weights,
          initialMemory: initMem,
          quiet: true,
          cpuMode,
          globalResetAtTicks: f.globalResetAtTicks,
        });
      } else {
        drv = new VmSandboxDriver({
          factionId: f.id,
          botPath: f.botPath,
          world,
          weights: f.weights,
          initialMemory: initMem,
          quiet: true,
          timeoutMs: watchdogMs,
          cpuMode,
          globalResetAtTicks: f.globalResetAtTicks,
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

  const snapshots: SavedSnapshot[] = [];
  const timeseries: Array<{ tick: number; metrics: Record<string, any> }> = [];
  const errors: string[] = [];
  const ruleDiffs: RuleDiff[] = [];
  let ruleDiffsTotalCount = 0;
  const lastShadowDiffVal = new Map<string, string>();
  const initialBlueSpawns = Object.values(world.structures).filter(
    (s) => s.ownerId === "blue" && s.structureType === "spawn",
  ).length;
  const initialRedSpawns = Object.values(world.structures).filter(
    (s) => s.ownerId === "red" && s.structureType === "spawn",
  ).length;
  const initialBlueRamparts = Object.values(world.structures).filter(
    (s) => s.ownerId === "blue" && s.structureType === "rampart",
  ).length;

  let firstBreachTick: number | null = null;
  let towerDepletedTick: number | null = null;
  let winner = "draw";
  let outcome = "timeout";
  let terminationReason = `max_ticks_${spec.maxTicks}`;
  const liveEvery = opts.liveFrameInterval ?? 2;
  const workerId = opts.workerId ?? 1;
  const runIndex = opts.runIndex ?? 1;
  const totalRuns = opts.totalRuns ?? 1;
  let engineTimeMs = 0;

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
    const safeName = `${spec.suite}_${roomName}_s${spec.seed}_t${world.time}_${snapLabel}`.replace(/[^a-zA-Z0-9_-]/g, "_");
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
    for (const c of Object.values(world.creeps)) {
      if (isAdj(c.pos.roomName) && !isFriendly(world, defenderId, c.ownerId)) {
        attackedNeighbors.add(c.pos.roomName);
      }
    }
    for (const b of world.lastBeams) {
      if (isAdj(b.roomName) && (b.kind === "attack" || b.kind === "ranged" || b.kind === "tower_attack" || b.kind === "dismantle")) {
        attackedNeighbors.add(b.roomName);
      }
    }
    for (const n of Object.values(world.nukes)) {
      if (isAdj(n.pos.roomName)) attackedNeighbors.add(n.pos.roomName);
    }
    for (const rn of Array.from(attackedNeighbors).sort()) {
      renderAndSaveRoom(rn, `${label}_${rn}`);
    }
  };

  const afterTickBookkeeping = (t: number): boolean => {
    const blueAlive = Object.values(world.creeps).filter((c) => c.ownerId === "blue").length;
    const greenAlive = Object.values(world.creeps).filter((c) => c.ownerId === "green").length;
    const redAlive = Object.values(world.creeps).filter((c) => c.ownerId === "red").length;
    const blueSpawns = Object.values(world.structures).filter(
      (s) => s.ownerId === "blue" && s.structureType === "spawn",
    ).length;
    const redSpawns = Object.values(world.structures).filter(
      (s) => s.ownerId === "red" && s.structureType === "spawn",
    ).length;
    const blueRamparts = Object.values(world.structures).filter(
      (s) => s.ownerId === "blue" && s.structureType === "rampart",
    ).length;
    const towerEnergyTotal = Object.values(world.structures)
      .filter((s) => s.ownerId === "blue" && s.structureType === "tower")
      .reduce((acc, s) => acc + (s.store.energy ?? 0), 0);

    if (initialBlueRamparts > 0 && blueRamparts < initialBlueRamparts && firstBreachTick === null) {
      firstBreachTick = world.time;
    }
    if (towerDepletedTick === null && spec.goal === "defense" && towerEnergyTotal < 10) {
      towerDepletedTick = world.time;
    }

    if (opts.snapshotEvery && opts.snapshotEvery > 0 && world.time % opts.snapshotEvery === 0) {
      saveSnap(`tick${world.time}`);
    }

    if (opts.onCameraFrame && (t % liveEvery === 0 || t === spec.maxTicks - 1)) {
      opts.onCameraFrame(
        extractCameraFrame(world, effectiveRoomName, {
          workerId,
          runIndex,
          totalRuns,
          title: `Worker ${workerId}: you are BLUE, ${spec.name}`,
          subtitle: spec.subtitle,
          maxTicks: spec.maxTicks,
          hasAlly: spec.hasAlly,
        }),
      );
    }

    if (world.time % 25 === 0) {
      const bL = world.factions["blue"]?.ledger;
      let rcl = 0;
      let rclProg = 0;
      for (const s of Object.values(world.structures)) {
        if (s.ownerId === "blue" && s.structureType === "controller" && (s.level ?? 0) >= rcl) {
          rcl = s.level ?? 0;
          rclProg = s.progress ?? 0;
        }
      }
      timeseries.push({
        tick: world.time,
        metrics: {
          blueAlive,
          redAlive,
          greenAlive,
          blueSpawns,
          towerEnergyTotal,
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

    if (spec.goal === "defense") {
      if (redAlive === 0 && !scheduler.hasPendingWaves(world.time)) {
        winner = "blue";
        outcome = "held";
        terminationReason = "raiders_eliminated";
        return true;
      }
      if (initialBlueSpawns > 0 && blueSpawns === 0) {
        winner = "red";
        outcome = "breached_spawn_lost";
        terminationReason = "all_spawns_destroyed";
        return true;
      }
    } else if (spec.goal === "keeper_harvest") {
      if (blueAlive === 0) {
        winner = "Source Keeper";
        outcome = "squad_wiped";
        terminationReason = "blue_wiped";
        return true;
      }
    } else if (spec.goal === "arena") {
      if (initialRedSpawns > 0 && redSpawns === 0) {
        winner = "blue";
        outcome = "victory";
        terminationReason = "enemy_spawns_destroyed";
        return true;
      }
      if (initialBlueSpawns > 0 && blueSpawns === 0) {
        winner = "red";
        outcome = "defeat";
        terminationReason = "blue_spawns_destroyed";
        return true;
      }
    }
    return false;
  };

  try {
    if (engineMode === "fast" && shadowEvery === 0) {
      // High-speed synchronous path with ~100-tick batched watchdog (U2)
      const watch = runTicksWithWatchdog({
        world,
        drivers,
        maxTicks: spec.maxTicks,
        watchdogMs,
        mode: execMode,
        beforeTick: () => {
          const evErrors = scheduler.processTick(world, driversByFaction);
          for (const e of evErrors) {
            if (errors.length < 20) errors.push(e);
          }
        },
        stepTick: (t) => {
          const eStart = performance.now();
          resolveTick(world);
          engineTimeMs += performance.now() - eStart;
          return afterTickBookkeeping(t);
        },
      });
      for (const e of watch.errors) {
        if (errors.length < 20) errors.push(e);
      }
    } else {
      // Async path for --engine reference or --shadow N differential verification
      for (let t = 0; t < spec.maxTicks; t++) {
        const evErrors = scheduler.processTick(world, driversByFaction);
        for (const e of evErrors) {
          if (errors.length < 20) errors.push(e);
        }
        for (const drv of drivers) {
          const res = drv.runTick(world);
          if (res.error && errors.length < 20) errors.push(`t=${world.time} [${drv.factionId}]: ${res.error}`);
        }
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
          const refResults: Array<{ rn: string; refObjects: Record<string, any> }> = [];
          for (const rn of activeRooms) {
            const refObjects = await runRefereeTickForRoom(world, rn, intentsCopy);
            refResults.push({ rn, refObjects });
          }
          runRefereeMarketTick(refResults.map((r) => r.refObjects), world.time, Object.keys(world.rooms));
          // Advance world.time BEFORE converting referee absolute timestamps (spawnTime,
          // ageTime, downgradeTime, cooldownTime, decayTime) back to relative ticks!
          world.time += 1;
          const allInterRoom: InterRoomMove[] = [];
          for (const { rn, refObjects } of refResults) {
            const moves = applyRefereeObjectsToWorld(world, rn, refObjects, intentsCopy);
            for (const m of moves) allInterRoom.push(m);
          }
          if (allInterRoom.length > 0) applyInterRoomMoves(world, allInterRoom);
          for (const f of Object.values(world.factions)) f.rawMemorySetThisTick = false;
          resolveForeignSegments(world);
        } else {
          const doShadow = shadowEvery > 0 && world.time % shadowEvery === 0;
          let shadowData: { clone: WorldState; preCreepsByRoom: Map<string, Set<string>> } | null = null;
          let intentsCopy: typeof world.intents = [];
          if (doShadow) {
            const activeRooms = new Set<string>();
            for (const c of Object.values(world.creeps)) activeRooms.add(c.pos.roomName);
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
          resolveTick(world);
          if (shadowData) {
            const refResults: Array<{ rn: string; refObjects: Record<string, any> }> = [];
            for (const rn of Object.keys(shadowData.clone.rooms)) {
              const refObjects = await runRefereeTickForRoom(shadowData.clone, rn, intentsCopy);
              refResults.push({ rn, refObjects });
            }
            runRefereeMarketTick(refResults.map((r) => r.refObjects), shadowData.clone.time, Object.keys(world.rooms));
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

    if (opts.snapshotsDir && snapshots.length === 0) {
      saveSnap("final");
    }
  } finally {
    for (const drv of drivers) drv.dispose?.();
  }

  const durationMs = Number((performance.now() - startWall).toFixed(2));
  const ticksRun = world.time - 1;
  const ticksPerSec = Number((ticksRun / Math.max(0.001, durationMs / 1000)).toFixed(1));
  const blue = world.factions["blue"];
  const red = world.factions["red"];
  const bL = blue?.ledger;
  const rL = red?.ledger;
  const blueDmg = (bL?.damageDealtCreeps ?? 0) + (bL?.damageDealtStructures ?? 0);
  const redDmg = (rL?.damageDealtCreeps ?? 0) + (rL?.damageDealtStructures ?? 0);
  const blueBodyCost = bL?.bodyEnergyCost ?? 0;
  const blueBoostCost = bL?.boostMineralCost ?? 0;
  const blueTowerEnergy = bL?.towerEnergySpent ?? 0;
  const blueHarvested = bL?.energyHarvested ?? 0;
  const blueMinerals = bL?.mineralsHarvested ?? 0;
  const blueStructLost = bL?.structuresLost ?? 0;

  let rclReached = 0;
  let rclProgress = 0;
  for (const s of Object.values(world.structures)) {
    if (s.ownerId === "blue" && s.structureType === "controller" && (s.level ?? 0) >= rclReached) {
      rclReached = s.level ?? 0;
      rclProgress = s.progress ?? 0;
    }
  }

  const allBotErrors = Object.values(world.factions).flatMap((f) => f.botErrors);
  const allBotLogs = Object.values(world.factions).flatMap((f) => f.botConsoleLogs);
  const allNotifies = Object.values(world.factions).flatMap((f) => f.notifyCalls);
  const nonDeterministic = Object.values(world.factions).some((f) => f.nonDeterministic);

  let netEfficiencyScore = 0;
  let failureDiagnosis = "";
  const totalCost = blueBodyCost + blueBoostCost + blueTowerEnergy;

  if (spec.goal === "defense") {
    if (winner === "blue") {
      netEfficiencyScore = Number((1000 - blueStructLost * 150 - blueTowerEnergy * 0.05 - blueBodyCost * 0.1).toFixed(2));
      failureDiagnosis = `Held room; raiders eliminated at tick ${world.time} (lost ${blueStructLost} structures, spent ${blueTowerEnergy} tower energy).`;
    } else if (winner === "red") {
      netEfficiencyScore = Number((-500 - blueStructLost * 100 - redDmg * 0.001).toFixed(2));
      const breachNote = firstBreachTick ? `Rampart breached at tick ${firstBreachTick}; ` : "";
      const towerNote = towerDepletedTick ? `tower energy depleted at tick ${towerDepletedTick}; ` : "";
      failureDiagnosis = `${breachNote}${towerNote}all spawns destroyed at tick ${world.time}.`;
    } else {
      netEfficiencyScore = Number((100 + blueDmg * 0.01 - blueStructLost * 150 - blueTowerEnergy * 0.05).toFixed(2));
      failureDiagnosis = `${firstBreachTick ? `Rampart breached at tick ${firstBreachTick}; ` : "Walls held; "}fight timed out at tick ${world.time}.`;
    }
  } else if (spec.goal === "keeper_harvest") {
    const resourceValue = blueHarvested + blueMinerals * 5;
    netEfficiencyScore = Number((resourceValue - blueBodyCost - blueBoostCost * 2).toFixed(2));
    if (winner === "Source Keeper") {
      failureDiagnosis = `SK squad wiped at tick ${world.time}.`;
    } else {
      winner = "blue";
      outcome = allBotErrors.length === 0 ? "survived" : "completed_with_errors";
      failureDiagnosis = `Cleared/held SK room for ${world.time} ticks; harvested ${blueHarvested}E + ${blueMinerals}M.`;
    }
  } else if (spec.goal === "economy") {
    winner = "blue";
    outcome = allBotErrors.length === 0 ? "completed" : "completed_with_errors";
    netEfficiencyScore = Number((rclReached * 1000 + blueHarvested - blueBodyCost * 0.1).toFixed(2));
    failureDiagnosis =
      allBotErrors.length > 0
        ? `Ran ${ticksRun} ticks with ${allBotErrors.length} bot error(s); first: t=${allBotErrors[0].tick} ${allBotErrors[0].message}`
        : `Reached RCL ${rclReached}, harvested ${blueHarvested}E (own ${bL?.ownEnergyHarvested ?? 0}, remote ${bL?.remoteEnergyHarvested ?? 0}) across ${ticksRun} ticks.`;
  } else {
    if (allBotErrors.length > 0 && outcome === "timeout") outcome = "completed_with_errors";
    netEfficiencyScore = Number(((winner === "blue" ? 1000 : 0) + blueDmg * 0.05 - redDmg * 0.05 - totalCost * 0.05).toFixed(2));
    failureDiagnosis =
      winner === "blue"
        ? `Defeated opponent at tick ${world.time}.`
        : winner === "red"
          ? `Lost spawns to opponent at tick ${world.time}.`
          : `Timed out at tick ${world.time} (blue dmg ${blueDmg} vs red dmg ${redDmg}).`;
  }

  const samples = bL?.cpuSamplesMs ?? [];
  const modelSamples = bL?.modelCpuSamples ?? [];
  const avgModelCpu = ticksRun > 0 ? (bL?.modelCpuTotal ?? 0) / ticksRun : 0;
  const avgWallMs = ticksRun > 0 ? (bL?.jsCpuTotalMs ?? 0) / ticksRun : 0;
  const avgCpuMs = cpuMode === "model" ? avgModelCpu : avgWallMs;
  const botTimeMs = Number(
    Object.values(world.factions).reduce((acc, f) => acc + f.ledger.jsCpuTotalMs, 0).toFixed(2),
  );

  return {
    scenarioName: spec.name,
    suite: spec.suite,
    variantLabel: spec.variantLabel,
    roomName: effectiveRoomName,
    seed: spec.seed,
    executionMode: execMode,
    engineMode,
    cpuModelVersion: CPU_MODEL_VERSION,
    ticksRun,
    durationMs,
    ticksPerSec,
    botTimeMs,
    engineTimeMs: Number(engineTimeMs.toFixed(2)),
    winner,
    outcome,
    terminationReason,
    failureDiagnosis,
    blueBodyCost,
    blueBoostCost,
    blueTowerEnergy,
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
    p95CpuMs: Number(p95(cpuMode === "model" ? modelSamples : samples).toFixed(4)),
    nonDeterministic,
    pathfinderFallback: isUsingPathfinderFallback(),
    ruleDiffs,
    ruleDiffsCount: ruleDiffsTotalCount,
    botConsoleLogs: allBotLogs.slice(0, 50),
    botErrors: allBotErrors.slice(0, 50),
    notifyCalls: allNotifies.slice(0, 50),
    finalStatsJson: JSON.stringify({
      cpuBreakdown: {
        cpuModelVersion: CPU_MODEL_VERSION,
        modelCpuTotal: Number((bL?.modelCpuTotal ?? 0).toFixed(4)),
        jsCpuTotalMs: Number((bL?.jsCpuTotalMs ?? 0).toFixed(4)),
        intentCpuTotal: Number((bL?.intentCpuTotal ?? 0).toFixed(4)),
        intentCountTotal: bL?.intentCountTotal ?? 0,
      },
      ruleDiffsTotalCount,
      ruleDiffsStoredCount: ruleDiffs.length,
      first10Errors: allBotErrors.slice(0, 10),
      first10Console: allBotLogs.slice(0, 10),
      attackerSupplyCost: scheduler.attackerSupplyCost,
      remoteEnergyDelivered: scheduler.remoteEnergyDelivered,
      consoleResults: scheduler.consoleResults,
      flagsPlaced: scheduler.flagsPlaced,
      ...(loadedStamp ? { loadedStamp } : {}),
    }),
    timeseries,
    snapshots,
    errors,
    attackerSupplyCost: scheduler.attackerSupplyCost,
    remoteEnergyDelivered: scheduler.remoteEnergyDelivered,
    consoleResults: scheduler.consoleResults,
    ...(loadedStamp ? { loadedStamp } : {}),
  };
}
