// sim/maps/mapImporter.ts — Imports an N×N neutral map section from Screeps HTTP API
// with permanent terrain caching, dated object caching, rate limiting, resume, offline support,
// neutral sector coordinate shifting, and partial map loading with closed omitted edges.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { classifyRoomType, formatRoomName, parseRoomName } from "../engine/coords.ts";
import { closeEdgesToMissingNeighbors, type BlueprintStructure, type RoomBlueprint } from "./mapGenerator.ts";
import type { BaseStampFile, BaseStampStructureInput, RampartOverlayFile, RampartOverlayStructureInput } from "./baseStamp.ts";
import { assertIgnoredCachePath, decodeScreepsMemoryPayload, extractBaseStampCreeps, normalizeStore, STORE_BEARING_STRUCTURES } from "./roomImporter.ts";

export interface ImportMapOptions {
  center: string;
  size?: number;
  shard?: string;
  serverUrl?: string;
  neutralId?: string;
  outDir?: string;
  apiCacheDir?: string;
  rateMs?: number;
  splitRamparts?: boolean;
  withForeign?: boolean;
  withCreeps?: boolean;
  withMemory?: boolean;
  refresh?: boolean;
  offline?: boolean;
  fetchImpl?: typeof fetch;
}

export interface ImportedMapRoomEntry {
  roomName: string;
  roomType: "normal" | "highway" | "sk" | "center";
  terrainEncoded: string;
  sources: RoomBlueprint["sources"];
  minerals: RoomBlueprint["minerals"];
  structures: BlueprintStructure[];
  controller?: {
    x: number;
    y: number;
    level?: number;
    progress?: number;
    ownerId?: string;
    reservation?: { ownerId: string; ticksToEnd: number };
  };
  baseFile?: string;
  rampartsFile?: string;
  ownership: "unowned" | "self" | "foreign";
  ownerId?: string;
  objectsFetchedAt?: string;
}

export interface ImportedMapManifest {
  schemaVersion: 1;
  mapId: string;
  shard: string;
  center: string;
  size: number;
  withForeign: boolean;
  selfRooms: string[];
  foreignOwners: string[];
  memoryFile?: string;
  rooms: Record<string, ImportedMapRoomEntry>;
}

export interface ImportMapResult {
  manifest: ImportedMapManifest;
  outDir: string;
  manifestPath: string;
  apiCacheDir: string;
  memoryPath?: string;
  apiCalls: number;
  roomsImported: number;
}

export interface LoadImportedMapOptions {
  mapsDir?: string;
  center?: string;
  size?: number;
  rooms?: string[];
  includeForeignStructures?: boolean;
  stripStructures?: boolean | string[];
}

export interface LoadedImportedMap {
  manifest: ImportedMapManifest;
  blueprints: RoomBlueprint[];
  selectedRooms: string[];
  centerRoom: string;
  selfStamps: Record<string, { basePath: string; rampartsPath?: string }>;
  foreignOwners: string[];
  memoryPath?: string;
  mapDir: string;
}

const IMPORTABLE_MAP_STRUCTURES = new Set([
  "spawn",
  "extension",
  "tower",
  "storage",
  "terminal",
  "lab",
  "link",
  "road",
  "container",
  "rampart",
  "constructedWall",
  "extractor",
  "factory",
  "nuker",
  "observer",
  "powerSpawn",
  "controller",
  "keeperLair",
  "invaderCore",
  "portal",
]);

const NEUTRAL_STRUCTURES = new Set(["keeperLair", "portal", "invaderCore"]);

function sanitizeNameForNeutralMap(rawName: string, roomNameMap: Map<string, string>): string {
  let out = rawName;
  for (const [realRn, neutralRn] of roomNameMap.entries()) {
    if (realRn && neutralRn && realRn !== neutralRn && out.includes(realRn)) {
      out = out.split(realRn).join(neutralRn);
    }
  }
  return out;
}

export function sanitizeImportedMapMemory(
  rawMemory: Record<string, any>,
  realToNeutralMap: Map<string, string>,
  opts?: { withCreeps?: boolean; importedCreepNames?: ReadonlySet<string> },
): Record<string, any> {
  const keysSorted = Array.from(realToNeutralMap.keys())
    .filter((k) => Boolean(k) && realToNeutralMap.get(k) !== undefined)
    .sort((a, b) => b.length - a.length);
  const roomRe =
    keysSorted.length > 0
      ? new RegExp(`(?<![A-Z0-9])(${keysSorted.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![0-9])`, "g")
      : null;

  const rewriteStr = (s: string): string => {
    if (!roomRe) return s;
    return s.replace(roomRe, (match) => realToNeutralMap.get(match) ?? match);
  };

  const rewriteDeep = (val: any): any => {
    if (typeof val === "string") return rewriteStr(val);
    if (Array.isArray(val)) return val.map((item) => rewriteDeep(item));
    if (val && typeof val === "object") {
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(val)) {
        out[rewriteStr(k)] = rewriteDeep(v);
      }
      return out;
    }
    return val;
  };

  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(rawMemory ?? {})) {
    if (k === "rooms") {
      const roomsOut: Record<string, any> = {};
      if (v && typeof v === "object" && !Array.isArray(v)) {
        for (const [rk, rv] of Object.entries(v)) {
          const neutral = realToNeutralMap.get(rk);
          if (!neutral) continue;
          roomsOut[neutral] = rewriteDeep(rv);
        }
      }
      out.rooms = roomsOut;
    } else if (k === "creeps") {
      const creepsOut: Record<string, any> = {};
      if (opts?.withCreeps && opts.importedCreepNames && opts.importedCreepNames.size > 0 && v && typeof v === "object" && !Array.isArray(v)) {
        for (const [ck, cv] of Object.entries(v)) {
          const rewrittenName = rewriteStr(ck);
          if (!opts.importedCreepNames.has(rewrittenName)) continue;
          creepsOut[rewrittenName] = rewriteDeep(cv);
        }
      }
      out.creeps = creepsOut;
    } else {
      out[rewriteStr(k)] = rewriteDeep(v);
    }
  }
  return out;
}

function assertOddSize(size: number, label = "size"): number {
  if (!Number.isInteger(size) || size < 1 || size > 9 || size % 2 === 0) {
    throw new Error(`Invalid map ${label} '${String(size)}': expected odd integer in {1, 3, 5, 7, 9}`);
  }
  return size;
}

function writeJson(target: string, data: unknown): void {
  const dir = dirname(target);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(target, JSON.stringify(data, null, 2), "utf8");
}

function posInSector(w: number): number {
  // East/South (w >= 0): highways at 0, 10, 20... -> pos 0..9
  // West/North (w < 0): W0/N0 is -1 (hwy), W10/N10 is -11 (hwy) -> pos = ((w + 1) % 10 + 10) % 10 in 0..9
  return w >= 0 ? w % 10 : (((w + 1) % 10) + 10) % 10;
}

function computeNeutralShift(
  center: { wx: number; wy: number },
  gridCoords: Array<{ wx: number; wy: number }>,
  realNames: Set<string>,
): { dx: number; dy: number } {
  let minWx = Infinity;
  let maxWx = -Infinity;
  let minWy = Infinity;
  let maxWy = -Infinity;
  for (const c of gridCoords) {
    if (c.wx < minWx) minWx = c.wx;
    if (c.wx > maxWx) maxWx = c.wx;
    if (c.wy < minWy) minWy = c.wy;
    if (c.wy > maxWy) maxWy = c.wy;
  }
  // Fixed neutral target sector: W15N15's sector (W20..W11 = -21..-12, N20..N11 = -21..-12).
  // Kept >= 10 rooms away from the W0|E0 and N0|S0 double-highway meridians so even a 9x9 grid
  // centered at pos=9 (W11 -> reaches W7) never crosses 0 and preserves every room's classifyRoomType.
  const FIXED_SECTOR_BASE = -21;
  const straddlesX = minWx < 0 && maxWx >= 0;
  const straddlesY = minWy < 0 && maxWy >= 0;

  let dx = straddlesX && !straddlesY ? 0 : (FIXED_SECTOR_BASE + posInSector(center.wx)) - center.wx;
  let dy = straddlesY && !straddlesX ? 0 : (FIXED_SECTOR_BASE + posInSector(center.wy)) - center.wy;

  // If the real grid itself overlaps W15N15's sector, step target sector outward in multiples of 10
  // (W25N25 = -31, W35N35 = -41, ...) until completely disjoint from realNames.
  for (let attempt = 0; attempt < 20; attempt++) {
    let collides = false;
    for (const c of gridCoords) {
      if (realNames.has(formatRoomName(c.wx + dx, c.wy + dy))) {
        collides = true;
        break;
      }
    }
    if (!collides) break;
    if (!straddlesX) dx -= 10;
    if (!straddlesY) dy -= 10;
    if (straddlesX && straddlesY) {
      dx -= 10;
      dy -= 10;
    }
  }
  return { dx, dy };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

export async function importMapFromScreeps(opts: ImportMapOptions): Promise<ImportMapResult> {
  const size = assertOddSize(opts.size ?? 5);
  const centerCoords = parseRoomName(opts.center);
  if (!centerCoords) {
    throw new Error(`Invalid center room name '${opts.center}'`);
  }
  const shard = opts.shard ?? "shard3";
  const serverUrl = (opts.serverUrl ?? "https://screeps.com").replace(/\/+$/, "");
  const rateMs = opts.rateMs ?? 1000;
  const splitRamparts = opts.splitRamparts ?? true;
  const withForeign = Boolean(opts.withForeign);
  const refresh = Boolean(opts.refresh);
  const offline = Boolean(opts.offline);
  const fetchFn = opts.fetchImpl ?? fetch;

  const half = (size - 1) / 2;
  const grid: Array<{ realName: string; wx: number; wy: number }> = [];
  const realNames = new Set<string>();
  for (let dy = -half; dy <= half; dy++) {
    for (let dx = -half; dx <= half; dx++) {
      const wx = centerCoords.wx + dx;
      const wy = centerCoords.wy + dy;
      const realName = formatRoomName(wx, wy);
      grid.push({ realName, wx, wy });
      realNames.add(realName);
    }
  }

  const shift = computeNeutralShift(centerCoords, grid, realNames);
  const neutralCenter = formatRoomName(centerCoords.wx + shift.dx, centerCoords.wy + shift.dy);
  const neutralId = opts.neutralId?.trim() || `map-${neutralCenter}-${size}x${size}`;
  const outDir = resolve(opts.outDir ?? join(".sim-cache", "maps", neutralId));
  const apiCacheDir = resolve(opts.apiCacheDir ?? join(".sim-cache", "screeps-api", shard));
  assertIgnoredCachePath(outDir, "imported map");
  assertIgnoredCachePath(apiCacheDir, "API cache");
  const terrainCacheDir = join(apiCacheDir, "terrain");
  const objectsCacheDir = join(apiCacheDir, "objects");
  if (!existsSync(terrainCacheDir)) mkdirSync(terrainCacheDir, { recursive: true });
  if (!existsSync(objectsCacheDir)) mkdirSync(objectsCacheDir, { recursive: true });

  // Token read strictly from process.env.SCREEPS_TOKEN; never logged or persisted.
  const token = process.env.SCREEPS_TOKEN?.trim();
  const headers: Record<string, string> = token ? { "X-Token": token } : {};

  let apiCalls = 0;
  let lastCallMs = 0;
  const throttledFetchJson = async (url: string): Promise<any> => {
    if (rateMs > 0 && lastCallMs > 0) {
      const elapsed = Date.now() - lastCallMs;
      if (elapsed < rateMs) await sleepMs(rateMs - elapsed);
    }
    apiCalls++;
    lastCallMs = Date.now();
    const res = await fetchFn(url, { headers });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching ${url.split("?")[0]}`);
    }
    return res.json();
  };

  // Fetch or load /api/auth/me cache to distinguish self rooms from foreign rooms.
  const meCachePath = join(apiCacheDir, "me.json");
  let myUserId: string | undefined;
  if (existsSync(meCachePath) && (!refresh || offline || !token)) {
    try {
      const me = JSON.parse(readFileSync(meCachePath, "utf8"));
      if (typeof me?._id === "string" && me._id) myUserId = me._id;
    } catch {
      // ignore invalid cache file
    }
  } else if (!offline && token) {
    try {
      const me = await throttledFetchJson(`${serverUrl}/api/auth/me`);
      if (typeof me?._id === "string" && me._id) {
        myUserId = me._id;
        writeJson(meCachePath, { _id: me._id, username: me.username ?? "" });
      }
    } catch {
      if (existsSync(meCachePath)) {
        const me = JSON.parse(readFileSync(meCachePath, "utf8"));
        if (typeof me?._id === "string" && me._id) myUserId = me._id;
      }
    }
  }

  const foreignOwnerMap = new Map<string, string>();
  const mapOwner = (rawUser: unknown): { id?: string; kind: "unowned" | "self" | "foreign" } => {
    if (typeof rawUser !== "string" || !rawUser) return { kind: "unowned" };
    if (rawUser === "Invader" || rawUser === "Source Keeper") return { id: rawUser, kind: "unowned" };
    if (myUserId && rawUser === myUserId) return { id: "self", kind: "self" };
    let neutral = foreignOwnerMap.get(rawUser);
    if (!neutral) {
      neutral = `foreign_${foreignOwnerMap.size + 1}`;
      foreignOwnerMap.set(rawUser, neutral);
    }
    return { id: neutral, kind: "foreign" };
  };

  const realToNeutralMap = new Map<string, string>();
  for (const cell of grid) {
    realToNeutralMap.set(cell.realName, formatRoomName(cell.wx + shift.dx, cell.wy + shift.dy));
  }

  let importedMemory: Record<string, any> | undefined;
  let memoryPath: string | undefined;
  if (opts.withMemory) {
    const memoryCachePath = join(apiCacheDir, "memory.json");
    if (existsSync(memoryCachePath) && (!refresh || offline)) {
      try {
        const cached = JSON.parse(readFileSync(memoryCachePath, "utf8"));
        if (cached && typeof cached === "object" && !Array.isArray(cached)) {
          importedMemory = cached;
        }
      } catch {
        // fall through to re-fetch when online
      }
    }
    if (!importedMemory) {
      if (offline) {
        throw new Error(`Offline mode: missing cached account memory at ${memoryCachePath}`);
      }
      const mUrl = `${serverUrl}/api/user/memory?shard=${encodeURIComponent(shard)}`;
      const mData = await throttledFetchJson(mUrl);
      importedMemory = decodeScreepsMemoryPayload(mData?.data ?? mData);
      writeJson(memoryCachePath, importedMemory);
    }
    memoryPath = join(outDir, "memory.json");
    assertIgnoredCachePath(memoryPath, "imported memory");
  }

  const importedCreepNames = new Set<string>();
  const roomsManifest: Record<string, ImportedMapRoomEntry> = {};
  const selfRooms: string[] = [];

  for (const cell of grid) {
    const neutralName = realToNeutralMap.get(cell.realName)!;
    const tPath = join(terrainCacheDir, `${cell.realName}.json`);
    const oPath = join(objectsCacheDir, `${cell.realName}.json`);

    // 1. Terrain is cached forever (never re-fetched even on --refresh).
    let terrainEncoded: string;
    if (existsSync(tPath)) {
      const cachedT = JSON.parse(readFileSync(tPath, "utf8"));
      terrainEncoded = cachedT.terrainEncoded;
      if (!terrainEncoded || terrainEncoded.length < 2500) {
        throw new Error(`Invalid cached terrain for ${neutralName}`);
      }
    } else if (offline) {
      throw new Error(`Offline mode: missing cached terrain for room ${cell.realName}`);
    } else {
      const tUrl = `${serverUrl}/api/game/room-terrain?room=${encodeURIComponent(cell.realName)}&encoded=1&shard=${encodeURIComponent(shard)}`;
      const tData = await throttledFetchJson(tUrl);
      terrainEncoded = tData?.terrain?.[0]?.terrain;
      if (!terrainEncoded || terrainEncoded.length < 2500) {
        throw new Error(`Invalid terrain payload for room ${cell.realName}`);
      }
      writeJson(tPath, { roomName: cell.realName, shard, terrainEncoded });
    }

    // 2. Objects are cached with fetchedAt ISO timestamp and refreshed only on --refresh.
    let objects: any[] = [];
    let objectsFetchedAt: string | undefined;
    if (existsSync(oPath) && (!refresh || offline)) {
      const cachedO = JSON.parse(readFileSync(oPath, "utf8"));
      objects = Array.isArray(cachedO.objects) ? cachedO.objects : [];
      objectsFetchedAt = typeof cachedO.fetchedAt === "string" ? cachedO.fetchedAt : undefined;
    } else if (offline) {
      throw new Error(`Offline mode: missing cached objects for room ${cell.realName}`);
    } else {
      const oUrl = `${serverUrl}/api/game/room-objects?room=${encodeURIComponent(cell.realName)}&shard=${encodeURIComponent(shard)}`;
      const oData = await throttledFetchJson(oUrl);
      objects = Array.isArray(oData?.objects) ? oData.objects : [];
      objectsFetchedAt = new Date().toISOString();
      writeJson(oPath, { fetchedAt: objectsFetchedAt, roomName: cell.realName, shard, objects });
    }

    const sources: RoomBlueprint["sources"] = [];
    const minerals: RoomBlueprint["minerals"] = [];
    const structures: BlueprintStructure[] = [];
    const baseStructures: BaseStampStructureInput[] = [];
    const overlayStructures: RampartOverlayStructureInput[] = [];

    let roomOwnership: "unowned" | "self" | "foreign" = "unowned";
    let roomOwnerId: string | undefined;
    let ctrlInfo: ImportedMapRoomEntry["controller"];
    let safeModes: number | undefined;
    let controllerProgress: number | undefined;
    let rcl = 1;

    // First determine room controller ownership so we know whether to keep foreign buildings.
    const rawCtrl = objects.find((o) => o && o.type === "controller");
    if (rawCtrl) {
      const mapped = mapOwner(rawCtrl.user);
      roomOwnership = mapped.kind;
      roomOwnerId = mapped.id;
      const lvl = typeof rawCtrl.level === "number" && Number.isInteger(rawCtrl.level) ? rawCtrl.level : 0;
      rcl = Math.min(8, Math.max(1, lvl || 1));
      if (typeof rawCtrl.progress === "number" && Number.isFinite(rawCtrl.progress)) {
        controllerProgress = Math.max(0, Math.floor(rawCtrl.progress));
      }
      if (typeof rawCtrl.safeModeAvailable === "number" && Number.isFinite(rawCtrl.safeModeAvailable)) {
        safeModes = Math.max(0, Math.floor(rawCtrl.safeModeAvailable));
      }
      let reservation: { ownerId: string; ticksToEnd: number } | undefined;
      if (rawCtrl.reservation && typeof rawCtrl.reservation.user === "string" && rawCtrl.reservation.user) {
        const resOwner = mapOwner(rawCtrl.reservation.user);
        const endT =
          typeof rawCtrl.reservation.ticksToEnd === "number"
            ? Math.max(0, Math.floor(rawCtrl.reservation.ticksToEnd))
            : typeof rawCtrl.reservation.endTime === "number"
              ? 3000
              : 0;
        if (resOwner.id) reservation = { ownerId: resOwner.id, ticksToEnd: endT };
      }
      ctrlInfo = {
        x: rawCtrl.x,
        y: rawCtrl.y,
        ...(lvl > 0 ? { level: lvl } : {}),
        ...(controllerProgress !== undefined ? { progress: controllerProgress } : {}),
        ...(mapped.id ? { ownerId: mapped.id } : {}),
        ...(reservation ? { reservation } : {}),
      };
    }

    const keepForeignBuildings = roomOwnership === "foreign" && withForeign;

    for (const o of objects) {
      if (!o || typeof o.type !== "string") continue;
      if (o.type === "source") {
        sources.push({ x: o.x, y: o.y, energyCapacity: o.energyCapacity ?? 3000 });
        continue;
      }
      if (o.type === "mineral") {
        minerals.push({
          x: o.x,
          y: o.y,
          mineralType: o.mineralType ?? "H",
          mineralAmount: o.mineralAmount ?? 35000,
          density: o.density ?? 2,
        });
        continue;
      }
      if (!IMPORTABLE_MAP_STRUCTURES.has(o.type)) continue;

      const isAlwaysKept = o.type === "controller" || NEUTRAL_STRUCTURES.has(o.type);
      const isOwnedBySelf = roomOwnership === "self" && (!o.user || o.user === myUserId);
      const includeStruct = isAlwaysKept || isOwnedBySelf || keepForeignBuildings;
      if (!includeStruct) continue;

      const store = normalizeStore(o, { preserveEmpty: STORE_BEARING_STRUCTURES.has(o.type) });
      const mappedOwner = o.type === "controller" ? (roomOwnerId ? { id: roomOwnerId } : {}) : mapOwner(o.user);
      const structSafeModes =
        o.type === "controller" && typeof o.safeModeAvailable === "number"
          ? Math.max(0, Math.floor(o.safeModeAvailable))
          : undefined;
      const sanitizedName =
        typeof o.name === "string" && o.name
          ? sanitizeNameForNeutralMap(o.name, realToNeutralMap)
          : undefined;

      const bpStruct: BlueprintStructure = {
        structureType: o.type,
        x: o.x,
        y: o.y,
        ...(mappedOwner.id ? { ownerId: mappedOwner.id } : {}),
        ...(typeof o.hits === "number" ? { hits: o.hits } : {}),
        ...(typeof o.hitsMax === "number" ? { hitsMax: o.hitsMax } : {}),
        ...(store ? { store } : {}),
        ...(typeof o.level === "number" ? { level: o.level } : {}),
        ...(sanitizedName ? { name: sanitizedName } : {}),
        ...(typeof o.isPublic === "boolean" ? { isPublic: o.isPublic } : {}),
        ...(structSafeModes !== undefined ? { safeModeAvailable: structSafeModes } : {}),
        ...(o.type === "controller" && ctrlInfo?.reservation ? { reservation: ctrlInfo.reservation } : {}),
      };
      structures.push(bpStruct);

      if (
        roomOwnership === "self" &&
        Number.isInteger(o.x) &&
        Number.isInteger(o.y) &&
        o.x >= 1 &&
        o.x <= 48 &&
        o.y >= 1 &&
        o.y <= 48 &&
        !NEUTRAL_STRUCTURES.has(o.type)
      ) {
        const isBarrier = o.type === "rampart" || o.type === "constructedWall";
        if (splitRamparts && isBarrier) {
          overlayStructures.push({
            type: o.type as "rampart" | "constructedWall",
            x: o.x,
            y: o.y,
            ...(typeof o.hits === "number" ? { hits: o.hits } : {}),
            ...(o.type === "rampart" && typeof o.isPublic === "boolean" ? { isPublic: o.isPublic } : {}),
          });
        } else {
          baseStructures.push({
            type: o.type,
            x: o.x,
            y: o.y,
            ...(typeof o.hits === "number" ? { hits: o.hits } : {}),
            ...(store ? { store } : {}),
            ...(o.type === "factory" && typeof o.level === "number" && Number.isInteger(o.level) ? { level: o.level } : {}),
            ...(typeof o.isPublic === "boolean" ? { isPublic: o.isPublic } : {}),
            ...(sanitizedName ? { name: sanitizedName } : {}),
            ...(structSafeModes !== undefined ? { safeModeAvailable: structSafeModes } : {}),
          });
        }
      }
    }

    let baseFile: string | undefined;
    let rampartsFile: string | undefined;
    if (roomOwnership === "self") {
      selfRooms.push(neutralName);
      baseFile = join("rooms", `${neutralName}-base.json`);
      const extractedCreeps = opts.withCreeps
        ? extractBaseStampCreeps(objects, {
            ownerUserId: myUserId,
            roomNameMap: realToNeutralMap,
          })
        : undefined;
      if (extractedCreeps) {
        for (const cr of extractedCreeps) importedCreepNames.add(cr.name);
      }
      const stamp: BaseStampFile = {
        room: neutralName,
        rcl,
        structures: baseStructures,
        ...(extractedCreeps ? { creeps: extractedCreeps } : {}),
        ...(safeModes !== undefined ? { safeModes } : {}),
        ...(controllerProgress !== undefined ? { controllerProgress } : {}),
        meta: { shard, mapId: neutralId },
      };
      writeJson(join(outDir, baseFile), stamp);
      if (splitRamparts) {
        rampartsFile = join("rooms", `${neutralName}-ramparts.json`);
        const overlay: RampartOverlayFile = {
          room: neutralName,
          rcl,
          name: "imported",
          structures: overlayStructures,
          meta: { shard, mapId: neutralId },
        };
        writeJson(join(outDir, rampartsFile), overlay);
      }
    }

    roomsManifest[neutralName] = {
      roomName: neutralName,
      roomType: classifyRoomType(neutralName),
      terrainEncoded,
      sources,
      minerals,
      structures,
      ...(ctrlInfo ? { controller: ctrlInfo } : {}),
      ...(baseFile ? { baseFile } : {}),
      ...(rampartsFile ? { rampartsFile } : {}),
      ownership: roomOwnership,
      ...(roomOwnerId ? { ownerId: roomOwnerId } : {}),
      ...(objectsFetchedAt ? { objectsFetchedAt } : {}),
    };
  }

  if (importedMemory && memoryPath) {
    const sanitized = sanitizeImportedMapMemory(importedMemory, realToNeutralMap, {
      withCreeps: Boolean(opts.withCreeps),
      importedCreepNames,
    });
    assertIgnoredCachePath(memoryPath, "imported memory");
    writeJson(memoryPath, sanitized);
  }

  const manifest: ImportedMapManifest = {
    schemaVersion: 1,
    mapId: neutralId,
    shard,
    center: neutralCenter,
    size,
    withForeign,
    selfRooms: selfRooms.sort(),
    foreignOwners: Array.from(foreignOwnerMap.values()).sort(),
    ...(memoryPath ? { memoryFile: "memory.json" } : {}),
    rooms: roomsManifest,
  };
  const manifestPath = join(outDir, "map.json");
  writeJson(manifestPath, manifest);

  return {
    manifest,
    outDir,
    manifestPath,
    apiCacheDir,
    ...(memoryPath ? { memoryPath } : {}),
    apiCalls,
    roomsImported: grid.length,
  };
}

export function loadImportedMap(
  mapId: string,
  opts: LoadImportedMapOptions = {},
): LoadedImportedMap {
  let manifestPath: string;
  if (mapId.endsWith(".json") && existsSync(resolve(mapId))) {
    manifestPath = resolve(mapId);
  } else {
    const mapsDir = resolve(opts.mapsDir ?? join(".sim-cache", "maps"));
    manifestPath = join(mapsDir, mapId, "map.json");
  }
  if (!existsSync(manifestPath)) {
    throw new Error(`Imported map '${mapId}' not found at ${manifestPath}`);
  }
  const mapDir = dirname(manifestPath);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ImportedMapManifest;

  let selectedRooms: string[];
  let centerRoom = opts.center ?? manifest.center;
  if (opts.rooms && opts.rooms.length > 0) {
    selectedRooms = [];
    for (const rn of opts.rooms) {
      if (!manifest.rooms[rn]) {
        throw new Error(
          `Room '${rn}' is not present in imported map '${manifest.mapId}'. Available: ${Object.keys(manifest.rooms).sort().join(", ")}`,
        );
      }
      if (!selectedRooms.includes(rn)) selectedRooms.push(rn);
    }
    if (!opts.center) centerRoom = selectedRooms[0];
  } else if (opts.size !== undefined) {
    const subSize = assertOddSize(opts.size, "size");
    const c = parseRoomName(centerRoom);
    if (!c) throw new Error(`Invalid center room '${centerRoom}' for map '${manifest.mapId}'`);
    const half = (subSize - 1) / 2;
    selectedRooms = [];
    for (let dy = -half; dy <= half; dy++) {
      for (let dx = -half; dx <= half; dx++) {
        const rn = formatRoomName(c.wx + dx, c.wy + dy);
        if (manifest.rooms[rn]) selectedRooms.push(rn);
      }
    }
    if (selectedRooms.length === 0) {
      throw new Error(`No rooms from imported map '${manifest.mapId}' match center '${centerRoom}' with size ${subSize}`);
    }
  } else {
    selectedRooms = Object.keys(manifest.rooms).sort();
  }

  const rawBlueprints: RoomBlueprint[] = [];
  const selfStamps: Record<string, { basePath: string; rampartsPath?: string }> = {};
  const foreignOwnersSet = new Set<string>();
  const includeForeign = opts.includeForeignStructures !== false;

  for (const rn of selectedRooms) {
    const entry = manifest.rooms[rn];
    if (entry.baseFile) {
      selfStamps[rn] = {
        basePath: join(mapDir, entry.baseFile),
        ...(entry.rampartsFile ? { rampartsPath: join(mapDir, entry.rampartsFile) } : {}),
      };
    }
    const shouldStrip =
      opts.stripStructures === true ||
      (Array.isArray(opts.stripStructures) && opts.stripStructures.includes(rn));
    const structures = entry.structures.filter((s) => {
      if (shouldStrip && s.structureType !== "controller" && !NEUTRAL_STRUCTURES.has(s.structureType)) {
        return false;
      }
      if (s.ownerId && s.ownerId.startsWith("foreign_") && s.structureType !== "controller") {
        if (!includeForeign) return false;
      }
      return true;
    }).map((s) => {
      if (s.ownerId && s.ownerId.startsWith("foreign_")) foreignOwnersSet.add(s.ownerId);
      if (s.reservation?.ownerId && s.reservation.ownerId.startsWith("foreign_")) {
        foreignOwnersSet.add(s.reservation.ownerId);
      }
      return { ...s };
    });
    rawBlueprints.push({
      roomName: rn,
      roomType: entry.roomType,
      terrainEncoded: entry.terrainEncoded,
      sources: entry.sources.map((s) => ({ ...s })),
      minerals: entry.minerals.map((m) => ({ ...m })),
      structures,
    });
  }

  const blueprints = closeEdgesToMissingNeighbors(rawBlueprints);
  const candidateMemPath = manifest.memoryFile ? join(mapDir, manifest.memoryFile) : undefined;
  const memoryPath = candidateMemPath && existsSync(candidateMemPath) ? candidateMemPath : undefined;
  return {
    manifest,
    blueprints,
    selectedRooms,
    centerRoom,
    selfStamps,
    foreignOwners: Array.from(foreignOwnersSet).sort(),
    ...(memoryPath ? { memoryPath } : {}),
    mapDir,
  };
}
