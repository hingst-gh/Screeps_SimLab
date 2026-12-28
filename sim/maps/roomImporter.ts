// sim/maps/roomImporter.ts — Import live Screeps room terrain, buildings, stock, and safe modes
// via the public HTTP API into a Sim Lab RoomBlueprint, BaseStampFile, TerrainFileData, and optional
// RampartOverlayFile. Auth token is read strictly from process.env.SCREEPS_TOKEN (never logged or saved).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { classifyRoomType } from "../engine/coords.ts";
import type { BaseStampFile, BaseStampStructureInput, RampartOverlayFile, RampartOverlayStructureInput } from "./baseStamp.ts";
import type { BlueprintStructure, RoomBlueprint } from "./mapGenerator.ts";
import type { TerrainFileData } from "./pool.ts";
import type { DefenderSupplySpec } from "../scenarios/types.ts";

const IGNORED_CACHE_PREFIXES = [
  ".sim-cache",
  "sim/maps/cache",
  "sim/data",
  "sim/snapshots",
  "neutral-names",
];

/**
 * Ensures imported maps, API caches, and private memory files are never written
 * into tracked repository directories (only ignored cache folders or paths outside cwd).
 */
export function assertIgnoredCachePath(targetPath: string, label: string): void {
  const abs = resolve(targetPath);
  const rel = relative(process.cwd(), abs).replace(/\\/g, "/");
  if (!rel || (!rel.startsWith("..") && !isAbsolute(rel))) {
    const allowed = IGNORED_CACHE_PREFIXES.some(
      (prefix) => rel === prefix || rel.startsWith(`${prefix}/`),
    );
    if (!allowed) {
      throw new Error(
        `Refusing to write ${label} to tracked repository path '${targetPath}'. Use an ignored cache directory such as '.sim-cache/...'.`,
      );
    }
  }
}

export interface ImportRoomOptions {
  roomName: string;
  shard?: string;
  serverUrl?: string;
  cacheDir?: string;
  neutralId?: string;
  splitRamparts?: boolean;
  overlayName?: string;
  outDir?: string;
  outBasePath?: string;
  outRampartsPath?: string;
  outTerrainPath?: string;
  offline?: boolean;
  fetchImpl?: typeof fetch;
}

export interface ImportRoomResult {
  blueprint: RoomBlueprint;
  terrainFile: TerrainFileData;
  baseStamp: BaseStampFile;
  rampartOverlay?: RampartOverlayFile;
  stockSummary: DefenderSupplySpec;
  cachePath: string;
  fromCache: boolean;
  outBasePath?: string;
  outRampartsPath?: string;
  outTerrainPath?: string;
}

const IMPORTABLE_STRUCTURES = new Set([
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

interface RawCachedRoom {
  roomName: string;
  shard: string;
  terrainEncoded: string;
  objects: any[];
}

export function normalizeStore(o: any): Record<string, number> | undefined {
  const store: Record<string, number> = {};
  if (o.store && typeof o.store === "object") {
    for (const [k, v] of Object.entries(o.store)) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) {
        store[k] = Math.floor(v);
      }
    }
  }
  if (typeof o.energy === "number" && Number.isFinite(o.energy) && o.energy > 0 && store.energy === undefined) {
    store.energy = Math.floor(o.energy);
  }
  if (
    typeof o.mineralType === "string" &&
    o.mineralType &&
    typeof o.mineralAmount === "number" &&
    Number.isFinite(o.mineralAmount) &&
    o.mineralAmount > 0 &&
    store[o.mineralType] === undefined
  ) {
    store[o.mineralType] = Math.floor(o.mineralAmount);
  }
  if (typeof o.ghodium === "number" && Number.isFinite(o.ghodium) && o.ghodium > 0 && store.G === undefined) {
    store.G = Math.floor(o.ghodium);
  }
  if (typeof o.power === "number" && Number.isFinite(o.power) && o.power > 0 && store.power === undefined) {
    store.power = Math.floor(o.power);
  }
  return Object.keys(store).length > 0 ? store : undefined;
}

function buildOutputs(
  raw: RawCachedRoom,
  opts: ImportRoomOptions,
  cachePath: string,
  fromCache: boolean,
): ImportRoomResult {
  const mapId = opts.neutralId?.trim() || raw.roomName;
  const sources: RoomBlueprint["sources"] = [];
  const minerals: RoomBlueprint["minerals"] = [];
  const bpStructures: BlueprintStructure[] = [];
  const baseStructures: BaseStampStructureInput[] = [];
  const overlayStructures: RampartOverlayStructureInput[] = [];

  let rcl = 1;
  let safeModes: number | undefined;
  let controllerProgress: number | undefined;
  let controllerPos: { x: number; y: number } | undefined;
  const stockSummary: DefenderSupplySpec = {};
  const labStocks: Array<Record<string, number>> = [];
  let controllerOwnerId: string | undefined;

  for (const o of raw.objects ?? []) {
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
    if (!IMPORTABLE_STRUCTURES.has(o.type)) continue;
    const store = normalizeStore(o);
    const isBarrier = o.type === "rampart" || o.type === "constructedWall";
    const safeModeAvail =
      o.type === "controller" && typeof o.safeModeAvailable === "number" && Number.isFinite(o.safeModeAvailable)
        ? Math.max(0, Math.floor(o.safeModeAvailable))
        : undefined;

    if (o.type === "controller") {
      controllerPos = { x: o.x, y: o.y };
      if (typeof o.level === "number" && Number.isInteger(o.level)) {
        rcl = Math.min(8, Math.max(1, o.level));
      }
      if (typeof o.progress === "number" && Number.isFinite(o.progress)) {
        controllerProgress = Math.max(0, Math.floor(o.progress));
      }
      if (safeModeAvail !== undefined) safeModes = safeModeAvail;
      if (typeof o.user === "string" && o.user) controllerOwnerId = o.user;
    }

    bpStructures.push({
      structureType: o.type,
      x: o.x,
      y: o.y,
      ...(typeof o.user === "string" && o.user ? { ownerId: o.user } : {}),
      ...(typeof o.hits === "number" ? { hits: o.hits } : {}),
      ...(typeof o.hitsMax === "number" ? { hitsMax: o.hitsMax } : {}),
      ...(store ? { store } : {}),
      ...(typeof o.level === "number" ? { level: o.level } : {}),
      ...(typeof o.name === "string" ? { name: o.name } : {}),
      ...(typeof o.isPublic === "boolean" ? { isPublic: o.isPublic } : {}),
      ...(safeModeAvail !== undefined ? { safeModeAvailable: safeModeAvail } : {}),
    });

    if (o.type === "storage" && store) stockSummary.storage = { ...store };
    else if (o.type === "terminal" && store) stockSummary.terminal = { ...store };
    else if (o.type === "lab" && store) labStocks.push({ ...store });

    // Only base-stamp coordinates in 1..48 belong in BaseStampFile / RampartOverlayFile.
    if (
      !Number.isInteger(o.x) ||
      !Number.isInteger(o.y) ||
      o.x < 1 ||
      o.x > 48 ||
      o.y < 1 ||
      o.y > 48 ||
      o.type === "keeperLair" ||
      o.type === "invaderCore" ||
      o.type === "portal"
    ) {
      continue;
    }

    if (opts.splitRamparts && isBarrier) {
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
        ...(typeof o.isPublic === "boolean" ? { isPublic: o.isPublic } : {}),
        ...(typeof o.name === "string" ? { name: o.name } : {}),
        ...(safeModeAvail !== undefined ? { safeModeAvailable: safeModeAvail } : {}),
      });
    }
  }

  if (labStocks.length > 0) {
    stockSummary.labs = labStocks;
  }

  const blueprint: RoomBlueprint = {
    roomName: raw.roomName,
    roomType: classifyRoomType(raw.roomName),
    terrainEncoded: raw.terrainEncoded,
    sources,
    minerals,
    structures: bpStructures,
  };

  const terrainFile: TerrainFileData = {
    room: mapId,
    terrain: raw.terrainEncoded,
  };

  const meta: Record<string, any> = {
    shard: raw.shard,
    sources: sources.map((s) => ({ x: s.x, y: s.y })),
    minerals: minerals.map((m) => ({ x: m.x, y: m.y, mineralType: m.mineralType })),
    ...(controllerPos ? { controller: controllerPos } : {}),
    ...(safeModes !== undefined ? { safeModes } : {}),
    ...(Object.keys(stockSummary).length > 0 ? { stockSummary } : {}),
    ...(controllerOwnerId && !opts.neutralId ? { ownerId: controllerOwnerId } : {}),
  };

  const baseStamp: BaseStampFile = {
    room: mapId,
    rcl,
    structures: baseStructures,
    ...(safeModes !== undefined ? { safeModes } : {}),
    ...(controllerProgress !== undefined ? { controllerProgress } : {}),
    meta,
  };

  const rampartOverlay: RampartOverlayFile | undefined = opts.splitRamparts
    ? {
        room: mapId,
        rcl,
        name: opts.overlayName ?? "imported",
        structures: overlayStructures,
        meta: { shard: raw.shard },
      }
    : undefined;

  const outBasePath = opts.outBasePath
    ? resolve(opts.outBasePath)
    : opts.outDir
      ? resolve(opts.outDir, `${mapId}-base.json`)
      : undefined;
  const outTerrainPath = opts.outTerrainPath
    ? resolve(opts.outTerrainPath)
    : opts.outDir
      ? resolve(opts.outDir, `${mapId}-terrain.json`)
      : undefined;
  const outRampartsPath =
    rampartOverlay && (opts.outRampartsPath || opts.outDir)
      ? opts.outRampartsPath
        ? resolve(opts.outRampartsPath)
        : join(resolve(opts.outDir!), `${mapId}-ramparts.json`)
      : undefined;

  const writeJson = (target: string, data: unknown) => {
    const dir = dirname(target);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(target, JSON.stringify(data, null, 2), "utf8");
  };

  if (outBasePath) writeJson(outBasePath, baseStamp);
  if (outTerrainPath) writeJson(outTerrainPath, terrainFile);
  if (outRampartsPath && rampartOverlay) writeJson(outRampartsPath, rampartOverlay);

  return {
    blueprint,
    terrainFile,
    baseStamp,
    ...(rampartOverlay ? { rampartOverlay } : {}),
    stockSummary,
    cachePath,
    fromCache,
    ...(outBasePath ? { outBasePath } : {}),
    ...(outRampartsPath ? { outRampartsPath } : {}),
    ...(outTerrainPath ? { outTerrainPath } : {}),
  };
}

export async function importRoomFromScreeps(opts: ImportRoomOptions): Promise<ImportRoomResult> {
  const shard = opts.shard ?? "shard3";
  const serverUrl = (opts.serverUrl ?? "https://screeps.com").replace(/\/+$/, "");
  const cacheDir = opts.cacheDir ? resolve(opts.cacheDir) : resolve("sim/maps/cache");
  const cachePath = resolve(cacheDir, `${shard}_${opts.roomName}.json`);
  const fetchFn = opts.fetchImpl ?? fetch;

  if (!existsSync(cacheDir)) mkdirSync(cacheDir, { recursive: true });

  const loadCache = (): RawCachedRoom | null => {
    if (!existsSync(cachePath)) return null;
    const parsed = JSON.parse(readFileSync(cachePath, "utf8"));
    if (parsed && typeof parsed.terrainEncoded === "string" && Array.isArray(parsed.objects)) {
      return parsed as RawCachedRoom;
    }
    if (parsed && typeof parsed.terrainEncoded === "string" && Array.isArray(parsed.structures)) {
      // Backward compatibility with older RoomBlueprint cache files.
      const objects: any[] = [];
      for (const s of parsed.sources ?? []) objects.push({ type: "source", ...s });
      for (const m of parsed.minerals ?? []) objects.push({ type: "mineral", ...m });
      for (const st of parsed.structures ?? []) {
        objects.push({
          type: st.structureType,
          x: st.x,
          y: st.y,
          user: st.ownerId,
          hits: st.hits,
          hitsMax: st.hitsMax,
          store: st.store,
          level: st.level,
          name: st.name,
          isPublic: st.isPublic,
          safeModeAvailable: st.safeModeAvailable,
        });
      }
      return {
        roomName: parsed.roomName ?? opts.roomName,
        shard,
        terrainEncoded: parsed.terrainEncoded,
        objects,
      };
    }
    return null;
  };

  if (opts.offline) {
    const cached = loadCache();
    if (!cached) {
      throw new Error(`Offline mode: no cached room payload found at ${cachePath}`);
    }
    return buildOutputs(cached, opts, cachePath, true);
  }

  // Strictly read API token from process.env.SCREEPS_TOKEN; never log, return, or persist it.
  const token = process.env.SCREEPS_TOKEN?.trim();
  const headers: Record<string, string> = token ? { "X-Token": token } : {};
  const terrainUrl = `${serverUrl}/api/game/room-terrain?room=${encodeURIComponent(opts.roomName)}&encoded=1&shard=${encodeURIComponent(shard)}`;

  try {
    const res = await fetchFn(terrainUrl, { headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const terrainEncoded: string = data?.terrain?.[0]?.terrain;
    if (!terrainEncoded || terrainEncoded.length < 2500) {
      throw new Error("Invalid terrain payload from Screeps API");
    }

    let objects: any[] = [];
    try {
      const objUrl = `${serverUrl}/api/game/room-objects?room=${encodeURIComponent(opts.roomName)}&shard=${encodeURIComponent(shard)}`;
      const objRes = await fetchFn(objUrl, { headers });
      if (objRes.ok) {
        const objData = await objRes.json();
        if (Array.isArray(objData?.objects)) {
          objects = objData.objects;
        }
      }
    } catch {
      // Terrain alone is still usable if room-objects endpoint fails or requires auth.
    }

    const raw: RawCachedRoom = {
      roomName: opts.roomName,
      shard,
      terrainEncoded,
      objects,
    };
    writeFileSync(cachePath, JSON.stringify(raw, null, 2), "utf8");
    return buildOutputs(raw, opts, cachePath, false);
  } catch (err: any) {
    const cached = loadCache();
    if (cached) {
      return buildOutputs(cached, opts, cachePath, true);
    }
    throw new Error(
      `Failed to import ${opts.roomName} (${shard}) from ${serverUrl}: ${err?.message ?? err}. No local cache at ${cachePath}.`,
    );
  }
}
