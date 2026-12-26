// sim/scenarios/suites.ts — Built-in scenario suites for Unified Screeps Sim Lab.
// All bot-evaluating suites require `--bot <path>` (no hardcoded default bot).

import {
  buildFortifiedBaseBlueprint,
  generateKeeperRoom,
  generateRemoteRoom,
  generateStandardRoom,
} from "../maps/mapGenerator.ts";
import { getAdjacentRoomName } from "../engine/coords.ts";
import type { CpuMode } from "../engine/apiFactory.ts";
import type { ExecutionMode } from "../runtime/botDrivers.ts";
import type { CreepSpawnSpec, EngineMode, FactionControllerSpec, ScenarioSpec } from "./types.ts";

export interface SuiteBuildOptions {
  botPath?: string;
  opponentPaths?: string[];
  opponentPath?: string;
  mode?: ExecutionMode;
  engineMode?: EngineMode;
  cpuMode?: CpuMode;
  watchdogMs?: number;
  shadowEvery?: number;
  maxTicks?: number;
  seed?: number;
  limit?: number;
  weights?: Record<string, number>;
  useScriptedBaseline?: boolean;
}

export const BUILTIN_SUITES = [
  {
    name: "economy",
    description: "3x3 multi-room fresh start: center RCL 1 owned room + 8 neighboring neutral rooms with sources & controllers.",
    defaultMode: "fast" as ExecutionMode,
    defaultTicks: 12000,
  },
  {
    name: "arena",
    description: "Isolated VM multi-bot arena supporting --bot and repeatable --opponent bundles.",
    defaultMode: "vm" as ExecutionMode,
    defaultTicks: 3000,
  },
  {
    name: "defense-matrix",
    description: "Fortified base snapshots defended by --bot (or --scripted-baseline) vs scripted raider packs.",
    defaultMode: "auto" as ExecutionMode,
    defaultTicks: 400,
  },
  {
    name: "keeper-optimizer",
    description: "Source Keeper room sweep scored on --bot (or --scripted-baseline) squad cost & net harvest yield.",
    defaultMode: "fast" as ExecutionMode,
    defaultTicks: 600,
  },
];

function rep(part: string, n: number): string[] {
  return Array(n).fill(part);
}

function requireBot(suiteName: string, opts: SuiteBuildOptions): string {
  if (!opts.botPath) {
    throw new Error(`Suite '${suiteName}' requires --bot <path to dist/main.js>.`);
  }
  return opts.botPath;
}

function build3x3Sector(centerRoom: string, seed: number, ownerId: string, rcl = 1) {
  const center = generateStandardRoom(centerRoom, seed, ownerId, rcl);
  const rooms = [center];
  const seen = new Set([centerRoom]);

  const n = getAdjacentRoomName(centerRoom, 1)!;
  const e = getAdjacentRoomName(centerRoom, 3)!;
  const s = getAdjacentRoomName(centerRoom, 5)!;
  const w = getAdjacentRoomName(centerRoom, 7)!;
  const ne = getAdjacentRoomName(n, 3)!;
  const nw = getAdjacentRoomName(n, 7)!;
  const se = getAdjacentRoomName(s, 3)!;
  const sw = getAdjacentRoomName(s, 7)!;

  const neighbors = [n, e, s, w, ne, nw, se, sw];
  neighbors.forEach((rn, i) => {
    if (rn && !seen.has(rn)) {
      seen.add(rn);
      rooms.push(generateRemoteRoom(rn, seed + (i + 1) * 101));
    }
  });
  return rooms;
}

export function buildEconomy(opts: SuiteBuildOptions = {}): ScenarioSpec[] {
  const botPath = requireBot("economy", opts);
  const baseSeed = opts.seed ?? 700;
  const maxTicks = opts.maxTicks ?? 12000;
  const mode = opts.mode ?? "fast";
  const roomNames = ["W5N5", "W15N5", "W5N15", "W15N15"];

  const scenarios: ScenarioSpec[] = roomNames.map((roomName, idx) => {
    const seed = baseSeed + idx * 37;
    const rooms = build3x3Sector(roomName, seed, "blue", 1);
    return {
      name: `ECONOMY ${roomName} 3x3 fresh start`,
      suite: "economy",
      variantLabel: `${roomName} | 3x3 | seed ${seed}`,
      subtitle: `${roomName} | 9-room sector | seed ${seed} | bot: ${botPath}`,
      roomName,
      seed,
      maxTicks,
      goal: "economy",
      executionMode: mode,
      engineMode: opts.engineMode ?? "fast",
      cpuMode: opts.cpuMode ?? "model",
      watchdogMs: opts.watchdogMs,
      shadowEvery: opts.shadowEvery,
      enableInvaders: false,
      enableKeepers: false,
      enableDecay: true,
      rooms,
      factions: [
        { id: "blue", username: "Bot", kind: "cjs", botPath, weights: opts.weights, cpuLimit: 20 },
      ],
      creeps: [],
    };
  });

  return opts.limit ? scenarios.slice(0, opts.limit) : scenarios;
}

export function buildArena(opts: SuiteBuildOptions = {}): ScenarioSpec[] {
  const botPath = requireBot("arena", opts);
  const opponents =
    opts.opponentPaths && opts.opponentPaths.length > 0
      ? opts.opponentPaths
      : opts.opponentPath
        ? [opts.opponentPath]
        : [botPath];
  const baseSeed = opts.seed ?? 900;
  const maxTicks = opts.maxTicks ?? 3000;
  const mode = opts.mode === "fast" ? "vm" : opts.mode ?? "vm";

  const roomName = "W10N10";
  const rooms = build3x3Sector(roomName, baseSeed, "blue", 1);
  // Place each opponent's spawn/controller in its own neighboring room
  const oppRooms = [
    getAdjacentRoomName(roomName, 3)!,
    getAdjacentRoomName(roomName, 5)!,
    getAdjacentRoomName(roomName, 7)!,
    getAdjacentRoomName(roomName, 1)!,
  ];

  const factions: FactionControllerSpec[] = [
    { id: "blue", username: "Player1", kind: "cjs", botPath, weights: opts.weights, cpuLimit: 20 },
  ];
  const creeps: CreepSpawnSpec[] = [
    { name: "blue_scout_1", ownerId: "blue", roomName, x: 25, y: 25, body: ["attack", "attack", "move", "move"] },
  ];

  opponents.forEach((oppPath, idx) => {
    const oppId = idx === 0 ? "red" : `opp${idx + 1}`;
    const oppRoom = oppRooms[idx % oppRooms.length];
    const rIdx = rooms.findIndex((r) => r.roomName === oppRoom);
    if (rIdx >= 0) {
      rooms[rIdx] = generateStandardRoom(oppRoom, baseSeed + 500 + idx * 17, oppId, 1);
    }
    factions.push({
      id: oppId,
      username: `Opponent${idx + 1}`,
      kind: "cjs",
      botPath: oppPath,
      cpuLimit: 20,
    });
    creeps.push({
      name: `${oppId}_scout_1`,
      ownerId: oppId,
      roomName: oppRoom,
      x: 25,
      y: 25,
      body: ["tough", "attack", "attack", "move", "move"],
    });
  });

  const scenarios: ScenarioSpec[] = [
    {
      name: `ARENA ${roomName} (${factions.length} bots, vm)`,
      suite: "arena",
      variantLabel: `${roomName} | ${factions.length} bots (vm)`,
      subtitle: `${roomName} | isolated VM arena | seed ${baseSeed}`,
      roomName,
      seed: baseSeed,
      maxTicks,
      goal: "arena",
      executionMode: mode,
      engineMode: opts.engineMode ?? "fast",
      cpuMode: opts.cpuMode ?? "model",
      watchdogMs: opts.watchdogMs,
      shadowEvery: opts.shadowEvery,
      enableInvaders: false,
      enableKeepers: false,
      enableDecay: false,
      rooms,
      factions,
      creeps,
    },
  ];
  return opts.limit ? scenarios.slice(0, opts.limit) : scenarios;
}

export function buildDefenseMatrix(opts: SuiteBuildOptions = {}): ScenarioSpec[] {
  const useScripted = Boolean(opts.useScriptedBaseline);
  const blueBotPath = useScripted ? undefined : requireBot("defense-matrix", opts);
  const baseSeed = opts.seed ?? 100;
  const maxTicks = opts.maxTicks ?? 400;
  const mode = opts.mode ?? "auto";
  const rooms = ["W23S22", "W29S26", "W22S27"];
  const wallTiers = [
    { label: "walls 100K", hits: 100_000 },
    { label: "walls 1M", hits: 1_000_000 },
  ];

  const packs: Array<{
    label: string;
    raiders: Array<{ x: number; y: number; body: string[]; boosts?: Record<string, string>; roleHint?: string }>;
    withAlly?: boolean;
  }> = [
    {
      label: "dismantler + 2 healers",
      raiders: [
        { x: 28, y: 20, body: [...rep("tough", 4), ...rep("work", 8), ...rep("move", 12)], roleHint: "dismantler" },
        { x: 29, y: 20, body: [...rep("heal", 8), ...rep("move", 8)], roleHint: "healer" },
        { x: 29, y: 21, body: [...rep("heal", 8), ...rep("move", 8)], roleHint: "healer" },
      ],
    },
    {
      label: "siege pack",
      raiders: [
        { x: 28, y: 19, body: [...rep("tough", 4), ...rep("work", 10), ...rep("move", 14)], roleHint: "dismantler" },
        { x: 28, y: 21, body: [...rep("ranged_attack", 8), ...rep("heal", 2), ...rep("move", 10)], roleHint: "archer" },
        { x: 30, y: 19, body: [...rep("heal", 10), ...rep("move", 10)], roleHint: "healer" },
        { x: 30, y: 21, body: [...rep("heal", 10), ...rep("move", 10)], roleHint: "healer" },
      ],
    },
    {
      label: "four duos",
      raiders: [
        { x: 28, y: 15, body: [...rep("attack", 6), ...rep("move", 6)], roleHint: "attacker" },
        { x: 29, y: 15, body: [...rep("heal", 6), ...rep("move", 6)], roleHint: "healer" },
        { x: 28, y: 25, body: [...rep("ranged_attack", 6), ...rep("move", 6)], roleHint: "archer" },
        { x: 29, y: 25, body: [...rep("heal", 6), ...rep("move", 6)], roleHint: "healer" },
        { x: 12, y: 15, body: [...rep("work", 6), ...rep("move", 6)], roleHint: "dismantler" },
        { x: 11, y: 15, body: [...rep("heal", 6), ...rep("move", 6)], roleHint: "healer" },
        { x: 12, y: 25, body: [...rep("ranged_attack", 6), ...rep("move", 6)], roleHint: "archer" },
        { x: 11, y: 25, body: [...rep("heal", 6), ...rep("move", 6)], roleHint: "healer" },
      ],
    },
  ];

  const scenarios: ScenarioSpec[] = [];
  let idx = 0;
  for (const roomName of rooms) {
    for (const tier of wallTiers) {
      for (const pack of packs) {
        const seed = baseSeed + idx * 13;
        idx++;
        const bp = buildFortifiedBaseBlueprint({
          roomName,
          ownerId: "blue",
          rcl: 6,
          wallHits: tier.hits,
          storageEnergy: 200_000,
          towerEnergy: 1000,
          seed,
        });

        const factions: FactionControllerSpec[] = [
          {
            id: "blue",
            username: "Defender",
            kind: useScripted ? "scripted" : "cjs",
            botPath: blueBotPath,
            behavior: useScripted ? "tower_defender" : undefined,
            weights: opts.weights,
          },
          {
            id: "red",
            username: "Raiders",
            kind: "scripted",
            behavior: pack.label === "four duos" ? "kiter_duo" : "raider_pack",
          },
        ];

        const creeps: CreepSpawnSpec[] = [
          {
            name: "blue_def_1",
            ownerId: "blue",
            roomName,
            x: 22,
            y: 20,
            body: [...rep("tough", 2), ...rep("attack", 8), ...rep("move", 10)],
          },
        ];
        pack.raiders.forEach((r, ri) => {
          creeps.push({ name: `red_${ri}`, ownerId: "red", roomName, x: r.x, y: r.y, body: r.body, boosts: r.boosts, roleHint: r.roleHint });
        });

        scenarios.push({
          name: `DEFENDING ${roomName} against ${pack.raiders.length} red raiders`,
          suite: "defense-matrix",
          variantLabel: `${roomName} | ${pack.label} | ${tier.label}`,
          subtitle: `${roomName} | ${pack.label} | ${tier.label} | ${useScripted ? "scripted defender" : "bot defender"}`,
          roomName,
          seed,
          maxTicks,
          goal: "defense",
          executionMode: mode,
          engineMode: opts.engineMode ?? "fast",
          cpuMode: opts.cpuMode ?? "model",
          watchdogMs: opts.watchdogMs,
          shadowEvery: opts.shadowEvery,
          enableInvaders: false,
          enableKeepers: false,
          enableDecay: false,
          rooms: [bp],
          factions,
          creeps,
        });
      }
    }
  }
  return opts.limit ? scenarios.slice(0, opts.limit) : scenarios;
}

export function buildKeeperOptimizer(opts: SuiteBuildOptions = {}): ScenarioSpec[] {
  const useScripted = Boolean(opts.useScriptedBaseline);
  const blueBotPath = useScripted ? undefined : requireBot("keeper-optimizer", opts);
  const baseSeed = opts.seed ?? 500;
  const maxTicks = opts.maxTicks ?? 600;
  const mode = opts.mode ?? "fast";
  const roomName = "W25S25";

  const squadConfigs = [
    {
      label: "melee_25a_5h_paladin",
      members: [{ x: 24, y: 24, body: [...rep("tough", 3), ...rep("attack", 20), ...rep("move", 20), ...rep("heal", 5)] }],
    },
    {
      label: "ranged_kiter_duo",
      members: [
        { x: 24, y: 24, body: [...rep("ranged_attack", 15), ...rep("move", 15)] },
        { x: 25, y: 24, body: [...rep("heal", 10), ...rep("move", 10)] },
      ],
    },
    {
      label: "heavy_melee_healer_duo",
      members: [
        { x: 24, y: 24, body: [...rep("attack", 20), ...rep("move", 20)] },
        { x: 25, y: 24, body: [...rep("heal", 12), ...rep("move", 12)] },
      ],
    },
  ];

  const homeRoomName = "W24S25";
  const scenarios: ScenarioSpec[] = squadConfigs.map((cfg, idx) => {
    const seed = baseSeed + idx * 19;
    const bp = generateKeeperRoom(roomName, seed);
    const rooms = useScripted
      ? [bp]
      : [
          buildFortifiedBaseBlueprint({
            roomName: homeRoomName,
            ownerId: "blue",
            rcl: 7,
            wallHits: 1_000_000,
            storageEnergy: 250_000,
            towerEnergy: 1000,
            seed: seed + 1000,
          }),
          bp,
        ];
    const creeps: CreepSpawnSpec[] = cfg.members.map((m, mi) => ({
      name: `skh_${idx}_${mi}`,
      ownerId: "blue",
      roomName,
      x: m.x,
      y: m.y,
      body: m.body,
    }));
    creeps.push(
      { name: `miner_${idx}_1`, ownerId: "blue", roomName, x: 22, y: 26, body: [...rep("work", 7), ...rep("carry", 2), ...rep("move", 5)] },
      { name: `miner_${idx}_2`, ownerId: "blue", roomName, x: 26, y: 26, body: [...rep("work", 7), ...rep("carry", 2), ...rep("move", 5)] },
    );

    return {
      name: `SK CLEAR ${roomName} | ${cfg.label}`,
      suite: "keeper-optimizer",
      variantLabel: cfg.label,
      subtitle: `${roomName} | ${cfg.label} | ${useScripted ? "scripted squad" : "bot squad"}`,
      roomName,
      seed,
      maxTicks,
      goal: "keeper_harvest",
      executionMode: mode,
      engineMode: opts.engineMode ?? "fast",
      cpuMode: opts.cpuMode ?? "model",
      watchdogMs: opts.watchdogMs,
      shadowEvery: opts.shadowEvery,
      enableInvaders: false,
      enableKeepers: true,
      enableDecay: false,
      rooms,
      factions: [
        {
          id: "blue",
          username: "Player1",
          kind: useScripted ? "scripted" : "cjs",
          botPath: blueBotPath,
          behavior: useScripted ? "keeper_hunter" : undefined,
          weights: opts.weights,
        },
      ],
      creeps,
    };
  });

  return opts.limit ? scenarios.slice(0, opts.limit) : scenarios;
}

export function buildSuite(suiteName: string, opts: SuiteBuildOptions = {}): ScenarioSpec[] {
  switch (suiteName) {
    case "economy":
    case "economy-benchmark":
      return buildEconomy(opts);
    case "arena":
    case "bot-arena":
      return buildArena(opts);
    case "defense-matrix":
      return buildDefenseMatrix(opts);
    case "keeper-optimizer":
      return buildKeeperOptimizer(opts);
    default:
      throw new Error(`Unknown suite '${suiteName}'. Available: ${BUILTIN_SUITES.map((s) => s.name).join(", ")}`);
  }
}
