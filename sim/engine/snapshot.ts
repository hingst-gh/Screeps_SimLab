// sim/engine/snapshot.ts — Deterministic full WorldState capture/restore & JSON persistence.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createPrng, IdGenerator, type PrngFn } from "./prng.ts";
import { decodeTerrain, encodeTerrain } from "../maps/mapGenerator.ts";
import { invalidateRoomActivity } from "./roomActivity.ts";
import { createEmptyDeliveredBreakdown, createEmptyLedger } from "./worldState.ts";
import type {
  CombatBeam,
  ConstructionSiteState,
  CreepState,
  DepositState,
  FactionLedger,
  FactionState,
  FlagState,
  IntentRecord,
  MarketOrderState,
  MarketTransactionState,
  MineralState,
  NukeState,
  PowerCreepState,
  ResourceState,
  RoomState,
  RuinState,
  SourceState,
  StructureState,
  TombstoneState,
  WorldConfig,
  WorldState,
} from "./worldState.ts";

interface SerializedFactionState extends Omit<FactionState, "observedRoomsNextTick" | "ledger"> {
  ledger?: FactionLedger;
  observedRoomsNextTick: string[];
}

interface SerializedRoomState extends Omit<RoomState, "terrain"> {
  terrainEncoded: string;
}

interface SerializedStructureState extends Omit<StructureState, "sign"> {
  sign?: { username: string; text: string; time: number; datetime: string } | null;
}

export interface WorldSnapshot {
  version: 1;
  meta?: Record<string, any>;
  time: number;
  seed: number;
  rngState: number;
  idCounter: number;
  idPrefix: string;
  config: WorldConfig;
  intentSeq: number;
  factions: Record<string, SerializedFactionState>;
  rooms: Record<string, SerializedRoomState>;
  creeps: Record<string, CreepState>;
  powerCreeps: Record<string, PowerCreepState>;
  structures: Record<string, SerializedStructureState>;
  sources: Record<string, SourceState>;
  minerals: Record<string, MineralState>;
  deposits: Record<string, DepositState>;
  resources: Record<string, ResourceState>;
  tombstones: Record<string, TombstoneState>;
  ruins: Record<string, RuinState>;
  constructionSites: Record<string, ConstructionSiteState>;
  flags: Record<string, FlagState>;
  nukes: Record<string, NukeState>;
  marketOrders: Record<string, MarketOrderState>;
  transactions: MarketTransactionState[];
  lastBeams: CombatBeam[];
  intents: IntentRecord[];
}

function deepClone<T>(val: T): T {
  return JSON.parse(JSON.stringify(val));
}

export function captureWorldSnapshot(
  world: WorldState,
  meta?: Record<string, any>,
  opts?: { omitLedger?: boolean },
): WorldSnapshot {
  const rngFn = world.rng as Partial<PrngFn>;
  if (typeof rngFn?.getState !== "function") {
    throw new Error("WorldState.rng does not expose getState(); cannot capture resumable snapshot");
  }

  const factions: Record<string, SerializedFactionState> = {};
  for (const [k, f] of Object.entries(world.factions)) {
    const { observedRoomsNextTick, ledger, ...rest } = f;
    factions[k] = {
      ...deepClone(rest),
      ...(opts?.omitLedger ? {} : { ledger: deepClone(ledger) }),
      observedRoomsNextTick: Array.from(observedRoomsNextTick),
    };
  }

  const rooms: Record<string, SerializedRoomState> = {};
  for (const [k, r] of Object.entries(world.rooms)) {
    const { terrain, ...rest } = r;
    rooms[k] = {
      ...deepClone(rest),
      terrainEncoded: encodeTerrain(terrain),
    };
  }

  const structures: Record<string, SerializedStructureState> = {};
  for (const [k, s] of Object.entries(world.structures)) {
    const { sign, ...rest } = s;
    structures[k] = {
      ...deepClone(rest),
      sign: sign
        ? {
            username: sign.username,
            text: sign.text,
            time: sign.time,
            datetime: sign.datetime instanceof Date ? sign.datetime.toISOString() : String(sign.datetime),
          }
        : sign,
    };
  }

  return {
    version: 1,
    ...(meta ? { meta: deepClone(meta) } : {}),
    time: world.time,
    seed: world.seed,
    rngState: rngFn.getState(),
    idCounter: world.ids.getCounter(),
    idPrefix: world.ids.getPrefix(),
    config: deepClone(world.config),
    intentSeq: world.intentSeq,
    factions,
    rooms,
    creeps: deepClone(world.creeps),
    powerCreeps: deepClone(world.powerCreeps),
    structures,
    sources: deepClone(world.sources),
    minerals: deepClone(world.minerals),
    deposits: deepClone(world.deposits),
    resources: deepClone(world.resources),
    tombstones: deepClone(world.tombstones),
    ruins: deepClone(world.ruins),
    constructionSites: deepClone(world.constructionSites),
    flags: deepClone(world.flags),
    nukes: deepClone(world.nukes),
    marketOrders: deepClone(world.marketOrders),
    transactions: deepClone(world.transactions),
    lastBeams: deepClone(world.lastBeams),
    intents: deepClone(world.intents),
  };
}

export function restoreWorldSnapshot(snap: WorldSnapshot): WorldState {
  if (!snap || snap.version !== 1) {
    throw new Error(`Unsupported snapshot version: ${String((snap as any)?.version)}`);
  }

  const factions: Record<string, FactionState> = {};
  for (const [k, f] of Object.entries(snap.factions)) {
    const { observedRoomsNextTick, ledger, ...rest } = f;
    const baseLedger = createEmptyLedger();
    const restoredLedger = {
      ...baseLedger,
      ...(ledger ? deepClone(ledger) : {}),
      towerAttackEnergy: ledger?.towerAttackEnergy ?? 0,
      towerHealEnergy: ledger?.towerHealEnergy ?? 0,
      towerRepairEnergy: ledger?.towerRepairEnergy ?? 0,
      creepsKilled: ledger?.creepsKilled ?? 0,
      creepsExpired: ledger?.creepsExpired ?? 0,
      creepsRecycled: ledger?.creepsRecycled ?? 0,
    };
    factions[k] = {
      ...deepClone(rest),
      ledger: restoredLedger,
      publicSegments: Array.isArray(rest.publicSegments) ? [...rest.publicSegments] : [],
      defaultPublicSegment: rest.defaultPublicSegment ?? null,
      activeForeignSegmentRequest: rest.activeForeignSegmentRequest ? { ...rest.activeForeignSegmentRequest } : null,
      foreignSegment: rest.foreignSegment ? { ...rest.foreignSegment } : null,
      observedRoomsNextTick: new Set(observedRoomsNextTick ?? []),
    };
  }

  const rooms: Record<string, RoomState> = {};
  for (const [k, r] of Object.entries(snap.rooms)) {
    const { terrainEncoded, ...rest } = r;
    const rawEcon = rest.econBySeat ? deepClone(rest.econBySeat) : {};
    for (const sid of Object.keys(rawEcon)) {
      const ec = rawEcon[sid];
      if (ec && typeof ec === "object") {
        ec.deliveredTo = {
          ...createEmptyDeliveredBreakdown(),
          ...(ec.deliveredTo && typeof ec.deliveredTo === "object" ? ec.deliveredTo : {}),
        };
      }
    }
    rooms[k] = {
      ...deepClone(rest),
      econBySeat: rawEcon,
      terrain: decodeTerrain(terrainEncoded),
    };
  }

  const structures: Record<string, StructureState> = {};
  for (const [k, s] of Object.entries(snap.structures)) {
    const { sign, ...rest } = s;
    structures[k] = {
      ...deepClone(rest),
      sign: sign
        ? {
            username: sign.username,
            text: sign.text,
            time: sign.time,
            datetime: new Date(sign.datetime),
          }
        : sign,
    };
  }

  const restored: WorldState = {
    time: snap.time,
    seed: snap.seed,
    rng: createPrng(snap.seed, snap.rngState),
    ids: new IdGenerator(snap.seed, snap.idCounter, snap.idPrefix),
    config: deepClone(snap.config),
    factions,
    rooms,
    creeps: deepClone(snap.creeps),
    powerCreeps: deepClone(snap.powerCreeps),
    structures,
    sources: deepClone(snap.sources),
    minerals: deepClone(snap.minerals),
    deposits: deepClone(snap.deposits),
    resources: deepClone(snap.resources),
    tombstones: deepClone(snap.tombstones),
    ruins: deepClone(snap.ruins),
    constructionSites: deepClone(snap.constructionSites),
    flags: deepClone(snap.flags),
    nukes: deepClone(snap.nukes),
    marketOrders: deepClone(snap.marketOrders),
    transactions: deepClone(snap.transactions),
    lastBeams: deepClone(snap.lastBeams),
    lastDeaths: [],
    intents: deepClone(snap.intents),
    intentSeq: snap.intentSeq,
  };
  invalidateRoomActivity(restored);
  return restored;
}

function canonicalizeForHash(val: any): any {
  if (val === null || val === undefined) return val;
  if (val instanceof Date) return val.toISOString();
  if (Array.isArray(val)) return val.map(canonicalizeForHash);
  if (typeof val === "object") {
    const out: Record<string, any> = {};
    for (const k of Object.keys(val).sort()) {
      const v = val[k];
      if (v === undefined) continue;
      out[k] = canonicalizeForHash(v);
    }
    return out;
  }
  return val;
}

export interface StatePathDiff {
  path: string;
  a: unknown;
  b: unknown;
}

export function buildWorldStateHashPayload(
  world: WorldState,
  driverRngStates?: Record<string, number>,
): Record<string, any> {
  const rngFn = world.rng as Partial<PrngFn>;
  const rngState = typeof rngFn?.getState === "function" ? rngFn.getState() : null;

  const factions: Record<string, any> = {};
  for (const k of Object.keys(world.factions).sort()) {
    const f = world.factions[k];
    factions[k] = {
      id: f.id,
      username: f.username,
      isNpc: f.isNpc,
      allyIds: f.allyIds,
      gcl: f.gcl,
      gpl: f.gpl,
      credits: f.credits,
      cpuLimit: f.cpuLimit,
      rawMemory: f.rawMemory,
      segments: f.segments,
      activeSegments: f.activeSegments,
      publicSegments: f.publicSegments,
      defaultPublicSegment: f.defaultPublicSegment,
      activeForeignSegmentRequest: f.activeForeignSegmentRequest,
      foreignSegment: f.foreignSegment,
      interShardSegment: f.interShardSegment,
      observedRoomsNextTick: Array.from(f.observedRoomsNextTick).sort(),
    };
  }

  const rooms: Record<string, any> = {};
  for (const k of Object.keys(world.rooms).sort()) {
    const r = world.rooms[k];
    rooms[k] = {
      name: r.name,
      roomType: r.roomType,
      status: r.status ?? null,
      terrainEncoded: encodeTerrain(r.terrain),
      harvestedEnergyTotal: r.harvestedEnergyTotal,
      eventLog: r.eventLog,
    };
  }

  const structures: Record<string, any> = {};
  for (const k of Object.keys(world.structures).sort()) {
    const s = world.structures[k];
    structures[k] = {
      ...s,
      sign: s.sign
        ? {
            username: s.sign.username,
            text: s.sign.text,
            time: s.sign.time,
            datetime: s.sign.datetime instanceof Date ? s.sign.datetime.toISOString() : String(s.sign.datetime),
          }
        : s.sign,
    };
  }

  const payload = {
    time: world.time,
    seed: world.seed,
    rngState,
    idCounter: world.ids.getCounter(),
    idPrefix: world.ids.getPrefix(),
    intentSeq: world.intentSeq,
    config: world.config,
    driverRngStates: driverRngStates ?? {},
    factions,
    rooms,
    creeps: world.creeps,
    powerCreeps: world.powerCreeps,
    structures,
    sources: world.sources,
    minerals: world.minerals,
    deposits: world.deposits,
    resources: world.resources,
    tombstones: world.tombstones,
    ruins: world.ruins,
    constructionSites: world.constructionSites,
    flags: world.flags,
    nukes: world.nukes,
    marketOrders: world.marketOrders,
    transactions: world.transactions,
  };

  return canonicalizeForHash(payload);
}

export function computeWorldStateHash(
  world: WorldState,
  driverRngStates?: Record<string, number>,
): string {
  const json = JSON.stringify(buildWorldStateHashPayload(world, driverRngStates));
  return createHash("sha256").update(json).digest("hex");
}

function escapeJsonPointer(seg: string): string {
  return seg.replace(/~/g, "~0").replace(/\//g, "~1");
}

function isPlainJsonObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

export function diffCanonicalPayloads(
  a: unknown,
  b: unknown,
  maxDiffs = 10,
): StatePathDiff[] {
  const diffs: StatePathDiff[] = [];
  const walk = (va: unknown, vb: unknown, path: string): void => {
    if (diffs.length >= maxDiffs) return;
    if (Object.is(va, vb)) return;
    if (path.endsWith("/rawMemory") && typeof va === "string" && typeof vb === "string") {
      try {
        const pa = JSON.parse(va);
        const pb = JSON.parse(vb);
        if (isPlainJsonObject(pa) && isPlainJsonObject(pb)) {
          walk(pa, pb, path);
          return;
        }
      } catch {
        // Fall through to reporting raw string diff.
      }
    }
    if (Array.isArray(va) && Array.isArray(vb)) {
      const len = Math.max(va.length, vb.length);
      for (let i = 0; i < len && diffs.length < maxDiffs; i++) {
        walk(va[i], vb[i], `${path}/${i}`);
      }
      return;
    }
    if (isPlainJsonObject(va) && isPlainJsonObject(vb)) {
      const keys = new Set([...Object.keys(va), ...Object.keys(vb)]);
      for (const k of Array.from(keys).sort()) {
        if (diffs.length >= maxDiffs) break;
        walk(va[k], vb[k], `${path}/${escapeJsonPointer(k)}`);
      }
      return;
    }
    diffs.push({ path: path || "/", a: va, b: vb });
  };
  walk(a, b, "");
  return diffs;
}

export function saveSnapshotFile(filePath: string, snap: WorldSnapshot): string {
  const abs = resolve(filePath);
  const dir = dirname(abs);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(abs, JSON.stringify(snap), "utf8");
  return abs;
}

export function loadSnapshotFile(filePath: string): WorldSnapshot {
  const abs = resolve(filePath);
  if (!existsSync(abs)) {
    throw new Error(`Snapshot file not found: ${abs}`);
  }
  const snap = JSON.parse(readFileSync(abs, "utf8")) as WorldSnapshot;
  if (!snap || snap.version !== 1) {
    throw new Error(`Snapshot '${abs}' has invalid or unsupported version '${String((snap as any)?.version)}'`);
  }
  return snap;
}
