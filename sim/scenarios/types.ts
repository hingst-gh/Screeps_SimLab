// sim/scenarios/types.ts — Declarative scenario & sweep definitions.

import type { RoomBlueprint } from "../maps/mapGenerator.ts";
import type { CpuMode } from "../engine/apiFactory.ts";
import type { ExecutionMode, ScriptedBehavior } from "../runtime/botDrivers.ts";
import type { RoomStatusInfo } from "../engine/worldState.ts";

export interface CreepSpawnSpec {
  name: string;
  ownerId: string;
  roomName: string;
  x: number;
  y: number;
  body: string[];
  boosts?: Record<string, string>;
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
  body: string[];
  boosts?: Record<string, string>;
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
      positions?: Array<{ x: number; y: number }>;
      nearPos?: { x: number; y: number };
      travelDistance?: number;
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
  | { tick: number; kind?: "console"; seat: string; console: string }
  | {
      tick: number;
      kind?: "flag";
      seat: string;
      flag: { name: string; room: string; x: number; y: number; color: number; secondaryColor?: number };
    };

export interface FactionControllerSpec {
  id: string;
  username: string;
  allyIds?: string[];
  kind: "cjs" | "scripted";
  botPath?: string; // for kind === "cjs"
  behavior?: ScriptedBehavior; // for kind === "scripted"
  weights?: Record<string, number>;
  initialMemory?: Record<string, any>;
  cpuLimit?: number;
  cpuBucket?: number;
  globalResetAtTicks?: number[];
  roomName?: string;
  rcl?: number;
  basePath?: string;
  rampartsPath?: string;
  supply?: DefenderSupplySpec;
  gcl?: number | { level: number; progress?: number; progressTotal?: number };
  gpl?: number | { level: number; progress?: number; progressTotal?: number };
  initialSegments?: Record<number | string, string>;
  safeModes?: number;
  recordMemoryPath?: string;
  isOpponent?: boolean;
}

export type ScenarioGoal =
  | "defense"
  | "keeper_harvest"
  | "economy"
  | "arena";

export type EngineMode = "fast" | "reference";

export interface ScenarioSpec {
  name: string;
  suite: string;
  variantLabel: string;
  subtitle: string;
  roomName: string;
  seed: number;
  maxTicks: number;
  goal: ScenarioGoal;
  executionMode: ExecutionMode;
  engineMode?: EngineMode;
  cpuMode?: CpuMode;
  watchdogMs?: number;
  shadowEvery?: number;
  enableInvaders?: boolean;
  enableKeepers?: boolean;
  enableDecay?: boolean;
  rooms: RoomBlueprint[];
  factions: FactionControllerSpec[];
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
  safeModes?: number;
  consoleMaxLines?: number;
  consoleMaxChars?: number;
  defenseQuietTicks?: number;
  recordMemoryPath?: string;
  roomStatus?: Record<string, RoomStatusInfo>;
  offline?: boolean;
  disableEarlyStop?: boolean;
  unsafeOpponents?: boolean;
  matchKey?: string;
  mapIdLabel?: string;
  shapeTags?: string[];
  isHoldout?: boolean;
  entryX?: number;
  entryY?: number;
  entryReason?: string;
}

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
