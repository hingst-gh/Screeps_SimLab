// sim/maps/roomImporter.ts — Import live Screeps room terrain, buildings, stock, and safe modes
// via the public HTTP API into a Sim Lab RoomBlueprint, BaseStampFile, TerrainFileData, and optional
// RampartOverlayFile. Auth token is read strictly from process.env.SCREEPS_TOKEN (never logged or saved).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { classifyRoomType } from "../engine/coords.ts";
import type { BaseStampCreepInput, BaseStampFile, BaseStampStructureInput, RampartOverlayFile, RampartOverlayStructureInput } from "./baseStamp.ts";
import type {
  BlueprintConstructionSite,
  BlueprintFlag,
  BlueprintResource,
  BlueprintRuin,
  BlueprintStructure,
  BlueprintTombstone,
  RoomBlueprint,
} from "./mapGenerator.ts";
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
  outMemoryPath?: string;
  withCreeps?: boolean;
  withMemory?: boolean;
  offline?: boolean;
  fetchImpl?: typeof fetch;
}

export interface ImportRoomResult {
  blueprint: RoomBlueprint;
  terrainFile: TerrainFileData;
  baseStamp: BaseStampFile;
  rampartOverlay?: RampartOverlayFile;
  memory?: Record<string, any>;
  stockSummary: DefenderSupplySpec;
  cachePath: string;
  fromCache: boolean;
  outBasePath?: string;
  outRampartsPath?: string;
  outTerrainPath?: string;
  outMemoryPath?: string;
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
  flags?: any;
  gameTime?: number;
}

export function parseScreepsFlagsPayload(
  rawFlags: unknown,
  defaultOwnerId?: string,
): BlueprintFlag[] {
  const out: BlueprintFlag[] = [];
  if (Array.isArray(rawFlags)) {
    for (const fl of rawFlags) {
      if (!fl || typeof fl !== "object") continue;
      const name = typeof fl.name === "string" ? fl.name.trim() : "";
      if (!name) continue;
      if (!Number.isInteger(fl.x) || !Number.isInteger(fl.y) || fl.x < 0 || fl.x > 49 || fl.y < 0 || fl.y > 49) continue;
      const color = typeof fl.color === "number" && Number.isInteger(fl.color) ? fl.color : 1;
      const secondaryColor = typeof fl.secondaryColor === "number" && Number.isInteger(fl.secondaryColor) ? fl.secondaryColor : color;
      const ownerId = typeof fl.user === "string" && fl.user ? fl.user : defaultOwnerId;
      out.push({
        ...(typeof fl._id === "string" && fl._id.trim() ? { id: fl._id.trim() } : typeof fl.id === "string" && fl.id.trim() ? { id: fl.id.trim() } : {}),
        name,
        x: fl.x,
        y: fl.y,
        ...(ownerId ? { ownerId } : {}),
        color,
        secondaryColor,
      });
    }
    return out;
  }
  if (typeof rawFlags === "string" && rawFlags.trim()) {
    for (const entry of rawFlags.split("|")) {
      const parts = entry.split("~");
      if (parts.length < 5) continue;
      const name = parts[0].trim();
      const color = Number(parts[1]);
      const secondaryColor = Number(parts[2]);
      const x = Number(parts[3]);
      const y = Number(parts[4]);
      if (!name || !Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x > 49 || y < 0 || y > 49) continue;
      out.push({
        name,
        x,
        y,
        ...(defaultOwnerId ? { ownerId: defaultOwnerId } : {}),
        color: Number.isInteger(color) ? color : 1,
        secondaryColor: Number.isInteger(secondaryColor) ? secondaryColor : (Number.isInteger(color) ? color : 1),
      });
    }
  }
  return out;
}

export const STORE_BEARING_STRUCTURES = new Set([
  "spawn",
  "extension",
  "tower",
  "storage",
  "terminal",
  "lab",
  "link",
  "container",
  "factory",
  "nuker",
  "powerSpawn",
]);

export const EMBEDDED_ROOM_NAME_RE = /(?<![A-Za-z0-9])([WE]\d{1,3}[NS]\d{1,3})(?![A-Za-z0-9])/g;

/**
 * Rewrites room names using `roomNameMap` (longest key first with boundary safety so `W1N1`
 * never corrupts `W1N10`). Set `allowLetterPrefix` for identifiers such as `HW12N34_1`.
 */
export function rewriteMappedRoomNames(
  raw: string,
  roomNameMap?: ReadonlyMap<string, string>,
  opts?: { allowLetterPrefix?: boolean },
): string {
  if (!roomNameMap || roomNameMap.size === 0 || !raw) return raw;
  const keysSorted = Array.from(roomNameMap.keys())
    .filter((k) => Boolean(k) && roomNameMap.get(k) !== undefined)
    .sort((a, b) => b.length - a.length);
  if (keysSorted.length === 0) return raw;
  const escaped = keysSorted.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const prefixGuard = opts?.allowLetterPrefix ? "(?<![0-9])" : "(?<![A-Za-z0-9])";
  const suffixGuard = opts?.allowLetterPrefix ? "(?![0-9])" : "(?![A-Za-z0-9])";
  const re = new RegExp(`${prefixGuard}(${escaped})${suffixGuard}`, "g");
  return raw.replace(re, (match) => roomNameMap.get(match) ?? match);
}

export function sanitizeNameForNeutralRoomSet(
  rawName: string,
  roomNameMap?: ReadonlyMap<string, string>,
  neutralRooms?: ReadonlySet<string>,
  sanitizeUnimportedRooms?: boolean,
): string {
  let out = rewriteMappedRoomNames(rawName, roomNameMap, { allowLetterPrefix: true });
  if (sanitizeUnimportedRooms && neutralRooms) {
    out = out.replace(EMBEDDED_ROOM_NAME_RE, (match) => (neutralRooms.has(match) ? match : "ext"));
    // Also catch unimported room tokens glued after an ASCII letter prefix (e.g. HW99N99_1).
    out = out.replace(/(?<=[A-Za-z])([WE]\d{1,3}[NS]\d{1,3})(?![0-9])/g, (match) =>
      neutralRooms.has(match) ? match : "ext",
    );
  }
  return out;
}

export function normalizeStore(
  o: any,
  opts?: { preserveEmpty?: boolean },
): Record<string, number> | undefined {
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
  if (Object.keys(store).length > 0) return store;
  if (
    opts?.preserveEmpty &&
    ((o.store && typeof o.store === "object") || typeof o.energy === "number")
  ) {
    return { energy: 0 };
  }
  return undefined;
}

/**
 * Extracts live (non-spawning) creeps from Screeps API room objects into BaseStampCreepInput entries,
 * rewriting any real room names inside creep names using `roomNameMap` so neutral exports stay clean.
 */
export function extractBaseStampCreeps(
  objects: any[],
  opts?: {
    ownerUserId?: string;
    gameTime?: number;
    roomNameMap?: Map<string, string>;
    neutralRooms?: ReadonlySet<string>;
    sanitizeUnimportedRooms?: boolean;
    rawToFinalName?: Map<string, string>;
    usedNames?: Set<string>;
  },
): BaseStampCreepInput[] {
  const out: BaseStampCreepInput[] = [];
  const usedNames = opts?.usedNames ?? new Set<string>();
  for (const o of objects ?? []) {
    if (!o || o.type !== "creep" || o.spawning) continue;
    if (opts?.ownerUserId && o.user && o.user !== opts.ownerUserId) continue;
    if (opts?.ownerUserId && !o.user) continue;
    if (!Number.isInteger(o.x) || !Number.isInteger(o.y) || o.x < 0 || o.x > 49 || o.y < 0 || o.y > 49) continue;

    const bodyParts: string[] = [];
    const boosts: Record<string, string> = {};
    if (Array.isArray(o.body)) {
      for (const bp of o.body) {
        if (typeof bp === "string") {
          bodyParts.push(bp);
        } else if (bp && typeof bp.type === "string") {
          bodyParts.push(bp.type);
          if (typeof bp.boost === "string" && bp.boost) {
            boosts[bp.type] = bp.boost;
          }
        }
      }
    }
    if (bodyParts.length === 0 || bodyParts.length > 50) continue;

    const rawName = typeof o.name === "string" && o.name.trim() ? o.name.trim() : `creep_${out.length + 1}`;
    const baseName = sanitizeNameForNeutralRoomSet(
      rawName,
      opts?.roomNameMap,
      opts?.neutralRooms,
      opts?.sanitizeUnimportedRooms,
    );
    let finalName = baseName;
    let suffix = 2;
    while (usedNames.has(finalName)) {
      finalName = `${baseName}_${suffix++}`;
    }
    usedNames.add(finalName);
    if (opts?.rawToFinalName && typeof o.name === "string" && o.name.trim()) {
      opts.rawToFinalName.set(rawName, finalName);
    }

    let ttl: number | undefined;
    if (typeof o.ticksToLive === "number" && Number.isFinite(o.ticksToLive) && o.ticksToLive >= 1) {
      ttl = Math.floor(o.ticksToLive);
    } else if (
      typeof o.ageTime === "number" &&
      typeof opts?.gameTime === "number" &&
      Number.isFinite(o.ageTime - opts.gameTime)
    ) {
      ttl = Math.max(1, Math.floor(o.ageTime - opts.gameTime));
    }

    const store = normalizeStore(o);
    out.push({
      ...(typeof o._id === "string" && o._id.trim() ? { id: o._id.trim() } : {}),
      name: finalName,
      x: o.x,
      y: o.y,
      body: bodyParts,
      ...(ttl !== undefined ? { ticksToLive: ttl } : {}),
      ...(store ? { store } : {}),
      ...(Object.keys(boosts).length > 0 ? { boosts } : {}),
      ...(o.memory && typeof o.memory === "object" && !Array.isArray(o.memory) ? { memory: JSON.parse(JSON.stringify(o.memory)) } : {}),
    });
  }
  return out;
}

/**
 * Decodes Screeps `/api/user/memory` response `data` field (`"gz:<base64>"`, raw JSON string, or object).
 */
export function decodeScreepsMemoryPayload(data: unknown): Record<string, any> {
  if (data && typeof data === "object" && !Array.isArray(data)) {
    return data as Record<string, any>;
  }
  if (typeof data !== "string") {
    throw new Error("Invalid Screeps memory payload: expected string or JSON object");
  }
  const trimmed = data.trim();
  if (!trimmed) return {};
  const jsonText = trimmed.startsWith("gz:")
    ? gunzipSync(Buffer.from(trimmed.slice(3), "base64")).toString("utf8")
    : trimmed;
  const parsed = JSON.parse(jsonText);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Decoded Screeps memory payload is not a JSON object");
  }
  return parsed as Record<string, any>;
}

function buildOutputs(
  raw: RawCachedRoom,
  opts: ImportRoomOptions,
  cachePath: string,
  fromCache: boolean,
  importedMemory?: Record<string, any>,
): ImportRoomResult {
  const mapId = opts.neutralId?.trim() || raw.roomName;
  const sources: RoomBlueprint["sources"] = [];
  const minerals: RoomBlueprint["minerals"] = [];
  const deposits: NonNullable<RoomBlueprint["deposits"]> = [];
  const bpStructures: BlueprintStructure[] = [];
  const constructionSites: BlueprintConstructionSite[] = [];
  const resources: BlueprintResource[] = [];
  const tombstones: BlueprintTombstone[] = [];
  const ruins: BlueprintRuin[] = [];
  const flags: BlueprintFlag[] = [];
  const baseStructures: BaseStampStructureInput[] = [];
  const overlayStructures: RampartOverlayStructureInput[] = [];

  let rcl = 1;
  let safeModes: number | undefined;
  let controllerProgress: number | undefined;
  let controllerPos: { x: number; y: number } | undefined;
  const stockSummary: DefenderSupplySpec = {};
  const labStocks: Array<Record<string, number>> = [];
  let controllerOwnerId: string | undefined;

  const pickId = (o: any): string | undefined =>
    typeof o?._id === "string" && o._id.trim()
      ? o._id.trim()
      : typeof o?.id === "string" && o.id.trim()
        ? o.id.trim()
        : undefined;
  const roomNameMap = opts.neutralId ? new Map([[raw.roomName, mapId]]) : undefined;
  const preCtrl = (raw.objects ?? []).find((o) => o && o.type === "controller");
  if (preCtrl && typeof preCtrl.user === "string" && preCtrl.user) {
    controllerOwnerId = preCtrl.user;
  }

  for (const o of raw.objects ?? []) {
    if (!o || typeof o.type !== "string") continue;
    const objId = pickId(o);
    if (o.type === "source") {
      const ticksToRegeneration =
        typeof o.ticksToRegeneration === "number" && Number.isFinite(o.ticksToRegeneration)
          ? Math.max(0, Math.floor(o.ticksToRegeneration))
          : typeof o.nextRegenerationTime === "number" && typeof raw.gameTime === "number"
            ? Math.max(0, Math.floor(o.nextRegenerationTime - raw.gameTime))
            : undefined;
      sources.push({
        ...(objId ? { id: objId } : {}),
        x: o.x,
        y: o.y,
        ...(typeof o.energy === "number" && Number.isFinite(o.energy) ? { energy: Math.max(0, Math.floor(o.energy)) } : {}),
        energyCapacity: o.energyCapacity ?? 3000,
        ...(ticksToRegeneration !== undefined ? { ticksToRegeneration } : {}),
      });
      continue;
    }
    if (o.type === "mineral") {
      const ticksToRegeneration =
        typeof o.ticksToRegeneration === "number" && Number.isFinite(o.ticksToRegeneration)
          ? Math.max(0, Math.floor(o.ticksToRegeneration))
          : typeof o.nextRegenerationTime === "number" && typeof raw.gameTime === "number"
            ? Math.max(0, Math.floor(o.nextRegenerationTime - raw.gameTime))
            : undefined;
      minerals.push({
        ...(objId ? { id: objId } : {}),
        x: o.x,
        y: o.y,
        mineralType: o.mineralType ?? "H",
        mineralAmount: o.mineralAmount ?? 35000,
        density: o.density ?? 2,
        ...(ticksToRegeneration !== undefined ? { ticksToRegeneration } : {}),
      });
      continue;
    }
    if (o.type === "deposit") {
      const ticksToDecay =
        typeof o.ticksToDecay === "number" && Number.isFinite(o.ticksToDecay)
          ? Math.max(1, Math.floor(o.ticksToDecay))
          : typeof o.decayTime === "number" && typeof raw.gameTime === "number"
            ? Math.max(1, Math.floor(o.decayTime - raw.gameTime))
            : undefined;
      deposits.push({
        ...(objId ? { id: objId } : {}),
        x: o.x,
        y: o.y,
        depositType: o.depositType ?? "metal",
        ...(typeof o.harvested === "number" ? { harvested: Math.max(0, Math.floor(o.harvested)) } : {}),
        ...(typeof o.lastCooldown === "number" ? { lastCooldown: Math.max(0, Math.floor(o.lastCooldown)) } : {}),
        ...(ticksToDecay !== undefined ? { ticksToDecay } : {}),
      });
      continue;
    }
    if (o.type === "constructionSite") {
      if (!Number.isInteger(o.x) || !Number.isInteger(o.y) || o.x < 0 || o.x > 49 || o.y < 0 || o.y > 49) continue;
      if (typeof o.structureType !== "string" || !o.structureType) continue;
      const siteName =
        typeof o.name === "string" && o.name
          ? (roomNameMap ? rewriteMappedRoomNames(o.name, roomNameMap, { allowLetterPrefix: true }) : o.name)
          : undefined;
      constructionSites.push({
        ...(objId ? { id: objId } : {}),
        structureType: o.structureType,
        x: o.x,
        y: o.y,
        ...(typeof o.user === "string" && o.user ? { ownerId: o.user } : {}),
        ...(typeof o.progress === "number" ? { progress: Math.max(0, Math.floor(o.progress)) } : {}),
        ...(typeof o.progressTotal === "number" ? { progressTotal: Math.max(1, Math.floor(o.progressTotal)) } : {}),
        ...(siteName ? { name: siteName } : {}),
      });
      continue;
    }
    if (o.type === "energy" || o.type === "resource") {
      if (!Number.isInteger(o.x) || !Number.isInteger(o.y) || o.x < 0 || o.x > 49 || o.y < 0 || o.y > 49) continue;
      const resourceType = typeof o.resourceType === "string" && o.resourceType ? o.resourceType : "energy";
      const amount =
        typeof o[resourceType] === "number" && Number.isFinite(o[resourceType])
          ? Math.floor(o[resourceType])
          : typeof o.amount === "number" && Number.isFinite(o.amount)
            ? Math.floor(o.amount)
            : typeof o.energy === "number" && Number.isFinite(o.energy)
              ? Math.floor(o.energy)
              : 0;
      if (amount > 0) {
        resources.push({ ...(objId ? { id: objId } : {}), x: o.x, y: o.y, resourceType, amount });
      }
      continue;
    }
    if (o.type === "tombstone") {
      if (!Number.isInteger(o.x) || !Number.isInteger(o.y) || o.x < 0 || o.x > 49 || o.y < 0 || o.y > 49) continue;
      const ticksToDecay =
        typeof o.ticksToDecay === "number" && Number.isFinite(o.ticksToDecay)
          ? Math.max(1, Math.floor(o.ticksToDecay))
          : typeof o.decayTime === "number" && typeof raw.gameTime === "number"
            ? Math.max(1, Math.floor(o.decayTime - raw.gameTime))
            : 1;
      const rawCreepName = typeof o.creepName === "string" ? o.creepName : typeof o.powerCreepName === "string" ? o.powerCreepName : objId ?? "creep";
      tombstones.push({
        ...(objId ? { id: objId } : {}),
        x: o.x,
        y: o.y,
        creepName: roomNameMap ? rewriteMappedRoomNames(rawCreepName, roomNameMap, { allowLetterPrefix: true }) : rawCreepName,
        creepId: typeof o.creepId === "string" ? o.creepId : typeof o.powerCreepId === "string" ? o.powerCreepId : (objId ?? ""),
        ...(typeof o.user === "string" && o.user ? { ownerId: o.user } : {}),
        ...(typeof o.deathTime === "number" ? { deathTime: Math.floor(o.deathTime) } : {}),
        ticksToDecay,
        store: normalizeStore(o) ?? {},
      });
      continue;
    }
    if (o.type === "ruin") {
      if (!Number.isInteger(o.x) || !Number.isInteger(o.y) || o.x < 0 || o.x > 49 || o.y < 0 || o.y > 49) continue;
      const ticksToDecay =
        typeof o.ticksToDecay === "number" && Number.isFinite(o.ticksToDecay)
          ? Math.max(1, Math.floor(o.ticksToDecay))
          : typeof o.decayTime === "number" && typeof raw.gameTime === "number"
            ? Math.max(1, Math.floor(o.decayTime - raw.gameTime))
            : 1;
      ruins.push({
        ...(objId ? { id: objId } : {}),
        x: o.x,
        y: o.y,
        structureType: typeof o.structure?.type === "string" ? o.structure.type : typeof o.structureType === "string" ? o.structureType : "unknown",
        structureId: typeof o.structure?.id === "string" ? o.structure.id : typeof o.structureId === "string" ? o.structureId : (objId ?? ""),
        ...(typeof o.user === "string" && o.user ? { ownerId: o.user } : {}),
        ...(typeof o.destroyTime === "number" ? { destroyTime: Math.floor(o.destroyTime) } : {}),
        ticksToDecay,
        store: normalizeStore(o) ?? {},
      });
      continue;
    }
    if (o.type === "flag") {
      for (const fl of parseScreepsFlagsPayload([o], controllerOwnerId)) {
        flags.push(
          roomNameMap
            ? { ...fl, name: rewriteMappedRoomNames(fl.name, roomNameMap, { allowLetterPrefix: true }) }
            : fl,
        );
      }
      continue;
    }
    if (!IMPORTABLE_STRUCTURES.has(o.type)) continue;
    const store = normalizeStore(o, { preserveEmpty: STORE_BEARING_STRUCTURES.has(o.type) });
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

    const structName =
      typeof o.name === "string" && o.name
        ? (roomNameMap ? rewriteMappedRoomNames(o.name, roomNameMap, { allowLetterPrefix: true }) : o.name)
        : undefined;

    bpStructures.push({
      ...(objId ? { id: objId } : {}),
      structureType: o.type,
      x: o.x,
      y: o.y,
      ...(typeof o.user === "string" && o.user ? { ownerId: o.user } : {}),
      ...(typeof o.hits === "number" ? { hits: o.hits } : {}),
      ...(typeof o.hitsMax === "number" ? { hitsMax: o.hitsMax } : {}),
      ...(store ? { store } : {}),
      ...(typeof o.level === "number" ? { level: o.level } : {}),
      ...(o.type === "controller" && controllerProgress !== undefined ? { progress: controllerProgress } : {}),
      ...(structName ? { name: structName } : {}),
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
        ...(objId ? { id: objId } : {}),
        type: o.type as "rampart" | "constructedWall",
        x: o.x,
        y: o.y,
        ...(typeof o.hits === "number" ? { hits: o.hits } : {}),
        ...(o.type === "rampart" && typeof o.isPublic === "boolean" ? { isPublic: o.isPublic } : {}),
      });
    } else {
      baseStructures.push({
        ...(objId ? { id: objId } : {}),
        type: o.type,
        x: o.x,
        y: o.y,
        ...(typeof o.hits === "number" ? { hits: o.hits } : {}),
        ...(store ? { store } : {}),
        ...(o.type === "factory" && typeof o.level === "number" && Number.isInteger(o.level) ? { level: o.level } : {}),
        ...(typeof o.isPublic === "boolean" ? { isPublic: o.isPublic } : {}),
        ...(structName ? { name: structName } : {}),
        ...(safeModeAvail !== undefined ? { safeModeAvailable: safeModeAvail } : {}),
      });
    }
  }

  if (raw.flags !== undefined) {
    const parsedExtraFlags = parseScreepsFlagsPayload(raw.flags, controllerOwnerId);
    const seenFlagKeys = new Set(flags.map((f) => `${f.ownerId ?? ""}:${f.name}`));
    for (const fl of parsedExtraFlags) {
      const fk = `${fl.ownerId ?? ""}:${fl.name}`;
      if (seenFlagKeys.has(fk)) continue;
      seenFlagKeys.add(fk);
      flags.push(
        roomNameMap
          ? { ...fl, name: rewriteMappedRoomNames(fl.name, roomNameMap, { allowLetterPrefix: true }) }
          : fl,
      );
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
    ...(deposits.length > 0 ? { deposits } : {}),
    structures: bpStructures,
    ...(constructionSites.length > 0 ? { constructionSites } : {}),
    ...(resources.length > 0 ? { resources } : {}),
    ...(tombstones.length > 0 ? { tombstones } : {}),
    ...(ruins.length > 0 ? { ruins } : {}),
    ...(flags.length > 0 ? { flags } : {}),
  };

  const terrainFile: TerrainFileData = {
    room: mapId,
    terrain: raw.terrainEncoded,
  };

  const meta: Record<string, any> = {
    shard: raw.shard,
    ...(raw.gameTime !== undefined ? { gameTime: raw.gameTime } : {}),
    sources: sources.map((s) => ({ ...(s.id ? { id: s.id } : {}), x: s.x, y: s.y })),
    minerals: minerals.map((m) => ({ ...(m.id ? { id: m.id } : {}), x: m.x, y: m.y, mineralType: m.mineralType })),
    ...(controllerPos ? { controller: controllerPos } : {}),
    ...(safeModes !== undefined ? { safeModes } : {}),
    ...(Object.keys(stockSummary).length > 0 ? { stockSummary } : {}),
    ...(controllerOwnerId && !opts.neutralId ? { ownerId: controllerOwnerId } : {}),
  };

  const baseStamp: BaseStampFile = {
    room: mapId,
    rcl,
    structures: baseStructures,
    ...(opts.withCreeps
      ? {
          creeps: extractBaseStampCreeps(raw.objects ?? [], {
            ownerUserId: controllerOwnerId,
            gameTime: raw.gameTime,
            roomNameMap,
          }),
        }
      : {}),
    ...(constructionSites.length > 0 ? { constructionSites } : {}),
    ...(resources.length > 0 ? { resources } : {}),
    ...(tombstones.length > 0 ? { tombstones } : {}),
    ...(ruins.length > 0 ? { ruins } : {}),
    ...(flags.length > 0 ? { flags } : {}),
    ...(importedMemory !== undefined ? { memory: importedMemory } : {}),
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
  const outMemoryPath =
    importedMemory !== undefined && (opts.outMemoryPath || opts.outDir)
      ? opts.outMemoryPath
        ? resolve(opts.outMemoryPath)
        : join(resolve(opts.outDir!), `${mapId}-memory.json`)
      : undefined;

  if (importedMemory !== undefined) {
    if (outMemoryPath) assertIgnoredCachePath(outMemoryPath, "imported memory");
    if (outBasePath) assertIgnoredCachePath(outBasePath, "base stamp containing imported memory");
  }

  const writeJson = (target: string, data: unknown) => {
    const dir = dirname(target);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(target, JSON.stringify(data, null, 2), "utf8");
  };

  if (outBasePath) writeJson(outBasePath, baseStamp);
  if (outTerrainPath) writeJson(outTerrainPath, terrainFile);
  if (outRampartsPath && rampartOverlay) writeJson(outRampartsPath, rampartOverlay);
  if (outMemoryPath && importedMemory !== undefined) writeJson(outMemoryPath, importedMemory);

  return {
    blueprint,
    terrainFile,
    baseStamp,
    ...(rampartOverlay ? { rampartOverlay } : {}),
    ...(importedMemory !== undefined ? { memory: importedMemory } : {}),
    stockSummary,
    cachePath,
    fromCache,
    ...(outBasePath ? { outBasePath } : {}),
    ...(outRampartsPath ? { outRampartsPath } : {}),
    ...(outTerrainPath ? { outTerrainPath } : {}),
    ...(outMemoryPath ? { outMemoryPath } : {}),
  };
}

export async function importRoomFromScreeps(opts: ImportRoomOptions): Promise<ImportRoomResult> {
  const shard = opts.shard ?? "shard3";
  const serverUrl = (opts.serverUrl ?? "https://screeps.com").replace(/\/+$/, "");
  const cacheDir = opts.cacheDir ? resolve(opts.cacheDir) : resolve("sim/maps/cache");
  const cachePath = resolve(cacheDir, `${shard}_${opts.roomName}.json`);
  const memoryCachePath = resolve(cacheDir, `${shard}_memory.json`);
  const fetchFn = opts.fetchImpl ?? fetch;

  if (opts.withMemory) {
    assertIgnoredCachePath(cacheDir, "API memory cache");
    if (opts.outMemoryPath) assertIgnoredCachePath(opts.outMemoryPath, "imported memory");
    if (opts.outDir) assertIgnoredCachePath(opts.outDir, "imported room output containing memory");
    if (opts.outBasePath) assertIgnoredCachePath(opts.outBasePath, "base stamp containing memory");
  }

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

  const loadMemoryCache = (): Record<string, any> | undefined => {
    if (!existsSync(memoryCachePath)) return undefined;
    const parsed = JSON.parse(readFileSync(memoryCachePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
  };

  // Strictly read API token from process.env.SCREEPS_TOKEN; never log, return, or persist it.
  const token = process.env.SCREEPS_TOKEN?.trim();
  const headers: Record<string, string> = token ? { "X-Token": token } : {};

  const fetchOrLoadMemory = async (): Promise<Record<string, any> | undefined> => {
    if (!opts.withMemory) return undefined;
    if (opts.offline) {
      const mem = loadMemoryCache();
      if (!mem) {
        throw new Error(`Offline mode: no cached account memory found at ${memoryCachePath}`);
      }
      return mem;
    }
    const memUrl = `${serverUrl}/api/user/memory?shard=${encodeURIComponent(shard)}`;
    const memRes = await fetchFn(memUrl, { headers });
    if (!memRes.ok) {
      const cachedMem = loadMemoryCache();
      if (cachedMem) return cachedMem;
      throw new Error(`HTTP ${memRes.status} fetching /api/user/memory`);
    }
    const memJson = await memRes.json();
    const decoded = decodeScreepsMemoryPayload(memJson?.data ?? memJson);
    writeFileSync(memoryCachePath, JSON.stringify(decoded, null, 2), "utf8");
    return decoded;
  };

  if (opts.offline) {
    const cached = loadCache();
    if (!cached) {
      throw new Error(`Offline mode: no cached room payload found at ${cachePath}`);
    }
    const mem = opts.withMemory ? await fetchOrLoadMemory() : undefined;
    return buildOutputs(cached, opts, cachePath, true, mem);
  }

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
    let rawFlags: any = undefined;
    try {
      const objUrl = `${serverUrl}/api/game/room-objects?room=${encodeURIComponent(opts.roomName)}&shard=${encodeURIComponent(shard)}`;
      const objRes = await fetchFn(objUrl, { headers });
      if (objRes.ok) {
        const objData = await objRes.json();
        if (Array.isArray(objData?.objects)) {
          objects = objData.objects;
        }
        if (objData?.flags !== undefined) {
          rawFlags = objData.flags;
        }
      }
    } catch {
      // Terrain alone is still usable if room-objects endpoint fails or requires auth.
    }

    let gameTime: number | undefined;
    try {
      const timeUrl = `${serverUrl}/api/game/time?shard=${encodeURIComponent(shard)}`;
      const timeRes = await fetchFn(timeUrl, { headers });
      if (timeRes.ok) {
        const timeData = await timeRes.json();
        if (typeof timeData?.time === "number" && Number.isInteger(timeData.time) && timeData.time >= 1) {
          gameTime = timeData.time;
        }
      }
    } catch {
      // Optional; leave gameTime undefined if unavailable.
    }

    const importedMemory = await fetchOrLoadMemory();
    const raw: RawCachedRoom = {
      roomName: opts.roomName,
      shard,
      terrainEncoded,
      objects,
      ...(rawFlags !== undefined ? { flags: rawFlags } : {}),
      ...(gameTime !== undefined ? { gameTime } : {}),
    };
    writeFileSync(cachePath, JSON.stringify(raw, null, 2), "utf8");
    return buildOutputs(raw, opts, cachePath, false, importedMemory);
  } catch (err: any) {
    const cached = loadCache();
    if (cached) {
      const mem = opts.withMemory ? loadMemoryCache() : undefined;
      return buildOutputs(cached, opts, cachePath, true, mem);
    }
    throw new Error(
      `Failed to import ${opts.roomName} (${shard}) from ${serverUrl}: ${err?.message ?? err}. No local cache at ${cachePath}.`,
    );
  }
}
