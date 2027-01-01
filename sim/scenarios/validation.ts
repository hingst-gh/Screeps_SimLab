// sim/scenarios/validation.ts — Strict key/flag validation with nearest-name suggestions.

function levenshtein(a: string, b: string): number {
  const la = a.length;
  const lb = b.length;
  if (la === 0) return lb;
  if (lb === 0) return la;
  const prev = new Array<number>(lb + 1);
  const curr = new Array<number>(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= lb; j++) prev[j] = curr[j];
  }
  return prev[lb];
}

export function findNearestName(input: string, candidates: Iterable<string>): string | null {
  const needle = input.toLowerCase();
  const maxDist = Math.max(3, Math.ceil(input.length / 2));
  let best: string | null = null;
  let bestDist = Infinity;
  let bestExactCaseDist = Infinity;

  for (const cand of candidates) {
    const d = levenshtein(needle, cand.toLowerCase());
    if (d > maxDist) continue;
    const exactCaseDist = levenshtein(input, cand);
    if (d < bestDist || (d === bestDist && exactCaseDist < bestExactCaseDist)) {
      best = cand;
      bestDist = d;
      bestExactCaseDist = exactCaseDist;
    }
  }
  return best;
}

function isPlainObject(v: unknown): v is Record<string, any> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

export function assertKnownKeys(
  obj: Record<string, any>,
  allowed: ReadonlySet<string>,
  pathPrefix: string,
): void {
  for (const k of Object.keys(obj)) {
    if (allowed.has(k)) continue;
    const fullPath = pathPrefix ? `${pathPrefix}.${k}` : k;
    const nearest = findNearestName(k, allowed);
    throw new Error(
      `Unknown field '${fullPath}'.${nearest ? ` Did you mean '${nearest}'?` : ""}`,
    );
  }
}

const SCENARIO_TOP_KEYS = new Set([
  "schemaVersion",
  "name",
  "suite",
  "variantLabel",
  "subtitle",
  "roomName",
  "seed",
  "maxTicks",
  "startTick",
  "goal",
  "executionMode",
  "engineMode",
  "cpuMode",
  "deterministicClock",
  "deterministicCpuStep",
  "watchdogMs",
  "shadowEvery",
  "enableInvaders",
  "enableKeepers",
  "enableDecay",
  "rooms",
  "roomSpecs",
  "stripStructures",
  "factions",
  "seats",
  "creeps",
  "hasAlly",
  "base",
  "ramparts",
  "mapId",
  "mapPoolPath",
  "terrainDir",
  "events",
  "reinforcements",
  "supply",
  "stock",
  "attackPlan",
  "fromState",
  "saveState",
  "endConditions",
  "stopOnCoreLost",
  "measures",
  "sample",
  "mirrorX",
  "safeModes",
  "consoleMaxLines",
  "consoleMaxChars",
  "defenseQuietTicks",
  "record",
  "recordFrom",
  "recordTo",
  "recordEvery",
  "recordRooms",
  "recordMemoryPath",
  "roomStatus",
  "offline",
  "disableEarlyStop",
  "unsafeOpponents",
  "warmupTicks",
  "matchKey",
  "mapIdLabel",
  "shapeTags",
  "isHoldout",
  "entryRank",
  "entryX",
  "entryY",
  "entryReason",
  "secondaryEntryRank",
  "secondaryEntryX",
  "secondaryEntryY",
  "secondaryEntryReason",
]);

const FACTION_KEYS = new Set([
  "id",
  "username",
  "allyIds",
  "kind",
  "bot",
  "botPath",
  "behavior",
  "weights",
  "initialMemory",
  "initialMemoryFile",
  "memoryFile",
  "cpu",
  "cpuLimit",
  "cpuBucket",
  "globalResetAtTicks",
  "roomName",
  "rooms",
  "rcl",
  "basePath",
  "rampartsPath",
  "skipWallTiles",
  "spawn",
  "structures",
  "supply",
  "stock",
  "gcl",
  "gpl",
  "initialSegments",
  "safeModes",
  "stripStructures",
  "recordMemoryPath",
  "isOpponent",
  "opponentMeta",
]);

const FACTION_ROOM_KEYS = new Set([
  "roomName",
  "rcl",
  "basePath",
  "rampartsPath",
  "skipWallTiles",
  "spawn",
  "structures",
  "supply",
  "stock",
  "safeModes",
  "stripStructures",
]);

const SEAT_SPAWN_KEYS = new Set(["x", "y", "name", "energy", "hits"]);
const SEAT_STRUCTURE_KEYS = new Set(["type", "x", "y", "name", "energy", "store", "hits", "isPublic"]);

const SAMPLE_KEYS = new Set(["every", "tiles", "rooms"]);
const SAMPLE_TILE_KEYS = new Set(["room", "x", "y", "label", "structureType"]);

const CREEP_KEYS = new Set([
  "id",
  "name",
  "ownerId",
  "roomName",
  "x",
  "y",
  "body",
  "boosts",
  "memory",
  "ticksToLive",
  "store",
  "roleHint",
]);

const SUPPLY_KEYS = new Set([
  "storage",
  "terminal",
  "towers",
  "spawns",
  "extensions",
  "labs",
  "income",
]);

const INCOME_CLOSED_KEYS = new Set(["kind"]);
const INCOME_REMOTE_KEYS = new Set(["kind", "amount", "interval", "roomName", "target"]);

const ROOM_SPEC_KINDS = new Set(["generated", "terrain-file", "pool", "import", "map", "blueprint"]);
const ROOM_SPEC_KEYS: Record<string, ReadonlySet<string>> = {
  generated: new Set(["kind", "roomName", "seed", "ownerId", "rcl", "tags", "autoNeighbors"]),
  "terrain-file": new Set(["kind", "roomName", "terrainFile", "seed", "sources", "controller", "autoNeighbors"]),
  pool: new Set(["kind", "mapId", "roomName", "mapPoolPath", "terrainDir", "autoNeighbors"]),
  import: new Set(["kind", "roomName", "targetRoomName", "shard", "serverUrl", "cacheDir", "ownerId", "autoNeighbors", "stripStructures"]),
  map: new Set(["kind", "mapId", "mapsDir", "center", "size", "rooms", "includeForeignStructures", "stripStructures"]),
  blueprint: new Set(["kind", "blueprint", "autoNeighbors", "stripStructures"]),
};
const TERRAIN_FILE_CONTROLLER_KEYS = new Set(["x", "y", "ownerId", "level"]);
const POS_XY_KEYS = new Set(["x", "y"]);

const WAVE_CREEP_KEYS = new Set(["name", "body", "boosts", "memory", "x", "y", "roleHint"]);
const WAVE_ALT_TARGET_KEYS = new Set([
  "targetPos",
  "standPos",
  "roomName",
  "edge",
  "positions",
  "nearPos",
  "secondaryRoomName",
  "secondaryEdge",
  "secondaryPositions",
  "secondaryNearPos",
  "reason",
]);

const REINFORCEMENT_KEYS = new Set([
  "ownerId",
  "roomName",
  "targetRoomName",
  "startTick",
  "interval",
  "travelDistance",
  "mode",
  "maxWaves",
  "budgetEnergy",
  "initialCommittedEnergy",
  "edge",
  "positions",
  "nearPos",
  "creeps",
  "secondaryRoomName",
  "secondaryEdge",
  "secondaryPositions",
  "secondaryNearPos",
  "secondaryCreeps",
  "alternateTargets",
  "respectSafeMode",
  "namePrefix",
]);

const EVENT_KINDS = new Set([
  "cut_remote_income",
  "spawn_wave",
  "spawn_power_creep",
  "spawn_nuke",
  "console",
  "flag",
]);

const EVENT_KEYS: Record<string, ReadonlySet<string>> = {
  cut_remote_income: new Set(["tick", "kind", "roomName", "seat"]),
  spawn_wave: new Set([
    "tick", "kind", "ownerId", "seat", "roomName", "edge", "x", "y",
    "positions", "nearPos", "travelDistance", "boosts", "memory",
    "repeatEvery", "repeatCount", "untilTick", "respectSafeMode", "creeps",
  ]),
  spawn_power_creep: new Set(["tick", "kind", "ownerId", "seat", "roomName", "name", "className", "level", "x", "y", "edge", "nearPos", "ops", "powers"]),
  spawn_nuke: new Set(["tick", "kind", "ownerId", "seat", "roomName", "launchRoomName", "x", "y", "timeToLand"]),
  console: new Set(["tick", "kind", "seat", "console", "repeatEvery", "repeatCount", "untilTick"]),
  flag: new Set(["tick", "kind", "seat", "flag"]),
};
const FLAG_KEYS = new Set(["name", "room", "x", "y", "color", "secondaryColor"]);

const ATTACK_PLAN_KEYS = new Set([
  "planName",
  "ownerId",
  "defenderId",
  "targetRoom",
  "boostTier",
  "size",
  "waves",
  "entryRank",
  "entrySide",
  "secondaryEntrySide",
  "startTick",
  "waveInterval",
  "travelDistance",
  "retreatThreshold",
  "respectSafeMode",
  "stageInNeighbor",
  "seed",
]);
const WAVES_OBJ_KEYS: Record<string, ReadonlySet<string>> = {
  count: new Set(["kind", "count"]),
  budget: new Set(["kind", "energy"]),
  continuous: new Set(["kind"]),
};

const SAVE_STATE_KEYS = new Set(["path", "tick", "omitLedger", "ledgerPath"]);
const END_CONDITIONS_KEYS = new Set([
  "maxTicks",
  "stopOnCoreLost",
  "stopOnAllSpawnsLost",
  "stopOnRaidersEliminated",
  "stopOnAttackersWithdrew",
  "quietTicks",
  "stopAtRcl",
  "disableEarlyStop",
]);

const BLUEPRINT_KEYS = new Set([
  "roomName",
  "roomType",
  "status",
  "terrainEncoded",
  "sources",
  "minerals",
  "deposits",
  "structures",
  "constructionSites",
  "resources",
  "tombstones",
  "ruins",
  "flags",
]);
const BLUEPRINT_STRUCT_KEYS = new Set([
  "id",
  "structureType",
  "x",
  "y",
  "ownerId",
  "hits",
  "hitsMax",
  "store",
  "level",
  "progress",
  "name",
  "isPublic",
  "power",
  "ticksToSpawn",
  "destination",
  "safeModeAvailable",
  "reservation",
]);
const BLUEPRINT_SOURCE_KEYS = new Set(["id", "x", "y", "energy", "energyCapacity", "ticksToRegeneration"]);
const BLUEPRINT_MINERAL_KEYS = new Set(["id", "x", "y", "mineralType", "mineralAmount", "density", "ticksToRegeneration"]);
const BLUEPRINT_DEPOSIT_KEYS = new Set(["id", "x", "y", "depositType", "harvested", "lastCooldown", "ticksToDecay"]);
const BLUEPRINT_SITE_KEYS = new Set(["id", "structureType", "x", "y", "ownerId", "progress", "progressTotal", "name"]);
const BLUEPRINT_RESOURCE_KEYS = new Set(["id", "x", "y", "resourceType", "amount"]);
const BLUEPRINT_TOMBSTONE_KEYS = new Set(["id", "x", "y", "creepName", "creepId", "ownerId", "deathTime", "ticksToDecay", "store"]);
const BLUEPRINT_RUIN_KEYS = new Set(["id", "x", "y", "structureType", "structureId", "ownerId", "destroyTime", "ticksToDecay", "store"]);
const BLUEPRINT_FLAG_KEYS = new Set(["id", "name", "x", "y", "ownerId", "color", "secondaryColor"]);
const ROOM_STATUS_KEYS = new Set(["status", "timestamp"]);

const MATRIX_TOP_KEYS = new Set([
  "name",
  "suite",
  "baseScenario",
  "axes",
  "seeds",
  "measures",
  "groupBy",
  "maxTicks",
  "executionMode",
  "engineMode",
  "shadowEvery",
]);
const MATRIX_AXIS_KINDS = new Set(["base", "overlay", "ramparts", "state", "fromState", "bot", "scenario"]);
const MATRIX_AXIS_KEYS = new Set(["name", "path", "kind", "seat", "roomName", "values"]);
const MATRIX_AXIS_VALUE_KEYS = new Set(["label", "value", "patch", "file"]);

function validateSupply(supply: unknown, path: string): void {
  if (!isPlainObject(supply)) {
    throw new Error(`Expected object at '${path}'`);
  }
  assertKnownKeys(supply, SUPPLY_KEYS, path);
  if (supply.income !== undefined) {
    if (!isPlainObject(supply.income)) {
      throw new Error(`Expected object at '${path}.income'`);
    }
    const kind = supply.income.kind;
    if (kind === "closed") {
      assertKnownKeys(supply.income, INCOME_CLOSED_KEYS, `${path}.income`);
    } else if (kind === "remote") {
      assertKnownKeys(supply.income, INCOME_REMOTE_KEYS, `${path}.income`);
    } else {
      throw new Error(`Invalid field '${path}.income.kind': '${String(kind)}' (expected 'closed' or 'remote')`);
    }
  }
}

function validateBlueprint(bp: unknown, path: string): void {
  if (!isPlainObject(bp)) {
    throw new Error(`Expected object at '${path}'`);
  }
  assertKnownKeys(bp, BLUEPRINT_KEYS, path);
  if (bp.status !== undefined) {
    if (!isPlainObject(bp.status)) throw new Error(`Expected object at '${path}.status'`);
    assertKnownKeys(bp.status, ROOM_STATUS_KEYS, `${path}.status`);
  }
  if (Array.isArray(bp.sources)) {
    for (let i = 0; i < bp.sources.length; i++) {
      if (isPlainObject(bp.sources[i])) assertKnownKeys(bp.sources[i], BLUEPRINT_SOURCE_KEYS, `${path}.sources[${i}]`);
    }
  }
  if (Array.isArray(bp.minerals)) {
    for (let i = 0; i < bp.minerals.length; i++) {
      if (isPlainObject(bp.minerals[i])) assertKnownKeys(bp.minerals[i], BLUEPRINT_MINERAL_KEYS, `${path}.minerals[${i}]`);
    }
  }
  if (Array.isArray(bp.deposits)) {
    for (let i = 0; i < bp.deposits.length; i++) {
      if (isPlainObject(bp.deposits[i])) assertKnownKeys(bp.deposits[i], BLUEPRINT_DEPOSIT_KEYS, `${path}.deposits[${i}]`);
    }
  }
  if (Array.isArray(bp.structures)) {
    for (let i = 0; i < bp.structures.length; i++) {
      if (isPlainObject(bp.structures[i])) assertKnownKeys(bp.structures[i], BLUEPRINT_STRUCT_KEYS, `${path}.structures[${i}]`);
    }
  }
  if (Array.isArray(bp.constructionSites)) {
    for (let i = 0; i < bp.constructionSites.length; i++) {
      if (isPlainObject(bp.constructionSites[i])) assertKnownKeys(bp.constructionSites[i], BLUEPRINT_SITE_KEYS, `${path}.constructionSites[${i}]`);
    }
  }
  if (Array.isArray(bp.resources)) {
    for (let i = 0; i < bp.resources.length; i++) {
      if (isPlainObject(bp.resources[i])) assertKnownKeys(bp.resources[i], BLUEPRINT_RESOURCE_KEYS, `${path}.resources[${i}]`);
    }
  }
  if (Array.isArray(bp.tombstones)) {
    for (let i = 0; i < bp.tombstones.length; i++) {
      if (isPlainObject(bp.tombstones[i])) assertKnownKeys(bp.tombstones[i], BLUEPRINT_TOMBSTONE_KEYS, `${path}.tombstones[${i}]`);
    }
  }
  if (Array.isArray(bp.ruins)) {
    for (let i = 0; i < bp.ruins.length; i++) {
      if (isPlainObject(bp.ruins[i])) assertKnownKeys(bp.ruins[i], BLUEPRINT_RUIN_KEYS, `${path}.ruins[${i}]`);
    }
  }
  if (Array.isArray(bp.flags)) {
    for (let i = 0; i < bp.flags.length; i++) {
      if (isPlainObject(bp.flags[i])) assertKnownKeys(bp.flags[i], BLUEPRINT_FLAG_KEYS, `${path}.flags[${i}]`);
    }
  }
}

const VALID_BODY_PARTS = new Set(["tough", "work", "carry", "attack", "ranged_attack", "heal", "claim", "move"]);

function validateBodyField(body: unknown, path: string): void {
  if (Array.isArray(body)) {
    if (body.length < 1 || body.length > 50) {
      throw new Error(`Invalid '${path}': expected 1..50 body parts (got ${body.length})`);
    }
    for (let i = 0; i < body.length; i++) {
      const part = String(body[i]);
      if (!VALID_BODY_PARTS.has(part)) {
        const nearest = findNearestName(part, VALID_BODY_PARTS);
        throw new Error(`Unknown body part '${part}' at '${path}[${i}]'.${nearest ? ` Did you mean '${nearest}'?` : ""}`);
      }
    }
    return;
  }
  if (isPlainObject(body)) {
    let total = 0;
    for (const [part, count] of Object.entries(body)) {
      if (!VALID_BODY_PARTS.has(part)) {
        const nearest = findNearestName(part, VALID_BODY_PARTS);
        throw new Error(`Unknown body part '${part}' at '${path}.${part}'.${nearest ? ` Did you mean '${nearest}'?` : ""}`);
      }
      if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
        throw new Error(`Invalid body part count at '${path}.${part}': '${String(count)}' (expected non-negative integer)`);
      }
      total += count;
    }
    if (total < 1 || total > 50) {
      throw new Error(`Invalid '${path}': total body part count must be 1..50 (got ${total})`);
    }
    return;
  }
  throw new Error(`Invalid '${path}': expected body part array or part-count map`);
}

function validateWaveCreep(wc: unknown, path: string): void {
  if (!isPlainObject(wc)) throw new Error(`Expected object at '${path}'`);
  assertKnownKeys(wc, WAVE_CREEP_KEYS, path);
  if (wc.body !== undefined) validateBodyField(wc.body, `${path}.body`);
  if (wc.memory !== undefined && !isPlainObject(wc.memory)) {
    throw new Error(`Expected object at '${path}.memory'`);
  }
}

function validatePosArray(arr: unknown, path: string): void {
  if (!Array.isArray(arr)) return;
  for (let i = 0; i < arr.length; i++) {
    if (isPlainObject(arr[i])) assertKnownKeys(arr[i], POS_XY_KEYS, `${path}[${i}]`);
  }
}

export function validateScenarioSpecInput(raw: unknown, rootPath = "scenario"): void {
  if (!isPlainObject(raw)) {
    throw new Error(`Expected scenario JSON object at '${rootPath}'`);
  }
  assertKnownKeys(raw, SCENARIO_TOP_KEYS, rootPath === "scenario" ? "" : rootPath);
  const p = (sub: string) => (rootPath === "scenario" ? sub : `${rootPath}.${sub}`);

  if (raw.stripStructures !== undefined && typeof raw.stripStructures !== "boolean") {
    throw new Error(`Invalid '${p("stripStructures")}': expected boolean`);
  }

  for (const listKey of ["factions", "seats"] as const) {
    const list = raw[listKey];
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new Error(`Expected array at '${p(listKey)}'`);
    for (let i = 0; i < list.length; i++) {
      const f = list[i];
      const fp = `${p(listKey)}[${i}]`;
      if (!isPlainObject(f)) throw new Error(`Expected object at '${fp}'`);
      assertKnownKeys(f, FACTION_KEYS, fp);
      if (f.supply !== undefined) validateSupply(f.supply, `${fp}.supply`);
      if (f.stripStructures !== undefined && typeof f.stripStructures !== "boolean") {
        throw new Error(`Invalid '${fp}.stripStructures': expected boolean`);
      }
      if (f.skipWallTiles !== undefined && typeof f.skipWallTiles !== "boolean") {
        throw new Error(`Invalid '${fp}.skipWallTiles': expected boolean`);
      }
      const validateSeatSpawn = (sp: unknown, spPath: string) => {
        if (!isPlainObject(sp)) throw new Error(`Expected object at '${spPath}'`);
        assertKnownKeys(sp, SEAT_SPAWN_KEYS, spPath);
        if (typeof sp.x !== "number" || !Number.isInteger(sp.x) || sp.x < 1 || sp.x > 48) {
          throw new Error(`Invalid '${spPath}.x': expected integer in [1, 48]`);
        }
        if (typeof sp.y !== "number" || !Number.isInteger(sp.y) || sp.y < 1 || sp.y > 48) {
          throw new Error(`Invalid '${spPath}.y': expected integer in [1, 48]`);
        }
        if (sp.name !== undefined && (typeof sp.name !== "string" || !sp.name.trim())) {
          throw new Error(`Invalid '${spPath}.name': expected non-empty string`);
        }
        if (sp.energy !== undefined && (typeof sp.energy !== "number" || !Number.isFinite(sp.energy) || sp.energy < 0)) {
          throw new Error(`Invalid '${spPath}.energy': expected finite number >= 0`);
        }
        if (sp.hits !== undefined && (typeof sp.hits !== "number" || !Number.isFinite(sp.hits) || sp.hits < 0)) {
          throw new Error(`Invalid '${spPath}.hits': expected finite number >= 0`);
        }
      };
      const validateSeatStructures = (arr: unknown, arrPath: string) => {
        if (!Array.isArray(arr)) throw new Error(`Expected array at '${arrPath}'`);
        for (let si = 0; si < arr.length; si++) {
          const st = arr[si];
          const spPath = `${arrPath}[${si}]`;
          if (!isPlainObject(st)) throw new Error(`Expected object at '${spPath}'`);
          assertKnownKeys(st, SEAT_STRUCTURE_KEYS, spPath);
          if (typeof st.type !== "string" || !st.type.trim()) {
            throw new Error(`Invalid '${spPath}.type': expected non-empty structure type string`);
          }
          if (typeof st.x !== "number" || !Number.isInteger(st.x) || st.x < 1 || st.x > 48) {
            throw new Error(`Invalid '${spPath}.x': expected integer in [1, 48]`);
          }
          if (typeof st.y !== "number" || !Number.isInteger(st.y) || st.y < 1 || st.y > 48) {
            throw new Error(`Invalid '${spPath}.y': expected integer in [1, 48]`);
          }
          if (st.name !== undefined && (typeof st.name !== "string" || !st.name.trim())) {
            throw new Error(`Invalid '${spPath}.name': expected non-empty string`);
          }
          if (st.energy !== undefined && (typeof st.energy !== "number" || !Number.isFinite(st.energy) || st.energy < 0)) {
            throw new Error(`Invalid '${spPath}.energy': expected finite number >= 0`);
          }
          if (st.hits !== undefined && (typeof st.hits !== "number" || !Number.isFinite(st.hits) || st.hits < 0)) {
            throw new Error(`Invalid '${spPath}.hits': expected finite number >= 0`);
          }
          if (st.isPublic !== undefined && typeof st.isPublic !== "boolean") {
            throw new Error(`Invalid '${spPath}.isPublic': expected boolean`);
          }
          if (st.store !== undefined) {
            if (!isPlainObject(st.store)) throw new Error(`Expected object at '${spPath}.store'`);
            for (const [rk, rv] of Object.entries(st.store)) {
              if (typeof rv !== "number" || !Number.isFinite(rv) || rv < 0) {
                throw new Error(`Invalid '${spPath}.store.${rk}': expected finite number >= 0`);
              }
            }
          }
        }
      };
      if (f.spawn !== undefined) validateSeatSpawn(f.spawn, `${fp}.spawn`);
      if (f.structures !== undefined) validateSeatStructures(f.structures, `${fp}.structures`);
      if (f.rooms !== undefined) {
        if (!Array.isArray(f.rooms)) throw new Error(`Expected array at '${fp}.rooms'`);
        for (let j = 0; j < f.rooms.length; j++) {
          const rm = f.rooms[j];
          const rp = `${fp}.rooms[${j}]`;
          if (!isPlainObject(rm)) throw new Error(`Expected object at '${rp}'`);
          assertKnownKeys(rm, FACTION_ROOM_KEYS, rp);
          if (typeof rm.roomName !== "string" || !rm.roomName.trim()) {
            throw new Error(`Invalid '${rp}.roomName': expected non-empty room name string`);
          }
          if (rm.supply !== undefined) validateSupply(rm.supply, `${rp}.supply`);
          if (rm.stripStructures !== undefined && typeof rm.stripStructures !== "boolean") {
            throw new Error(`Invalid '${rp}.stripStructures': expected boolean`);
          }
          if (rm.skipWallTiles !== undefined && typeof rm.skipWallTiles !== "boolean") {
            throw new Error(`Invalid '${rp}.skipWallTiles': expected boolean`);
          }
          if (rm.spawn !== undefined) validateSeatSpawn(rm.spawn, `${rp}.spawn`);
          if (rm.structures !== undefined) validateSeatStructures(rm.structures, `${rp}.structures`);
        }
      }
      if (f.initialMemoryFile !== undefined && (typeof f.initialMemoryFile !== "string" || !f.initialMemoryFile.trim())) {
        throw new Error(`Invalid '${fp}.initialMemoryFile': expected non-empty path string`);
      }
      if (f.memoryFile !== undefined && (typeof f.memoryFile !== "string" || !f.memoryFile.trim())) {
        throw new Error(`Invalid '${fp}.memoryFile': expected non-empty path string`);
      }
      if (f.memoryFile !== undefined && f.initialMemoryFile !== undefined && f.memoryFile !== f.initialMemoryFile) {
        throw new Error(`Conflicting memory fields at '${fp}': 'memoryFile' ('${f.memoryFile}') differs from 'initialMemoryFile' ('${f.initialMemoryFile}')`);
      }
      if (f.bot !== undefined && (typeof f.bot !== "string" || !f.bot.trim())) {
        throw new Error(`Invalid '${fp}.bot': expected non-empty bot path or 'opponent:<name>' string`);
      }
      if (f.bot !== undefined && f.botPath !== undefined && f.bot !== f.botPath) {
        throw new Error(`Conflicting bot fields at '${fp}': 'bot' ('${f.bot}') differs from 'botPath' ('${f.botPath}')`);
      }
      if (f.cpu !== undefined) {
        if (!isPlainObject(f.cpu)) {
          throw new Error(`Expected object at '${fp}.cpu'`);
        }
        assertKnownKeys(f.cpu, new Set(["limit", "bucket"]), `${fp}.cpu`);
        if (f.cpu.limit !== undefined) {
          if (typeof f.cpu.limit !== "number" || !Number.isFinite(f.cpu.limit) || f.cpu.limit <= 0) {
            throw new Error(`Invalid '${fp}.cpu.limit': expected finite number > 0`);
          }
          if (f.cpuLimit !== undefined && f.cpuLimit !== f.cpu.limit) {
            throw new Error(`Conflicting CPU limit at '${fp}': 'cpu.limit' (${f.cpu.limit}) differs from 'cpuLimit' (${f.cpuLimit})`);
          }
        }
        if (f.cpu.bucket !== undefined) {
          if (typeof f.cpu.bucket !== "number" || !Number.isFinite(f.cpu.bucket) || f.cpu.bucket < 0 || f.cpu.bucket > 10000) {
            throw new Error(`Invalid '${fp}.cpu.bucket': expected finite number in [0, 10000]`);
          }
          if (f.cpuBucket !== undefined && f.cpuBucket !== f.cpu.bucket) {
            throw new Error(`Conflicting CPU bucket at '${fp}': 'cpu.bucket' (${f.cpu.bucket}) differs from 'cpuBucket' (${f.cpuBucket})`);
          }
        }
      }
    }
  }

  if (raw.creeps !== undefined) {
    if (!Array.isArray(raw.creeps)) throw new Error(`Expected array at '${p("creeps")}'`);
    for (let i = 0; i < raw.creeps.length; i++) {
      const c = raw.creeps[i];
      const cp = `${p("creeps")}[${i}]`;
      if (!isPlainObject(c)) throw new Error(`Expected object at '${cp}'`);
      assertKnownKeys(c, CREEP_KEYS, cp);
      if (c.body !== undefined) validateBodyField(c.body, `${cp}.body`);
      if (c.memory !== undefined && !isPlainObject(c.memory)) {
        throw new Error(`Expected object at '${cp}.memory'`);
      }
    }
  }

  if (raw.roomSpecs !== undefined) {
    if (!Array.isArray(raw.roomSpecs)) throw new Error(`Expected array at '${p("roomSpecs")}'`);
    for (let i = 0; i < raw.roomSpecs.length; i++) {
      const rs = raw.roomSpecs[i];
      const rp = `${p("roomSpecs")}[${i}]`;
      if (!isPlainObject(rs)) throw new Error(`Expected object at '${rp}'`);
      const kind = rs.kind;
      if (typeof kind !== "string" || !ROOM_SPEC_KINDS.has(kind)) {
        const nearest = typeof kind === "string" ? findNearestName(kind, ROOM_SPEC_KINDS) : null;
        throw new Error(
          `Unknown field value '${rp}.kind': '${String(kind)}'.${nearest ? ` Did you mean '${nearest}'?` : ` Expected one of: ${Array.from(ROOM_SPEC_KINDS).join(", ")}`}`,
        );
      }
      assertKnownKeys(rs, ROOM_SPEC_KEYS[kind], rp);
      if (rs.stripStructures !== undefined) {
        if (kind === "map") {
          const ok =
            typeof rs.stripStructures === "boolean" ||
            (Array.isArray(rs.stripStructures) &&
              rs.stripStructures.every((r: any) => typeof r === "string" && r.trim().length > 0));
          if (!ok) {
            throw new Error(`Invalid '${rp}.stripStructures': expected boolean or array of non-empty room name strings`);
          }
        } else if (typeof rs.stripStructures !== "boolean") {
          throw new Error(`Invalid '${rp}.stripStructures': expected boolean`);
        }
      }
      if (kind === "terrain-file") {
        validatePosArray(rs.sources, `${rp}.sources`);
        if (rs.controller !== undefined) {
          if (!isPlainObject(rs.controller)) throw new Error(`Expected object at '${rp}.controller'`);
          assertKnownKeys(rs.controller, TERRAIN_FILE_CONTROLLER_KEYS, `${rp}.controller`);
        }
      } else if (kind === "blueprint" && rs.blueprint !== undefined) {
        validateBlueprint(rs.blueprint, `${rp}.blueprint`);
      }
    }
  }

  if (raw.rooms !== undefined) {
    if (!Array.isArray(raw.rooms)) throw new Error(`Expected array at '${p("rooms")}'`);
    for (let i = 0; i < raw.rooms.length; i++) {
      validateBlueprint(raw.rooms[i], `${p("rooms")}[${i}]`);
    }
  }

  if (raw.supply !== undefined) validateSupply(raw.supply, p("supply"));

  if (raw.events !== undefined) {
    if (!Array.isArray(raw.events)) throw new Error(`Expected array at '${p("events")}'`);
    for (let i = 0; i < raw.events.length; i++) {
      const ev = raw.events[i];
      const ep = `${p("events")}[${i}]`;
      if (!isPlainObject(ev)) throw new Error(`Expected object at '${ep}'`);
      const effKind =
        ev.kind !== undefined
          ? ev.kind
          : "console" in ev
            ? "console"
            : "flag" in ev
              ? "flag"
              : undefined;
      if (typeof effKind !== "string" || !EVENT_KINDS.has(effKind)) {
        const nearest = typeof effKind === "string" ? findNearestName(effKind, EVENT_KINDS) : null;
        throw new Error(
          `Unknown event kind '${String(effKind)}' at '${ep}.kind'.${nearest ? ` Did you mean '${nearest}'?` : ` Expected one of: ${Array.from(EVENT_KINDS).join(", ")}`}`,
        );
      }
      assertKnownKeys(ev, EVENT_KEYS[effKind], ep);
      if (effKind === "spawn_wave") {
        validatePosArray(ev.positions, `${ep}.positions`);
        if (isPlainObject(ev.nearPos)) assertKnownKeys(ev.nearPos, POS_XY_KEYS, `${ep}.nearPos`);
        if (ev.memory !== undefined && !isPlainObject(ev.memory)) {
          throw new Error(`Expected object at '${ep}.memory'`);
        }
        if (ev.boosts !== undefined && !isPlainObject(ev.boosts)) {
          throw new Error(`Expected object at '${ep}.boosts'`);
        }
        if (ev.repeatEvery !== undefined && (!Number.isInteger(ev.repeatEvery) || ev.repeatEvery < 1)) {
          throw new Error(`Invalid '${ep}.repeatEvery': '${String(ev.repeatEvery)}' (expected integer >= 1)`);
        }
        if (ev.repeatCount !== undefined && (!Number.isInteger(ev.repeatCount) || ev.repeatCount < 1)) {
          throw new Error(`Invalid '${ep}.repeatCount': '${String(ev.repeatCount)}' (expected integer >= 1)`);
        }
        if (ev.untilTick !== undefined && (!Number.isInteger(ev.untilTick) || ev.untilTick < 1)) {
          throw new Error(`Invalid '${ep}.untilTick': '${String(ev.untilTick)}' (expected integer >= 1)`);
        }
        if (Array.isArray(ev.creeps)) {
          for (let j = 0; j < ev.creeps.length; j++) {
            validateWaveCreep(ev.creeps[j], `${ep}.creeps[${j}]`);
          }
        }
      } else if (effKind === "spawn_power_creep") {
        if (isPlainObject(ev.nearPos)) assertKnownKeys(ev.nearPos, POS_XY_KEYS, `${ep}.nearPos`);
      } else if (effKind === "console") {
        if (ev.repeatEvery !== undefined && (!Number.isInteger(ev.repeatEvery) || ev.repeatEvery < 1)) {
          throw new Error(`Invalid '${ep}.repeatEvery': '${String(ev.repeatEvery)}' (expected integer >= 1)`);
        }
        if (ev.repeatCount !== undefined && (!Number.isInteger(ev.repeatCount) || ev.repeatCount < 1)) {
          throw new Error(`Invalid '${ep}.repeatCount': '${String(ev.repeatCount)}' (expected integer >= 1)`);
        }
        if (ev.untilTick !== undefined && (!Number.isInteger(ev.untilTick) || ev.untilTick < 1)) {
          throw new Error(`Invalid '${ep}.untilTick': '${String(ev.untilTick)}' (expected integer >= 1)`);
        }
      } else if (effKind === "flag" && isPlainObject(ev.flag)) {
        assertKnownKeys(ev.flag, FLAG_KEYS, `${ep}.flag`);
      }
    }
  }

  if (raw.reinforcements !== undefined) {
    if (!Array.isArray(raw.reinforcements)) throw new Error(`Expected array at '${p("reinforcements")}'`);
    for (let i = 0; i < raw.reinforcements.length; i++) {
      const r = raw.reinforcements[i];
      const rp = `${p("reinforcements")}[${i}]`;
      if (!isPlainObject(r)) throw new Error(`Expected object at '${rp}'`);
      assertKnownKeys(r, REINFORCEMENT_KEYS, rp);
      validatePosArray(r.positions, `${rp}.positions`);
      validatePosArray(r.secondaryPositions, `${rp}.secondaryPositions`);
      if (isPlainObject(r.nearPos)) assertKnownKeys(r.nearPos, POS_XY_KEYS, `${rp}.nearPos`);
      if (isPlainObject(r.secondaryNearPos)) assertKnownKeys(r.secondaryNearPos, POS_XY_KEYS, `${rp}.secondaryNearPos`);
      if (Array.isArray(r.creeps)) {
        for (let j = 0; j < r.creeps.length; j++) validateWaveCreep(r.creeps[j], `${rp}.creeps[${j}]`);
      }
      if (Array.isArray(r.secondaryCreeps)) {
        for (let j = 0; j < r.secondaryCreeps.length; j++) validateWaveCreep(r.secondaryCreeps[j], `${rp}.secondaryCreeps[${j}]`);
      }
      if (Array.isArray(r.alternateTargets)) {
        for (let j = 0; j < r.alternateTargets.length; j++) {
          const at = r.alternateTargets[j];
          const ap = `${rp}.alternateTargets[${j}]`;
          if (!isPlainObject(at)) throw new Error(`Expected object at '${ap}'`);
          assertKnownKeys(at, WAVE_ALT_TARGET_KEYS, ap);
          if (isPlainObject(at.targetPos)) assertKnownKeys(at.targetPos, POS_XY_KEYS, `${ap}.targetPos`);
          if (isPlainObject(at.standPos)) assertKnownKeys(at.standPos, POS_XY_KEYS, `${ap}.standPos`);
          if (isPlainObject(at.nearPos)) assertKnownKeys(at.nearPos, POS_XY_KEYS, `${ap}.nearPos`);
          if (isPlainObject(at.secondaryNearPos)) assertKnownKeys(at.secondaryNearPos, POS_XY_KEYS, `${ap}.secondaryNearPos`);
          validatePosArray(at.positions, `${ap}.positions`);
          validatePosArray(at.secondaryPositions, `${ap}.secondaryPositions`);
        }
      }
    }
  }

  if (raw.attackPlan !== undefined) {
    if (!isPlainObject(raw.attackPlan)) throw new Error(`Expected object at '${p("attackPlan")}'`);
    assertKnownKeys(raw.attackPlan, ATTACK_PLAN_KEYS, p("attackPlan"));
    const waves = raw.attackPlan.waves;
    if (isPlainObject(waves)) {
      const wk = waves.kind;
      const allowedWaveKeys = typeof wk === "string" ? WAVES_OBJ_KEYS[wk] : undefined;
      if (!allowedWaveKeys) {
        const nearest = typeof wk === "string" ? findNearestName(wk, Object.keys(WAVES_OBJ_KEYS)) : null;
        throw new Error(
          `Unknown field value '${p("attackPlan.waves.kind")}': '${String(wk)}'.${nearest ? ` Did you mean '${nearest}'?` : " Expected 'count', 'budget', or 'continuous'."}`,
        );
      }
      assertKnownKeys(waves, allowedWaveKeys, p("attackPlan.waves"));
    }
  }

  if (raw.saveState !== undefined) {
    if (!isPlainObject(raw.saveState)) throw new Error(`Expected object at '${p("saveState")}'`);
    assertKnownKeys(raw.saveState, SAVE_STATE_KEYS, p("saveState"));
    if (raw.saveState.omitLedger !== undefined && typeof raw.saveState.omitLedger !== "boolean") {
      throw new Error(`Invalid '${p("saveState.omitLedger")}': expected boolean`);
    }
    if (raw.saveState.ledgerPath !== undefined && (typeof raw.saveState.ledgerPath !== "string" || !raw.saveState.ledgerPath.trim())) {
      throw new Error(`Invalid '${p("saveState.ledgerPath")}': expected non-empty path string`);
    }
  }

  if (raw.deterministicClock !== undefined && typeof raw.deterministicClock !== "boolean") {
    throw new Error(`Invalid '${p("deterministicClock")}': expected boolean`);
  }
  if (
    raw.deterministicCpuStep !== undefined &&
    (typeof raw.deterministicCpuStep !== "number" || !Number.isFinite(raw.deterministicCpuStep) || raw.deterministicCpuStep < 0)
  ) {
    throw new Error(`Invalid '${p("deterministicCpuStep")}': expected finite number >= 0`);
  }

  if (raw.endConditions !== undefined) {
    if (!isPlainObject(raw.endConditions)) throw new Error(`Expected object at '${p("endConditions")}'`);
    assertKnownKeys(raw.endConditions, END_CONDITIONS_KEYS, p("endConditions"));
  }

  if (raw.roomStatus !== undefined && isPlainObject(raw.roomStatus)) {
    for (const [rn, st] of Object.entries(raw.roomStatus)) {
      if (!isPlainObject(st)) throw new Error(`Expected object at '${p(`roomStatus.${rn}`)}'`);
      assertKnownKeys(st, ROOM_STATUS_KEYS, p(`roomStatus.${rn}`));
    }
  }

  if (raw.recordEvery !== undefined) {
    if (!Number.isInteger(raw.recordEvery) || raw.recordEvery < 1) {
      throw new Error(`Invalid '${p("recordEvery")}': '${String(raw.recordEvery)}' (expected integer >= 1)`);
    }
  }

  if (raw.startTick !== undefined) {
    if (!Number.isInteger(raw.startTick) || raw.startTick < 1) {
      throw new Error(`Invalid '${p("startTick")}': '${String(raw.startTick)}' (expected integer >= 1)`);
    }
  }

  if (raw.warmupTicks !== undefined) {
    if (!Number.isInteger(raw.warmupTicks) || raw.warmupTicks < 0) {
      throw new Error(`Invalid '${p("warmupTicks")}': '${String(raw.warmupTicks)}' (expected integer >= 0)`);
    }
  }

  if (raw.sample !== undefined) {
    if (!isPlainObject(raw.sample)) throw new Error(`Expected object at '${p("sample")}'`);
    assertKnownKeys(raw.sample, SAMPLE_KEYS, p("sample"));
    if (raw.sample.every !== undefined && (!Number.isInteger(raw.sample.every) || raw.sample.every < 1)) {
      throw new Error(`Invalid '${p("sample.every")}': '${String(raw.sample.every)}' (expected integer >= 1)`);
    }
    if (raw.sample.rooms !== undefined && (!Array.isArray(raw.sample.rooms) || !raw.sample.rooms.every((r: any) => typeof r === "string" && r.trim()))) {
      throw new Error(`Invalid '${p("sample.rooms")}': expected array of non-empty room name strings`);
    }
    if (raw.sample.tiles !== undefined) {
      if (!Array.isArray(raw.sample.tiles)) throw new Error(`Expected array at '${p("sample.tiles")}'`);
      for (let i = 0; i < raw.sample.tiles.length; i++) {
        const tile = raw.sample.tiles[i];
        const tp = `${p("sample.tiles")}[${i}]`;
        if (!isPlainObject(tile)) throw new Error(`Expected object at '${tp}'`);
        assertKnownKeys(tile, SAMPLE_TILE_KEYS, tp);
        if (!Number.isInteger(tile.x) || tile.x < 0 || tile.x > 49 || !Number.isInteger(tile.y) || tile.y < 0 || tile.y > 49) {
          throw new Error(`Invalid '${tp}' coordinates (${String(tile.x)}, ${String(tile.y)}): expected integers in 0..49`);
        }
      }
    }
  }
}

export function validateMatrixConfig(raw: unknown, rootPath = "matrix"): void {
  if (!isPlainObject(raw)) {
    throw new Error(`Expected matrix JSON object at '${rootPath}'`);
  }
  assertKnownKeys(raw, MATRIX_TOP_KEYS, rootPath === "matrix" ? "" : rootPath);
  const p = (sub: string) => (rootPath === "matrix" ? sub : `${rootPath}.${sub}`);

  if (isPlainObject(raw.baseScenario)) {
    validateScenarioSpecInput(raw.baseScenario, p("baseScenario"));
  }

  if (raw.axes !== undefined) {
    if (!Array.isArray(raw.axes)) throw new Error(`Expected array at '${p("axes")}'`);
    for (let i = 0; i < raw.axes.length; i++) {
      const axis = raw.axes[i];
      const ap = `${p("axes")}[${i}]`;
      if (!isPlainObject(axis)) throw new Error(`Expected object at '${ap}'`);
      assertKnownKeys(axis, MATRIX_AXIS_KEYS, ap);
      if (axis.kind !== undefined) {
        if (typeof axis.kind !== "string" || !MATRIX_AXIS_KINDS.has(axis.kind)) {
          const nearest = typeof axis.kind === "string" ? findNearestName(axis.kind, MATRIX_AXIS_KINDS) : null;
          throw new Error(
            `Unknown field value '${ap}.kind': '${String(axis.kind)}'.${nearest ? ` Did you mean '${nearest}'?` : ` Expected one of: ${Array.from(MATRIX_AXIS_KINDS).join(", ")}`}`,
          );
        }
      }
      if (Array.isArray(axis.values)) {
        for (let j = 0; j < axis.values.length; j++) {
          const val = axis.values[j];
          if (isPlainObject(val)) {
            assertKnownKeys(val, MATRIX_AXIS_VALUE_KEYS, `${ap}.values[${j}]`);
          }
        }
      }
    }
  }

  if (raw.seeds !== undefined) {
    if (!Array.isArray(raw.seeds) || raw.seeds.length === 0) {
      throw new Error(`Invalid '${p("seeds")}': expected a non-empty array of integers`);
    }
    for (let i = 0; i < raw.seeds.length; i++) {
      const sv = raw.seeds[i];
      if (typeof sv !== "number" || !Number.isInteger(sv)) {
        throw new Error(`Invalid '${p(`seeds[${i}]`)}': '${String(sv)}' (expected integer)`);
      }
    }
    if (Array.isArray(raw.axes)) {
      const conflict = raw.axes.find(
        (a: any) => isPlainObject(a) && (a.name === "seed" || a.path === "seed"),
      );
      if (conflict) {
        throw new Error(
          `Conflicting matrix seed configuration: top-level '${p("seeds")}' cannot be combined with explicit seed axis '${String(conflict.name ?? conflict.path)}'`,
        );
      }
    }
  }
}
