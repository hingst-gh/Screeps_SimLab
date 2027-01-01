// sim/maps/pool.ts — Map pool manifest, SHA-256 holdout assignment, and Section 10 terrain loader.

import { readFileSync, existsSync, readdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { createHash } from "node:crypto";
import {
  generate3x3FromCenterBlueprint,
  generateShapedRoom,
  ROOM_SHAPE_TAGS,
  type RoomBlueprint,
  type RoomShapeTag,
} from "./mapGenerator.ts";
import { classifyRoomType, parseRoomName } from "../engine/coords.ts";
import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";

export const DEFAULT_MAP_POOL_PATH = resolve("sim/maps/pool.json");
export const DEFAULT_CENTER_ROOM = "W2N2";

export interface MapPoolEntry {
  id: string;
  source: "generated" | "terrain-file";
  seed?: number;
  centerRoom: string;
  tags: RoomShapeTag[];
  holdout: boolean;
  terrainFile?: string;
}

export interface LoadedMapPool {
  entries: MapPoolEntry[];
  byId: Map<string, MapPoolEntry>;
}

export interface TerrainFileData {
  room: string;
  terrain: string;
  tags?: RoomShapeTag[];
}

export function inferTerrainShapeTags(terrainEncoded: string): RoomShapeTag[] {
  const tags: RoomShapeTag[] = [];
  const isWall = (x: number, y: number): boolean => {
    const code = terrainEncoded.charCodeAt(y * 50 + x) - 48;
    return (code & 1) !== 0;
  };
  let exits = 0;
  for (let k = 1; k <= 48; k++) {
    if (!isWall(k, 0)) { exits++; break; }
  }
  for (let k = 1; k <= 48; k++) {
    if (!isWall(k, 49)) { exits++; break; }
  }
  for (let k = 1; k <= 48; k++) {
    if (!isWall(0, k)) { exits++; break; }
  }
  for (let k = 1; k <= 48; k++) {
    if (!isWall(49, k)) { exits++; break; }
  }
  if (exits === 1) tags.push("one_exit");
  else if (exits === 2) tags.push("two_exits");
  else if (exits === 3) tags.push("three_exits");
  else if (exits === 4) tags.push("four_exits");

  let wallCount = 0;
  let walkableCount = 0;
  let swampCount = 0;
  let chokeCount = 0;
  for (let y = 1; y <= 48; y++) {
    for (let x = 1; x <= 48; x++) {
      const code = terrainEncoded.charCodeAt(y * 50 + x) - 48;
      if ((code & 1) !== 0) {
        wallCount++;
      } else {
        walkableCount++;
        if ((code & 2) !== 0) swampCount++;
        let adjWalls = 0;
        if (isWall(x - 1, y)) adjWalls++;
        if (isWall(x + 1, y)) adjWalls++;
        if (isWall(x, y - 1)) adjWalls++;
        if (isWall(x, y + 1)) adjWalls++;
        if (adjWalls >= 2) chokeCount++;
      }
    }
  }
  if (swampCount / Math.max(1, walkableCount) >= 0.28) {
    tags.push("heavy_swamp");
  }
  const wallRatio = wallCount / 2304;
  const chokeFrac = chokeCount / Math.max(1, walkableCount);
  if (wallRatio >= 0.45) {
    tags.push("little_building_room");
  } else if (wallRatio >= 0.25 || chokeFrac >= 0.35) {
    tags.push("narrow_corridors");
  } else {
    tags.push("open_ground");
  }
  return Array.from(new Set(tags));
}

export interface LoadedTerrainMap {
  id: string;
  centerRoom: string;
  centerBlueprint: RoomBlueprint;
  rooms: RoomBlueprint[];
}

export function isHoldoutId(id: string): boolean {
  const hex = createHash("sha256").update(id).digest("hex");
  return (parseInt(hex.slice(0, 8), 16) % 4) === 0;
}

export function validateShapeTags(tags: unknown, mapId: string): RoomShapeTag[] {
  if (!Array.isArray(tags) || tags.length === 0) {
    throw new Error(`Map '${mapId}' must declare at least one shape tag`);
  }
  const allowed = new Set<string>(ROOM_SHAPE_TAGS);
  const out: RoomShapeTag[] = [];
  for (const tag of tags) {
    if (typeof tag !== "string" || !allowed.has(tag)) {
      throw new Error(`Map '${mapId}' has unknown shape tag '${String(tag)}'`);
    }
    out.push(tag as RoomShapeTag);
  }
  return out;
}

export function loadTerrainFile(
  terrainPath: string,
  opts?: {
    centerRoom?: string;
    fallbackRoom?: string;
    seed?: number;
    sources?: Array<{ x: number; y: number }>;
    controller?: { x: number; y: number };
  },
): LoadedTerrainMap {
  const abs = resolve(terrainPath);
  if (!existsSync(abs)) {
    throw new Error(`Terrain file not found: ${abs}`);
  }
  const raw = JSON.parse(readFileSync(abs, "utf8")) as TerrainFileData;
  if (!raw || typeof raw.room !== "string" || !raw.room.trim()) {
    throw new Error(`Terrain file '${abs}' is missing valid 'room' id`);
  }
  if (typeof raw.terrain !== "string" || raw.terrain.length !== 2500 || !/^[0-3]{2500}$/.test(raw.terrain)) {
    throw new Error(`Terrain file '${abs}' must contain a 2,500-character terrain string of digits 0-3`);
  }
  const centerRoom =
    opts?.centerRoom ??
    (parseRoomName(raw.room) ? raw.room : opts?.fallbackRoom ?? DEFAULT_CENTER_ROOM);
  const sources = (opts?.sources ?? []).map((p) => ({
    x: p.x,
    y: p.y,
    energyCapacity: C.SOURCE_ENERGY_CAPACITY,
  }));
  const structures = opts?.controller
    ? [{ structureType: "controller", x: opts.controller.x, y: opts.controller.y, level: 0 }]
    : [];
  const centerBlueprint: RoomBlueprint = {
    roomName: centerRoom,
    roomType: classifyRoomType(centerRoom),
    terrainEncoded: raw.terrain,
    sources,
    minerals: [],
    structures,
  };
  const seed = opts?.seed ?? (parseInt(createHash("sha256").update(raw.room).digest("hex").slice(0, 8), 16) >>> 0);
  const rooms = generate3x3FromCenterBlueprint(centerBlueprint, seed);
  return { id: raw.room, centerRoom, centerBlueprint, rooms };
}

export function loadMapPool(
  manifestPath: string = DEFAULT_MAP_POOL_PATH,
  terrainDir?: string,
): LoadedMapPool {
  const entries: MapPoolEntry[] = [];
  const byId = new Map<string, MapPoolEntry>();

  if (manifestPath && existsSync(resolve(manifestPath))) {
    const raw = JSON.parse(readFileSync(resolve(manifestPath), "utf8"));
    const list: any[] = Array.isArray(raw) ? raw : raw?.maps ?? [];
    for (const item of list) {
      if (!item || typeof item.id !== "string" || !item.id.trim()) {
        throw new Error(`Map pool entry missing valid 'id' in ${manifestPath}`);
      }
      if (byId.has(item.id)) {
        throw new Error(`Duplicate map pool id '${item.id}' in ${manifestPath}`);
      }
      const tags = validateShapeTags(item.tags, item.id);
      const entry: MapPoolEntry = {
        id: item.id,
        source: item.source === "terrain-file" ? "terrain-file" : "generated",
        seed: typeof item.seed === "number" ? item.seed : undefined,
        centerRoom: typeof item.centerRoom === "string" ? item.centerRoom : DEFAULT_CENTER_ROOM,
        tags,
        holdout: isHoldoutId(item.id),
        terrainFile: typeof item.terrainFile === "string" ? resolve(item.terrainFile) : undefined,
      };
      entries.push(entry);
      byId.set(entry.id, entry);
    }
  }

  if (terrainDir) {
    const absDir = resolve(terrainDir);
    if (!existsSync(absDir)) {
      throw new Error(`Terrain directory not found: ${absDir}`);
    }
    const files = readdirSync(absDir).filter((f) => f.endsWith("-terrain.json")).sort();
    for (const file of files) {
      const full = join(absDir, file);
      const raw = JSON.parse(readFileSync(full, "utf8")) as TerrainFileData;
      if (!raw || typeof raw.room !== "string" || !raw.room.trim()) continue;
      const tags =
        Array.isArray(raw.tags) && raw.tags.length > 0
          ? validateShapeTags(raw.tags, raw.room)
          : inferTerrainShapeTags(raw.terrain);
      const entry: MapPoolEntry = {
        id: raw.room,
        source: "terrain-file",
        centerRoom: DEFAULT_CENTER_ROOM,
        tags,
        holdout: isHoldoutId(raw.room),
        terrainFile: full,
      };
      if (byId.has(entry.id)) {
        const idx = entries.findIndex((e) => e.id === entry.id);
        if (idx >= 0) entries[idx] = entry;
      } else {
        entries.push(entry);
      }
      byId.set(entry.id, entry);
    }
  }

  return { entries, byId };
}

export function resolveMapFromPool(
  pool: LoadedMapPool,
  mapId: string,
  opts?: { centerRoom?: string; sources?: Array<{ x: number; y: number }>; controller?: { x: number; y: number } },
): { entry: MapPoolEntry; centerRoom: string; rooms: RoomBlueprint[] } {
  const entry = pool.byId.get(mapId);
  if (!entry) {
    throw new Error(`Unknown map id '${mapId}' (not registered in map pool)`);
  }
  const centerRoom = opts?.centerRoom ?? entry.centerRoom;
  if (entry.source === "terrain-file") {
    if (!entry.terrainFile) {
      throw new Error(`Map '${mapId}' is source=terrain-file but has no terrainFile path`);
    }
    const loaded = loadTerrainFile(entry.terrainFile, {
      centerRoom,
      seed: entry.seed,
      sources: opts?.sources,
      controller: opts?.controller,
    });
    return { entry, centerRoom: loaded.centerRoom, rooms: loaded.rooms };
  }
  const seed = entry.seed ?? 1;
  const centerBp = generateShapedRoom(centerRoom, seed, entry.tags);
  if (opts?.sources && opts.sources.length > 0) {
    centerBp.sources = opts.sources.map((p) => ({ x: p.x, y: p.y, energyCapacity: C.SOURCE_ENERGY_CAPACITY }));
  }
  if (opts?.controller) {
    centerBp.structures = [
      ...centerBp.structures.filter((s) => s.structureType !== "controller"),
      { structureType: "controller", x: opts.controller.x, y: opts.controller.y, level: 0 },
    ];
  }
  const rooms = generate3x3FromCenterBlueprint(centerBp, seed);
  return { entry, centerRoom, rooms };
}
