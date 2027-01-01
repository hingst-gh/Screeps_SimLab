// sim/scenarios/loader.ts — Unified declarative ScenarioSpec loader, resolver, and measure extractor.

import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { parseRoomName } from "../engine/coords.ts";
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
import { loadImportedMap } from "../maps/mapImporter.ts";
import { mergeDefenderSupply, parseStockFlag } from "../runner/events.ts";
import { assertOpponentContainment } from "../runtime/containment.ts";
import { ensureOpponentCached } from "../tools/opponents.ts";
import { buildAttackPlan, parseWavesSpec } from "./attackPlans.ts";
import { analyzeWeakPoints, pickNukeTarget } from "./weakPoint.ts";
import { validateScenarioSpecInput } from "./validation.ts";
import { expandBodySpec } from "./bodySpec.ts";
import {
  KNOWN_MEASURES,
  extractMeasures,
  validateMeasureNames,
  formatMeasuresList,
  getMeasuresCatalog,
} from "./measures.ts";
import type {
  DefenderSupplySpec,
  FactionControllerSpec,
  ScenarioRoomSpec,
  ScenarioSpec,
  ScenarioSpecInput,
  WavesSpec,
} from "./types.ts";

export {
  KNOWN_MEASURES,
  extractMeasures,
  validateMeasureNames,
  formatMeasuresList,
  getMeasuresCatalog,
};

export interface ResolveScenarioOptions {
  baseDir?: string;
  offline?: boolean;
  unsafeOpponents?: boolean;
  opponentManifestPath?: string;
  opponentCacheDir?: string;
  allowFileUrlForTest?: boolean;
  onLog?: (msg: string) => void;
  defaultRoomName?: string;
  fallbackRoomName?: string;
}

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

const KEEP_WHEN_STRIPPED = new Set(["controller", "keeperLair", "portal", "invaderCore"]);

async function materializeRoomSpec(
  rs: ScenarioRoomSpec,
  defaultSeed: number,
  opts: ResolveScenarioOptions,
): Promise<{
  rooms: RoomBlueprint[];
  centerRoom: string;
  mapIdLabel?: string;
  shapeTags?: string[];
  memoryPath?: string;
  selfRooms?: string[];
  mapGameTime?: number;
  mapCreeps?: Array<{ roomName: string; ownerId: string; creep: import("../maps/baseStamp.ts").BaseStampCreepInput }>;
  strippedRoomNames?: string[];
}> {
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
      centerRoom: rs.roomName ?? opts.defaultRoomName,
      fallbackRoom: opts.fallbackRoomName,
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
    const resolved = resolveMapFromPool(pool, rs.mapId, {
      centerRoom: rs.roomName ?? opts.defaultRoomName ?? opts.fallbackRoomName,
    });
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
      structures: imported.blueprint.structures
        .filter((s) => !rs.stripStructures || KEEP_WHEN_STRIPPED.has(s.structureType))
        .map((s) => ({
          ...s,
          ...(rs.ownerId && s.ownerId ? { ownerId: rs.ownerId } : {}),
        })),
    };
    const rooms = rs.autoNeighbors ? generate3x3FromCenterBlueprint(bp, defaultSeed) : [bp];
    return {
      rooms,
      centerRoom: bp.roomName,
      mapIdLabel: rs.roomName,
      ...(rs.stripStructures ? { strippedRoomNames: [bp.roomName] } : {}),
    };
  }
  if (rs.kind === "map") {
    const loaded = loadImportedMap(rs.mapId, {
      mapsDir: rs.mapsDir ? resolveScenarioPath(rs.mapsDir, opts.baseDir) : undefined,
      center: rs.center,
      size: rs.size,
      rooms: rs.rooms,
      includeForeignStructures: rs.includeForeignStructures,
      stripStructures: rs.stripStructures,
    });
    const strippedRoomNames =
      rs.stripStructures === true
        ? loaded.selectedRooms.slice()
        : Array.isArray(rs.stripStructures)
          ? loaded.selectedRooms.filter((rn) => (rs.stripStructures as string[]).includes(rn))
          : [];
    return {
      rooms: loaded.blueprints,
      centerRoom: loaded.centerRoom,
      mapIdLabel: loaded.manifest.mapId,
      selfRooms: loaded.manifest.selfRooms.slice(),
      ...(loaded.manifest.gameTime !== undefined ? { mapGameTime: loaded.manifest.gameTime } : {}),
      ...(loaded.mapCreeps.length > 0 ? { mapCreeps: loaded.mapCreeps } : {}),
      ...(strippedRoomNames.length > 0 ? { strippedRoomNames } : {}),
      ...(loaded.memoryPath ? { memoryPath: loaded.memoryPath } : {}),
    };
  }
  const rawBp = rs.blueprint;
  const bp: RoomBlueprint = rs.stripStructures
    ? {
        ...rawBp,
        structures: rawBp.structures.filter((s) => KEEP_WHEN_STRIPPED.has(s.structureType)),
      }
    : rawBp;
  const rooms = rs.autoNeighbors ? generate3x3FromCenterBlueprint(bp, defaultSeed) : [bp];
  return {
    rooms,
    centerRoom: bp.roomName,
    ...(rs.stripStructures ? { strippedRoomNames: [bp.roomName] } : {}),
  };
}

export async function resolveScenarioSpec(
  raw: ScenarioSpecInput,
  opts: ResolveScenarioOptions = {},
): Promise<ScenarioSpec> {
  validateScenarioSpecInput(raw);
  const baseDir = opts.baseDir;
  const seed = raw.seed ?? 100;
  const endConditions = raw.endConditions;
  const maxTicks = raw.maxTicks ?? endConditions?.maxTicks ?? 1000;
  const offline = raw.offline ?? opts.offline ?? false;
  const unsafeOpponents = raw.unsafeOpponents ?? opts.unsafeOpponents ?? false;
  const executionMode = raw.executionMode ?? "auto";

  const rawFactions = raw.factions ?? raw.seats ?? [];
  const factions: FactionControllerSpec[] = rawFactions.map((f) => {
    const rawBot = f.bot ?? f.botPath;
    const kind = f.kind ?? (rawBot ? "cjs" : "scripted");
    const username = f.username ?? f.id;
    const next: FactionControllerSpec = {
      ...f,
      kind,
      username,
      ...(rawBot !== undefined ? { botPath: rawBot } : {}),
    };
    if (next.cpu?.limit !== undefined) next.cpuLimit = next.cpu.limit;
    if (next.cpu?.bucket !== undefined) next.cpuBucket = next.cpu.bucket;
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
          allowFileUrlForTest: opts.allowFileUrlForTest,
          onLog: opts.onLog,
        });
        next.botPath = cached.bundlePath;
        next.isOpponent = true;
        next.opponentMeta = {
          name: cached.entry.name,
          commit: cached.entry.commit,
          url: cached.entry.url,
          licence: cached.entry.licence,
          sha256: cached.sha256,
          fromCache: cached.fromCache,
        };
      } else {
        next.botPath = resolveScenarioPath(next.botPath, baseDir);
      }
    }
    const memFile = next.memoryFile ?? next.initialMemoryFile;
    if (memFile) {
      const memPath = resolveScenarioPath(memFile, baseDir);
      if (!existsSync(memPath)) {
        throw new Error(`initialMemoryFile not found for seat '${next.id}': ${memPath}`);
      }
      const parsedMem = JSON.parse(readFileSync(memPath, "utf8"));
      if (!parsedMem || typeof parsedMem !== "object" || Array.isArray(parsedMem)) {
        throw new Error(`initialMemoryFile for seat '${next.id}' must contain a JSON object: ${memPath}`);
      }
      next.initialMemoryFile = memPath;
      next.initialMemory = { ...parsedMem, ...(next.initialMemory ?? {}) };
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
    if (next.rooms && next.rooms.length > 0) {
      next.rooms = next.rooms.map((rm) => ({
        ...rm,
        ...(rm.basePath ? { basePath: resolveScenarioPath(rm.basePath, baseDir) } : {}),
        ...(rm.rampartsPath
          ? {
              rampartsPath: Array.isArray(rm.rampartsPath)
                ? rm.rampartsPath.map((rp) => resolveScenarioPath(rp, baseDir))
                : resolveScenarioPath(rm.rampartsPath, baseDir),
            }
          : {}),
        ...(rm.stock || rm.supply ? { supply: resolveStockList(rm.stock, rm.supply) } : {}),
      }));
      if (!next.roomName) next.roomName = next.rooms[0].roomName;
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
        ...(raw.saveState.ledgerPath ? { ledgerPath: resolveOutputPath(raw.saveState.ledgerPath, baseDir) } : {}),
      }
    : undefined;

  let rooms: RoomBlueprint[] = raw.rooms ? raw.rooms.slice() : [];
  let effectiveRoomName = raw.roomName ?? "";
  let mapIdLabel = raw.mapIdLabel;
  let shapeTags = raw.shapeTags ? [...raw.shapeTags] : undefined;
  let importedMapMemoryPath: string | undefined;
  let importedSelfRooms: Set<string> | undefined;
  let importedMapGameTime: number | undefined;
  let hasMapRoomSpec = false;
  let attachedImportedMemory = false;
  const importedMapCreeps: Array<{ roomName: string; ownerId: string; creep: import("../maps/baseStamp.ts").BaseStampCreepInput }> = [];
  const strippedRoomNames = new Set<string>();

  const inferredCreepRoom = (raw.creeps ?? []).find((c) => typeof c.roomName === "string" && Boolean(parseRoomName(c.roomName)))?.roomName;
  const fallbackRoomName = factions.find((f) => f.roomName)?.roomName ?? inferredCreepRoom;

  if (raw.roomSpecs && raw.roomSpecs.length > 0) {
    for (let i = 0; i < raw.roomSpecs.length; i++) {
      if (raw.roomSpecs[i].kind === "map") hasMapRoomSpec = true;
      const mat = await materializeRoomSpec(raw.roomSpecs[i], seed, {
        ...opts,
        offline,
        defaultRoomName: raw.roomName || undefined,
        fallbackRoomName,
      });
      rooms = mergeUniqueRooms(rooms, mat.rooms);
      if (i === 0 && !effectiveRoomName) effectiveRoomName = mat.centerRoom;
      if (i === 0 && !mapIdLabel && mat.mapIdLabel) mapIdLabel = mat.mapIdLabel;
      if (i === 0 && !shapeTags && mat.shapeTags) shapeTags = mat.shapeTags;
      if (!importedMapMemoryPath && mat.memoryPath) importedMapMemoryPath = mat.memoryPath;
      if (importedMapGameTime === undefined && mat.mapGameTime !== undefined) importedMapGameTime = mat.mapGameTime;
      if (mat.selfRooms) {
        if (!importedSelfRooms) importedSelfRooms = new Set<string>();
        for (const sr of mat.selfRooms) importedSelfRooms.add(sr);
      }
      if (mat.mapCreeps && mat.mapCreeps.length > 0) {
        for (const mc of mat.mapCreeps) importedMapCreeps.push(mc);
      }
      if (mat.strippedRoomNames) {
        for (const sr of mat.strippedRoomNames) strippedRoomNames.add(sr);
      }
    }
  }
  if (importedMapMemoryPath && existsSync(importedMapMemoryPath)) {
    const targetSeat = factions.find((f) => f.id === "self") ?? factions.find((f) => f.id === "blue") ?? factions[0];
    const seatRoom = targetSeat?.roomName;
    const isNonSelfRoom = Boolean(seatRoom && importedSelfRooms && importedSelfRooms.size > 0 && !importedSelfRooms.has(seatRoom));
    const isStripped = Boolean(raw.stripStructures) || Boolean(seatRoom && strippedRoomNames.has(seatRoom)) || Boolean(targetSeat?.stripStructures);
    if (targetSeat && !isNonSelfRoom && !isStripped && !targetSeat.memoryFile && !targetSeat.initialMemoryFile && !targetSeat.initialMemory) {
      const parsedMem = JSON.parse(readFileSync(importedMapMemoryPath, "utf8"));
      if (parsedMem && typeof parsedMem === "object" && !Array.isArray(parsedMem)) {
        targetSeat.initialMemory = parsedMem;
        attachedImportedMemory = true;
      }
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
        centerRoom: effectiveRoomName || factions[0]?.roomName || inferredCreepRoom,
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
        centerRoom: effectiveRoomName || factions[0]?.roomName || inferredCreepRoom,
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

  if (raw.measures && raw.measures.length > 0) {
    validateMeasureNames(raw.measures, { knownSeats: factions.map((f) => f.id) });
  }
  const resolvedRecord = raw.record ? resolveOutputPath(raw.record, baseDir) : undefined;

  const supply = resolveStockList(raw.stock, raw.supply);
  const effectiveExecutionMode =
    executionMode === "auto" && factions.some((f) => f.isOpponent) ? "vm" : executionMode;
  const effectiveGoal = raw.goal ?? (raw.attackPlan ? "defense" : "economy");

  const normalizedCreeps = (raw.creeps ?? []).map((c, i) => ({
    ...c,
    body: expandBodySpec(c.body, `creeps[${i}].body`),
  }));
  if (importedMapCreeps.length > 0 && !raw.stripStructures) {
    const explicitSeatClaimingSelfRoom =
      importedSelfRooms && importedSelfRooms.size > 0
        ? factions.find(
            (f) =>
              (f.roomName && importedSelfRooms!.has(f.roomName)) ||
              Boolean(f.rooms?.some((rm) => importedSelfRooms!.has(rm.roomName))),
          )
        : undefined;
    const selfOwnerSeat =
      explicitSeatClaimingSelfRoom ??
      factions.find((f) => f.id === "self") ??
      factions.find((f) => f.id === "blue") ??
      factions[0];
    const seatClaimsNonSelfRoom = Boolean(
      !explicitSeatClaimingSelfRoom &&
        selfOwnerSeat?.roomName &&
        importedSelfRooms &&
        importedSelfRooms.size > 0 &&
        !importedSelfRooms.has(selfOwnerSeat.roomName),
    );
    if (selfOwnerSeat && !seatClaimsNonSelfRoom && !selfOwnerSeat.stripStructures) {
      const explicitStampedRooms = new Set<string>();
      if (base && selfOwnerSeat.roomName) explicitStampedRooms.add(selfOwnerSeat.roomName);
      if (selfOwnerSeat.basePath && selfOwnerSeat.roomName) explicitStampedRooms.add(selfOwnerSeat.roomName);
      for (const rm of selfOwnerSeat.rooms ?? []) {
        if (rm.basePath || rm.stripStructures) explicitStampedRooms.add(rm.roomName);
      }
      const usedNames = new Set<string>(normalizedCreeps.map((c) => c.name));
      for (let mi = 0; mi < importedMapCreeps.length; mi++) {
        const mc = importedMapCreeps[mi];
        if (strippedRoomNames.has(mc.roomName)) continue;
        if (explicitStampedRooms.has(mc.roomName)) continue;
        if (base && !selfOwnerSeat.roomName) continue;
        const body = expandBodySpec(mc.creep.body, `mapCreeps[${mi}].body`);
        let finalName = mc.creep.name;
        let suffix = 2;
        while (usedNames.has(finalName)) {
          finalName = `${mc.creep.name}_${suffix++}`;
        }
        usedNames.add(finalName);
        normalizedCreeps.push({
          ...(mc.creep.id ? { id: mc.creep.id } : {}),
          name: finalName,
          ownerId: selfOwnerSeat.id,
          roomName: mc.roomName,
          x: mc.creep.x,
          y: mc.creep.y,
          body,
          ...(mc.creep.boosts ? { boosts: { ...mc.creep.boosts } } : {}),
          ...(mc.creep.ticksToLive !== undefined ? { ticksToLive: mc.creep.ticksToLive } : {}),
          ...(mc.creep.store ? { store: { ...mc.creep.store } } : {}),
          ...(mc.creep.memory ? { memory: JSON.parse(JSON.stringify(mc.creep.memory)) } : {}),
        });
      }
    }
  }
  const attachedAnyMemory =
    attachedImportedMemory ||
    factions.some((f) => Boolean(f.memoryFile || f.initialMemoryFile || f.initialMemory));
  const effectiveStartTick =
    raw.startTick !== undefined
      ? Math.max(1, Math.floor(raw.startTick))
      : hasMapRoomSpec && importedMapGameTime !== undefined && attachedAnyMemory
        ? importedMapGameTime
        : undefined;

  const normalizedEvents = events?.map((ev, i) =>
    ev.kind === "spawn_wave"
      ? {
          ...ev,
          creeps: ev.creeps.map((wc, j) => ({
            ...wc,
            body: expandBodySpec(wc.body, `events[${i}].creeps[${j}].body`),
          })),
        }
      : ev,
  );
  const normalizedReinforcements = reinforcements?.map((r, i) => ({
    ...r,
    creeps: r.creeps.map((wc, j) => ({
      ...wc,
      body: expandBodySpec(wc.body, `reinforcements[${i}].creeps[${j}].body`),
    })),
    ...(r.secondaryCreeps
      ? {
          secondaryCreeps: r.secondaryCreeps.map((wc, j) => ({
            ...wc,
            body: expandBodySpec(wc.body, `reinforcements[${i}].secondaryCreeps[${j}].body`),
          })),
        }
      : {}),
  }));

  const { base: _dropBase, mapId: _dropMapId, seats: _dropSeats, ...rawRest } = raw;
  const { seats: _dropSeatsAll, ...rawNoSeats } = raw;
  return {
    ...(materializedFromBaseOrPool ? rawRest : rawNoSeats),
    schemaVersion: 1,
    name: raw.name,
    suite: raw.suite ?? (raw.attackPlan ? "siege" : "custom"),
    variantLabel: raw.variantLabel ?? raw.name,
    subtitle: raw.subtitle ?? "",
    roomName: effectiveRoomName,
    seed,
    maxTicks,
    ...(effectiveStartTick !== undefined ? { startTick: effectiveStartTick } : {}),
    goal: effectiveGoal,
    executionMode: effectiveExecutionMode,
    engineMode: raw.engineMode ?? "fast",
    cpuMode: raw.cpuMode ?? "model",
    rooms,
    factions,
    ...(raw.seats ? { seats: factions } : {}),
    creeps: normalizedCreeps,
    ...(!materializedFromBaseOrPool && base ? { base } : {}),
    ...(ramparts ? { ramparts } : {}),
    ...(mapPoolPath ? { mapPoolPath } : {}),
    ...(terrainDir ? { terrainDir } : {}),
    ...(fromState ? { fromState } : {}),
    ...(saveState ? { saveState } : {}),
    ...(resolvedRecord ? { record: resolvedRecord } : {}),
    ...(raw.recordFrom !== undefined ? { recordFrom: raw.recordFrom } : {}),
    ...(raw.recordTo !== undefined ? { recordTo: raw.recordTo } : {}),
    ...(raw.recordEvery !== undefined ? { recordEvery: raw.recordEvery } : {}),
    ...(raw.recordRooms ? { recordRooms: raw.recordRooms.slice() } : {}),
    ...(raw.warmupTicks !== undefined ? { warmupTicks: raw.warmupTicks } : {}),
    ...(raw.sample ? { sample: JSON.parse(JSON.stringify(raw.sample)) } : {}),
    ...(supply ? { supply } : {}),
    ...(normalizedEvents ? { events: normalizedEvents } : {}),
    ...(normalizedReinforcements ? { reinforcements: normalizedReinforcements } : {}),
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
