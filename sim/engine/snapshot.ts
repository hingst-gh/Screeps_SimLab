// sim/engine/snapshot.ts — Deterministic full WorldState capture/restore & JSON persistence.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createPrng, IdGenerator, type PrngFn } from "./prng.ts";
import { decodeTerrain, encodeTerrain } from "../maps/mapGenerator.ts";
import type {
  CombatBeam,
  ConstructionSiteState,
  CreepState,
  DepositState,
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

interface SerializedFactionState extends Omit<FactionState, "observedRoomsNextTick"> {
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

export function captureWorldSnapshot(world: WorldState, meta?: Record<string, any>): WorldSnapshot {
  const rngFn = world.rng as Partial<PrngFn>;
  if (typeof rngFn?.getState !== "function") {
    throw new Error("WorldState.rng does not expose getState(); cannot capture resumable snapshot");
  }

  const factions: Record<string, SerializedFactionState> = {};
  for (const [k, f] of Object.entries(world.factions)) {
    const { observedRoomsNextTick, ...rest } = f;
    factions[k] = {
      ...deepClone(rest),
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
    const { observedRoomsNextTick, ...rest } = f;
    factions[k] = {
      ...deepClone(rest),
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
    rooms[k] = {
      ...deepClone(rest),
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

  return {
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
    intents: deepClone(snap.intents),
    intentSeq: snap.intentSeq,
  };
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
