// sim/maps/mapImporter.ts — Imports an N×N neutral map section from Screeps HTTP API
// with permanent terrain caching, dated object caching, rate limiting, resume, offline support,
// neutral sector coordinate shifting, and partial map loading with closed omitted edges.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { classifyRoomType, formatRoomName, parseRoomName } from "../engine/coords.ts";
import {
  closeEdgesToMissingNeighbors,
  type BlueprintConstructionSite,
  type BlueprintFlag,
  type BlueprintResource,
  type BlueprintRuin,
  type BlueprintStructure,
  type BlueprintTombstone,
  type RoomBlueprint,
} from "./mapGenerator.ts";
import type { BaseStampCreepInput, BaseStampFile, BaseStampStructureInput, RampartOverlayFile, RampartOverlayStructureInput } from "./baseStamp.ts";
import {
  assertIgnoredCachePath,
  decodeScreepsMemoryPayload,
  EMBEDDED_ROOM_NAME_RE,
  extractBaseStampCreeps,
  normalizeStore,
  parseScreepsFlagsPayload,
  rewriteMappedRoomNames,
  sanitizeNameForNeutralRoomSet,
  STORE_BEARING_STRUCTURES,
} from "./roomImporter.ts";

export interface MemoryIdCheckReport {
  totalInMemory: number;
  foundInWorld: number;
  missingFromWorld: number;
  missingSample: string[];
  missingPaths: Array<{ id: string; path: string }>;
  outsideIdsDropped?: number;
}

export const HEX_OBJECT_ID_RE = /(?<![0-9a-fA-F])([0-9a-f]{24})(?![0-9a-fA-F])/g;
const EXACT_HEX_OBJECT_ID_RE = /^[0-9a-f]{24}$/;

/**
 * Collects distinct 24-character lowercase hexadecimal Screeps object IDs mapped to their
 * first-seen JSON path from any JSON value.
 */
export function findHexIdsWithPathsInObject(data: unknown): Map<string, string> {
  const idPaths = new Map<string, string>();
  const scanStr = (s: string, path: string) => {
    HEX_OBJECT_ID_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = HEX_OBJECT_ID_RE.exec(s)) !== null) {
      if (!idPaths.has(m[1])) idPaths.set(m[1], path);
    }
  };
  const walk = (val: unknown, path: string) => {
    if (typeof val === "string") {
      scanStr(val, path);
    } else if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) walk(val[i], `${path}[${i}]`);
    } else if (val && typeof val === "object") {
      for (const [k, v] of Object.entries(val as Record<string, any>)) {
        const nextPath = path ? `${path}.${k}` : k;
        scanStr(k, nextPath);
        walk(v, nextPath);
      }
    }
  };
  walk(data, "Memory");
  return idPaths;
}

/**
 * Collects distinct 24-character lowercase hexadecimal Screeps object IDs from any JSON value.
 */
export function findHexIdsInObject(data: unknown): Set<string> {
  return new Set(findHexIdsWithPathsInObject(data).keys());
}

/**
 * Scans cached room object JSON files outside `importedRealRooms` under `apiCacheDir/objects/`
 * and returns their object IDs, excluding any ID present in `worldIds` so entities that moved
 * into the imported grid are never stripped.
 */
export function collectOutsideGridCachedObjectIds(
  apiCacheDir: string,
  importedRealRooms: ReadonlySet<string>,
  worldIds?: ReadonlySet<string>,
): Set<string> {
  const outsideIds = new Set<string>();
  const objDir = join(apiCacheDir, "objects");
  if (!existsSync(objDir)) return outsideIds;
  const files = readdirSync(objDir).filter((f) => f.endsWith(".json")).sort();
  const maybeAdd = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const id = raw.trim();
    if (!EXACT_HEX_OBJECT_ID_RE.test(id)) return;
    if (worldIds && worldIds.has(id)) return;
    outsideIds.add(id);
  };
  for (const file of files) {
    let data: any;
    try {
      data = JSON.parse(readFileSync(join(objDir, file), "utf8"));
    } catch {
      continue;
    }
    const roomName =
      typeof data?.roomName === "string" && EXACT_ROOM_NAME_RE.test(data.roomName)
        ? data.roomName
        : file.slice(0, -5);
    if (!EXACT_ROOM_NAME_RE.test(roomName) || importedRealRooms.has(roomName)) continue;
    if (Array.isArray(data.objects)) {
      for (const obj of data.objects) {
        if (!obj || typeof obj !== "object") continue;
        maybeAdd(obj._id);
        maybeAdd(obj.id);
      }
    }
    if (Array.isArray(data.flags)) {
      for (const fl of data.flags) {
        if (!fl || typeof fl !== "object") continue;
        maybeAdd(fl._id);
        maybeAdd(fl.id);
      }
    }
  }
  return outsideIds;
}

function hasHexIdInSet(raw: string, idSet: ReadonlySet<string>): boolean {
  if (!raw || idSet.size === 0) return false;
  HEX_OBJECT_ID_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HEX_OBJECT_ID_RE.exec(raw)) !== null) {
    if (idSet.has(m[1])) return true;
  }
  return false;
}

function objectHasDirectOutsideId(obj: Record<string, any>, idSet: ReadonlySet<string>): boolean {
  for (const [k, v] of Object.entries(obj)) {
    if (hasHexIdInSet(k, idSet)) return true;
    if (typeof v === "string" && hasHexIdInSet(v, idSet)) return true;
  }
  return false;
}

export type ObjectsForMode = "owned" | "all" | "none";

export interface ImportMapCallPlan {
  size: number;
  totalRooms: number;
  objectsFor: ObjectsForMode;
  offline: boolean;
  refresh: boolean;
  terrainCachedLocal: number;
  terrainCachedShared: number;
  terrainToFetch: number;
  authMeCall: number;
  userRoomsCall: number;
  ownedRoomsKnown: number | null;
  ownedRoomsInGrid: number | null;
  objectsCached: number;
  objectsToFetchMin: number;
  objectsToFetchMax: number;
  timeCallMin: number;
  timeCallMax: number;
  memoryCall: number;
  totalCallsMin: number;
  totalCallsMax: number;
}

function fmtRange(min: number, max: number): string {
  return min === max ? String(min) : `${min}..${max}`;
}

export function formatImportCallPlan(plan: ImportMapCallPlan): string {
  const parts = [
    `Import plan (${plan.size}x${plan.size}, ${plan.totalRooms} rooms, objectsFor=${plan.objectsFor}${plan.offline ? ", offline" : ""}${plan.refresh ? ", refresh" : ""}):`,
    `  terrain: fetch=${plan.terrainToFetch}, localCache=${plan.terrainCachedLocal}, sharedCache=${plan.terrainCachedShared}`,
    `  objects: fetch=${fmtRange(plan.objectsToFetchMin, plan.objectsToFetchMax)}, cached=${plan.objectsCached}${plan.ownedRoomsInGrid !== null ? ` (ownedInGrid=${plan.ownedRoomsInGrid}${plan.ownedRoomsKnown !== null ? `/${plan.ownedRoomsKnown}` : ""})` : ""}`,
    `  other: auth/me=${plan.authMeCall}, user/rooms=${plan.userRoomsCall}, time=${fmtRange(plan.timeCallMin, plan.timeCallMax)}, memory=${plan.memoryCall}`,
    `  total API calls: ${fmtRange(plan.totalCallsMin, plan.totalCallsMax)}`,
  ];
  return parts.join("\n");
}

export interface ImportMapOptions {
  center: string;
  size?: number;
  shard?: string;
  serverUrl?: string;
  neutralId?: string;
  outDir?: string;
  apiCacheDir?: string;
  terrainCacheDir?: string;
  sharedTerrainCacheDir?: string | null;
  objectsFor?: ObjectsForMode;
  dryRun?: boolean;
  onPlan?: (plan: ImportMapCallPlan) => void;
  rateMs?: number;
  splitRamparts?: boolean;
  withForeign?: boolean;
  withCreeps?: boolean;
  withMemory?: boolean;
  memoryMode?: "strip" | "keys";
  memoryKeys?: string[];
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
  deposits?: RoomBlueprint["deposits"];
  structures: BlueprintStructure[];
  constructionSites?: BlueprintConstructionSite[];
  resources?: BlueprintResource[];
  tombstones?: BlueprintTombstone[];
  ruins?: BlueprintRuin[];
  flags?: BlueprintFlag[];
  creeps?: BaseStampCreepInput[];
  controller?: {
    id?: string;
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
  objectsGameTime?: number;
}

export interface ImportedMapManifest {
  schemaVersion: 1;
  mapId: string;
  shard: string;
  center: string;
  size: number;
  withForeign: boolean;
  objectsFor?: ObjectsForMode;
  gameTime?: number;
  selfRooms: string[];
  foreignOwners: string[];
  memoryFile?: string;
  memoryMode?: "strip" | "keys";
  memoryKeys?: string[];
  rooms: Record<string, ImportedMapRoomEntry>;
}

export interface ImportMapResult {
  manifest: ImportedMapManifest;
  outDir: string;
  manifestPath: string;
  apiCacheDir: string;
  memoryPath?: string;
  memoryIdCheck?: MemoryIdCheckReport;
  warnings?: string[];
  apiCalls: number;
  roomsImported: number;
  plan?: ImportMapCallPlan;
  dryRun?: boolean;
  terrainCached?: number;
  terrainReusedFromShared?: number;
  objectsSkipped?: number;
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
  mapCreeps: Array<{ roomName: string; ownerId: string; creep: BaseStampCreepInput }>;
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

const PLAYER_COLLECTION_KEYS = new Set([
  "allies",
  "ally",
  "enemies",
  "enemy",
  "hostiles",
  "hostile",
  "hostileplayers",
  "players",
  "users",
  "friends",
  "whitelist",
  "blacklist",
  "diplomacy",
  "standings",
  "reputation",
  "treaties",
  "treaty",
  "nap",
  "naps",
  "nonaggression",
  "avoidplayers",
  "ignoreplayers",
  "trusted",
  "traders",
  "alliances",
  "coalition",
  "opponents",
  "rivals",
  "kos",
  "killonsight",
  "neutrals",
  "friendlyplayers",
]);

const PLAYER_COLLECTION_STRUCTURAL_KEYS = new Set([
  "allies",
  "ally",
  "enemies",
  "enemy",
  "hostiles",
  "hostile",
  "friends",
  "neutrals",
  "players",
  "users",
  "rooms",
  "updated",
  "lastupdated",
  "tick",
  "time",
  "version",
  "ttl",
  "enabled",
  "config",
  "settings",
  "history",
  "log",
  "logs",
  "events",
  "stats",
  "scores",
  "default",
  "self",
  "me",
  "meta",
  "whitelist",
  "blacklist",
  "diplomacy",
  "standings",
  "reputation",
  "treaties",
  "nap",
  "naps",
  "alliances",
  "coalition",
  "opponents",
  "rivals",
  "kos",
  "notes",
  "note",
  "status",
  "reason",
  "level",
  "score",
  "trust",
  "lastseen",
  "expire",
  "expires",
  "until",
]);

const PLAYER_SCALAR_KEYS = new Set([
  "owner",
  "username",
  "player",
  "playername",
  "ownername",
  "reservedby",
  "reserver",
  "signedby",
  "attacker",
  "hostileowner",
  "sender",
  "recipient",
]);

const RESERVED_PLAYER_NAMES = new Set([
  "Invader",
  "Source Keeper",
  "self",
  "none",
  "unowned",
  "neutral",
  "npc",
  "unknown",
]);

const EXACT_ROOM_NAME_RE = /^[WE]\d{1,3}[NS]\d{1,3}$/;
const ANON_PLAYER_RE = /^(?:player|foreign)_\d+$/;

function normKey(k: string): string {
  return k.toLowerCase().replace(/[_-]/g, "");
}

function isCandidatePlayerName(val: string, myUsername?: string): boolean {
  const s = val.trim();
  if (!s || s.length < 2) return false;
  if (RESERVED_PLAYER_NAMES.has(s) || RESERVED_PLAYER_NAMES.has(s.toLowerCase())) return false;
  if (myUsername && s === myUsername) return false;
  if (EXACT_ROOM_NAME_RE.test(s)) return false;
  if (ANON_PLAYER_RE.test(s)) return false;
  if (/^\d+$/.test(s)) return false;
  return true;
}

function hasRoomTokenOutsideSet(raw: string, allowedRooms: ReadonlySet<string>): boolean {
  if (!raw) return false;
  EMBEDDED_ROOM_NAME_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = EMBEDDED_ROOM_NAME_RE.exec(raw)) !== null) {
    if (!allowedRooms.has(m[1])) return true;
  }
  return false;
}

function objectHasDirectUnimportedRoom(
  obj: Record<string, any>,
  realRoomsSet: ReadonlySet<string>,
): boolean {
  for (const v of Object.values(obj)) {
    if (typeof v === "string" && hasRoomTokenOutsideSet(v, realRoomsSet)) {
      return true;
    }
  }
  if (
    obj.pos &&
    typeof obj.pos === "object" &&
    !Array.isArray(obj.pos) &&
    typeof obj.pos.roomName === "string" &&
    hasRoomTokenOutsideSet(obj.pos.roomName, realRoomsSet)
  ) {
    return true;
  }
  return false;
}

/**
 * Scans an arbitrary JSON-compatible value for room names outside `allowedNeutralRooms`
 * (and optionally any real room name inside `forbiddenRealRooms`).
 */
export function findUnimportedRoomsInObject(
  data: unknown,
  allowedNeutralRooms: ReadonlySet<string>,
  forbiddenRealRooms?: ReadonlySet<string>,
): Array<{ path: string; room: string }> {
  const leaks: Array<{ path: string; room: string }> = [];
  let forbiddenRe: RegExp | null = null;
  if (forbiddenRealRooms && forbiddenRealRooms.size > 0) {
    const sorted = Array.from(forbiddenRealRooms).filter(Boolean).sort((a, b) => b.length - a.length);
    if (sorted.length > 0) {
      const escaped = sorted.map((r) => r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
      forbiddenRe = new RegExp(`(?<![0-9])(${escaped})(?![0-9])`, "g");
    }
  }

  const checkString = (s: string, path: string): void => {
    if (!s || leaks.length >= 200) return;
    EMBEDDED_ROOM_NAME_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = EMBEDDED_ROOM_NAME_RE.exec(s)) !== null) {
      const token = m[1];
      if (!allowedNeutralRooms.has(token)) {
        leaks.push({ path, room: token });
        if (leaks.length >= 200) return;
      }
    }
    if (forbiddenRe) {
      forbiddenRe.lastIndex = 0;
      let fm: RegExpExecArray | null;
      while ((fm = forbiddenRe.exec(s)) !== null) {
        const token = fm[1];
        if (!allowedNeutralRooms.has(token)) {
          leaks.push({ path, room: token });
          if (leaks.length >= 200) return;
        }
      }
    }
  };

  const walk = (val: unknown, path: string): void => {
    if (leaks.length >= 200) return;
    if (typeof val === "string") {
      checkString(val, path);
    } else if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) {
        walk(val[i], `${path}[${i}]`);
      }
    } else if (val && typeof val === "object") {
      for (const [k, v] of Object.entries(val as Record<string, any>)) {
        checkString(k, `${path}{key:${k}}`);
        walk(v, path ? `${path}.${k}` : k);
      }
    }
  };

  walk(data, "Memory");
  return leaks;
}

/**
 * Throws if any room name outside `allowedNeutralRooms` (or inside `forbiddenRealRooms`)
 * remains anywhere in `sanitized`.
 */
export function assertNoUnimportedRoomsInMemory(
  sanitized: Record<string, any>,
  allowedNeutralRooms: ReadonlySet<string>,
  forbiddenRealRooms?: ReadonlySet<string>,
  label = "memory.json",
): void {
  const leaks = findUnimportedRoomsInObject(sanitized, allowedNeutralRooms, forbiddenRealRooms);
  if (leaks.length === 0) return;
  const sample = leaks
    .slice(0, 10)
    .map((l) => `${l.room} at ${l.path}`)
    .join(", ");
  throw new Error(
    `Refusing to publish ${label}: found ${leaks.length} unimported room reference(s) outside the neutral grid (${sample})`,
  );
}

export function sanitizeImportedMapMemory(
  rawMemory: Record<string, any>,
  realToNeutralMap: Map<string, string>,
  opts?: {
    withCreeps?: boolean;
    importedCreepNames?: ReadonlySet<string>;
    rawToNeutralCreepName?: ReadonlyMap<string, string>;
    rawToNeutralSpawnName?: ReadonlyMap<string, string>;
    rawToNeutralFlagName?: ReadonlyMap<string, string>;
    memoryMode?: "strip" | "keys";
    memoryKeys?: ReadonlyArray<string>;
    myUsername?: string;
    knownForeignUsernames?: ReadonlyArray<string>;
    outsideObjectIds?: ReadonlySet<string>;
    stats?: { outsideIdsDropped: number };
  },
): Record<string, any> {
  const mode = opts?.memoryMode ?? (opts?.memoryKeys && opts.memoryKeys.length > 0 ? "keys" : "strip");
  if (mode !== "strip" && mode !== "keys") {
    throw new Error(`Invalid memoryMode '${String(mode)}': expected 'strip' or 'keys'`);
  }
  const hasAllowList = Array.isArray(opts?.memoryKeys) && opts.memoryKeys.length > 0;
  if (mode === "keys" && !hasAllowList) {
    throw new Error("memoryMode 'keys' requires a non-empty allow-list of top-level keys (--memory-keys a,b,c)");
  }
  const allowKeySet = hasAllowList ? new Set(opts!.memoryKeys!.map((k) => k.trim()).filter(Boolean)) : null;

  const realRoomsSet = new Set<string>(realToNeutralMap.keys());
  const topEntries = Object.entries(rawMemory ?? {}).filter(([k]) => !allowKeySet || allowKeySet.has(k));

  // Pass 1: Collect player usernames (own -> "self", foreign -> "player_1", "player_2", ...).
  const playerNameMap = new Map<string, string>();
  const myUsername = opts?.myUsername?.trim() || "";
  if (myUsername) {
    playerNameMap.set(myUsername, "self");
  }
  let nextPlayerIdx = 1;
  const assignPlayer = (name: string): void => {
    const clean = name.trim();
    if (!isCandidatePlayerName(clean, myUsername) || playerNameMap.has(clean)) return;
    playerNameMap.set(clean, `player_${nextPlayerIdx++}`);
  };
  if (opts?.knownForeignUsernames) {
    const sortedKnown = Array.from(new Set(opts.knownForeignUsernames.map((u) => u.trim()).filter(Boolean))).sort();
    for (const u of sortedKnown) assignPlayer(u);
  }

  const discoveredPlayers = new Set<string>();
  const recordDiscoveredPlayer = (raw: string): void => {
    const clean = raw.trim();
    if (!isCandidatePlayerName(clean, myUsername) || playerNameMap.has(clean)) return;
    discoveredPlayers.add(clean);
  };
  const collectPlayersWalk = (val: any, inPlayerCollection: boolean): void => {
    if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === "string") {
          if (inPlayerCollection) recordDiscoveredPlayer(item);
        } else if (item && typeof item === "object") {
          collectPlayersWalk(item, inPlayerCollection);
        }
      }
      return;
    }
    if (!val || typeof val !== "object") return;
    for (const [k, v] of Object.entries(val)) {
      const nk = normKey(k);
      const isColKey = PLAYER_COLLECTION_KEYS.has(nk);
      const isScalarKey = PLAYER_SCALAR_KEYS.has(nk);
      if (isScalarKey && typeof v === "string") {
        recordDiscoveredPlayer(v);
      }
      if (inPlayerCollection && !isColKey && !PLAYER_COLLECTION_STRUCTURAL_KEYS.has(nk) && !EXACT_ROOM_NAME_RE.test(k)) {
        recordDiscoveredPlayer(k);
      }
      if (v && typeof v === "object") {
        collectPlayersWalk(v, isColKey || (inPlayerCollection && PLAYER_COLLECTION_STRUCTURAL_KEYS.has(nk)));
      } else if (isColKey && typeof v === "string") {
        recordDiscoveredPlayer(v);
      }
    }
  };
  for (const [k, v] of topEntries) {
    const nk = normKey(k);
    if (k === "rooms" || k === "creeps" || k === "spawns" || k === "flags") {
      if (v && typeof v === "object") collectPlayersWalk(v, false);
    } else if (PLAYER_COLLECTION_KEYS.has(nk)) {
      collectPlayersWalk(v, true);
    } else if (PLAYER_SCALAR_KEYS.has(nk) && typeof v === "string") {
      recordDiscoveredPlayer(v);
    } else if (v && typeof v === "object") {
      collectPlayersWalk(v, false);
    }
  }
  for (const name of Array.from(discoveredPlayers).sort()) {
    assignPlayer(name);
  }

  const playerNamesForBoundaryReplace = Array.from(playerNameMap.keys())
    .filter((n) => n.length >= 3)
    .sort((a, b) => b.length - a.length);
  const playerRe =
    playerNamesForBoundaryReplace.length > 0
      ? new RegExp(
          `(?<![A-Za-z0-9_])(${playerNamesForBoundaryReplace.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![A-Za-z0-9_])`,
          "g",
        )
      : null;

  const rewriteCleanStr = (raw: string): string => {
    const exactPlayer = playerNameMap.get(raw);
    if (exactPlayer) return exactPlayer;
    let out = rewriteMappedRoomNames(raw, realToNeutralMap);
    if (playerRe) {
      out = out.replace(playerRe, (match) => playerNameMap.get(match) ?? match);
    }
    return out;
  };

  const outsideIds = opts?.outsideObjectIds;
  const stats = opts?.stats;
  const dropOutsideId = () => {
    if (stats) stats.outsideIdsDropped++;
  };

  // Pass 2: Drop unimported room keys/values/array items & outside cached object IDs, rewrite mapped rooms & player names.
  const sanitizeValue = (val: any): any => {
    if (typeof val === "string") {
      return rewriteCleanStr(val);
    }
    if (Array.isArray(val)) {
      const next: any[] = [];
      for (const item of val) {
        if (typeof item === "string" && hasRoomTokenOutsideSet(item, realRoomsSet)) {
          continue;
        }
        if (item && typeof item === "object" && !Array.isArray(item) && objectHasDirectUnimportedRoom(item, realRoomsSet)) {
          continue;
        }
        if (outsideIds && outsideIds.size > 0) {
          if (typeof item === "string" && hasHexIdInSet(item, outsideIds)) {
            dropOutsideId();
            continue;
          }
          if (item && typeof item === "object" && !Array.isArray(item) && objectHasDirectOutsideId(item, outsideIds)) {
            dropOutsideId();
            continue;
          }
        }
        next.push(sanitizeValue(item));
      }
      return next;
    }
    if (val && typeof val === "object") {
      const next: Record<string, any> = {};
      for (const [k, v] of Object.entries(val)) {
        if (hasRoomTokenOutsideSet(k, realRoomsSet)) continue;
        if (typeof v === "string" && hasRoomTokenOutsideSet(v, realRoomsSet)) continue;
        if (outsideIds && outsideIds.size > 0) {
          if (hasHexIdInSet(k, outsideIds) || (typeof v === "string" && hasHexIdInSet(v, outsideIds))) {
            dropOutsideId();
            continue;
          }
        }
        const cleanKey = playerNameMap.get(k) ?? rewriteCleanStr(k);
        next[cleanKey] = sanitizeValue(v);
      }
      return next;
    }
    return val;
  };

  const out: Record<string, any> = {};
  for (const [k, v] of topEntries) {
    if (k === "rooms") {
      const roomsOut: Record<string, any> = {};
      if (v && typeof v === "object" && !Array.isArray(v)) {
        for (const [rk, rv] of Object.entries(v)) {
          const neutral = realToNeutralMap.get(rk);
          if (!neutral) continue;
          roomsOut[neutral] = sanitizeValue(rv);
        }
      }
      out.rooms = roomsOut;
    } else if (k === "creeps") {
      const creepsOut: Record<string, any> = {};
      if (opts?.withCreeps && v && typeof v === "object" && !Array.isArray(v)) {
        const hasAnyMap = Boolean(
          (opts.rawToNeutralCreepName && opts.rawToNeutralCreepName.size > 0) ||
            (opts.importedCreepNames && opts.importedCreepNames.size > 0),
        );
        if (hasAnyMap) {
          for (const [ck, cv] of Object.entries(v)) {
            let finalName = opts.rawToNeutralCreepName?.get(ck);
            if (!finalName && opts.importedCreepNames) {
              const rw = rewriteMappedRoomNames(ck, realToNeutralMap, { allowLetterPrefix: true });
              if (opts.importedCreepNames.has(rw)) finalName = rw;
            }
            if (!finalName) continue;
            creepsOut[finalName] = sanitizeValue(cv);
          }
        }
      }
      out.creeps = creepsOut;
    } else if (k === "spawns" || k === "flags") {
      const nameMap = k === "spawns" ? opts?.rawToNeutralSpawnName : opts?.rawToNeutralFlagName;
      const objOut: Record<string, any> = {};
      if (v && typeof v === "object" && !Array.isArray(v)) {
        for (const [ek, ev] of Object.entries(v)) {
          const mapped = nameMap?.get(ek);
          if (mapped) {
            objOut[mapped] = sanitizeValue(ev);
          } else if (!hasRoomTokenOutsideSet(ek, realRoomsSet)) {
            if (outsideIds && outsideIds.size > 0 && hasHexIdInSet(ek, outsideIds)) {
              dropOutsideId();
              continue;
            }
            const cleanKey = playerNameMap.get(ek) ?? rewriteCleanStr(ek);
            objOut[cleanKey] = sanitizeValue(ev);
          }
        }
      }
      out[k] = objOut;
    } else {
      if (hasRoomTokenOutsideSet(k, realRoomsSet)) continue;
      if (typeof v === "string" && hasRoomTokenOutsideSet(v, realRoomsSet)) continue;
      if (outsideIds && outsideIds.size > 0) {
        if (hasHexIdInSet(k, outsideIds) || (typeof v === "string" && hasHexIdInSet(v, outsideIds))) {
          dropOutsideId();
          continue;
        }
      }
      const cleanKey = playerNameMap.get(k) ?? rewriteCleanStr(k);
      out[cleanKey] = sanitizeValue(v);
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
  const dryRun = Boolean(opts.dryRun);
  const objectsFor: ObjectsForMode = opts.objectsFor ?? "all";
  if (objectsFor !== "owned" && objectsFor !== "all" && objectsFor !== "none") {
    throw new Error(`Invalid objectsFor '${String(objectsFor)}': expected 'owned', 'all', or 'none'`);
  }
  const fetchFn = opts.fetchImpl ?? fetch;

  const memoryKeys = opts.memoryKeys?.map((k) => k.trim()).filter(Boolean);
  const memoryMode: "strip" | "keys" | undefined =
    opts.memoryMode ?? (memoryKeys && memoryKeys.length > 0 ? "keys" : opts.withMemory ? "strip" : undefined);
  if (memoryMode !== undefined && memoryMode !== "strip" && memoryMode !== "keys") {
    throw new Error(`Invalid memory mode '${String(memoryMode)}': expected 'strip' or 'keys'`);
  }
  if (memoryMode === "keys" && (!memoryKeys || memoryKeys.length === 0)) {
    throw new Error("Memory mode 'keys' requires a non-empty allow-list (--memory-keys a,b,c)");
  }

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
  const localTerrainCacheDir = join(apiCacheDir, "terrain");
  const objectsCacheDir = join(apiCacheDir, "objects");
  const explicitTerrainCacheDir = opts.terrainCacheDir ? resolve(opts.terrainCacheDir) : undefined;
  if (explicitTerrainCacheDir) {
    assertIgnoredCachePath(explicitTerrainCacheDir, "terrain cache");
  }
  const resolvedTmp = resolve(tmpdir());
  const isTmpApiCache =
    apiCacheDir === resolvedTmp ||
    apiCacheDir.startsWith(`${resolvedTmp}/`) ||
    apiCacheDir.startsWith(`${resolvedTmp}\\`);
  const sharedTerrainCacheDir =
    opts.sharedTerrainCacheDir === undefined
      ? !isTmpApiCache
        ? resolve(join(".sim-cache", "screeps-api", shard, "terrain"))
        : undefined
      : opts.sharedTerrainCacheDir
        ? resolve(opts.sharedTerrainCacheDir)
        : undefined;
  if (opts.sharedTerrainCacheDir) {
    assertIgnoredCachePath(sharedTerrainCacheDir!, "shared terrain cache");
  }
  const legacyRoomCacheDir =
    opts.sharedTerrainCacheDir === undefined && !isTmpApiCache ? resolve("sim/maps/cache") : undefined;

  const readTerrainIfValid = (filePath: string): string | null => {
    if (!existsSync(filePath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8"));
      if (parsed?.shard !== undefined && parsed.shard !== shard) return null;
      if (typeof parsed?.terrainEncoded === "string" && parsed.terrainEncoded.length >= 2500) {
        return parsed.terrainEncoded;
      }
    } catch {
      return null;
    }
    return null;
  };

  const findCachedTerrain = (
    realName: string,
  ): { path: string; source: "local" | "shared"; terrainEncoded: string } | null => {
    const localPath = join(localTerrainCacheDir, `${realName}.json`);
    const localHit = readTerrainIfValid(localPath);
    if (localHit) return { path: localPath, source: "local", terrainEncoded: localHit };

    if (explicitTerrainCacheDir && explicitTerrainCacheDir !== localTerrainCacheDir) {
      const p = join(explicitTerrainCacheDir, `${realName}.json`);
      const hit = readTerrainIfValid(p);
      if (hit) return { path: p, source: "shared", terrainEncoded: hit };
    }
    if (
      sharedTerrainCacheDir &&
      sharedTerrainCacheDir !== localTerrainCacheDir &&
      sharedTerrainCacheDir !== explicitTerrainCacheDir
    ) {
      const p = join(sharedTerrainCacheDir, `${realName}.json`);
      const hit = readTerrainIfValid(p);
      if (hit) return { path: p, source: "shared", terrainEncoded: hit };
    }
    if (legacyRoomCacheDir) {
      const p = join(legacyRoomCacheDir, `${shard}_${realName}.json`);
      const hit = readTerrainIfValid(p);
      if (hit) return { path: p, source: "shared", terrainEncoded: hit };
    }
    return null;
  };

  const parseOwnedRoomsForShard = (data: any): Set<string> => {
    const set = new Set<string>();
    if (Array.isArray(data?.shards?.[shard])) {
      for (const r of data.shards[shard]) {
        if (typeof r === "string" && r) set.add(r);
      }
    } else if (Array.isArray(data?.rooms)) {
      for (const r of data.rooms) {
        if (typeof r === "string" && r) set.add(r);
      }
    }
    return set;
  };

  const scanCachedOwnedRooms = (userId: string): Set<string> => {
    const found = new Set<string>();
    if (!existsSync(objectsCacheDir)) return found;
    for (const cell of grid) {
      const oPath = join(objectsCacheDir, `${cell.realName}.json`);
      if (!existsSync(oPath)) continue;
      try {
        const cachedO = JSON.parse(readFileSync(oPath, "utf8"));
        const objs = Array.isArray(cachedO?.objects) ? cachedO.objects : [];
        const ctrl = objs.find((o: any) => o && o.type === "controller");
        if (ctrl && ctrl.user === userId) found.add(cell.realName);
      } catch {
        // ignore unreadable cache file
      }
    }
    return found;
  };

  const computeCallPlan = (planOpts: {
    ownedRoomsSet?: Set<string>;
    authMeCall: number;
    userRoomsCall: number;
    memoryCall: number;
  }): ImportMapCallPlan => {
    let terrainCachedLocal = 0;
    let terrainCachedShared = 0;
    let terrainToFetch = 0;
    for (const cell of grid) {
      const hit = findCachedTerrain(cell.realName);
      if (hit?.source === "local") terrainCachedLocal++;
      else if (hit?.source === "shared") terrainCachedShared++;
      else terrainToFetch++;
    }

    let ownedRoomsKnown: number | null = null;
    let ownedRoomsInGrid: number | null = null;
    let objectsCached = 0;
    let objectsToFetchMin = 0;
    let objectsToFetchMax = 0;

    if (objectsFor === "all") {
      let uncached = 0;
      for (const cell of grid) {
        const oPath = join(objectsCacheDir, `${cell.realName}.json`);
        if (existsSync(oPath) && (!refresh || offline)) objectsCached++;
        else uncached++;
      }
      objectsToFetchMin = offline ? 0 : uncached;
      objectsToFetchMax = offline ? 0 : uncached;
    } else if (objectsFor === "owned") {
      if (planOpts.ownedRoomsSet) {
        ownedRoomsKnown = planOpts.ownedRoomsSet.size;
        let inGrid = 0;
        let uncachedOwned = 0;
        for (const cell of grid) {
          if (!planOpts.ownedRoomsSet.has(cell.realName)) continue;
          inGrid++;
          const oPath = join(objectsCacheDir, `${cell.realName}.json`);
          if (existsSync(oPath) && (!refresh || offline)) objectsCached++;
          else uncachedOwned++;
        }
        ownedRoomsInGrid = inGrid;
        objectsToFetchMin = offline ? 0 : uncachedOwned;
        objectsToFetchMax = offline ? 0 : uncachedOwned;
      } else {
        let uncached = 0;
        for (const cell of grid) {
          const oPath = join(objectsCacheDir, `${cell.realName}.json`);
          if (existsSync(oPath) && (!refresh || offline)) objectsCached++;
          else uncached++;
        }
        objectsToFetchMin = 0;
        objectsToFetchMax = offline ? 0 : uncached;
      }
    }

    const timeCallMin = !offline && (objectsToFetchMin > 0 || planOpts.memoryCall > 0) ? 1 : 0;
    const timeCallMax = !offline && (objectsToFetchMax > 0 || planOpts.memoryCall > 0) ? 1 : 0;
    const netTerrain = offline ? 0 : terrainToFetch;
    const totalCallsMin =
      planOpts.authMeCall + planOpts.userRoomsCall + netTerrain + objectsToFetchMin + timeCallMin + planOpts.memoryCall;
    const totalCallsMax =
      planOpts.authMeCall + planOpts.userRoomsCall + netTerrain + objectsToFetchMax + timeCallMax + planOpts.memoryCall;

    return {
      size,
      totalRooms: grid.length,
      objectsFor,
      offline,
      refresh,
      terrainCachedLocal,
      terrainCachedShared,
      terrainToFetch,
      authMeCall: planOpts.authMeCall,
      userRoomsCall: planOpts.userRoomsCall,
      ownedRoomsKnown,
      ownedRoomsInGrid,
      objectsCached,
      objectsToFetchMin,
      objectsToFetchMax,
      timeCallMin,
      timeCallMax,
      memoryCall: planOpts.memoryCall,
      totalCallsMin,
      totalCallsMax,
    };
  };

  // Token read strictly from process.env.SCREEPS_TOKEN; never logged or persisted.
  const token = process.env.SCREEPS_TOKEN?.trim();
  const headers: Record<string, string> = token ? { "X-Token": token } : {};

  const meCachePath = join(apiCacheDir, "me.json");
  const userRoomsCachePath = join(apiCacheDir, "user-rooms.json");
  const memoryCachePath = join(apiCacheDir, "memory.json");
  const needAuth = objectsFor !== "none" || Boolean(opts.withMemory);

  if (dryRun) {
    let hasCachedMe = false;
    let cachedUserId: string | undefined;
    if (needAuth && existsSync(meCachePath) && (!refresh || offline || !token)) {
      try {
        const me = JSON.parse(readFileSync(meCachePath, "utf8"));
        if (typeof me?._id === "string" && me._id) {
          hasCachedMe = true;
          cachedUserId = me._id;
        }
      } catch {
        // ignore invalid cache file
      }
    }
    let dryOwnedRooms: Set<string> | undefined;
    let hasCachedUserRooms = false;
    if (objectsFor === "owned" && existsSync(userRoomsCachePath) && (!refresh || offline || !token)) {
      try {
        const raw = JSON.parse(readFileSync(userRoomsCachePath, "utf8"));
        if (raw?.shard === undefined || raw.shard === shard) {
          dryOwnedRooms = parseOwnedRoomsForShard(raw);
          hasCachedUserRooms = true;
        }
      } catch {
        // ignore invalid cache file
      }
    } else if (objectsFor === "owned" && offline && cachedUserId) {
      dryOwnedRooms = scanCachedOwnedRooms(cachedUserId);
      hasCachedUserRooms = true;
    }
    const hasCachedMemory = Boolean(opts.withMemory) && existsSync(memoryCachePath) && (!refresh || offline);
    const willCallAuthMe = !offline && needAuth && Boolean(token) && (!hasCachedMe || refresh);
    const willCallUserRooms =
      !offline && objectsFor === "owned" && (!hasCachedUserRooms || refresh) && (hasCachedMe || Boolean(token));
    const willCallMemory = !offline && Boolean(opts.withMemory) && !hasCachedMemory;
    const plan = computeCallPlan({
      ownedRoomsSet: dryOwnedRooms,
      authMeCall: willCallAuthMe ? 1 : 0,
      userRoomsCall: willCallUserRooms ? 1 : 0,
      memoryCall: willCallMemory ? 1 : 0,
    });
    const manifestStub: ImportedMapManifest = {
      schemaVersion: 1,
      mapId: neutralId,
      shard,
      center: neutralCenter,
      size,
      withForeign,
      objectsFor,
      selfRooms: [],
      foreignOwners: [],
      rooms: {},
    };
    return {
      manifest: manifestStub,
      outDir,
      manifestPath: join(outDir, "map.json"),
      apiCacheDir,
      apiCalls: 0,
      roomsImported: 0,
      dryRun: true,
      plan,
      terrainCached: plan.terrainCachedLocal + plan.terrainCachedShared,
      terrainReusedFromShared: plan.terrainCachedShared,
      objectsSkipped: 0,
    };
  }

  if (!existsSync(localTerrainCacheDir)) mkdirSync(localTerrainCacheDir, { recursive: true });
  if (!existsSync(objectsCacheDir)) mkdirSync(objectsCacheDir, { recursive: true });
  if (explicitTerrainCacheDir && !existsSync(explicitTerrainCacheDir)) {
    mkdirSync(explicitTerrainCacheDir, { recursive: true });
  }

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

  // Fetch or load /api/auth/me cache to distinguish self rooms from foreign rooms (skipped for terrain-only imports).
  let myUserId: string | undefined;
  let myUsername: string | undefined;
  let authMeCallsMade = 0;
  if (needAuth) {
    if (existsSync(meCachePath) && (!refresh || offline || !token)) {
      try {
        const me = JSON.parse(readFileSync(meCachePath, "utf8"));
        if (typeof me?._id === "string" && me._id) myUserId = me._id;
        if (typeof me?.username === "string" && me.username.trim()) myUsername = me.username.trim();
      } catch {
        // ignore invalid cache file
      }
    } else if (!offline && token) {
      try {
        authMeCallsMade++;
        const me = await throttledFetchJson(`${serverUrl}/api/auth/me`);
        if (typeof me?._id === "string" && me._id) {
          myUserId = me._id;
          if (typeof me.username === "string" && me.username.trim()) myUsername = me.username.trim();
          writeJson(meCachePath, { _id: me._id, username: me.username ?? "" });
        }
      } catch {
        if (existsSync(meCachePath)) {
          const me = JSON.parse(readFileSync(meCachePath, "utf8"));
          if (typeof me?._id === "string" && me._id) myUserId = me._id;
          if (typeof me?.username === "string" && me.username.trim()) myUsername = me.username.trim();
        }
      }
    }
  }

  const MAX_MEMORY_OBJECT_TICK_SKEW = 20;
  const warnings: string[] = [];

  // Discover owned rooms when objectsFor === "owned".
  let ownedRoomsSet: Set<string> | undefined;
  let userRoomsCallsMade = 0;
  if (objectsFor === "owned") {
    if (existsSync(userRoomsCachePath) && (!refresh || offline || !token)) {
      try {
        const raw = JSON.parse(readFileSync(userRoomsCachePath, "utf8"));
        if (raw?.shard === undefined || raw.shard === shard) {
          ownedRoomsSet = parseOwnedRoomsForShard(raw);
        }
      } catch {
        // ignore invalid cache file
      }
    }
    if (!ownedRoomsSet && !offline && myUserId) {
      try {
        userRoomsCallsMade++;
        const urData = await throttledFetchJson(`${serverUrl}/api/user/rooms?id=${encodeURIComponent(myUserId)}`);
        ownedRoomsSet = parseOwnedRoomsForShard(urData);
        writeJson(userRoomsCachePath, {
          fetchedAt: new Date().toISOString(),
          shard,
          userId: myUserId,
          rooms: Array.from(ownedRoomsSet).sort(),
        });
      } catch {
        if (existsSync(userRoomsCachePath)) {
          try {
            const raw = JSON.parse(readFileSync(userRoomsCachePath, "utf8"));
            if (raw?.shard === undefined || raw.shard === shard) {
              ownedRoomsSet = parseOwnedRoomsForShard(raw);
            }
          } catch {
            // ignore unreadable cache
          }
        }
      }
    }
    if (!ownedRoomsSet && myUserId) {
      ownedRoomsSet = scanCachedOwnedRooms(myUserId);
    }
    if (!ownedRoomsSet) {
      warnings.push(
        "Could not determine owned rooms for --objects-for owned (missing SCREEPS_TOKEN or user-rooms cache); skipping room object fetches.",
      );
      ownedRoomsSet = new Set<string>();
    }
  }

  const hasCachedMemoryLive = Boolean(opts.withMemory) && existsSync(memoryCachePath) && (!refresh || offline);
  const preflightPlan = computeCallPlan({
    ownedRoomsSet,
    authMeCall: authMeCallsMade,
    userRoomsCall: userRoomsCallsMade,
    memoryCall: !offline && Boolean(opts.withMemory) && !hasCachedMemoryLive ? 1 : 0,
  });
  opts.onPlan?.(preflightPlan);

  // Read legacy cached time.json (read-only fallback for pre-review-12 cached object files that lack gameTime).
  const timeCachePath = join(apiCacheDir, "time.json");
  let legacyCachedTime: number | undefined;
  if (existsSync(timeCachePath)) {
    try {
      const cachedTime = JSON.parse(readFileSync(timeCachePath, "utf8"));
      if (typeof cachedTime?.time === "number" && Number.isInteger(cachedTime.time) && cachedTime.time >= 1) {
        legacyCachedTime = cachedTime.time;
      }
    } catch {
      // ignore invalid cache file
    }
  }
  let liveGameTimeFetched = false;
  let liveGameTime: number | undefined;
  const ensureLiveGameTime = async (): Promise<number | undefined> => {
    if (offline) return undefined;
    if (liveGameTimeFetched) return liveGameTime;
    liveGameTimeFetched = true;
    try {
      const timeData = await throttledFetchJson(`${serverUrl}/api/game/time?shard=${encodeURIComponent(shard)}`);
      if (typeof timeData?.time === "number" && Number.isInteger(timeData.time) && timeData.time >= 1) {
        liveGameTime = timeData.time;
        writeJson(timeCachePath, { fetchedAt: new Date().toISOString(), shard, time: liveGameTime });
      }
    } catch {
      // Optional endpoint; leave undefined if unavailable (e.g. 404).
    }
    return liveGameTime;
  };

  const foreignOwnerMap = new Map<string, string>();
  const knownForeignUsernames = new Set<string>();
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
  const neutralGridRooms = new Set<string>();
  for (const cell of grid) {
    const neutral = formatRoomName(cell.wx + shift.dx, cell.wy + shift.dy);
    realToNeutralMap.set(cell.realName, neutral);
    neutralGridRooms.add(neutral);
  }

  const memoryPath = opts.withMemory ? join(outDir, "memory.json") : undefined;
  if (memoryPath) {
    assertIgnoredCachePath(memoryPath, "imported memory");
  }

  const pickId = (o: any): string | undefined =>
    typeof o?._id === "string" && o._id.trim()
      ? o._id.trim()
      : typeof o?.id === "string" && o.id.trim()
        ? o.id.trim()
        : undefined;

  const importedCreepNames = new Set<string>();
  const rawToNeutralCreepName = new Map<string, string>();
  const rawToNeutralSpawnName = new Map<string, string>();
  const rawToNeutralFlagName = new Map<string, string>();
  const usedCreepNames = new Set<string>();
  const selfStampsPending: Array<{
    neutralName: string;
    baseFile: string;
    stamp: BaseStampFile;
  }> = [];
  const roomsManifest: Record<string, ImportedMapRoomEntry> = {};
  const selfRooms: string[] = [];
  const cachedRoomsMeta: Array<{ neutralName: string; gameTime?: number; fetchedAt?: string }> = [];
  const allRoomGameTimes: number[] = [];
  let centerRoomGameTime: number | undefined;
  let terrainCached = 0;
  let terrainReusedFromShared = 0;
  let objectsSkipped = 0;

  for (const cell of grid) {
    const neutralName = realToNeutralMap.get(cell.realName)!;
    const tPath = join(localTerrainCacheDir, `${cell.realName}.json`);
    const oPath = join(objectsCacheDir, `${cell.realName}.json`);

    // 1. Terrain is cached forever (reused across local, explicit, shared, and legacy caches).
    let terrainEncoded: string;
    const terrainHit = findCachedTerrain(cell.realName);
    if (terrainHit) {
      terrainEncoded = terrainHit.terrainEncoded;
      terrainCached++;
      if (terrainHit.source === "shared") terrainReusedFromShared++;
    } else if (offline) {
      throw new Error(`Offline mode: missing cached terrain for room ${cell.realName}`);
    } else {
      const tUrl = `${serverUrl}/api/game/room-terrain?room=${encodeURIComponent(cell.realName)}&encoded=1&shard=${encodeURIComponent(shard)}`;
      const tData = await throttledFetchJson(tUrl);
      terrainEncoded = tData?.terrain?.[0]?.terrain;
      if (!terrainEncoded || terrainEncoded.length < 2500) {
        throw new Error(`Invalid terrain payload for room ${cell.realName}`);
      }
      const terrainPayload = { roomName: cell.realName, shard, terrainEncoded };
      writeJson(tPath, terrainPayload);
      if (explicitTerrainCacheDir && explicitTerrainCacheDir !== localTerrainCacheDir) {
        writeJson(join(explicitTerrainCacheDir, `${cell.realName}.json`), terrainPayload);
      }
      if (
        sharedTerrainCacheDir &&
        sharedTerrainCacheDir !== localTerrainCacheDir &&
        sharedTerrainCacheDir !== explicitTerrainCacheDir
      ) {
        if (!existsSync(sharedTerrainCacheDir)) mkdirSync(sharedTerrainCacheDir, { recursive: true });
        writeJson(join(sharedTerrainCacheDir, `${cell.realName}.json`), terrainPayload);
      }
    }

    // 2. Objects are cached with fetchedAt ISO timestamp + per-room gameTime and refreshed only on --refresh.
    let objects: any[] = [];
    let rawFlags: any = undefined;
    let usersMap: Record<string, any> | undefined;
    let objectsFetchedAt: string | undefined;
    let roomGameTime: number | undefined;
    const shouldLoadObjects =
      objectsFor === "all" || (objectsFor === "owned" && Boolean(ownedRoomsSet?.has(cell.realName)));
    if (!shouldLoadObjects) {
      objectsSkipped++;
    } else if (existsSync(oPath) && (!refresh || offline)) {
      const cachedO = JSON.parse(readFileSync(oPath, "utf8"));
      objects = Array.isArray(cachedO.objects) ? cachedO.objects : [];
      if (cachedO.flags !== undefined) rawFlags = cachedO.flags;
      if (cachedO.users && typeof cachedO.users === "object" && !Array.isArray(cachedO.users)) {
        usersMap = cachedO.users;
      }
      objectsFetchedAt = typeof cachedO.fetchedAt === "string" ? cachedO.fetchedAt : undefined;
      const cachedRoomGameTime =
        typeof cachedO.gameTime === "number" && Number.isInteger(cachedO.gameTime) && cachedO.gameTime >= 1
          ? cachedO.gameTime
          : undefined;
      roomGameTime = cachedRoomGameTime ?? legacyCachedTime;
      cachedRoomsMeta.push({ neutralName, gameTime: cachedRoomGameTime, fetchedAt: objectsFetchedAt });
    } else if (offline) {
      throw new Error(`Offline mode: missing cached objects for room ${cell.realName}`);
    } else {
      const oUrl = `${serverUrl}/api/game/room-objects?room=${encodeURIComponent(cell.realName)}&shard=${encodeURIComponent(shard)}`;
      const oData = await throttledFetchJson(oUrl);
      objects = Array.isArray(oData?.objects) ? oData.objects : [];
      if (oData?.flags !== undefined) rawFlags = oData.flags;
      if (oData?.users && typeof oData.users === "object" && !Array.isArray(oData.users)) {
        usersMap = oData.users;
      }
      roomGameTime = await ensureLiveGameTime();
      objectsFetchedAt = new Date().toISOString();
      writeJson(oPath, {
        fetchedAt: objectsFetchedAt,
        roomName: cell.realName,
        shard,
        ...(roomGameTime !== undefined ? { gameTime: roomGameTime } : {}),
        objects,
        ...(usersMap ? { users: usersMap } : {}),
        ...(rawFlags !== undefined ? { flags: rawFlags } : {}),
      });
    }

    if (roomGameTime !== undefined) {
      allRoomGameTimes.push(roomGameTime);
      if (neutralName === neutralCenter) centerRoomGameTime = roomGameTime;
    }

    if (usersMap) {
      for (const [uid, u] of Object.entries(usersMap)) {
        if (myUserId && uid === myUserId) continue;
        const uname = typeof u?.username === "string" ? u.username.trim() : "";
        if (uname && uname !== "Invader" && uname !== "Source Keeper" && uname !== myUsername) {
          knownForeignUsernames.add(uname);
        }
      }
    }

    const sources: RoomBlueprint["sources"] = [];
    const minerals: RoomBlueprint["minerals"] = [];
    const deposits: NonNullable<RoomBlueprint["deposits"]> = [];
    const structures: BlueprintStructure[] = [];
    const constructionSites: BlueprintConstructionSite[] = [];
    const resources: BlueprintResource[] = [];
    const tombstones: BlueprintTombstone[] = [];
    const ruins: BlueprintRuin[] = [];
    const flags: BlueprintFlag[] = [];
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
      const ctrlId = pickId(rawCtrl);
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
              ? roomGameTime !== undefined
                ? Math.max(0, Math.floor(rawCtrl.reservation.endTime - roomGameTime))
                : 3000
              : 0;
        if (resOwner.id) reservation = { ownerId: resOwner.id, ticksToEnd: endT };
      }
      ctrlInfo = {
        ...(ctrlId ? { id: ctrlId } : {}),
        x: rawCtrl.x,
        y: rawCtrl.y,
        ...(lvl > 0 ? { level: lvl } : {}),
        ...(controllerProgress !== undefined ? { progress: controllerProgress } : {}),
        ...(mapped.id ? { ownerId: mapped.id } : {}),
        ...(reservation ? { reservation } : {}),
      };
    }

    const keepForeignBuildings = roomOwnership === "foreign" && withForeign;
    const isSelfUser = (user: unknown): boolean =>
      typeof user === "string" && Boolean(myUserId ? user === myUserId : roomOwnership === "self" && user === rawCtrl?.user);

    for (const o of objects) {
      if (!o || typeof o.type !== "string") continue;
      const objId = pickId(o);
      if (o.type === "source") {
        const ticksToRegeneration =
          typeof o.ticksToRegeneration === "number" && Number.isFinite(o.ticksToRegeneration)
            ? Math.max(0, Math.floor(o.ticksToRegeneration))
            : typeof o.nextRegenerationTime === "number" && roomGameTime !== undefined
              ? Math.max(0, Math.floor(o.nextRegenerationTime - roomGameTime))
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
            : typeof o.nextRegenerationTime === "number" && roomGameTime !== undefined
              ? Math.max(0, Math.floor(o.nextRegenerationTime - roomGameTime))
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
            : typeof o.decayTime === "number" && roomGameTime !== undefined
              ? Math.max(1, Math.floor(o.decayTime - roomGameTime))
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
        const includeSite = !o.user || isSelfUser(o.user) || keepForeignBuildings || (withForeign && o.user);
        if (!includeSite) continue;
        const mappedSiteOwner = mapOwner(o.user);
        const siteName =
          typeof o.name === "string" && o.name
            ? sanitizeNameForNeutralRoomSet(o.name, realToNeutralMap, neutralGridRooms, true)
            : undefined;
        constructionSites.push({
          ...(objId ? { id: objId } : {}),
          structureType: o.structureType,
          x: o.x,
          y: o.y,
          ...(mappedSiteOwner.id ? { ownerId: mappedSiteOwner.id } : {}),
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
            : typeof o.decayTime === "number" && roomGameTime !== undefined
              ? Math.max(1, Math.floor(o.decayTime - roomGameTime))
              : 1;
        const mappedTombOwner = mapOwner(o.user);
        const rawCreepName =
          typeof o.creepName === "string"
            ? o.creepName
            : typeof o.powerCreepName === "string"
              ? o.powerCreepName
              : (objId ?? "creep");
        const cleanCreepName = sanitizeNameForNeutralRoomSet(rawCreepName, realToNeutralMap, neutralGridRooms, true);
        tombstones.push({
          ...(objId ? { id: objId } : {}),
          x: o.x,
          y: o.y,
          creepName: cleanCreepName,
          creepId: typeof o.creepId === "string" ? o.creepId : typeof o.powerCreepId === "string" ? o.powerCreepId : (objId ?? ""),
          ...(mappedTombOwner.id ? { ownerId: mappedTombOwner.id } : {}),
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
            : typeof o.decayTime === "number" && roomGameTime !== undefined
              ? Math.max(1, Math.floor(o.decayTime - roomGameTime))
              : 1;
        const mappedRuinOwner = mapOwner(o.user);
        ruins.push({
          ...(objId ? { id: objId } : {}),
          x: o.x,
          y: o.y,
          structureType: typeof o.structure?.type === "string" ? o.structure.type : typeof o.structureType === "string" ? o.structureType : "unknown",
          structureId: typeof o.structure?.id === "string" ? o.structure.id : typeof o.structureId === "string" ? o.structureId : (objId ?? ""),
          ...(mappedRuinOwner.id ? { ownerId: mappedRuinOwner.id } : {}),
          ...(typeof o.destroyTime === "number" ? { destroyTime: Math.floor(o.destroyTime) } : {}),
          ticksToDecay,
          store: normalizeStore(o) ?? {},
        });
        continue;
      }
      if (o.type === "flag") {
        const includeFlag = !o.user || isSelfUser(o.user) || withForeign;
        if (!includeFlag) continue;
        const mappedFlagOwner = o.user ? mapOwner(o.user).id : (roomOwnerId === "self" ? "self" : undefined);
        for (const fl of parseScreepsFlagsPayload([o], mappedFlagOwner)) {
          const cleanName = sanitizeNameForNeutralRoomSet(fl.name, realToNeutralMap, neutralGridRooms, true);
          rawToNeutralFlagName.set(fl.name, cleanName);
          const { ownerId: _rawOwner, ...restFlag } = fl;
          flags.push({ ...restFlag, name: cleanName, ...(mappedFlagOwner ? { ownerId: mappedFlagOwner } : {}) });
        }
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
          ? sanitizeNameForNeutralRoomSet(o.name, realToNeutralMap, neutralGridRooms, true)
          : undefined;
      if (o.type === "spawn" && typeof o.name === "string" && o.name && sanitizedName) {
        rawToNeutralSpawnName.set(o.name, sanitizedName);
      }

      const bpStruct: BlueprintStructure = {
        ...(objId ? { id: objId } : {}),
        structureType: o.type,
        x: o.x,
        y: o.y,
        ...(mappedOwner.id ? { ownerId: mappedOwner.id } : {}),
        ...(typeof o.hits === "number" ? { hits: o.hits } : {}),
        ...(typeof o.hitsMax === "number" ? { hitsMax: o.hitsMax } : {}),
        ...(store ? { store } : {}),
        ...(typeof o.level === "number" ? { level: o.level } : {}),
        ...(o.type === "controller" && controllerProgress !== undefined ? { progress: controllerProgress } : {}),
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
            ...(sanitizedName ? { name: sanitizedName } : {}),
            ...(structSafeModes !== undefined ? { safeModeAvailable: structSafeModes } : {}),
          });
        }
      }
    }

    if (rawFlags !== undefined) {
      const parsedExtraFlags = parseScreepsFlagsPayload(rawFlags, myUserId ? "self" : (roomOwnerId === "self" ? "self" : undefined));
      const seenFlagKeys = new Set(flags.map((f) => `${f.ownerId ?? ""}:${f.name}`));
      for (const fl of parsedExtraFlags) {
        const mappedOwner =
          fl.ownerId && fl.ownerId !== "self"
            ? mapOwner(fl.ownerId).id
            : fl.ownerId;
        const cleanName = sanitizeNameForNeutralRoomSet(fl.name, realToNeutralMap, neutralGridRooms, true);
        const fk = `${mappedOwner ?? ""}:${cleanName}`;
        if (seenFlagKeys.has(fk)) continue;
        seenFlagKeys.add(fk);
        rawToNeutralFlagName.set(fl.name, cleanName);
        flags.push({
          ...fl,
          name: cleanName,
          ...(mappedOwner ? { ownerId: mappedOwner } : {}),
        });
      }
    }

    // Export own live creeps across ALL grid rooms (home + adjacent remote/neighbor rooms).
    const creepOwnerId = myUserId ?? (roomOwnership === "self" ? rawCtrl?.user : undefined);
    const extractedCreeps =
      opts.withCreeps && creepOwnerId
        ? extractBaseStampCreeps(objects, {
            ownerUserId: creepOwnerId,
            gameTime: roomGameTime,
            roomNameMap: realToNeutralMap,
            neutralRooms: neutralGridRooms,
            sanitizeUnimportedRooms: true,
            rawToFinalName: rawToNeutralCreepName,
            usedNames: usedCreepNames,
          })
        : [];
    for (const cr of extractedCreeps) importedCreepNames.add(cr.name);

    let baseFile: string | undefined;
    let rampartsFile: string | undefined;
    if (roomOwnership === "self") {
      selfRooms.push(neutralName);
      baseFile = join("rooms", `${neutralName}-base.json`);
      const stamp: BaseStampFile = {
        room: neutralName,
        rcl,
        structures: baseStructures,
        ...(opts.withCreeps ? { creeps: extractedCreeps } : {}),
        ...(constructionSites.length > 0 ? { constructionSites } : {}),
        ...(resources.length > 0 ? { resources } : {}),
        ...(tombstones.length > 0 ? { tombstones } : {}),
        ...(ruins.length > 0 ? { ruins } : {}),
        ...(flags.length > 0 ? { flags } : {}),
        ...(safeModes !== undefined ? { safeModes } : {}),
        ...(controllerProgress !== undefined ? { controllerProgress } : {}),
        meta: { shard, mapId: neutralId, ...(roomGameTime !== undefined ? { gameTime: roomGameTime } : {}) },
      };
      selfStampsPending.push({ neutralName, baseFile, stamp });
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
      ...(deposits.length > 0 ? { deposits } : {}),
      structures,
      ...(constructionSites.length > 0 ? { constructionSites } : {}),
      ...(resources.length > 0 ? { resources } : {}),
      ...(tombstones.length > 0 ? { tombstones } : {}),
      ...(ruins.length > 0 ? { ruins } : {}),
      ...(flags.length > 0 ? { flags } : {}),
      ...(opts.withCreeps && extractedCreeps.length > 0 ? { creeps: extractedCreeps } : {}),
      ...(ctrlInfo ? { controller: ctrlInfo } : {}),
      ...(baseFile ? { baseFile } : {}),
      ...(rampartsFile ? { rampartsFile } : {}),
      ownership: roomOwnership,
      ...(roomOwnerId ? { ownerId: roomOwnerId } : {}),
      ...(objectsFetchedAt ? { objectsFetchedAt } : {}),
      ...(roomGameTime !== undefined ? { objectsGameTime: roomGameTime } : {}),
    };
  }

  const manifestGameTime =
    centerRoomGameTime ?? (allRoomGameTimes.length > 0 ? Math.max(...allRoomGameTimes) : undefined);

  // Fetch or load account memory AFTER room objects so we can refuse stale cached objects + fresh memory.
  let importedMemory: Record<string, any> | undefined;
  if (opts.withMemory && memoryPath) {
    const memoryCachePath = join(apiCacheDir, "memory.json");
    const memoryMetaPath = join(apiCacheDir, "memory.meta.json");
    let memoryGameTime: number | undefined;
    if (existsSync(memoryCachePath) && (!refresh || offline)) {
      try {
        const cached = JSON.parse(readFileSync(memoryCachePath, "utf8"));
        if (cached && typeof cached === "object" && !Array.isArray(cached)) {
          importedMemory = cached;
        }
      } catch {
        // fall through to re-fetch when online
      }
      if (importedMemory && existsSync(memoryMetaPath)) {
        try {
          const meta = JSON.parse(readFileSync(memoryMetaPath, "utf8"));
          if (typeof meta?.gameTime === "number" && Number.isInteger(meta.gameTime) && meta.gameTime >= 1) {
            memoryGameTime = meta.gameTime;
          }
        } catch {
          // ignore unreadable metadata
        }
      }
      if (
        importedMemory &&
        memoryGameTime !== undefined &&
        manifestGameTime !== undefined &&
        Math.abs(memoryGameTime - manifestGameTime) > MAX_MEMORY_OBJECT_TICK_SKEW
      ) {
        warnings.push(
          `Cached account memory (tick ${memoryGameTime}) differs from cached room objects (tick ${manifestGameTime}) by ${Math.abs(memoryGameTime - manifestGameTime)} ticks. Re-run with --refresh to sync both.`,
        );
      }
    }
    if (!importedMemory) {
      if (offline) {
        throw new Error(`Offline mode: missing cached account memory at ${memoryCachePath}`);
      }
      memoryGameTime = await ensureLiveGameTime();
      for (const cm of cachedRoomsMeta) {
        if (memoryGameTime !== undefined && cm.gameTime === undefined) {
          throw new Error(
            `Refusing to mix fresh account memory (tick ${memoryGameTime}) with cached room objects for ${cm.neutralName} that have no recorded gameTime. Re-run with --refresh to fetch fresh room objects and memory together.`,
          );
        }
        if (
          memoryGameTime !== undefined &&
          cm.gameTime !== undefined &&
          Math.abs(memoryGameTime - cm.gameTime) > MAX_MEMORY_OBJECT_TICK_SKEW
        ) {
          throw new Error(
            `Refusing to mix fresh account memory (tick ${memoryGameTime}) with stale cached room objects for ${cm.neutralName} (tick ${cm.gameTime}, skew ${Math.abs(memoryGameTime - cm.gameTime)} > ${MAX_MEMORY_OBJECT_TICK_SKEW} ticks). Re-run with --refresh to fetch fresh room objects and memory together.`,
          );
        }
        if (memoryGameTime === undefined) {
          const fetchedMs = cm.fetchedAt ? Date.parse(cm.fetchedAt) : NaN;
          if (!Number.isFinite(fetchedMs) || Date.now() - fetchedMs > 60_000) {
            throw new Error(
              `Refusing to mix fresh account memory with stale cached room objects for ${cm.neutralName} (fetchedAt ${cm.fetchedAt ?? "unknown"}). Re-run with --refresh to fetch fresh room objects and memory together.`,
            );
          }
        }
      }
      const mUrl = `${serverUrl}/api/user/memory?shard=${encodeURIComponent(shard)}`;
      const mData = await throttledFetchJson(mUrl);
      importedMemory = decodeScreepsMemoryPayload(mData?.data ?? mData);
      writeJson(memoryCachePath, importedMemory);
      writeJson(memoryMetaPath, {
        fetchedAt: new Date().toISOString(),
        shard,
        ...(memoryGameTime !== undefined ? { gameTime: memoryGameTime } : {}),
      });
    }
  }

  let sanitizedMemory: Record<string, any> | undefined;
  let memoryIdCheck: MemoryIdCheckReport | undefined;
  if (importedMemory && memoryPath) {
    // Collect all object IDs present inside the imported world before sanitizing memory,
    // so IDs that moved into the grid are never stripped even if cached outside the grid.
    const worldIds = new Set<string>();
    for (const entry of Object.values(roomsManifest)) {
      if (entry.controller?.id) worldIds.add(entry.controller.id);
      for (const s of entry.sources) if (s.id) worldIds.add(s.id);
      for (const m of entry.minerals) if (m.id) worldIds.add(m.id);
      for (const d of entry.deposits ?? []) if (d.id) worldIds.add(d.id);
      for (const st of entry.structures) if (st.id) worldIds.add(st.id);
      for (const cs of entry.constructionSites ?? []) if (cs.id) worldIds.add(cs.id);
      for (const cr of entry.creeps ?? []) if (cr.id) worldIds.add(cr.id);
      for (const r of entry.resources ?? []) if (r.id) worldIds.add(r.id);
      for (const t of entry.tombstones ?? []) if (t.id) worldIds.add(t.id);
      for (const ru of entry.ruins ?? []) if (ru.id) worldIds.add(ru.id);
      for (const fl of entry.flags ?? []) if (fl.id) worldIds.add(fl.id);
    }
    const outsideObjectIds = collectOutsideGridCachedObjectIds(apiCacheDir, realNames, worldIds);
    const sanitizeStats = { outsideIdsDropped: 0 };

    sanitizedMemory = sanitizeImportedMapMemory(importedMemory, realToNeutralMap, {
      withCreeps: Boolean(opts.withCreeps),
      importedCreepNames,
      rawToNeutralCreepName,
      rawToNeutralSpawnName,
      rawToNeutralFlagName,
      memoryMode,
      memoryKeys,
      myUsername,
      knownForeignUsernames: Array.from(knownForeignUsernames),
      outsideObjectIds,
      stats: sanitizeStats,
    });
    assertNoUnimportedRoomsInMemory(sanitizedMemory, neutralGridRooms, realNames, "memory.json");

    // Check distinct 24-char lowercase hex object IDs in published memory against the imported world.
    const memIdPaths = findHexIdsWithPathsInObject(sanitizedMemory);
    let foundInWorld = 0;
    const missingEntries: Array<{ id: string; path: string }> = [];
    for (const [id, path] of memIdPaths.entries()) {
      if (worldIds.has(id)) foundInWorld++;
      else missingEntries.push({ id, path });
    }
    missingEntries.sort((a, b) => a.id.localeCompare(b.id) || a.path.localeCompare(b.path));
    memoryIdCheck = {
      totalInMemory: memIdPaths.size,
      foundInWorld,
      missingFromWorld: missingEntries.length,
      missingSample: missingEntries.slice(0, 10).map((e) => e.id),
      missingPaths: missingEntries.slice(0, 10),
      ...(sanitizeStats.outsideIdsDropped > 0 ? { outsideIdsDropped: sanitizeStats.outsideIdsDropped } : {}),
    };

    // Back-fill sanitized creep memory entries onto exported creep records.
    const memCreeps = sanitizedMemory.creeps;
    if (opts.withCreeps && memCreeps && typeof memCreeps === "object" && !Array.isArray(memCreeps)) {
      for (const entry of Object.values(roomsManifest)) {
        if (!entry.creeps) continue;
        for (const cr of entry.creeps) {
          if (memCreeps[cr.name] && typeof memCreeps[cr.name] === "object" && !Array.isArray(memCreeps[cr.name])) {
            cr.memory = JSON.parse(JSON.stringify(memCreeps[cr.name]));
          }
        }
      }
      for (const pending of selfStampsPending) {
        if (!pending.stamp.creeps) continue;
        for (const cr of pending.stamp.creeps) {
          if (memCreeps[cr.name] && typeof memCreeps[cr.name] === "object" && !Array.isArray(memCreeps[cr.name])) {
            cr.memory = JSON.parse(JSON.stringify(memCreeps[cr.name]));
          }
        }
      }
    }
  }

  // Verify exported creep names/memories contain zero unimported room names before publishing.
  if (opts.withCreeps) {
    const exportedCreepsCheck: Record<string, any> = {};
    for (const [rn, entry] of Object.entries(roomsManifest)) {
      if (entry.creeps && entry.creeps.length > 0) exportedCreepsCheck[rn] = entry.creeps;
    }
    assertNoUnimportedRoomsInMemory(exportedCreepsCheck, neutralGridRooms, realNames, "map.json (creeps)");
  }

  for (const pending of selfStampsPending) {
    writeJson(join(outDir, pending.baseFile), pending.stamp);
  }
  if (sanitizedMemory && memoryPath) {
    assertIgnoredCachePath(memoryPath, "imported memory");
    writeJson(memoryPath, sanitizedMemory);
  }

  const manifest: ImportedMapManifest = {
    schemaVersion: 1,
    mapId: neutralId,
    shard,
    center: neutralCenter,
    size,
    withForeign,
    objectsFor,
    ...(manifestGameTime !== undefined ? { gameTime: manifestGameTime } : {}),
    selfRooms: selfRooms.sort(),
    foreignOwners: Array.from(foreignOwnerMap.values()).sort(),
    ...(memoryPath ? { memoryFile: "memory.json" } : {}),
    ...(memoryPath && memoryMode ? { memoryMode } : {}),
    ...(memoryPath && memoryKeys && memoryKeys.length > 0 ? { memoryKeys } : {}),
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
    ...(memoryIdCheck ? { memoryIdCheck } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    apiCalls,
    roomsImported: grid.length,
    plan: preflightPlan,
    terrainCached,
    terrainReusedFromShared,
    objectsSkipped,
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
  const mapCreeps: Array<{ roomName: string; ownerId: string; creep: BaseStampCreepInput }> = [];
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
    if (!shouldStrip) {
      if (Array.isArray(entry.creeps) && entry.creeps.length > 0) {
        for (const cr of entry.creeps) {
          mapCreeps.push({ roomName: rn, ownerId: "self", creep: JSON.parse(JSON.stringify(cr)) });
        }
      } else if (entry.baseFile) {
        const absBase = join(mapDir, entry.baseFile);
        if (existsSync(absBase)) {
          try {
            const parsedBase = JSON.parse(readFileSync(absBase, "utf8")) as BaseStampFile;
            if (Array.isArray(parsedBase.creeps) && parsedBase.creeps.length > 0) {
              for (const cr of parsedBase.creeps) {
                mapCreeps.push({ roomName: rn, ownerId: "self", creep: JSON.parse(JSON.stringify(cr)) });
              }
            }
          } catch {
            // ignore unreadable legacy base stamp
          }
        }
      }
    }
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
    if (entry.controller && !structures.some((s) => s.structureType === "controller")) {
      structures.push({
        ...(entry.controller.id ? { id: entry.controller.id } : {}),
        structureType: "controller",
        x: entry.controller.x,
        y: entry.controller.y,
        level: entry.controller.level ?? 0,
        ...(entry.controller.progress !== undefined ? { progress: entry.controller.progress } : {}),
        ...(entry.controller.ownerId ? { ownerId: entry.controller.ownerId } : {}),
        ...(entry.controller.reservation ? { reservation: { ...entry.controller.reservation } } : {}),
      });
    }
    rawBlueprints.push({
      roomName: rn,
      roomType: entry.roomType,
      terrainEncoded: entry.terrainEncoded,
      sources: entry.sources.map((s) => ({ ...s })),
      minerals: entry.minerals.map((m) => ({ ...m })),
      ...(entry.deposits?.length ? { deposits: entry.deposits.map((d) => ({ ...d })) } : {}),
      structures,
      ...(!shouldStrip && entry.constructionSites?.length
        ? {
            constructionSites: entry.constructionSites
              .filter((cs) => !(cs.ownerId && cs.ownerId.startsWith("foreign_") && !includeForeign))
              .map((cs) => ({ ...cs })),
          }
        : {}),
      ...(!shouldStrip && entry.resources?.length
        ? { resources: entry.resources.map((r) => ({ ...r })) }
        : {}),
      ...(!shouldStrip && entry.tombstones?.length
        ? { tombstones: entry.tombstones.map((t) => ({ ...t, store: { ...t.store } })) }
        : {}),
      ...(!shouldStrip && entry.ruins?.length
        ? { ruins: entry.ruins.map((ru) => ({ ...ru, store: { ...ru.store } })) }
        : {}),
      ...(!shouldStrip && entry.flags?.length
        ? {
            flags: entry.flags
              .filter((fl) => !(fl.ownerId && fl.ownerId.startsWith("foreign_") && !includeForeign))
              .map((fl) => ({ ...fl })),
          }
        : {}),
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
    mapCreeps,
    foreignOwners: Array.from(foreignOwnersSet).sort(),
    ...(memoryPath ? { memoryPath } : {}),
    mapDir,
  };
}
