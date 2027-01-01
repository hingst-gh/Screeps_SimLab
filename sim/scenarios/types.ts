// sim/scenarios/types.ts — Declarative scenario & sweep definitions.

import type { RoomBlueprint, RoomShapeTag } from "../maps/mapGenerator.ts";
import type { CpuMode } from "../engine/apiFactory.ts";
import type { ExecutionMode, ScriptedBehavior } from "../runtime/botDrivers.ts";
import type { RoomStatusInfo } from "../engine/worldState.ts";
import type { AttackPlanName, BoostTier, EntrySide } from "./attackPlans.ts";
import type { BodySpec } from "./bodySpec.ts";

export interface CreepSpawnSpec {
  id?: string;
  name: string;
  ownerId: string;
  roomName: string;
  x: number;
  y: number;
  body: BodySpec;
  boosts?: Record<string, string>;
  memory?: Record<string, any>;
  ticksToLive?: number;
  store?: Record<string, number>;
  roleHint?: string;
}

export interface DefenderSupplySpec {
  storage?: Record<string, number>;
  terminal?: Record<string, number>;
  towers?: "full" | number;
  spawns?: "full" | number;
  extensions?: "full" | number;
  labs?: Record<string, number> | Array<Record<string, number>>;
  income?:
    | { kind: "closed" }
    | {
        kind: "remote";
        amount: number;
        interval: number;
        roomName?: string;
        target?: "storage" | "terminal";
      };
}

export interface WaveCreepSpec {
  name?: string;
  body: BodySpec;
  boosts?: Record<string, string>;
  memory?: Record<string, any>;
  x?: number;
  y?: number;
  roleHint?: string;
}

export type WavesSpec =
  | { kind: "count"; count: number }
  | { kind: "budget"; energy: number }
  | { kind: "continuous" };

export interface WaveAlternateTargetSpec {
  targetPos: { x: number; y: number };
  standPos?: { x: number; y: number };
  roomName: string;
  edge: "top" | "right" | "bottom" | "left";
  positions?: Array<{ x: number; y: number }>;
  nearPos?: { x: number; y: number };
  secondaryRoomName?: string;
  secondaryEdge?: "top" | "right" | "bottom" | "left";
  secondaryPositions?: Array<{ x: number; y: number }>;
  secondaryNearPos?: { x: number; y: number };
  reason?: string;
}

export interface WaveReinforcementSpec {
  ownerId: string;
  roomName: string;
  targetRoomName?: string;
  startTick: number;
  interval: number;
  travelDistance?: number;
  mode: "count" | "budget" | "continuous";
  maxWaves?: number;
  budgetEnergy?: number;
  initialCommittedEnergy?: number;
  edge: "top" | "right" | "bottom" | "left";
  positions?: Array<{ x: number; y: number }>;
  nearPos?: { x: number; y: number };
  creeps: WaveCreepSpec[];
  secondaryRoomName?: string;
  secondaryEdge?: "top" | "right" | "bottom" | "left";
  secondaryPositions?: Array<{ x: number; y: number }>;
  secondaryNearPos?: { x: number; y: number };
  secondaryCreeps?: WaveCreepSpec[];
  alternateTargets?: WaveAlternateTargetSpec[];
  respectSafeMode?: boolean;
  namePrefix?: string;
}

export type ScriptedEvent =
  | { tick: number; kind: "cut_remote_income"; roomName?: string; seat?: string }
  | {
      tick: number;
      kind: "spawn_wave";
      ownerId?: string;
      seat?: string;
      roomName?: string;
      edge?: "top" | "right" | "bottom" | "left";
      x?: number;
      y?: number;
      positions?: Array<{ x: number; y: number }>;
      nearPos?: { x: number; y: number };
      travelDistance?: number;
      boosts?: Record<string, string>;
      memory?: Record<string, any>;
      repeatEvery?: number;
      repeatCount?: number;
      untilTick?: number;
      respectSafeMode?: boolean;
      creeps: WaveCreepSpec[];
    }
  | {
      tick: number;
      kind: "spawn_power_creep";
      ownerId?: string;
      seat?: string;
      roomName?: string;
      name: string;
      className?: string;
      level?: number;
      x?: number;
      y?: number;
      edge?: "top" | "right" | "bottom" | "left";
      nearPos?: { x: number; y: number };
      ops?: number;
      powers?: Record<number, number>;
    }
  | {
      tick: number;
      kind: "spawn_nuke";
      ownerId?: string;
      seat?: string;
      roomName?: string;
      launchRoomName?: string;
      x: number;
      y: number;
      timeToLand: number;
    }
  | {
      tick: number;
      kind?: "console";
      seat: string;
      console: string;
      repeatEvery?: number;
      repeatCount?: number;
      untilTick?: number;
    }
  | {
      tick: number;
      kind?: "flag";
      seat: string;
      flag: { name: string; room: string; x: number; y: number; color: number; secondaryColor?: number };
    };

export type ScenarioRoomSpec =
  | {
      kind: "generated";
      roomName: string;
      seed?: number;
      ownerId?: string;
      rcl?: number;
      tags?: RoomShapeTag[];
      autoNeighbors?: boolean;
    }
  | {
      kind: "terrain-file";
      roomName?: string;
      terrainFile: string;
      seed?: number;
      sources?: Array<{ x: number; y: number }>;
      controller?: { x: number; y: number; ownerId?: string; level?: number };
      autoNeighbors?: boolean;
    }
  | {
      kind: "pool";
      mapId: string;
      roomName?: string;
      mapPoolPath?: string;
      terrainDir?: string;
      autoNeighbors?: boolean;
    }
  | {
      kind: "import";
      roomName: string;
      targetRoomName?: string;
      shard?: string;
      serverUrl?: string;
      cacheDir?: string;
      ownerId?: string;
      autoNeighbors?: boolean;
      stripStructures?: boolean;
    }
  | {
      kind: "map";
      mapId: string;
      mapsDir?: string;
      center?: string;
      size?: number;
      rooms?: string[];
      includeForeignStructures?: boolean;
      stripStructures?: boolean | string[];
    }
  | {
      kind: "blueprint";
      blueprint: RoomBlueprint;
      autoNeighbors?: boolean;
      stripStructures?: boolean;
    };

export interface ScenarioAttackPlanSpec {
  planName: AttackPlanName;
  ownerId?: string;
  defenderId?: string;
  targetRoom?: string;
  boostTier?: BoostTier;
  size?: number;
  waves?: WavesSpec | string | number;
  entryRank?: number;
  entrySide?: EntrySide;
  secondaryEntrySide?: EntrySide;
  startTick?: number;
  waveInterval?: number;
  travelDistance?: number;
  retreatThreshold?: number;
  respectSafeMode?: boolean;
  stageInNeighbor?: boolean;
  seed?: number;
}

export interface ScenarioEndConditions {
  maxTicks?: number;
  stopOnCoreLost?: boolean;
  stopOnAllSpawnsLost?: boolean;
  stopOnRaidersEliminated?: boolean;
  stopOnAttackersWithdrew?: boolean;
  quietTicks?: number;
  stopAtRcl?: number;
  disableEarlyStop?: boolean;
}

export interface ScenarioSaveStateSpec {
  path: string;
  tick?: number;
  omitLedger?: boolean;
  ledgerPath?: string;
}

export interface SeatSpawnSpec {
  x: number;
  y: number;
  name?: string;
  energy?: number;
  hits?: number;
}

export interface SeatStructureSpec {
  type: string;
  x: number;
  y: number;
  name?: string;
  energy?: number;
  store?: Record<string, number>;
  hits?: number;
  isPublic?: boolean;
}

export interface SeatRoomSetupSpec {
  roomName: string;
  rcl?: number;
  basePath?: string;
  rampartsPath?: string | string[];
  skipWallTiles?: boolean;
  spawn?: SeatSpawnSpec;
  structures?: SeatStructureSpec[];
  supply?: DefenderSupplySpec;
  stock?: string | string[];
  safeModes?: number;
  stripStructures?: boolean;
}

export interface ScenarioSampleTileSpec {
  room?: string;
  x: number;
  y: number;
  label?: string;
  structureType?: string;
}

export interface ScenarioSampleSpec {
  every?: number;
  tiles?: ScenarioSampleTileSpec[];
  rooms?: string[];
}

export interface OpponentRunMeta {
  name: string;
  commit: string;
  url: string;
  licence: string;
  sha256: string;
  fromCache: boolean;
}

export interface FactionControllerSpec {
  id: string;
  username: string;
  allyIds?: string[];
  kind: "cjs" | "scripted";
  bot?: string; // alias for botPath (supports "opponent:<name>")
  botPath?: string; // for kind === "cjs" (supports "opponent:<name>")
  behavior?: ScriptedBehavior; // for kind === "scripted"
  weights?: Record<string, number>;
  initialMemory?: Record<string, any>;
  initialMemoryFile?: string;
  memoryFile?: string; // alias for initialMemoryFile
  cpu?: { limit?: number; bucket?: number };
  cpuLimit?: number;
  cpuBucket?: number;
  globalResetAtTicks?: number[];
  roomName?: string;
  rooms?: SeatRoomSetupSpec[];
  rcl?: number;
  basePath?: string;
  rampartsPath?: string | string[];
  skipWallTiles?: boolean;
  spawn?: SeatSpawnSpec;
  structures?: SeatStructureSpec[];
  supply?: DefenderSupplySpec;
  stock?: string | string[];
  gcl?: number | { level: number; progress?: number; progressTotal?: number };
  gpl?: number | { level: number; progress?: number; progressTotal?: number };
  initialSegments?: Record<number | string, string>;
  safeModes?: number;
  stripStructures?: boolean;
  recordMemoryPath?: string;
  isOpponent?: boolean;
  opponentMeta?: OpponentRunMeta;
}

export type ScenarioGoal =
  | "defense"
  | "keeper_harvest"
  | "economy"
  | "arena";

export type EngineMode = "fast" | "reference";

export interface ScenarioSpec {
  schemaVersion?: 1;
  name: string;
  suite: string;
  variantLabel: string;
  subtitle: string;
  roomName: string;
  seed: number;
  maxTicks: number;
  startTick?: number;
  warmupTicks?: number;
  goal: ScenarioGoal;
  executionMode: ExecutionMode;
  engineMode?: EngineMode;
  cpuMode?: CpuMode;
  deterministicClock?: boolean;
  deterministicCpuStep?: number;
  captureStateForDiff?: boolean;
  watchdogMs?: number;
  shadowEvery?: number;
  enableInvaders?: boolean;
  enableKeepers?: boolean;
  enableDecay?: boolean;
  rooms: RoomBlueprint[];
  roomSpecs?: ScenarioRoomSpec[];
  stripStructures?: boolean;
  factions: FactionControllerSpec[];
  seats?: FactionControllerSpec[];
  creeps: CreepSpawnSpec[];
  hasAlly?: boolean;
  base?: string;
  ramparts?: string | string[];
  mapId?: string;
  mapPoolPath?: string;
  terrainDir?: string;
  events?: ScriptedEvent[];
  reinforcements?: WaveReinforcementSpec[];
  supply?: DefenderSupplySpec;
  stock?: string | string[];
  attackPlan?: ScenarioAttackPlanSpec;
  fromState?: string;
  saveState?: ScenarioSaveStateSpec;
  endConditions?: ScenarioEndConditions;
  stopOnCoreLost?: boolean;
  measures?: string[];
  sample?: ScenarioSampleSpec;
  mirrorX?: boolean;
  safeModes?: number;
  consoleMaxLines?: number;
  consoleMaxChars?: number;
  defenseQuietTicks?: number;
  record?: string;
  recordFrom?: number;
  recordTo?: number;
  recordEvery?: number;
  recordRooms?: string[];
  recordMemoryPath?: string;
  roomStatus?: Record<string, RoomStatusInfo>;
  offline?: boolean;
  disableEarlyStop?: boolean;
  unsafeOpponents?: boolean;
  matchKey?: string;
  mapIdLabel?: string;
  shapeTags?: string[];
  isHoldout?: boolean;
  entryRank?: number;
  entryX?: number;
  entryY?: number;
  entryReason?: string;
  secondaryEntryRank?: number;
  secondaryEntryX?: number;
  secondaryEntryY?: number;
  secondaryEntryReason?: string;
}

export type FactionControllerInput = Omit<FactionControllerSpec, "username" | "kind"> &
  Partial<Pick<FactionControllerSpec, "username" | "kind">>;

export type ScenarioSpecInput = Omit<
  ScenarioSpec,
  "suite" | "variantLabel" | "subtitle" | "roomName" | "seed" | "maxTicks" | "goal" | "executionMode" | "rooms" | "factions" | "seats" | "creeps"
> &
  Partial<
    Pick<
      ScenarioSpec,
      "suite" | "variantLabel" | "subtitle" | "roomName" | "seed" | "maxTicks" | "goal" | "executionMode" | "rooms" | "creeps"
    >
  > & {
    factions?: FactionControllerInput[];
    seats?: FactionControllerInput[];
  };

export interface SweepConfigFile {
  name: string;
  suite: string;
  maxTicks?: number;
  executionMode?: ExecutionMode;
  weightsGrid?: Array<Record<string, number>>;
  wallHitsGrid?: number[];
  seeds?: number[];
  botPath?: string;
  opponentPaths?: string[];
}
