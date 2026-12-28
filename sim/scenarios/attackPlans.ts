// sim/scenarios/attackPlans.ts — Builders for the 8 standalone siege attack plans (Section 2.3).
// Computes exact Screeps body costs, boost energy/compound costs, and scripted events.

import { resolve } from "node:path";
import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import { calcBodyCost } from "../engine/worldState.ts";
import { getAdjacentRoomName } from "../engine/coords.ts";
import { toNeighborStagingPositions, type WeakPointCandidate } from "./weakPoint.ts";
import { expandBodySpec } from "./bodySpec.ts";
import type { ScriptedEvent, WaveAlternateTargetSpec, WaveCreepSpec, WaveReinforcementSpec, WavesSpec } from "./types.ts";

export const ATTACK_PLAN_NAMES = [
  "melee-breach",
  "ranged-quad",
  "dismantler",
  "tower-drain",
  "controller-attack",
  "nuke-squad",
  "operator-squad",
  "dual-squad",
] as const;

export type AttackPlanName = (typeof ATTACK_PLAN_NAMES)[number];
export type BoostTier = 0 | 1 | 2 | 3;
export type EntrySide = "left" | "right" | "top" | "bottom";

export interface AttackPlanCostEstimate {
  energy: number;
  bodyEnergy: number;
  boostEnergy: number;
  nukeEnergy: number;
  compounds: Record<string, number>;
  creepsPerWave: number;
  waves: number;
}

export interface BuiltAttackPlan {
  planName: AttackPlanName;
  bundlePath: string;
  initialMemory: { plan: Record<string, any> };
  events: ScriptedEvent[];
  reinforcement?: WaveReinforcementSpec;
  defaultWaveInterval: number;
  defaultBudgetEnergy: number;
  estimatedCost: AttackPlanCostEstimate;
}

export interface BuildAttackPlanOptions {
  planName: AttackPlanName;
  targetRoom: string;
  stagingRoom?: string;
  secondaryStagingRoom?: string;
  ownerId?: string;
  boostTier?: BoostTier;
  size?: number;
  entrySide?: EntrySide;
  secondaryEntrySide?: EntrySide;
  startTick?: number;
  waves?: number;
  wavesMode?: WavesSpec;
  waveInterval?: number;
  travelDistance?: number;
  retreatThreshold?: number;
  nukePos?: { x: number; y: number };
  nukeLandDelay?: number;
  operatorLevel?: number;
  operatorOps?: number;
  positions?: Array<{ x: number; y: number }>;
  secondaryPositions?: Array<{ x: number; y: number }>;
  targetPos?: { x: number; y: number };
  standPos?: { x: number; y: number };
  secondaryTargetPos?: { x: number; y: number };
  secondaryStandPos?: { x: number; y: number };
  entryReason?: string;
  respectSafeMode?: boolean;
  stageInNeighbor?: boolean;
  rankedTargets?: WeakPointCandidate[];
  escortBreacher?: boolean;
  seed?: number;
  targetOrder?: string[];
}

const BOOST_BY_TIER: Record<BoostTier, Record<string, string>> = {
  0: {},
  1: { tough: "GO", attack: "UH", ranged_attack: "KO", work: "ZH", heal: "LO", move: "ZO" },
  2: { tough: "GHO2", attack: "UH2O", ranged_attack: "KHO2", work: "ZH2O", heal: "LHO2", move: "ZHO2" },
  3: { tough: "XGHO2", attack: "XUH2O", ranged_attack: "XKHO2", work: "XZH2O", heal: "XLHO2", move: "XZHO2" },
};

const MOVE_MULT: Record<BoostTier, number> = { 0: 1, 1: 2, 2: 3, 3: 4 };

const TARGET_ORDERS: readonly (readonly string[])[] = [
  ["spawn", "tower", "storage", "terminal"],
  ["tower", "spawn", "storage", "terminal"],
  ["spawn", "storage", "tower", "terminal"],
  ["storage", "terminal", "spawn", "tower"],
  ["tower", "storage", "spawn", "terminal"],
  ["spawn", "tower", "terminal", "storage"],
];

function hashSeedStr(seed: number, salt: string): number {
  const s = `${seed}:${salt}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function boostsForTier(tier: BoostTier): Record<string, string> {
  return { ...BOOST_BY_TIER[tier] };
}

function sideToDir(side: EntrySide): number {
  if (side === "top") return 1;
  if (side === "right") return 3;
  if (side === "bottom") return 5;
  return 7;
}

function oppositeSide(side: EntrySide): EntrySide {
  if (side === "left") return "right";
  if (side === "right") return "left";
  if (side === "top") return "bottom";
  return "top";
}

function repeatPart(part: string, count: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i++) out.push(part);
  return out;
}

function buildPlainSpeedBody(
  nonMoveParts: Array<[string, number]>,
  tier: BoostTier,
): { body: string[]; boosts: Record<string, string> } {
  const mult = MOVE_MULT[tier];
  let nonMove = 0;
  for (const [, cnt] of nonMoveParts) nonMove += cnt;
  const moveCount = Math.ceil(nonMove / mult);
  if (nonMove + moveCount > 50) {
    throw new Error(`Body exceeds 50 parts: nonMove=${nonMove} + move=${moveCount} > 50 at tier ${tier}`);
  }
  const body: string[] = [];
  const boostTable = BOOST_BY_TIER[tier];
  const boosts: Record<string, string> = {};
  for (const [part, cnt] of nonMoveParts) {
    for (let i = 0; i < cnt; i++) body.push(part);
    if (cnt > 0 && boostTable[part]) boosts[part] = boostTable[part];
  }
  for (let i = 0; i < moveCount; i++) body.push("move");
  if (moveCount > 0 && boostTable.move) boosts.move = boostTable.move;
  return { body, boosts };
}

function maxNonMoveForTier(tier: BoostTier): number {
  const mult = MOVE_MULT[tier];
  return Math.floor((50 * mult) / (mult + 1));
}

function makeMeleeBody(tier: BoostTier, toughFrac = 0.25) {
  const cap = maxNonMoveForTier(tier);
  const tough = Math.floor(cap * toughFrac);
  return buildPlainSpeedBody([["tough", tough], ["attack", cap - tough]], tier);
}

function makeDismantleBody(tier: BoostTier, toughFrac = 0.25) {
  const cap = maxNonMoveForTier(tier);
  const tough = Math.floor(cap * toughFrac);
  return buildPlainSpeedBody([["tough", tough], ["work", cap - tough]], tier);
}

function makeHealerBody(tier: BoostTier, toughFrac = 0.25) {
  const cap = maxNonMoveForTier(tier);
  const tough = Math.floor(cap * toughFrac);
  return buildPlainSpeedBody([["tough", tough], ["heal", cap - tough]], tier);
}

function makeDrainBaitBody(tier: BoostTier, toughFrac = 0.2, rangedFrac = 0.2) {
  const cap = maxNonMoveForTier(tier);
  const tough = Math.floor(cap * toughFrac);
  const ranged = Math.floor(cap * rangedFrac);
  const heal = Math.max(1, cap - tough - ranged);
  const parts: Array<[string, number]> = [];
  if (tough > 0) parts.push(["tough", tough]);
  if (ranged > 0) parts.push(["ranged_attack", ranged]);
  parts.push(["heal", heal]);
  return buildPlainSpeedBody(parts, tier);
}

function makeQuadMemberBody(tier: BoostTier, toughFrac = 0.25, rangedFrac = 0.5) {
  const cap = maxNonMoveForTier(tier);
  const tough = Math.floor(cap * toughFrac);
  const rem = cap - tough;
  const ranged = Math.floor(rem * rangedFrac);
  const heal = rem - ranged;
  return buildPlainSpeedBody([["tough", tough], ["ranged_attack", ranged], ["heal", heal]], tier);
}

function makeClaimerBody(size: number, tier: BoostTier): { body: string[]; boosts: Record<string, string> } {
  const claims = Math.min(25, Math.max(1, 5 * size));
  const mult = MOVE_MULT[tier];
  let tough = 0;
  for (let cand = 4; cand >= 1; cand--) {
    const nm = cand + claims;
    if (nm + Math.ceil(nm / mult) <= 50) {
      tough = cand;
      break;
    }
  }
  const boostTable = BOOST_BY_TIER[tier];
  const moveCount = Math.ceil((tough + claims) / mult);
  const body = [...repeatPart("tough", tough), ...repeatPart("claim", claims), ...repeatPart("move", moveCount)];
  const boosts: Record<string, string> = {};
  if (tough > 0 && boostTable.tough) boosts.tough = boostTable.tough;
  if (moveCount > 0 && boostTable.move) boosts.move = boostTable.move;
  return { body, boosts };
}

function filterBoosts(body: string[], boosts: Record<string, string>): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const p of body) {
    if (boosts[p]) out[p] = boosts[p];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function calcWaveCost(creeps: WaveCreepSpec[]): { bodyEnergy: number; boostEnergy: number; compounds: Record<string, number> } {
  let bodyEnergy = 0;
  let boostEnergy = 0;
  const compounds: Record<string, number> = {};
  for (const c of creeps) {
    const body = expandBodySpec(c.body);
    bodyEnergy += calcBodyCost(body);
    if (c.boosts) {
      for (const p of body) {
        const comp = c.boosts[p];
        if (comp) {
          boostEnergy += C.LAB_BOOST_ENERGY;
          compounds[comp] = (compounds[comp] ?? 0) + C.LAB_BOOST_MINERAL;
        }
      }
    }
  }
  return { bodyEnergy, boostEnergy, compounds };
}

function addCompounds(dst: Record<string, number>, src: Record<string, number>, mult = 1): void {
  for (const [k, v] of Object.entries(src)) {
    dst[k] = (dst[k] ?? 0) + v * mult;
  }
}

export function parseWavesSpec(raw: string | number): WavesSpec {
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw < 1) {
      throw new Error(`Invalid --waves value '${raw}' (expected integer >= 1, 'budget:<ENERGY>', or 'continuous')`);
    }
    return { kind: "count", count: raw };
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "continuous") {
    return { kind: "continuous" };
  }
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (!Number.isInteger(n) || n < 1) {
      throw new Error(`Invalid --waves count '${raw}' (must be >= 1)`);
    }
    return { kind: "count", count: n };
  }
  const m = trimmed.match(/^budget:(\d+)$/);
  if (m) {
    const energy = Number(m[1]);
    if (!Number.isInteger(energy) || energy <= 0) {
      throw new Error(`Invalid --waves budget '${raw}' (energy must be a positive integer)`);
    }
    return { kind: "budget", energy };
  }
  throw new Error(`Invalid --waves value '${raw}' (expected integer >= 1, 'budget:<ENERGY>', or 'continuous')`);
}

export function formatWavesSpec(spec: WavesSpec): string {
  if (spec.kind === "continuous") return "continuous";
  if (spec.kind === "budget") return `budget:${spec.energy}`;
  return String(spec.count);
}

function buildDefaultQuadPositions(side: EntrySide, size: number): Array<{ x: number; y: number }> {
  const out: Array<{ x: number; y: number }> = [];
  for (let q = 0; q < size; q++) {
    const offset = q === 0 ? 0 : (q % 2 === 1 ? 1 : -1) * Math.ceil(q / 2) * 3;
    const base = Math.max(2, Math.min(46, 24 + offset));
    if (side === "left") {
      out.push({ x: 1, y: base }, { x: 2, y: base }, { x: 1, y: base + 1 }, { x: 2, y: base + 1 });
    } else if (side === "right") {
      out.push({ x: 47, y: base }, { x: 48, y: base }, { x: 47, y: base + 1 }, { x: 48, y: base + 1 });
    } else if (side === "top") {
      out.push({ x: base, y: 1 }, { x: base + 1, y: 1 }, { x: base, y: 2 }, { x: base + 1, y: 2 });
    } else {
      out.push({ x: base, y: 47 }, { x: base + 1, y: 47 }, { x: base, y: 48 }, { x: base + 1, y: 48 });
    }
  }
  return out;
}

export function isAttackPlanName(name: string): name is AttackPlanName {
  return (ATTACK_PLAN_NAMES as readonly string[]).includes(name);
}

export function getAttackBundlePath(planName: AttackPlanName): string {
  return resolve(`sim/bots/attackers/${planName}/main.js`);
}

export function buildAttackPlan(opts: BuildAttackPlanOptions): BuiltAttackPlan {
  const planName = opts.planName;
  if (!isAttackPlanName(planName)) {
    throw new Error(`Unknown attack plan '${planName}' (expected one of: ${ATTACK_PLAN_NAMES.join(", ")})`);
  }
  const tier: BoostTier = opts.boostTier ?? 3;
  const size = Math.max(1, Math.floor(opts.size ?? 1));
  const ownerId = opts.ownerId ?? "red";
  const side: EntrySide = opts.entrySide ?? "left";
  const secondarySide: EntrySide = opts.secondaryEntrySide ?? oppositeSide(side);
  const stagingRoom = opts.stagingRoom ?? getAdjacentRoomName(opts.targetRoom, sideToDir(side)) ?? opts.targetRoom;
  const secondaryStagingRoom =
    opts.secondaryStagingRoom ?? getAdjacentRoomName(opts.targetRoom, sideToDir(secondarySide)) ?? opts.targetRoom;
  const startTick = Math.max(1, Math.floor(opts.startTick ?? 1));
  const travelDistance = Math.max(0, Math.floor(opts.travelDistance ?? 0));
  const baseTtl = planName === "controller-attack" ? C.CREEP_CLAIM_LIFE_TIME : C.CREEP_LIFE_TIME;
  const baseDefaultWaveInterval = Math.max(50, baseTtl - travelDistance - 300);
  const useSeededVariation = opts.seed !== undefined && opts.seed !== 100;
  const intervalJitter = useSeededVariation
    ? ((hashSeedStr(opts.seed!, `${planName}:interval`) % 9) - 3) * 30
    : 0;
  const defaultWaveInterval = useSeededVariation
    ? Math.max(100, baseDefaultWaveInterval + intervalJitter)
    : baseDefaultWaveInterval;
  const waveInterval = Math.max(1, Math.floor(opts.waveInterval ?? (opts.wavesMode ? defaultWaveInterval : 1600)));
  const squadVariant = useSeededVariation ? hashSeedStr(opts.seed!, `${planName}:squad`) % 4 : 0;
  const targetOrder = opts.targetOrder && opts.targetOrder.length >= 4
    ? opts.targetOrder.slice()
    : useSeededVariation
      ? [...TARGET_ORDERS[hashSeedStr(opts.seed!, `${planName}:order`) % TARGET_ORDERS.length]]
      : [...TARGET_ORDERS[0]];
  const useDynamicReinforcement = opts.wavesMode !== undefined;
  const waves = useDynamicReinforcement
    ? (opts.wavesMode!.kind === "count" ? Math.max(1, Math.floor(opts.wavesMode!.count)) : 1)
    : Math.max(1, Math.floor(opts.waves ?? 1));
  const nukePos = opts.nukePos ?? { x: 25, y: 25 };
  const nukeLandDelay = Math.max(1, Math.floor(opts.nukeLandDelay ?? 50));
  const nukeLandTick = startTick + nukeLandDelay;

  const events: ScriptedEvent[] = [];
  let primaryCreeps: WaveCreepSpec[] = [];
  let secondaryCreeps: WaveCreepSpec[] = [];
  let nukeEnergy = 0;
  const compounds: Record<string, number> = {};

  const buildWaveCreeps = (tag: string, variantIdx: number): { primary: WaveCreepSpec[]; secondary: WaveCreepSpec[] } => {
    const wavePrimary: WaveCreepSpec[] = [];
    const waveSecondary: WaveCreepSpec[] = [];
    if (planName === "melee-breach" || planName === "nuke-squad" || planName === "operator-squad") {
      const pfx = planName === "melee-breach" ? "mb" : planName === "nuke-squad" ? "ns" : "os";
      const atkTough = variantIdx === 1 ? 0.35 : variantIdx === 2 ? 0.15 : variantIdx === 3 && size === 1 ? 0.2 : 0.25;
      const healTough = variantIdx === 1 ? 0.3 : variantIdx === 2 ? 0.2 : variantIdx === 3 && size === 1 ? 0.3 : 0.25;
      const m = makeMeleeBody(tier, atkTough);
      const d = makeDismantleBody(tier, 0.25);
      const h = makeHealerBody(tier, healTough);
      for (let i = 0; i < size; i++) {
        if (variantIdx === 3 && size >= 2 && i === size - 1) {
          wavePrimary.push({ name: `${pfx}_${tag}_d${i}`, body: d.body, boosts: filterBoosts(d.body, d.boosts), roleHint: "dismantler" });
        } else {
          wavePrimary.push({ name: `${pfx}_${tag}_a${i}`, body: m.body, boosts: filterBoosts(m.body, m.boosts), roleHint: "melee" });
        }
        wavePrimary.push({ name: `${pfx}_${tag}_h${i}`, body: h.body, boosts: filterBoosts(h.body, h.boosts), roleHint: "healer" });
      }
    } else if (planName === "dismantler") {
      const disTough = variantIdx === 1 ? 0.35 : variantIdx === 2 ? 0.15 : variantIdx === 3 && size === 1 ? 0.3 : 0.25;
      const healTough = variantIdx === 1 ? 0.3 : variantIdx === 2 ? 0.2 : variantIdx === 3 && size === 1 ? 0.15 : 0.25;
      const d = makeDismantleBody(tier, disTough);
      const m = makeMeleeBody(tier, 0.25);
      const h = makeHealerBody(tier, healTough);
      for (let i = 0; i < size; i++) {
        if (variantIdx === 3 && size >= 2 && i === size - 1) {
          wavePrimary.push({ name: `dm_${tag}_a${i}`, body: m.body, boosts: filterBoosts(m.body, m.boosts), roleHint: "melee" });
        } else {
          wavePrimary.push({ name: `dm_${tag}_d${i}`, body: d.body, boosts: filterBoosts(d.body, d.boosts), roleHint: "dismantler" });
        }
        wavePrimary.push({ name: `dm_${tag}_h${i}`, body: h.body, boosts: filterBoosts(h.body, h.boosts), roleHint: "healer" });
      }
    } else if (planName === "ranged-quad") {
      const count = 4 * size;
      if (variantIdx === 3) {
        const striker = makeQuadMemberBody(tier, 0.2, 0.65);
        const support = makeQuadMemberBody(tier, 0.25, 0.25);
        for (let i = 0; i < count; i++) {
          const picked = i % 2 === 0 ? striker : support;
          wavePrimary.push({ name: `rq_${tag}_q${i}`, body: picked.body, boosts: filterBoosts(picked.body, picked.boosts), roleHint: "quad" });
        }
      } else {
        const q = variantIdx === 1
          ? makeQuadMemberBody(tier, 0.2, 0.62)
          : variantIdx === 2
            ? makeQuadMemberBody(tier, 0.32, 0.38)
            : makeQuadMemberBody(tier, 0.25, 0.5);
        for (let i = 0; i < count; i++) {
          wavePrimary.push({ name: `rq_${tag}_q${i}`, body: q.body, boosts: filterBoosts(q.body, q.boosts), roleHint: "quad" });
        }
      }
    } else if (planName === "tower-drain") {
      const dr = variantIdx === 1
        ? makeDrainBaitBody(tier, 0.32, 0.1)
        : variantIdx === 2
          ? makeDrainBaitBody(tier, 0.18, 0.3)
          : variantIdx === 3
            ? makeDrainBaitBody(tier, 0.25, 0.0)
            : makeDrainBaitBody(tier, 0.2, 0.2);
      for (let i = 0; i < size; i++) {
        wavePrimary.push({ name: `td_${tag}_d${i}`, body: dr.body, boosts: filterBoosts(dr.body, dr.boosts), roleHint: "drainer" });
      }
    } else if (planName === "controller-attack") {
      const healTough = variantIdx === 1 ? 0.32 : variantIdx === 2 ? 0.15 : variantIdx === 3 ? 0.2 : 0.25;
      const disTough = variantIdx === 1 ? 0.32 : variantIdx === 2 ? 0.15 : variantIdx === 3 ? 0.2 : 0.25;
      const cl = makeClaimerBody(size, tier);
      const h = makeHealerBody(tier, healTough);
      wavePrimary.push({ name: `ca_${tag}_c0`, body: cl.body, boosts: filterBoosts(cl.body, cl.boosts), roleHint: "claimer" });
      for (let i = 0; i < size; i++) {
        wavePrimary.push({ name: `ca_${tag}_h${i}`, body: h.body, boosts: filterBoosts(h.body, h.boosts), roleHint: "healer" });
      }
      if (opts.escortBreacher) {
        const d = makeDismantleBody(tier, disTough);
        for (let i = 0; i < size; i++) {
          wavePrimary.push({ name: `ca_${tag}_d${i}`, body: d.body, boosts: filterBoosts(d.body, d.boosts), roleHint: "dismantler" });
          wavePrimary.push({ name: `ca_${tag}_bh${i}`, body: h.body, boosts: filterBoosts(h.body, h.boosts), roleHint: "healer" });
        }
      }
    } else if (planName === "dual-squad") {
      const toughFrac = variantIdx === 2 ? 0.35 : variantIdx === 3 ? 0.15 : 0.25;
      const m = makeMeleeBody(tier, toughFrac);
      const d = makeDismantleBody(tier, 0.25);
      const h = makeHealerBody(tier, toughFrac);
      for (let i = 0; i < size; i++) {
        if (variantIdx === 1) {
          wavePrimary.push({ name: `ds_${tag}_A_d${i}`, body: d.body, boosts: filterBoosts(d.body, d.boosts), roleHint: "dismantler" });
        } else {
          wavePrimary.push({ name: `ds_${tag}_A_a${i}`, body: m.body, boosts: filterBoosts(m.body, m.boosts), roleHint: "melee" });
        }
        wavePrimary.push({ name: `ds_${tag}_A_h${i}`, body: h.body, boosts: filterBoosts(h.body, h.boosts), roleHint: "healer" });
        waveSecondary.push({ name: `ds_${tag}_B_a${i}`, body: m.body, boosts: filterBoosts(m.body, m.boosts), roleHint: "melee" });
        waveSecondary.push({ name: `ds_${tag}_B_h${i}`, body: h.body, boosts: filterBoosts(h.body, h.boosts), roleHint: "healer" });
      }
    }
    return { primary: wavePrimary, secondary: waveSecondary };
  };

  // Generate default ranged-quad 2x2 positions covering ALL quads when none were supplied.
  const baseWavePositions =
    opts.positions ?? (planName === "ranged-quad" ? buildDefaultQuadPositions(side, size) : undefined);
  const useNeighborStaging = Boolean(opts.stageInNeighbor && stagingRoom !== opts.targetRoom);
  const spawnRoom = useNeighborStaging ? stagingRoom : opts.targetRoom;
  const spawnEdge: EntrySide = useNeighborStaging ? oppositeSide(side) : side;
  const wavePositions = useNeighborStaging && baseWavePositions
    ? toNeighborStagingPositions(side, baseWavePositions, planName === "ranged-quad")
    : baseWavePositions;
  const useSecondaryNeighborStaging = Boolean(opts.stageInNeighbor && secondaryStagingRoom !== opts.targetRoom);
  const secondarySpawnRoom = useSecondaryNeighborStaging ? secondaryStagingRoom : opts.targetRoom;
  const secondarySpawnEdge: EntrySide = useSecondaryNeighborStaging ? oppositeSide(secondarySide) : secondarySide;
  const secondaryWavePositions = useSecondaryNeighborStaging && opts.secondaryPositions
    ? toNeighborStagingPositions(secondarySide, opts.secondaryPositions, false)
    : opts.secondaryPositions;

  if (planName === "nuke-squad") {
    events.push({
      tick: startTick,
      kind: "spawn_nuke",
      ownerId,
      roomName: opts.targetRoom,
      launchRoomName: stagingRoom,
      x: nukePos.x,
      y: nukePos.y,
      timeToLand: nukeLandDelay,
    });
    nukeEnergy += C.NUKER_ENERGY_CAPACITY;
    compounds[C.RESOURCE_GHODIUM] = (compounds[C.RESOURCE_GHODIUM] ?? 0) + C.NUKER_GHODIUM_CAPACITY;
  } else if (planName === "operator-squad") {
    events.push({
      tick: startTick,
      kind: "spawn_power_creep",
      ownerId,
      roomName: spawnRoom,
      name: `op_${ownerId}`,
      level: opts.operatorLevel ?? 22,
      edge: spawnEdge,
      ...(wavePositions?.[0] ? { nearPos: wavePositions[0] } : {}),
      ops: opts.operatorOps ?? 200,
      powers: {
        [C.PWR_DISRUPT_TOWER]: 5,
        [C.PWR_DISRUPT_SPAWN]: 5,
      },
    });
  }

  let reinforcement: WaveReinforcementSpec | undefined;
  const nearPos = useNeighborStaging ? wavePositions?.[0] : (opts.standPos ?? opts.targetPos);
  const secondaryNearPos = useSecondaryNeighborStaging
    ? secondaryWavePositions?.[0]
    : (opts.secondaryStandPos ?? opts.secondaryTargetPos);

  const rankedTargets = opts.rankedTargets && opts.rankedTargets.length > 0 ? opts.rankedTargets : undefined;
  const alternateTargets: WaveAlternateTargetSpec[] | undefined = rankedTargets && rankedTargets.length > 1
    ? rankedTargets.map((wp, idx) => {
        const wpStaging = getAdjacentRoomName(opts.targetRoom, sideToDir(wp.side)) ?? opts.targetRoom;
        const wpNeighbor = Boolean(opts.stageInNeighbor && wpStaging !== opts.targetRoom);
        const wpRawPos =
          planName === "ranged-quad"
            ? (wp.quadSpawnPositions.length >= 4 * size ? wp.quadSpawnPositions.slice(0, 4 * size) : wp.spawnPositions)
            : wp.spawnPositions;
        const wpPositions = wpNeighbor && wpRawPos.length > 0
          ? toNeighborStagingPositions(wp.side, wpRawPos, planName === "ranged-quad")
          : wpRawPos;
        const useExplicitSec = idx === 0 && opts.secondaryTargetPos !== undefined;
        const altSecWp = rankedTargets.find((c) => c.side !== wp.side) ?? wp;
        const secSide = useExplicitSec ? secondarySide : altSecWp.side;
        const secStand = useExplicitSec ? (opts.secondaryStandPos ?? opts.secondaryTargetPos!) : { x: altSecWp.standX, y: altSecWp.standY };
        const secStaging = useExplicitSec
          ? secondaryStagingRoom
          : (getAdjacentRoomName(opts.targetRoom, sideToDir(altSecWp.side)) ?? opts.targetRoom);
        const secNeighbor = Boolean(opts.stageInNeighbor && secStaging !== opts.targetRoom);
        const secPositions = useExplicitSec && secondaryWavePositions
          ? secondaryWavePositions
          : (secNeighbor && altSecWp.spawnPositions.length > 0
              ? toNeighborStagingPositions(secSide, altSecWp.spawnPositions, false)
              : altSecWp.spawnPositions);
        return {
          targetPos: { x: wp.x, y: wp.y },
          standPos: { x: wp.standX, y: wp.standY },
          roomName: wpNeighbor ? wpStaging : opts.targetRoom,
          edge: wpNeighbor ? oppositeSide(wp.side) : wp.side,
          positions: wpPositions,
          nearPos: wpNeighbor ? wpPositions[0] : { x: wp.standX, y: wp.standY },
          ...(planName === "dual-squad"
            ? {
                secondaryRoomName: secNeighbor ? secStaging : opts.targetRoom,
                secondaryEdge: secNeighbor ? oppositeSide(secSide) : secSide,
                secondaryPositions: secPositions,
                secondaryNearPos: secNeighbor ? secPositions[0] : { x: secStand.x, y: secStand.y },
              }
            : {}),
          reason: wp.reason,
        };
      })
    : undefined;

  if (useDynamicReinforcement) {
    const template = buildWaveCreeps("w1", squadVariant);
    primaryCreeps = template.primary;
    secondaryCreeps = template.secondary;
    const wm = opts.wavesMode!;
    reinforcement = {
      ownerId,
      roomName: spawnRoom,
      targetRoomName: opts.targetRoom,
      startTick,
      interval: waveInterval,
      travelDistance,
      mode: wm.kind,
      ...(wm.kind === "count" ? { maxWaves: Math.max(1, Math.floor(wm.count)) } : {}),
      ...(wm.kind === "budget" ? { budgetEnergy: Math.max(1, Math.floor(wm.energy)) } : {}),
      initialCommittedEnergy: nukeEnergy,
      edge: spawnEdge,
      ...(wavePositions ? { positions: wavePositions } : {}),
      ...(nearPos ? { nearPos } : {}),
      creeps: primaryCreeps,
      ...(secondaryCreeps.length > 0
        ? {
            secondaryRoomName: secondarySpawnRoom,
            secondaryEdge: secondarySpawnEdge,
            ...(secondaryWavePositions ? { secondaryPositions: secondaryWavePositions } : {}),
            ...(secondaryNearPos ? { secondaryNearPos } : {}),
            secondaryCreeps,
          }
        : {}),
      ...(alternateTargets ? { alternateTargets } : {}),
      respectSafeMode: opts.respectSafeMode ?? true,
      namePrefix: planName.replace(/[^a-z0-9]/gi, "").slice(0, 4),
    };
  } else {
    for (let w = 0; w < waves; w++) {
      const tick = startTick + w * waveInterval;
      const tag = `w${w + 1}`;
      const { primary: wavePrimary, secondary: waveSecondary } = buildWaveCreeps(tag, squadVariant);
      if (w === 0) {
        primaryCreeps = wavePrimary;
        secondaryCreeps = waveSecondary;
      }
      if (wavePrimary.length > 0) {
        events.push({
          tick,
          kind: "spawn_wave",
          ownerId,
          roomName: spawnRoom,
          edge: spawnEdge,
          ...(wavePositions ? { positions: wavePositions } : {}),
          ...(nearPos ? { nearPos } : {}),
          travelDistance,
          creeps: wavePrimary,
        });
      }
      if (waveSecondary.length > 0) {
        events.push({
          tick,
          kind: "spawn_wave",
          ownerId,
          roomName: secondarySpawnRoom,
          edge: secondarySpawnEdge,
          ...(secondaryWavePositions ? { positions: secondaryWavePositions } : {}),
          ...(secondaryNearPos ? { secondaryNearPos } : {}),
          travelDistance,
          creeps: waveSecondary,
        });
      }
    }
  }

  const canonicalTemplate = buildWaveCreeps("w1", 0);
  const cc1 = calcWaveCost(canonicalTemplate.primary);
  const cc2 = calcWaveCost(canonicalTemplate.secondary);
  const canonicalUnitWaveEnergy = cc1.bodyEnergy + cc1.boostEnergy + cc2.bodyEnergy + cc2.boostEnergy;
  const defaultBudgetEnergy = nukeEnergy + Math.ceil(20000 / baseDefaultWaveInterval) * canonicalUnitWaveEnergy;

  const c1 = calcWaveCost(primaryCreeps);
  const c2 = calcWaveCost(secondaryCreeps);
  const bodyEnergy = (c1.bodyEnergy + c2.bodyEnergy) * waves;
  const boostEnergy = (c1.boostEnergy + c2.boostEnergy) * waves;
  addCompounds(compounds, c1.compounds, waves);
  addCompounds(compounds, c2.compounds, waves);

  return {
    planName,
    bundlePath: getAttackBundlePath(planName),
    initialMemory: {
      plan: {
        targetRoom: opts.targetRoom,
        stagingRoom,
        secondaryStagingRoom,
        boostTier: tier,
        size,
        squadVariant,
        targetOrder,
        entrySide: side,
        secondaryEntrySide: secondarySide,
        nukePos,
        nukeLandTick,
        travelDistance,
        ...(opts.targetPos ? { targetPos: opts.targetPos } : {}),
        ...(opts.standPos ? { standPos: opts.standPos } : {}),
        ...(opts.secondaryTargetPos ? { secondaryTargetPos: opts.secondaryTargetPos } : {}),
        ...(opts.secondaryStandPos ? { secondaryStandPos: opts.secondaryStandPos } : {}),
        ...(opts.entryReason ? { entryReason: opts.entryReason } : {}),
        ...(opts.retreatThreshold !== undefined ? { retreatThreshold: opts.retreatThreshold } : {}),
        ...(rankedTargets
          ? {
              targets: rankedTargets.map((wp, idx) => {
                if (planName !== "dual-squad") {
                  return {
                    x: wp.x,
                    y: wp.y,
                    standX: wp.standX,
                    standY: wp.standY,
                    side: wp.side,
                    reason: wp.reason,
                  };
                }
                const secEntry =
                  idx === 0 && opts.secondaryTargetPos
                    ? {
                        x: opts.secondaryTargetPos.x,
                        y: opts.secondaryTargetPos.y,
                        standX: opts.secondaryStandPos?.x ?? opts.secondaryTargetPos.x,
                        standY: opts.secondaryStandPos?.y ?? opts.secondaryTargetPos.y,
                        side: secondarySide,
                        reason: "",
                      }
                    : (() => {
                        const secWp = rankedTargets.find((c) => c.side !== wp.side) ?? wp;
                        return {
                          x: secWp.x,
                          y: secWp.y,
                          standX: secWp.standX,
                          standY: secWp.standY,
                          side: secWp.side,
                          reason: secWp.reason,
                        };
                      })();
                return {
                  x: wp.x,
                  y: wp.y,
                  standX: wp.standX,
                  standY: wp.standY,
                  side: wp.side,
                  reason: wp.reason,
                  secondaryTarget: secEntry,
                };
              }),
            }
          : {}),
      },
    },
    events,
    ...(reinforcement ? { reinforcement } : {}),
    defaultWaveInterval,
    defaultBudgetEnergy,
    estimatedCost: {
      energy: bodyEnergy + boostEnergy + nukeEnergy,
      bodyEnergy,
      boostEnergy,
      nukeEnergy,
      compounds,
      creepsPerWave: primaryCreeps.length + secondaryCreeps.length,
      waves,
    },
  };
}
