// sim/maps/baseStamp.ts — Base stamp and rampart overlay loader/validator (Sections 2.1, 2.2, 10).

import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import { getStructureMaxHits, getStructureStoreCapacity, isIndestructibleStructure } from "../engine/worldState.ts";
import type {
  BlueprintConstructionSite,
  BlueprintFlag,
  BlueprintResource,
  BlueprintRuin,
  BlueprintStructure,
  BlueprintTombstone,
  RoomBlueprint,
} from "./mapGenerator.ts";
import { decodeTerrain } from "./mapGenerator.ts";
import type { LoadedMapPool } from "./pool.ts";
import { resolveMapFromPool } from "./pool.ts";
import { expandBodySpec, type BodySpec } from "../scenarios/bodySpec.ts";

export interface BaseStampStructureInput {
  id?: string;
  type: string;
  x: number;
  y: number;
  hits?: number;
  store?: Record<string, number>;
  level?: number;
  isPublic?: boolean;
  name?: string;
  safeModeAvailable?: number;
}

export interface BaseStampCreepInput {
  id?: string;
  name: string;
  x: number;
  y: number;
  body: BodySpec;
  ticksToLive?: number;
  store?: Record<string, number>;
  boosts?: Record<string, string>;
  memory?: Record<string, any>;
}

export interface BaseStampFile {
  room: string;
  rcl: number;
  structures: BaseStampStructureInput[];
  creeps?: BaseStampCreepInput[];
  constructionSites?: BlueprintConstructionSite[];
  resources?: BlueprintResource[];
  tombstones?: BlueprintTombstone[];
  ruins?: BlueprintRuin[];
  flags?: BlueprintFlag[];
  memory?: Record<string, any>;
  segments?: Record<string | number, string>;
  controllerProgress?: number;
  safeModes?: number;
  meta?: Record<string, any>;
}

export interface RampartOverlayStructureInput {
  id?: string;
  type: "rampart" | "constructedWall";
  x: number;
  y: number;
  hits?: number;
  isPublic?: boolean;
}

export interface RampartOverlayFile {
  room: string;
  rcl?: number;
  name: string;
  structures: RampartOverlayStructureInput[];
  meta?: Record<string, any>;
}

export interface SkippedStampStructure {
  type: string;
  x: number;
  y: number;
  reason: "wall" | "controller_tile" | "source_tile" | "no_mineral" | "out_of_bounds";
}

export interface AppliedBaseResult {
  mapId: string;
  centerRoom: string;
  rcl: number;
  rooms: RoomBlueprint[];
  creeps?: BaseStampCreepInput[];
  memory?: Record<string, any>;
  segments?: Record<string | number, string>;
  safeModes?: number;
  appliedOverlayNames: string[];
  counts: Record<string, number>;
  skippedStructures: SkippedStampStructure[];
  skippedCount: number;
  skippedByType: Record<string, number>;
}

function parseNonNegInt(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
    return Math.floor(val);
  }
  return undefined;
}

function validateCoord(x: unknown, y: unknown, label: string): void {
  if (!Number.isInteger(x) || !Number.isInteger(y) || (x as number) < 1 || (x as number) > 48 || (y as number) > 48 || (y as number) < 1) {
    throw new Error(`${label}: invalid coordinate (${String(x)}, ${String(y)}); expected integers in 1..48`);
  }
}

export function parseBaseStamp(raw: any, sourceLabel = "base"): BaseStampFile {
  if (!raw || typeof raw !== "object") {
    throw new Error(`${sourceLabel}: expected JSON object`);
  }
  if (typeof raw.room !== "string" || !raw.room.trim()) {
    throw new Error(`${sourceLabel}: missing valid 'room' map id`);
  }
  if (!Number.isInteger(raw.rcl) || raw.rcl < 1 || raw.rcl > 8) {
    throw new Error(`${sourceLabel}: invalid 'rcl' (${String(raw.rcl)}); expected integer 1..8`);
  }
  if (!Array.isArray(raw.structures)) {
    throw new Error(`${sourceLabel}: missing 'structures' array`);
  }
  const structures: BaseStampStructureInput[] = raw.structures.map((s: any, idx: number) => {
    if (!s || typeof s.type !== "string" || !s.type) {
      throw new Error(`${sourceLabel}: structure[${idx}] missing valid 'type'`);
    }
    validateCoord(s.x, s.y, `${sourceLabel}.structures[${idx}] (${s.type})`);
    const safeModeAvailable =
      s.type === "controller"
        ? (parseNonNegInt(s.safeModeAvailable) ?? parseNonNegInt(s.safeModes))
        : undefined;
    return {
      ...(typeof s.id === "string" && s.id.trim() ? { id: s.id.trim() } : {}),
      type: s.type,
      x: s.x,
      y: s.y,
      hits: typeof s.hits === "number" ? s.hits : undefined,
      store: s.store && typeof s.store === "object" ? { ...s.store } : undefined,
      ...(typeof s.level === "number" && Number.isInteger(s.level) ? { level: s.level } : {}),
      isPublic: typeof s.isPublic === "boolean" ? s.isPublic : undefined,
      name: typeof s.name === "string" ? s.name : undefined,
      ...(safeModeAvailable !== undefined ? { safeModeAvailable } : {}),
    };
  });
  let creeps: BaseStampCreepInput[] | undefined;
  if (raw.creeps !== undefined) {
    if (!Array.isArray(raw.creeps)) {
      throw new Error(`${sourceLabel}: 'creeps' must be an array`);
    }
    creeps = raw.creeps.map((c: any, idx: number) => {
      if (!c || typeof c.name !== "string" || !c.name.trim()) {
        throw new Error(`${sourceLabel}: creeps[${idx}] missing valid 'name'`);
      }
      if (!Number.isInteger(c.x) || !Number.isInteger(c.y) || c.x < 0 || c.x > 49 || c.y < 0 || c.y > 49) {
        throw new Error(`${sourceLabel}: creeps[${idx}] (${c.name}) invalid coordinate (${String(c.x)}, ${String(c.y)}); expected integers in 0..49`);
      }
      const body = expandBodySpec(c.body, `${sourceLabel}.creeps[${idx}].body`);
      const ttl =
        c.ticksToLive !== undefined && Number.isFinite(c.ticksToLive) && c.ticksToLive >= 1
          ? Math.floor(c.ticksToLive)
          : undefined;
      return {
        ...(typeof c.id === "string" && c.id.trim() ? { id: c.id.trim() } : {}),
        name: c.name,
        x: c.x,
        y: c.y,
        body,
        ...(ttl !== undefined ? { ticksToLive: ttl } : {}),
        ...(c.store && typeof c.store === "object" ? { store: { ...c.store } } : {}),
        ...(c.boosts && typeof c.boosts === "object" ? { boosts: { ...c.boosts } } : {}),
        ...(c.memory && typeof c.memory === "object" && !Array.isArray(c.memory) ? { memory: JSON.parse(JSON.stringify(c.memory)) } : {}),
      };
    });
  }
  const ctrlRaw = raw.structures.find((s: any) => s && s.type === "controller");
  const safeModes =
    parseNonNegInt(raw.safeModes) ??
    parseNonNegInt(raw.safeModeAvailable) ??
    parseNonNegInt(ctrlRaw?.safeModeAvailable) ??
    parseNonNegInt(ctrlRaw?.safeModes) ??
    parseNonNegInt(raw.meta?.safeModes) ??
    parseNonNegInt(raw.meta?.safeModeAvailable);
  return {
    room: raw.room,
    rcl: raw.rcl,
    structures,
    ...(creeps ? { creeps } : {}),
    ...(Array.isArray(raw.constructionSites) ? { constructionSites: raw.constructionSites.map((x: any) => ({ ...x })) } : {}),
    ...(Array.isArray(raw.resources) ? { resources: raw.resources.map((x: any) => ({ ...x })) } : {}),
    ...(Array.isArray(raw.tombstones) ? { tombstones: raw.tombstones.map((x: any) => ({ ...x, store: { ...(x.store ?? {}) } })) } : {}),
    ...(Array.isArray(raw.ruins) ? { ruins: raw.ruins.map((x: any) => ({ ...x, store: { ...(x.store ?? {}) } })) } : {}),
    ...(Array.isArray(raw.flags) ? { flags: raw.flags.map((x: any) => ({ ...x })) } : {}),
    memory: raw.memory && typeof raw.memory === "object" ? raw.memory : undefined,
    segments: raw.segments && typeof raw.segments === "object" ? raw.segments : undefined,
    controllerProgress: typeof raw.controllerProgress === "number" ? raw.controllerProgress : undefined,
    ...(safeModes !== undefined ? { safeModes } : {}),
    meta: raw.meta && typeof raw.meta === "object" ? raw.meta : undefined,
  };
}

export function loadBaseStamp(filePath: string): BaseStampFile {
  const abs = resolve(filePath);
  if (!existsSync(abs)) {
    throw new Error(`Base stamp file not found: ${abs}`);
  }
  const raw = JSON.parse(readFileSync(abs, "utf8"));
  return parseBaseStamp(raw, abs);
}

export function parseRampartOverlay(raw: any, sourceLabel = "overlay"): RampartOverlayFile {
  if (!raw || typeof raw !== "object") {
    throw new Error(`${sourceLabel}: expected JSON object`);
  }
  if (typeof raw.room !== "string" || !raw.room.trim()) {
    throw new Error(`${sourceLabel}: missing valid 'room' map id`);
  }
  if (typeof raw.name !== "string" || !raw.name.trim()) {
    throw new Error(`${sourceLabel}: missing valid 'name'`);
  }
  if (!Array.isArray(raw.structures)) {
    throw new Error(`${sourceLabel}: missing 'structures' array`);
  }
  const structures: RampartOverlayStructureInput[] = raw.structures.map((s: any, idx: number) => {
    if (!s || (s.type !== "rampart" && s.type !== "constructedWall")) {
      throw new Error(`${sourceLabel}: structure[${idx}] has invalid overlay type '${String(s?.type)}' (expected 'rampart' or 'constructedWall')`);
    }
    validateCoord(s.x, s.y, `${sourceLabel}.structures[${idx}] (${s.type})`);
    return {
      ...(typeof s.id === "string" && s.id.trim() ? { id: s.id.trim() } : {}),
      type: s.type,
      x: s.x,
      y: s.y,
      hits: typeof s.hits === "number" ? s.hits : undefined,
      isPublic: typeof s.isPublic === "boolean" ? s.isPublic : undefined,
    };
  });
  return {
    room: raw.room,
    rcl: typeof raw.rcl === "number" ? raw.rcl : undefined,
    name: raw.name,
    structures,
    meta: raw.meta && typeof raw.meta === "object" ? raw.meta : undefined,
  };
}

export function loadRampartOverlay(filePath: string): RampartOverlayFile {
  const abs = resolve(filePath);
  if (!existsSync(abs)) {
    throw new Error(`Rampart overlay file not found: ${abs}`);
  }
  const raw = JSON.parse(readFileSync(abs, "utf8"));
  return parseRampartOverlay(raw, abs);
}

export function applyBaseStampAndOverlays(
  pool: LoadedMapPool | null,
  base: BaseStampFile,
  ownerId: string,
  overlays: RampartOverlayFile[] = [],
  opts?: { skipBaseWallsAndRamparts?: boolean; skipWallTiles?: boolean; centerRoom?: string; existingBlueprint?: RoomBlueprint },
): AppliedBaseResult {
  const metaSources = Array.isArray(base.meta?.sources)
    ? base.meta!.sources.filter((p: any) => p && Number.isInteger(p.x) && Number.isInteger(p.y)).map((p: any) => ({ x: p.x, y: p.y }))
    : undefined;
  const metaCtrl =
    base.meta?.controller && Number.isInteger(base.meta.controller.x) && Number.isInteger(base.meta.controller.y)
      ? { x: base.meta.controller.x, y: base.meta.controller.y }
      : undefined;

  let resolvedCenterRoom: string;
  let resolvedRooms: RoomBlueprint[];
  if (opts?.existingBlueprint) {
    resolvedCenterRoom = opts.existingBlueprint.roomName;
    resolvedRooms = [opts.existingBlueprint];
  } else {
    if (!pool) {
      throw new Error(`Base stamp '${base.room}': map pool is required when no existing room blueprint is provided`);
    }
    // Resolve map from pool (throws clearly if unknown)
    const resolved = resolveMapFromPool(pool, base.room, {
      centerRoom: opts?.centerRoom,
      sources: metaSources,
      controller: metaCtrl,
    });
    resolvedCenterRoom = resolved.centerRoom;
    resolvedRooms = resolved.rooms;
  }
  const centerBp = {
    ...resolvedRooms[0],
    sources: resolvedRooms[0].sources.map((s) => ({ ...s })),
    minerals: resolvedRooms[0].minerals.map((m) => ({ ...m })),
    structures: resolvedRooms[0].structures.map((s) => ({ ...s })),
  };
  if (Array.isArray(base.meta?.sources)) {
    for (const ms of base.meta!.sources) {
      if (!ms || typeof ms.id !== "string" || !ms.id.trim()) continue;
      const match = centerBp.sources.find((s) => s.x === ms.x && s.y === ms.y);
      if (match && !match.id) match.id = ms.id.trim();
    }
  }
  if (Array.isArray(base.meta?.minerals)) {
    for (const mm of base.meta!.minerals) {
      if (!mm || typeof mm.id !== "string" || !mm.id.trim()) continue;
      const match = centerBp.minerals.find((m) => m.x === mm.x && m.y === mm.y);
      if (match && !match.id) match.id = mm.id.trim();
    }
  }
  const terrain = decodeTerrain(centerBp.terrainEncoded);

  const counts: Record<string, number> = {};
  const skipWalls = opts?.skipBaseWallsAndRamparts ?? overlays.length > 0;
  const skipWallTiles = Boolean(opts?.skipWallTiles);
  const placed: BlueprintStructure[] = [];
  const skippedStructures: SkippedStampStructure[] = [];
  const rawSkippedByType: Record<string, number> = {};
  const recordSkip = (type: string, x: number, y: number, reason: SkippedStampStructure["reason"]) => {
    skippedStructures.push({ type, x, y, reason });
    rawSkippedByType[type] = (rawSkippedByType[type] ?? 0) + 1;
  };
  const existingSourceKeys = new Set(centerBp.sources.map((s) => `${s.x},${s.y}`));
  const existingMineralKeys = new Set(centerBp.minerals.map((m) => `${m.x},${m.y}`));

  const baseCtrlStruct = base.structures.find((s) => s.type === "controller");
  // Preserve or create controller at RCL = base.rcl owned by ownerId
  let ctrlStruct = centerBp.structures.find((s) => s.structureType === "controller");
  if (!ctrlStruct && metaCtrl) {
    ctrlStruct = {
      ...(baseCtrlStruct?.id ? { id: baseCtrlStruct.id } : {}),
      structureType: "controller",
      x: metaCtrl.x,
      y: metaCtrl.y,
      ownerId,
      level: base.rcl,
      ...(base.safeModes !== undefined ? { safeModeAvailable: base.safeModes } : {}),
    };
    centerBp.structures.push(ctrlStruct);
  } else if (ctrlStruct) {
    if (baseCtrlStruct?.id && !ctrlStruct.id) ctrlStruct.id = baseCtrlStruct.id;
    ctrlStruct.ownerId = ownerId;
    ctrlStruct.level = base.rcl;
    if (base.safeModes !== undefined) ctrlStruct.safeModeAvailable = base.safeModes;
  }
  const baseCtrlPos = ctrlStruct ? { x: ctrlStruct.x, y: ctrlStruct.y } : undefined;
  const ctrlKey = baseCtrlPos ? `${baseCtrlPos.x},${baseCtrlPos.y}` : undefined;
  if (ctrlStruct) placed.push(ctrlStruct);

  let spawnCounter = 1;
  for (let i = 0; i < base.structures.length; i++) {
    const s = base.structures[i];
    if (s.type === "controller") {
      if (!baseCtrlPos) {
        placed.push({
          ...(s.id ? { id: s.id } : {}),
          structureType: "controller",
          x: s.x,
          y: s.y,
          ownerId,
          level: base.rcl,
          ...(base.safeModes !== undefined ? { safeModeAvailable: base.safeModes } : {}),
        });
      }
      continue;
    }
    if (skipWalls && (s.type === "rampart" || s.type === "constructedWall")) continue;
    if (!(s.type in C.CONTROLLER_STRUCTURES) && !C.CONSTRUCTION_COST[s.type]) {
      throw new Error(`Base stamp '${base.room}': unknown structure type '${s.type}'`);
    }
    const posKey = `${s.x},${s.y}`;
    if (skipWallTiles) {
      if (s.x < 1 || s.x > 48 || s.y < 1 || s.y > 48) {
        recordSkip(s.type, s.x, s.y, "out_of_bounds");
        continue;
      }
      const tile = terrain[s.y * 50 + s.x];
      if ((tile & 1) !== 0 && s.type !== "road" && s.type !== "extractor") {
        recordSkip(s.type, s.x, s.y, "wall");
        continue;
      }
      if (s.type === "extractor" && !existingMineralKeys.has(posKey)) {
        recordSkip(s.type, s.x, s.y, "no_mineral");
        continue;
      }
      if (s.type !== "road" && s.type !== "rampart") {
        if (ctrlKey === posKey) {
          recordSkip(s.type, s.x, s.y, "controller_tile");
          continue;
        }
        if (existingSourceKeys.has(posKey)) {
          recordSkip(s.type, s.x, s.y, "source_tile");
          continue;
        }
      }
    } else {
      const tile = terrain[s.y * 50 + s.x];
      if ((tile & 1) !== 0 && s.type !== "road" && s.type !== "extractor") {
        throw new Error(`Base stamp '${base.room}': ${s.type} at (${s.x}, ${s.y}) lands on a natural wall tile`);
      }
    }
    counts[s.type] = (counts[s.type] ?? 0) + 1;
    const limit = C.CONTROLLER_STRUCTURES[s.type]?.[base.rcl];
    if (limit !== undefined && counts[s.type] > limit) {
      throw new Error(
        `Base stamp '${base.room}': structure '${s.type}' count ${counts[s.type]} exceeds CONTROLLER_STRUCTURES[${s.type}][${base.rcl}] = ${limit}`,
      );
    }
    const indestr = isIndestructibleStructure({ structureType: s.type });
    const hitsMax = indestr ? 0 : getStructureMaxHits(s.type, base.rcl);
    const hits = indestr ? 0 : (s.hits !== undefined ? s.hits : hitsMax);
    const storeCap = getStructureStoreCapacity(s.type, base.rcl);
    let defaultStore: Record<string, number> | undefined;
    if (s.store) {
      defaultStore = { ...s.store };
    } else if (s.type === "spawn") {
      defaultStore = { energy: C.SPAWN_ENERGY_CAPACITY };
    } else if (s.type === "extension") {
      defaultStore = { energy: C.EXTENSION_ENERGY_CAPACITY[base.rcl] ?? 50 };
    } else if (s.type === "tower") {
      defaultStore = { energy: C.TOWER_CAPACITY };
    } else if (storeCap > 0) {
      defaultStore = { energy: 0 };
    }
    placed.push({
      ...(s.id ? { id: s.id } : {}),
      structureType: s.type,
      x: s.x,
      y: s.y,
      ownerId: s.type === "road" || s.type === "container" || s.type === "constructedWall" ? undefined : ownerId,
      hits,
      hitsMax: indestr ? 0 : Math.max(hitsMax, hits),
      store: defaultStore,
      ...(s.level !== undefined ? { level: s.level } : {}),
      isPublic: s.isPublic,
      name: s.type === "spawn" ? (s.name ?? `Spawn${spawnCounter++}`) : s.name,
    });
  }

  const appliedOverlayNames: string[] = [];
  for (const overlay of overlays) {
    if (overlay.room !== base.room) {
      throw new Error(`Overlay '${overlay.name}' targets room '${overlay.room}', expected '${base.room}'`);
    }
    const maxWallHits = getStructureMaxHits("constructedWall", base.rcl);
    const maxRampHits = getStructureMaxHits("rampart", base.rcl);
    for (let i = 0; i < overlay.structures.length; i++) {
      const s = overlay.structures[i];
      const posKey = `${s.x},${s.y}`;
      const tile = terrain[s.y * 50 + s.x];
      if ((tile & 1) !== 0) {
        if (skipWallTiles) {
          recordSkip(s.type, s.x, s.y, "wall");
          continue;
        }
        throw new Error(`Overlay '${overlay.name}' (${overlay.room}): ${s.type} at (${s.x}, ${s.y}) lands on a natural wall tile`);
      }
      if (skipWallTiles && s.type === "constructedWall") {
        if (ctrlKey === posKey) {
          recordSkip(s.type, s.x, s.y, "controller_tile");
          continue;
        }
        if (existingSourceKeys.has(posKey)) {
          recordSkip(s.type, s.x, s.y, "source_tile");
          continue;
        }
      }
      counts[s.type] = (counts[s.type] ?? 0) + 1;
      const limit = C.CONTROLLER_STRUCTURES[s.type]?.[base.rcl];
      if (limit !== undefined && counts[s.type] > limit) {
        throw new Error(
          `Overlay '${overlay.name}' (${overlay.room}): structure '${s.type}' count ${counts[s.type]} exceeds limit ${limit} at RCL ${base.rcl}`,
        );
      }
      const hitsMax = s.type === "rampart" ? maxRampHits : maxWallHits;
      const hits = s.hits !== undefined ? s.hits : hitsMax;
      if (hits > hitsMax) {
        throw new Error(`Overlay '${overlay.name}' (${overlay.room}): ${s.type} at (${s.x}, ${s.y}) hits ${hits} exceeds max ${hitsMax} for RCL ${base.rcl}`);
      }
      placed.push({
        ...(s.id ? { id: s.id } : {}),
        structureType: s.type,
        x: s.x,
        y: s.y,
        ownerId: s.type === "rampart" ? ownerId : undefined,
        hits,
        hitsMax,
        isPublic: s.type === "rampart" ? Boolean(s.isPublic) : undefined,
      });
    }
    appliedOverlayNames.push(overlay.name);
  }

  const isNotWallTile = (item: { x: number; y: number }): boolean =>
    item.x >= 0 && item.x <= 49 && item.y >= 0 && item.y <= 49 && (terrain[item.y * 50 + item.x] & 1) === 0;

  centerBp.structures = placed;
  if (base.constructionSites?.length) {
    const sites = skipWallTiles ? base.constructionSites.filter(isNotWallTile) : base.constructionSites;
    centerBp.constructionSites = sites.map((cs) => ({
      ...cs,
      ownerId: cs.ownerId ?? ownerId,
    }));
  }
  if (base.resources?.length) {
    const resList = skipWallTiles ? base.resources.filter(isNotWallTile) : base.resources;
    centerBp.resources = resList.map((r) => ({ ...r }));
  }
  if (base.tombstones?.length) {
    const tombs = skipWallTiles ? base.tombstones.filter(isNotWallTile) : base.tombstones;
    centerBp.tombstones = tombs.map((t) => ({ ...t, store: { ...t.store } }));
  }
  if (base.ruins?.length) {
    const ruins = skipWallTiles ? base.ruins.filter(isNotWallTile) : base.ruins;
    centerBp.ruins = ruins.map((ru) => ({ ...ru, store: { ...ru.store } }));
  }
  if (base.flags?.length) {
    centerBp.flags = base.flags.map((fl) => ({
      ...fl,
      ownerId: fl.ownerId ?? ownerId,
    }));
  }
  const skippedByType: Record<string, number> = {};
  for (const k of Object.keys(rawSkippedByType).sort()) skippedByType[k] = rawSkippedByType[k];
  return {
    mapId: base.room,
    centerRoom: resolvedCenterRoom,
    rcl: base.rcl,
    rooms: [centerBp, ...resolvedRooms.slice(1)],
    ...(base.creeps ? { creeps: base.creeps } : {}),
    memory: base.memory,
    segments: base.segments,
    ...(base.safeModes !== undefined ? { safeModes: base.safeModes } : {}),
    appliedOverlayNames,
    counts,
    skippedStructures,
    skippedCount: skippedStructures.length,
    skippedByType,
  };
}
