// sim/scenarios/types.ts — Declarative scenario & sweep definitions.

import type { RoomBlueprint } from "../maps/mapGenerator.ts";
import type { CpuMode } from "../engine/apiFactory.ts";
import type { ExecutionMode, ScriptedBehavior } from "../runtime/botDrivers.ts";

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
