// sim/engine/worldState.ts — Authoritative simulation state & helper math.

import { SCREEPS_CONSTANTS as C } from "./constants.ts";
import { createPrng, IdGenerator, type PrngFn } from "./prng.ts";
import { classifyRoomType } from "./coords.ts";

export const SIM_CLOCK_EPOCH_MS = Date.UTC(2025, 0, 1, 0, 0, 0);
export const SIM_CLOCK_TICK_MS = 3000;

export function simTickToEpochMs(tick: number): number {
  return SIM_CLOCK_EPOCH_MS + Math.max(0, Math.floor(tick)) * SIM_CLOCK_TICK_MS;
}

export function simTickToDate(tick: number): Date {
  return new Date(simTickToEpochMs(tick));
}

export interface PosData {
  x: number;
  y: number;
  roomName: string;
}

export interface BodyPartState {
  type: string;
  hits: number;
  boost?: string;
}

export interface EffectState {
  effect: number;
  level?: number;
  ticksRemaining: number;
}

export interface FactionLedger {
  bodyEnergyCost: number;
  boostMineralCost: number;
  boostEnergyCost: number;
  towerEnergySpent: number;
  towerAttackEnergy: number;
  towerHealEnergy: number;
  towerRepairEnergy: number;
  repairEnergySpent: number;
  buildEnergySpent: number;
  upgradeEnergySpent: number;
  terminalFeeSpent: number;
  energyHarvested: number;
  ownEnergyHarvested: number;
  remoteEnergyHarvested: number;
  mineralsHarvested: number;
  powerProcessed: number;
  damageDealtCreeps: number;
  damageDealtStructures: number;
  damageTaken: number;
  healingDone: number;
  creepsSpawned: number;
  creepsLost: number;
  creepsKilled: number;
  creepsExpired: number;
  creepsRecycled: number;
  structuresBuilt: number;
  structuresLost: number;
  borderBounces: number;
  spawnBusyTicks: number;
  ordersCount: number;
  memoryBytesLast: number;
  cpuUsedTotalMs: number;
  jsCpuTotalMs: number;
  modelCpuTotal: number;
  intentCpuTotal: number;
  intentCountTotal: number;
  cpuSamplesMs: number[];
  modelCpuSamples: number[];
  wallCpuSamplesMs: number[];
  maxCpuMs: number;
  maxModelCpu: number;
  maxWallMs: number;
  minBucket: number;
  tickLimitExceededTicks: number;
}

export interface BotErrorRecord {
  tick: number;
  message: string;
  stack?: string;
}

export const DEFAULT_CONSOLE_LINE_LIMIT = 2000;
export const DEFAULT_CONSOLE_CHAR_LIMIT = 16384;

export interface FactionState {
  id: string;
  username: string;
  isNpc: boolean;
  allyIds: string[];
  gcl: { level: number; progress: number; progressTotal: number };
  gpl: { level: number; progress: number; progressTotal: number };
  credits: number;
  cpuLimit: number;
  cpuBucket: number;
  rawMemory: string;
  rawMemorySetThisTick: boolean;
  segments: Record<number, string>;
  activeSegments: number[];
  publicSegments: number[];
  defaultPublicSegment: number | null;
  activeForeignSegmentRequest: { username: string; id: number | null } | null;
  foreignSegment: { username: string; id: number; data: string } | null;
  interShardSegment: string;
  observedRoomsNextTick: Set<string>;
  botConsoleLogs: Array<{ tick: number; level: string; text: string }>;
  botConsoleDropped: number;
  botErrors: BotErrorRecord[];
  notifyCalls: Array<{ tick: number; message: string; groupInterval?: number }>;
  nonDeterministic: boolean;
  ledger: FactionLedger;
}

export interface CreepState {
  id: string;
  name: string;
  ownerId: string;
  pos: PosData;
  body: BodyPartState[];
  hits: number;
  hitsMax: number;
  fatigue: number;
  store: Record<string, number>;
  storeCapacity: number;
  ticksToLive: number;
  spawning: boolean;
  saying?: string;
  notifyWhenAttacked: boolean;
  exitedOnTick?: number;
  effects: EffectState[];
  roleHint?: string;
  lairId?: string;
  memorySourceId?: string;
  strongholdId?: string;
}

export interface PowerCreepState {
  id: string;
  name: string;
  ownerId: string;
  className: string;
  level: number;
  pos: PosData | null; // null if unspawned
  hits: number;
  hitsMax: number;
  store: Record<string, number>;
  storeCapacity: number;
  ticksToLive: number;
  spawnCooldownTime: number;
  deleteTime?: number;
  powers: Record<number, { level: number; cooldown: number }>;
  saying?: string;
  notifyWhenAttacked: boolean;
  exitedOnTick?: number;
  effects: EffectState[];
}

export interface SpawningState {
  name: string;
  needTime: number;
  remainingTime: number;
  directions?: number[];
  body: string[];
  ownerId: string;
  cost: number;
}

export interface StructureState {
  id: string;
  structureType: string;
  ownerId?: string;
  pos: PosData;
  hits: number;
  hitsMax: number;
  store: Record<string, number>;
  storeCapacity: number;
  effects: EffectState[];
  notifyWhenAttacked: boolean;

  // Type-specific fields
  name?: string; // spawn
  spawning?: SpawningState | null; // spawn, invaderCore
  level?: number; // controller, factory, invaderCore
  progress?: number; // controller
  progressTotal?: number; // controller
  ticksToDowngrade?: number; // controller
  upgradeBlocked?: number; // controller
  safeMode?: number; // controller
  safeModeAvailable?: number; // controller
  safeModeCooldown?: number; // controller
  reservation?: { username: string; ownerId: string; ticksToEnd: number } | null;
  sign?: { username: string; text: string; time: number; datetime: Date } | null;
  isPowerEnabled?: boolean; // controller
  isPublic?: boolean; // rampart
  ticksToDecay?: number; // rampart, road, container, powerBank, portal, invaderCore
  cooldown?: number; // link, lab, factory, terminal, extractor, nuker
  mineralType?: string | null; // lab
  ticksToSpawn?: number; // keeperLair
  destination?: PosData; // portal
  power?: number; // powerBank
  spawnedCreepIds?: string[]; // keeperLair / invaderCore
  observeRoom?: string | null; // observer
  strongholdId?: string; // invaderCore & stronghold structures
  templateName?: string; // invaderCore
  strongholdBehavior?: string; // invaderCore
  depositType?: string; // invaderCore
  ticksToDeploy?: number; // invaderCore
  hitsTarget?: number; // stronghold rampart
  population?: Array<{ body: string; behavior: string }>; // invaderCore
}

export interface SourceState {
  id: string;
  pos: PosData;
  energy: number;
  energyCapacity: number;
  ticksToRegeneration: number;
  regenActive?: boolean;
  effects: EffectState[];
}

export interface MineralState {
  id: string;
  pos: PosData;
  mineralType: string;
  mineralAmount: number;
  density: number;
  ticksToRegeneration: number;
  regenActive?: boolean;
  effects: EffectState[];
}

export interface DepositState {
  id: string;
  pos: PosData;
  depositType: string;
  harvested: number;
  cooldown: number;
  lastCooldown: number;
  ticksToDecay: number;
}

export interface ResourceState {
  id: string;
  pos: PosData;
  resourceType: string;
  amount: number;
}

export interface TombstoneState {
  id: string;
  pos: PosData;
  creepName: string;
  creepId: string;
  ownerId: string;
  deathTime: number;
  ticksToDecay: number;
  store: Record<string, number>;
}

export interface RuinState {
  id: string;
  pos: PosData;
  structureType: string;
  structureId: string;
  ownerId?: string;
  destroyTime: number;
  ticksToDecay: number;
  store: Record<string, number>;
}

export interface ConstructionSiteState {
  id: string;
  ownerId: string;
  pos: PosData;
  structureType: string;
  progress: number;
  progressTotal: number;
  name?: string;
}

export interface FlagState {
  id: string;
  name: string;
  ownerId: string;
  pos: PosData;
  color: number;
  secondaryColor: number;
}

export interface NukeState {
  id: string;
  pos: PosData;
  launchRoomName: string;
  ownerId: string;
  timeToLand: number;
}

export interface MarketOrderState {
  id: string;
  created: number;
  active: boolean;
  type: "buy" | "sell";
  resourceType: string;
  roomName?: string;
  ownerId: string; // "npc" for seeded NPC liquidity
  amount: number;
  remainingAmount: number;
  totalAmount?: number;
  price: number;
}

export interface MarketTransactionState {
  transactionId: string;
  time: number;
  sender?: { username: string };
  recipient?: { username: string };
  resourceType: string;
  amount: number;
  from: string;
  to: string;
  description: string;
  order?: { id: string; type: "buy" | "sell"; price: number };
}

export interface RoomEventEntry {
  event: number;
  objectId: string;
  data: Record<string, any>;
}

export type CombatBeamKind =
  | "attack"
  | "ranged"
  | "ranged_mass"
  | "heal"
  | "ranged_heal"
  | "repair"
  | "dismantle"
  | "tower_attack"
  | "tower_heal"
  | "tower_repair"
  | "build";

export interface CombatBeam {
  roomName: string;
  fromId?: string;
  fromOwner?: string;
  toId?: string;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  kind: CombatBeamKind;
  amount?: number;
  color?: string;
}

export type CreepDeathCause = "killed" | "expired" | "recycled" | "suicide" | "nuke";

export interface CreepDamageHistoryTick {
  tick: number;
  tower: Record<string, number>;
  melee: Record<string, number>;
  ranged: Record<string, number>;
  heal: number;
}

export interface CreepDeathRecord {
  tick: number;
  id: string;
  name: string;
  owner: string;
  room: string;
  x: number;
  y: number;
  cause: CreepDeathCause;
  recentCombat?: CreepDamageHistoryTick[];
  damageBySource?: {
    tower: Record<string, number>;
    melee: Record<string, number>;
    ranged: Record<string, number>;
  };
  healingReceived?: number;
}

export type RoomStatusValue = "normal" | "closed" | "novice" | "respawn";

export interface RoomStatusInfo {
  status: RoomStatusValue;
  timestamp: number | null;
}

export type EnergyDeliveryTarget = "spawn" | "extension" | "tower" | "storage" | "terminal" | "link";
export type EnergyDeliveredBreakdown = Record<EnergyDeliveryTarget, number>;

export function createEmptyDeliveredBreakdown(): EnergyDeliveredBreakdown {
  return { spawn: 0, extension: 0, tower: 0, storage: 0, terminal: 0, link: 0 };
}

export interface RoomSeatEconCounters {
  energyHarvested: number;
  spawnEnergySpent: number;
  buildEnergySpent: number;
  upgradeEnergySpent: number;
  repairEnergySpent: number;
  energyDelivered: number;
  deliveredTo: EnergyDeliveredBreakdown;
  energyPickedUp: number;
}

export interface RoomState {
  name: string;
  roomType: "normal" | "highway" | "sk" | "center";
  status?: RoomStatusInfo;
  terrain: Uint8Array; // 2500 bytes, indexed y * 50 + x
  harvestedEnergyTotal: number;
  econBySeat: Record<string, RoomSeatEconCounters>;
  eventLog: RoomEventEntry[];
  visuals: Record<string, any[]>;
}

export interface IntentRecord {
  factionId: string;
  kind: string;
  actorId: string;
  args: Record<string, any>;
  seq: number;
}

export interface WorldConfig {
  seed: number;
  enableInvaders: boolean;
  enableKeepers: boolean;
  enableDecay: boolean;
  idleRoomFastPath?: boolean;
  nukeLandTime?: number;
  skipNpcMarket?: boolean;
}

export interface WorldState {
  time: number;
  seed: number;
  rng: PrngFn;
  ids: IdGenerator;
  config: WorldConfig;
  factions: Record<string, FactionState>;
  rooms: Record<string, RoomState>;
  creeps: Record<string, CreepState>;
  powerCreeps: Record<string, PowerCreepState>;
  structures: Record<string, StructureState>;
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
  lastDeaths: CreepDeathRecord[];
  intents: IntentRecord[];
  intentSeq: number;
}

export function createEmptyLedger(): FactionLedger {
  return {
    bodyEnergyCost: 0,
    boostMineralCost: 0,
    boostEnergyCost: 0,
    towerEnergySpent: 0,
    towerAttackEnergy: 0,
    towerHealEnergy: 0,
    towerRepairEnergy: 0,
    repairEnergySpent: 0,
    buildEnergySpent: 0,
    upgradeEnergySpent: 0,
    terminalFeeSpent: 0,
    energyHarvested: 0,
    ownEnergyHarvested: 0,
    remoteEnergyHarvested: 0,
    mineralsHarvested: 0,
    powerProcessed: 0,
    damageDealtCreeps: 0,
    damageDealtStructures: 0,
    damageTaken: 0,
    healingDone: 0,
    creepsSpawned: 0,
    creepsLost: 0,
    creepsKilled: 0,
    creepsExpired: 0,
    creepsRecycled: 0,
    structuresBuilt: 0,
    structuresLost: 0,
    borderBounces: 0,
    spawnBusyTicks: 0,
    ordersCount: 0,
    memoryBytesLast: 2,
    cpuUsedTotalMs: 0,
    jsCpuTotalMs: 0,
    modelCpuTotal: 0,
    intentCpuTotal: 0,
    intentCountTotal: 0,
    cpuSamplesMs: [],
    modelCpuSamples: [],
    wallCpuSamplesMs: [],
    maxCpuMs: 0,
    maxModelCpu: 0,
    maxWallMs: 0,
    minBucket: 10000,
    tickLimitExceededTicks: 0,
  };
}

export function createFactionState(
  id: string,
  username: string,
  opts: { isNpc?: boolean; allyIds?: string[]; credits?: number; cpuLimit?: number } = {},
): FactionState {
  return {
    id,
    username,
    isNpc: Boolean(opts.isNpc),
    allyIds: opts.allyIds ? [...opts.allyIds] : [],
    gcl: { level: 1, progress: 0, progressTotal: C.GCL_MULTIPLY },
    gpl: { level: 0, progress: 0, progressTotal: C.POWER_LEVEL_MULTIPLY },
    credits: opts.credits ?? 100_000,
    cpuLimit: opts.cpuLimit ?? 20, // U2: default 20 like a new account
    cpuBucket: 5000,
    rawMemory: "{}",
    rawMemorySetThisTick: false,
    segments: {},
    activeSegments: [],
    publicSegments: [],
    defaultPublicSegment: null,
    activeForeignSegmentRequest: null,
    foreignSegment: null,
    interShardSegment: "",
    observedRoomsNextTick: new Set(),
    botConsoleLogs: [],
    botConsoleDropped: 0,
    botErrors: [],
    notifyCalls: [],
    nonDeterministic: false,
    ledger: createEmptyLedger(),
  };
}

export function createWorldState(
  seed = 1,
  configOverrides: Partial<WorldConfig> = {},
): WorldState {
  const world: WorldState = {
    time: 1,
    seed,
    rng: createPrng(seed),
    ids: new IdGenerator(seed),
    config: {
      seed,
      enableInvaders: configOverrides.enableInvaders ?? true,
      enableKeepers: configOverrides.enableKeepers ?? true,
      enableDecay: configOverrides.enableDecay ?? true,
      idleRoomFastPath: configOverrides.idleRoomFastPath ?? false,
      nukeLandTime: configOverrides.nukeLandTime,
      skipNpcMarket: configOverrides.skipNpcMarket,
    },
    factions: {},
    rooms: {},
    creeps: {},
    powerCreeps: {},
    structures: {},
    sources: {},
    minerals: {},
    deposits: {},
    resources: {},
    tombstones: {},
    ruins: {},
    constructionSites: {},
    flags: {},
    nukes: {},
    marketOrders: {},
    transactions: [],
    lastBeams: [],
    lastDeaths: [],
    intents: [],
    intentSeq: 0,
  };
  // Always ensure standard NPC factions exist
  world.factions["Invader"] = createFactionState("Invader", "Invader", { isNpc: true });
  world.factions["Source Keeper"] = createFactionState("Source Keeper", "Source Keeper", { isNpc: true });
  if (!world.config.skipNpcMarket) seedNpcMarketOrders(world);
  return world;
}

export function seedNpcMarketOrders(world: WorldState): void {
  const basePrices: Record<string, number> = {
    energy: 0.05,
    H: 0.4,
    O: 0.4,
    U: 0.5,
    L: 0.5,
    K: 0.5,
    Z: 0.5,
    X: 1.5,
    G: 2.0,
    power: 5.0,
    battery: 2.5,
  };
  for (const [res, price] of Object.entries(basePrices)) {
    const buyId = world.ids.nextId();
    world.marketOrders[buyId] = {
      id: buyId,
      created: 0,
      active: true,
      type: "buy",
      resourceType: res,
      roomName: "E0S0",
      ownerId: "npc",
      amount: 100_000,
      remainingAmount: 100_000,
      price: Number((price * 0.9).toFixed(3)),
    };
    const sellId = world.ids.nextId();
    world.marketOrders[sellId] = {
      id: sellId,
      created: 0,
      active: true,
      type: "sell",
      resourceType: res,
      roomName: "E0S0",
      ownerId: "npc",
      amount: 100_000,
      remainingAmount: 100_000,
      price: Number((price * 1.1).toFixed(3)),
    };
  }
}

export function getRoomSeatEcon(
  world: WorldState,
  roomName: string,
  seatId: string | undefined,
): RoomSeatEconCounters | undefined {
  if (!seatId) return undefined;
  const room = world.rooms[roomName];
  if (!room) return undefined;
  let entry = room.econBySeat[seatId];
  if (!entry) {
    entry = {
      energyHarvested: 0,
      spawnEnergySpent: 0,
      buildEnergySpent: 0,
      upgradeEnergySpent: 0,
      repairEnergySpent: 0,
      energyDelivered: 0,
      deliveredTo: createEmptyDeliveredBreakdown(),
      energyPickedUp: 0,
    };
    room.econBySeat[seatId] = entry;
  } else if (!entry.deliveredTo) {
    entry.deliveredTo = createEmptyDeliveredBreakdown();
  }
  return entry;
}

export function ensureRoom(world: WorldState, name: string, terrain?: Uint8Array): RoomState {
  const existing = world.rooms[name];
  if (existing) {
    if (terrain) existing.terrain = terrain;
    return existing;
  }
  const room: RoomState = {
    name,
    roomType: classifyRoomType(name),
    terrain: terrain ?? new Uint8Array(2500),
    harvestedEnergyTotal: 0,
    econBySeat: {},
    eventLog: [],
    visuals: {},
  };
  world.rooms[name] = room;
  return room;
}

export function calcBodyCost(body: string[]): number {
  let total = 0;
  for (const p of body) total += C.BODYPART_COST[p] ?? 0;
  return total;
}

export function calcCreepCarryCapacity(body: BodyPartState[]): number {
  let cap = 0;
  for (const p of body) {
    if (p.type === C.CARRY && p.hits > 0) {
      const mult = p.boost ? C.BOOSTS.carry?.[p.boost]?.capacity ?? 1 : 1;
      cap += C.CARRY_CAPACITY * mult;
    }
  }
  return cap;
}

export function calcActiveBodyparts(creep: CreepState, partType: string): number {
  let count = 0;
  for (const p of creep.body) {
    if (p.type === partType && p.hits > 0) count++;
  }
  return count;
}

export function calcPartBoostMultiplier(
  creep: CreepState,
  partType: string,
  effectKey: string,
): number {
  let total = 0;
  for (const p of creep.body) {
    if (p.type !== partType || p.hits <= 0) continue;
    const mult = p.boost ? C.BOOSTS[partType]?.[p.boost]?.[effectKey] ?? 1 : 1;
    total += mult;
  }
  return total;
}

export function sumStore(store: Record<string, number>): number {
  let total = 0;
  for (const k of Object.keys(store)) total += store[k] ?? 0;
  return total;
}

export function addStore(store: Record<string, number>, res: string, amount: number): void {
  if (amount <= 0) return;
  store[res] = (store[res] ?? 0) + amount;
}

export function removeStore(store: Record<string, number>, res: string, amount: number): number {
  const avail = store[res] ?? 0;
  const taken = Math.min(avail, amount);
  const next = avail - taken;
  if (next <= 0 && res !== "energy") delete store[res];
  else store[res] = Math.max(0, next);
  return taken;
}

export function isFriendly(world: WorldState, factionA: string | undefined, factionB: string | undefined): boolean {
  if (!factionA || !factionB) return false;
  if (factionA === factionB) return true;
  const f = world.factions[factionA];
  return Boolean(f && f.allyIds.includes(factionB));
}

// Screeps sequential front-to-back damage accounting for boosted TOUGH damage multipliers.
export function applyDamageToCreep(creep: CreepState, rawDamage: number): number {
  let remaining = rawDamage;
  let actualDamage = 0;
  for (let i = 0; i < creep.body.length && remaining > 0; i++) {
    const part = creep.body[i];
    if (part.hits <= 0) continue;
    const dmgMult =
      part.type === C.TOUGH && part.boost
        ? C.BOOSTS.tough?.[part.boost]?.damage ?? 1
        : 1;
    const partIncoming = remaining * dmgMult;
    if (partIncoming <= part.hits) {
      part.hits -= partIncoming;
      actualDamage += partIncoming;
      remaining = 0;
    } else {
      const consumed = part.hits / dmgMult;
      actualDamage += part.hits;
      part.hits = 0;
      remaining -= consumed;
    }
  }
  let hits = 0;
  for (const p of creep.body) hits += Math.ceil(p.hits);
  creep.hits = Math.max(0, Math.min(creep.hitsMax, hits));
  creep.storeCapacity = calcCreepCarryCapacity(creep.body);
  return actualDamage;
}

// Screeps sequential back-to-front healing across body parts.
export function applyHealToCreep(creep: CreepState, healAmount: number): number {
  let remaining = healAmount;
  let healed = 0;
  for (let i = creep.body.length - 1; i >= 0 && remaining > 0; i--) {
    const part = creep.body[i];
    if (part.hits >= 100) continue;
    const need = 100 - part.hits;
    const applied = Math.min(need, remaining);
    part.hits += applied;
    healed += applied;
    remaining -= applied;
  }
  let hits = 0;
  for (const p of creep.body) hits += Math.ceil(p.hits);
  creep.hits = Math.max(0, Math.min(creep.hitsMax, hits));
  creep.storeCapacity = calcCreepCarryCapacity(creep.body);
  return healed;
}

export const INDESTRUCTIBLE_STRUCTURE_TYPES: ReadonlySet<string> = new Set([
  "controller",
  "keeperLair",
  "portal",
]);

export function isIndestructibleStructure(s: { structureType: string }): boolean {
  return INDESTRUCTIBLE_STRUCTURE_TYPES.has(s.structureType);
}

export function getStructureMaxHits(structureType: string, rcl = 8): number {
  switch (structureType) {
    case "controller":
    case "keeperLair":
    case "portal":
      return 0;
    case "spawn": return C.SPAWN_HITS;
    case "extension": return C.EXTENSION_HITS;
    case "road": return C.ROAD_HITS;
    case "constructedWall": return C.WALL_HITS_MAX;
    case "rampart": return C.RAMPART_HITS_MAX[Math.max(2, rcl)] ?? C.RAMPART_HITS_MAX[8];
    case "link": return C.LINK_HITS_MAX;
    case "storage": return C.STORAGE_HITS;
    case "tower": return C.TOWER_HITS;
    case "observer": return C.OBSERVER_HITS;
    case "powerBank": return C.POWER_BANK_HITS;
    case "powerSpawn": return C.POWER_SPAWN_HITS;
    case "extractor": return C.EXTENSION_HITS;
    case "lab": return C.LAB_HITS;
    case "terminal": return C.TERMINAL_HITS;
    case "container": return C.CONTAINER_HITS;
    case "nuker": return C.NUKER_HITS;
    case "factory": return C.FACTORY_HITS;
    case "invaderCore": return C.INVADER_CORE_HITS;
    default: return 1000;
  }
}

export function getStructureStoreCapacity(structureType: string, rcl = 8): number {
  switch (structureType) {
    case "spawn": return C.SPAWN_ENERGY_CAPACITY;
    case "extension": return C.EXTENSION_ENERGY_CAPACITY[rcl] ?? 50;
    case "link": return C.LINK_CAPACITY;
    case "storage": return C.STORAGE_CAPACITY;
    case "tower": return C.TOWER_CAPACITY;
    case "powerSpawn": return C.POWER_SPAWN_ENERGY_CAPACITY + C.POWER_SPAWN_POWER_CAPACITY;
    case "lab": return C.LAB_ENERGY_CAPACITY + C.LAB_MINERAL_CAPACITY;
    case "terminal": return C.TERMINAL_CAPACITY;
    case "container": return C.CONTAINER_CAPACITY;
    case "nuker": return C.NUKER_ENERGY_CAPACITY + C.NUKER_GHODIUM_CAPACITY;
    case "factory": return C.FACTORY_CAPACITY;
    default: return 0;
  }
}

// S5: Exact port of @screeps/engine utils.js:456-507 checkStructureAgainstController.
// Fast-path avoids sorting/allocating when count <= limit or only 1 ever allowed.
export function isStructureActive(world: WorldState, s: StructureState, ctrl?: StructureState): boolean {
  if (!s.ownerId) return true;
  if (!(s.structureType in C.CONTROLLER_STRUCTURES)) return true;
  let roomCtrl = ctrl;
  if (!roomCtrl) {
    for (const id in world.structures) {
      const st = world.structures[id];
      if (st.pos.roomName === s.pos.roomName && st.structureType === "controller") {
        roomCtrl = st;
        break;
      }
    }
  }
  if (!roomCtrl || (roomCtrl.level ?? 0) < 1 || roomCtrl.ownerId !== s.ownerId) return false;
  let allowedRemaining = C.CONTROLLER_STRUCTURES[s.structureType]?.[roomCtrl.level ?? 0] ?? 0;
  if (allowedRemaining === 0) return false;
  if (C.CONTROLLER_STRUCTURES[s.structureType]?.[8] === 1) return true;
  if (allowedRemaining >= 2500) return true;

  let foundSelf = false;
  const objDist = Math.max(Math.abs(s.pos.x - roomCtrl.pos.x), Math.abs(s.pos.y - roomCtrl.pos.y));
  for (const id in world.structures) {
    const cmp = world.structures[id];
    if (cmp.pos.roomName !== s.pos.roomName || cmp.structureType !== s.structureType || cmp.ownerId !== s.ownerId) {
      continue;
    }
    const cmpDist = Math.max(Math.abs(cmp.pos.x - roomCtrl.pos.x), Math.abs(cmp.pos.y - roomCtrl.pos.y));
    if (cmpDist < objDist) {
      allowedRemaining--;
      if (allowedRemaining === 0) return false;
    } else if (!foundSelf && cmpDist === objDist) {
      if (cmp === s || cmp.id === s.id) {
        foundSelf = true;
      } else {
        allowedRemaining--;
        if (allowedRemaining === 0) return false;
      }
    }
  }
  return true;
}

// S4: Exact port of @screeps/engine room/create-construction-site.js + utils.js:128-189,338-354.
export function validateConstructionSitePlacement(
  world: WorldState,
  roomName: string,
  x: number,
  y: number,
  structureType: string,
  factionId: string,
  skipAvailability = false,
): { ok: true; progressTotal: number } | { ok: false; code: number } {
  const baseCost = C.CONSTRUCTION_COST[structureType];
  if (!baseCost) return { ok: false, code: C.ERR_INVALID_ARGS };
  if (!Number.isInteger(x) || !Number.isInteger(y) || x <= 0 || x >= 49 || y <= 0 || y >= 49) {
    return { ok: false, code: C.ERR_INVALID_TARGET };
  }
  const room = world.rooms[roomName];
  if (!room) return { ok: false, code: C.ERR_INVALID_TARGET };

  let ctrl: StructureState | undefined;
  let sameTypeCount = 0;
  let hasSameTypeAtTile = false;
  let hasSiteAtTile = false;
  let hasBlockingStructAtTile = false;
  let hasExtractorAtTile = false;
  for (const id in world.structures) {
    const s = world.structures[id];
    if (s.pos.roomName !== roomName) continue;
    if (s.structureType === "controller") ctrl = s;
    if (s.structureType === structureType) sameTypeCount++;
    if (s.pos.x === x && s.pos.y === y) {
      if (s.structureType === structureType) hasSameTypeAtTile = true;
      if (s.structureType === "extractor") hasExtractorAtTile = true;
      if (s.structureType !== "rampart" && s.structureType !== "road" && C.CONSTRUCTION_COST[s.structureType]) {
        hasBlockingStructAtTile = true;
      }
    }
  }
  for (const id in world.constructionSites) {
    const cs = world.constructionSites[id];
    if (cs.pos.roomName !== roomName) continue;
    if (cs.structureType === structureType) sameTypeCount++;
    if (cs.pos.x === x && cs.pos.y === y) hasSiteAtTile = true;
  }

  if (/^(W|E)/.test(roomName)) {
    if (ctrl && ((ctrl.ownerId && ctrl.ownerId !== factionId) || (ctrl.reservation && ctrl.reservation.ownerId !== factionId))) {
      return { ok: false, code: C.ERR_INVALID_TARGET };
    }
    if (!skipAvailability) {
      const rcl = ctrl && ctrl.ownerId && (ctrl.level ?? 0) > 0 ? (ctrl.level ?? 0) : 0;
      const limit = C.CONTROLLER_STRUCTURES[structureType]?.[rcl] ?? 0;
      if (sameTypeCount >= limit) return { ok: false, code: C.ERR_RCL_NOT_ENOUGH };
    }
  }

  if (structureType !== "road" && structureType !== "container" && (x === 1 || x === 48 || y === 1 || y === 48)) {
    const borderTiles =
      x === 1 ? [[0, y - 1], [0, y], [0, y + 1]] :
      x === 48 ? [[49, y - 1], [49, y], [49, y + 1]] :
      y === 1 ? [[x - 1, 0], [x, 0], [x + 1, 0]] :
      [[x - 1, 49], [x, 49], [x + 1, 49]];
    for (let i = 0; i < borderTiles.length; i++) {
      const [bx, by] = borderTiles[i];
      if ((room.terrain[by * 50 + bx] & 1) === 0) {
        return { ok: false, code: C.ERR_INVALID_TARGET };
      }
    }
  }

  const tile = room.terrain[y * 50 + x];
  if (structureType !== "extractor" && structureType !== "road" && (tile & 1) !== 0) {
    return { ok: false, code: C.ERR_INVALID_TARGET };
  }
  if (hasSameTypeAtTile || hasSiteAtTile) return { ok: false, code: C.ERR_INVALID_TARGET };

  if (structureType === "extractor") {
    let hasMineral = false;
    for (const id in world.minerals) {
      const m = world.minerals[id];
      if (m.pos.roomName === roomName && m.pos.x === x && m.pos.y === y) {
        hasMineral = true;
        break;
      }
    }
    if (!hasMineral || hasExtractorAtTile) return { ok: false, code: C.ERR_INVALID_TARGET };
  } else if (structureType !== "rampart" && structureType !== "road" && hasBlockingStructAtTile) {
    return { ok: false, code: C.ERR_INVALID_TARGET };
  }

  let progressTotal = baseCost;
  if (structureType === "road") {
    if ((tile & 2) !== 0) progressTotal *= C.CONSTRUCTION_COST_ROAD_SWAMP_RATIO;
    if ((tile & 1) !== 0) progressTotal *= C.CONSTRUCTION_COST_ROAD_WALL_RATIO;
  }
  return { ok: true, progressTotal };
}

export function getRoomEnergyStats(world: WorldState, roomName: string, ownerId?: string, skipActiveCheck = false): {
  energyAvailable: number;
  energyCapacityAvailable: number;
} {
  let avail = 0;
  let cap = 0;
  let ctrl: StructureState | undefined;
  for (const id in world.structures) {
    const s = world.structures[id];
    if (s.pos.roomName === roomName && s.structureType === "controller") {
      ctrl = s;
      break;
    }
  }
  const rcl = ctrl?.level ?? 1;
  for (const id in world.structures) {
    const s = world.structures[id];
    if (s.pos.roomName !== roomName) continue;
    if (ownerId && s.ownerId !== ownerId) continue;
    if (s.structureType !== "spawn" && s.structureType !== "extension") continue;
    if (!skipActiveCheck && !isStructureActive(world, s, ctrl)) continue;
    if (s.structureType === "spawn") {
      avail += s.store.energy ?? 0;
      cap += C.SPAWN_ENERGY_CAPACITY;
    } else {
      avail += s.store.energy ?? 0;
      cap += C.EXTENSION_ENERGY_CAPACITY[rcl] ?? 50;
    }
  }
  return { energyAvailable: avail, energyCapacityAvailable: cap };
}

export function spawnCreepRecord(
  world: WorldState,
  opts: {
    id?: string;
    name: string;
    ownerId: string;
    pos: PosData;
    body: string[];
    boosts?: Record<string, string> | Array<string | undefined>;
    spawning?: boolean;
    roleHint?: string;
    lairId?: string;
    strongholdId?: string;
    ticksToLive?: number;
  },
): CreepState {
  const id = opts.id && !world.creeps[opts.id] ? opts.id : world.ids.nextId();
  const body: BodyPartState[] = opts.body.map((type, idx) => ({
    type,
    hits: 100,
    boost: Array.isArray(opts.boosts) ? opts.boosts[idx] : opts.boosts?.[type],
  }));
  const hitsMax = body.length * 100;
  const hasClaim = opts.body.includes("claim");
  const creep: CreepState = {
    id,
    name: opts.name,
    ownerId: opts.ownerId,
    pos: { ...opts.pos },
    body,
    hits: hitsMax,
    hitsMax,
    fatigue: 0,
    store: { energy: 0 },
    storeCapacity: calcCreepCarryCapacity(body),
    ticksToLive: opts.ticksToLive ?? (hasClaim ? C.CREEP_CLAIM_LIFE_TIME : C.CREEP_LIFE_TIME),
    spawning: Boolean(opts.spawning),
    notifyWhenAttacked: true,
    effects: [],
    roleHint: opts.roleHint,
    lairId: opts.lairId,
    strongholdId: opts.strongholdId,
  };
  world.creeps[id] = creep;
  return creep;
}

export function updateFactionGpl(faction: FactionState, powerDelta: number): void {
  const curBase = Math.pow(faction.gpl.level, C.POWER_LEVEL_POW) * C.POWER_LEVEL_MULTIPLY;
  const totalPower = Math.max(0, curBase + faction.gpl.progress + powerDelta);
  const level = Math.floor(Math.pow(totalPower / C.POWER_LEVEL_MULTIPLY, 1 / C.POWER_LEVEL_POW));
  const base = Math.pow(level, C.POWER_LEVEL_POW) * C.POWER_LEVEL_MULTIPLY;
  const next = Math.pow(level + 1, C.POWER_LEVEL_POW) * C.POWER_LEVEL_MULTIPLY;
  faction.gpl = {
    level,
    progress: totalPower - base,
    progressTotal: next - base,
  };
}

// Match @screeps/engine src/utils.js:690-694 (used by labs/unboost-creep.js:47)
let reactionReagentsMap: Record<string, [string, string]> | null = null;
const totalReactionTimeCache = new Map<string, number>();

export function calcTotalReactionsTime(mineral: string): number {
  const hit = totalReactionTimeCache.get(mineral);
  if (hit !== undefined) return hit;
  if (!reactionReagentsMap) {
    reactionReagentsMap = {};
    for (const r1 of Object.keys(C.REACTIONS)) {
      const row = C.REACTIONS[r1];
      for (const r2 of Object.keys(row)) {
        reactionReagentsMap[row[r2]] = [r1, r2];
      }
    }
  }
  const calc = (m: string): number => {
    const rt = C.REACTION_TIME[m];
    if (!rt) return 0;
    const pair = reactionReagentsMap![m];
    if (!pair) return rt;
    return rt + calc(pair[0]) + calc(pair[1]);
  };
  const val = calc(mineral);
  totalReactionTimeCache.set(mineral, val);
  return val;
}
