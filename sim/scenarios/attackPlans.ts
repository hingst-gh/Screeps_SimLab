// sim/scenarios/attackPlans.ts — Builders for the 8 standalone siege attack plans (Section 2.3).
// Computes exact Screeps body costs, boost energy/compound costs, and scripted events.

import { resolve } from "node:path";
import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import { calcBodyCost } from "../engine/worldState.ts";
import { getAdjacentRoomName } from "../engine/coords.ts";
import type { ScriptedEvent, WaveCreepSpec } from "./types.ts";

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
  waveInterval?: number;
  travelDistance?: number;
  retreatThreshold?: number;
  nukePos?: { x: number; y: number };
  nukeLandDelay?: number;
  operatorLevel?: number;
  operatorOps?: number;
  positions?: Array<{ x: number; y: number }>;
  secondaryPositions?: Array<{ x: number; y: number }>;
}

const BOOST_BY_TIER: Record<BoostTier, Record<string, string>> = {
  0: {},
  1: { tough: "GO", attack: "UH", ranged_attack: "KO", work: "ZH", heal: "LO", move: "ZO" },
  2: { tough: "GHO2", attack: "UH2O", ranged_attack: "KHO2", work: "ZH2O", heal: "LHO2", move: "ZHO2" },
  3: { tough: "XGHO2", attack: "XUH2O", ranged_attack: "XKHO2", work: "XZH2O", heal: "XLHO2", move: "XZHO2" },
};

const MOVE_MULT: Record<BoostTier, number> = { 0: 1, 1: 2, 2: 3, 3: 4 };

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

function makeMeleeBody(tier: BoostTier) {
  const cap = maxNonMoveForTier(tier);
  const tough = Math.floor(cap * 0.25);
  return buildPlainSpeedBody([["tough", tough], ["attack", cap - tough]], tier);
}

function makeDismantleBody(tier: BoostTier) {
  const cap = maxNonMoveForTier(tier);
  const tough = Math.floor(cap * 0.25);
  return buildPlainSpeedBody([["tough", tough], ["work", cap - tough]], tier);
}

function makeHealerBody(tier: BoostTier) {
  const cap = maxNonMoveForTier(tier);
  const tough = Math.floor(cap * 0.25);
  return buildPlainSpeedBody([["tough", tough], ["heal", cap - tough]], tier);
}

function makeQuadMemberBody(tier: BoostTier) {
  const cap = maxNonMoveForTier(tier);
  const tough = Math.floor(cap * 0.25);
  const rem = cap - tough;
  const ranged = Math.floor(rem / 2);
  const heal = rem - ranged;
  return buildPlainSpeedBody([["tough", tough], ["ranged_attack", ranged], ["heal", heal]], tier);
}

function makeClaimerBody(size: number): { body: string[]; boosts: Record<string, string> } {
  const claims = Math.min(25, Math.max(1, 5 * size));
  return {
    body: [...repeatPart("claim", claims), ...repeatPart("move", claims)],
    boosts: {},
  };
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
    bodyEnergy += calcBodyCost(c.body);
    if (c.boosts) {
      for (const p of c.body) {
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
  const waves = Math.max(1, Math.floor(opts.waves ?? 1));
  const waveInterval = Math.max(1, Math.floor(opts.waveInterval ?? 1600));
  const travelDistance = Math.max(0, Math.floor(opts.travelDistance ?? 0));
  const nukePos = opts.nukePos ?? { x: 25, y: 25 };
  const nukeLandDelay = Math.max(1, Math.floor(opts.nukeLandDelay ?? 50));
  const nukeLandTick = startTick + nukeLandDelay;

  const events: ScriptedEvent[] = [];
  let primaryCreeps: WaveCreepSpec[] = [];
  let secondaryCreeps: WaveCreepSpec[] = [];
  let nukeEnergy = 0;
  const compounds: Record<string, number> = {};

  for (let w = 0; w < waves; w++) {
    const tick = startTick + w * waveInterval;
    const tag = `w${w + 1}`;
    const wavePrimary: WaveCreepSpec[] = [];
    const waveSecondary: WaveCreepSpec[] = [];

    if (planName === "melee-breach") {
      const m = makeMeleeBody(tier);
      const h = makeHealerBody(tier);
      for (let i = 0; i < size; i++) {
        wavePrimary.push({ name: `mb_${tag}_a${i}`, body: m.body, boosts: filterBoosts(m.body, m.boosts), roleHint: "melee" });
        wavePrimary.push({ name: `mb_${tag}_h${i}`, body: h.body, boosts: filterBoosts(h.body, h.boosts), roleHint: "healer" });
      }
    } else if (planName === "dismantler") {
      const d = makeDismantleBody(tier);
      const h = makeHealerBody(tier);
      for (let i = 0; i < size; i++) {
        wavePrimary.push({ name: `dm_${tag}_d${i}`, body: d.body, boosts: filterBoosts(d.body, d.boosts), roleHint: "dismantler" });
        wavePrimary.push({ name: `dm_${tag}_h${i}`, body: h.body, boosts: filterBoosts(h.body, h.boosts), roleHint: "healer" });
      }
    } else if (planName === "ranged-quad") {
      const q = makeQuadMemberBody(tier);
      const count = 4 * size;
      for (let i = 0; i < count; i++) {
        wavePrimary.push({ name: `rq_${tag}_q${i}`, body: q.body, boosts: filterBoosts(q.body, q.boosts), roleHint: "quad" });
      }
    } else if (planName === "tower-drain") {
      const h = makeHealerBody(tier);
      for (let i = 0; i < size; i++) {
        wavePrimary.push({ name: `td_${tag}_h${i}`, body: h.body, boosts: filterBoosts(h.body, h.boosts), roleHint: "drainer" });
      }
    } else if (planName === "controller-attack") {
      const cl = makeClaimerBody(size);
      const h = makeHealerBody(tier);
      wavePrimary.push({ name: `ca_${tag}_c0`, body: cl.body, roleHint: "claimer" });
      for (let i = 0; i < size; i++) {
        wavePrimary.push({ name: `ca_${tag}_h${i}`, body: h.body, boosts: filterBoosts(h.body, h.boosts), roleHint: "healer" });
      }
    } else if (planName === "nuke-squad") {
      if (w === 0) {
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
      }
      const m = makeMeleeBody(tier);
      const h = makeHealerBody(tier);
      for (let i = 0; i < size; i++) {
        wavePrimary.push({ name: `ns_${tag}_a${i}`, body: m.body, boosts: filterBoosts(m.body, m.boosts), roleHint: "melee" });
        wavePrimary.push({ name: `ns_${tag}_h${i}`, body: h.body, boosts: filterBoosts(h.body, h.boosts), roleHint: "healer" });
      }
    } else if (planName === "operator-squad") {
      if (w === 0) {
        events.push({
          tick: startTick,
          kind: "spawn_power_creep",
          ownerId,
          roomName: opts.targetRoom,
          name: `op_${ownerId}`,
          level: opts.operatorLevel ?? 22,
          edge: side,
          ops: opts.operatorOps ?? 200,
          powers: {
            [C.PWR_DISRUPT_TOWER]: 5,
            [C.PWR_DISRUPT_SPAWN]: 5,
          },
        });
      }
      const m = makeMeleeBody(tier);
      const h = makeHealerBody(tier);
      for (let i = 0; i < size; i++) {
        wavePrimary.push({ name: `os_${tag}_a${i}`, body: m.body, boosts: filterBoosts(m.body, m.boosts), roleHint: "melee" });
        wavePrimary.push({ name: `os_${tag}_h${i}`, body: h.body, boosts: filterBoosts(h.body, h.boosts), roleHint: "healer" });
      }
    } else if (planName === "dual-squad") {
      const m = makeMeleeBody(tier);
      const h = makeHealerBody(tier);
      for (let i = 0; i < size; i++) {
        wavePrimary.push({ name: `ds_${tag}_A_a${i}`, body: m.body, boosts: filterBoosts(m.body, m.boosts), roleHint: "melee" });
        wavePrimary.push({ name: `ds_${tag}_A_h${i}`, body: h.body, boosts: filterBoosts(h.body, h.boosts), roleHint: "healer" });
        waveSecondary.push({ name: `ds_${tag}_B_a${i}`, body: m.body, boosts: filterBoosts(m.body, m.boosts), roleHint: "melee" });
        waveSecondary.push({ name: `ds_${tag}_B_h${i}`, body: h.body, boosts: filterBoosts(h.body, h.boosts), roleHint: "healer" });
      }
    }

    if (w === 0) {
      primaryCreeps = wavePrimary;
      secondaryCreeps = waveSecondary;
    }

    // For ranged-quad with no explicit positions, pack neatly into a 2x2 square on the entry apron.
    let wavePositions = opts.positions;
    if (!wavePositions && planName === "ranged-quad" && wavePrimary.length >= 4) {
      if (side === "left") wavePositions = [{ x: 1, y: 24 }, { x: 2, y: 24 }, { x: 1, y: 25 }, { x: 2, y: 25 }];
      else if (side === "right") wavePositions = [{ x: 47, y: 24 }, { x: 48, y: 24 }, { x: 47, y: 25 }, { x: 48, y: 25 }];
      else if (side === "top") wavePositions = [{ x: 24, y: 1 }, { x: 25, y: 1 }, { x: 24, y: 2 }, { x: 25, y: 2 }];
      else wavePositions = [{ x: 24, y: 47 }, { x: 25, y: 47 }, { x: 24, y: 48 }, { x: 25, y: 48 }];
    }

    if (wavePrimary.length > 0) {
      events.push({
        tick,
        kind: "spawn_wave",
        ownerId,
        roomName: opts.targetRoom,
        edge: side,
        ...(wavePositions ? { positions: wavePositions } : {}),
        travelDistance,
        creeps: wavePrimary,
      });
    }
    if (waveSecondary.length > 0) {
      events.push({
        tick,
        kind: "spawn_wave",
        ownerId,
        roomName: opts.targetRoom,
        edge: secondarySide,
        ...(opts.secondaryPositions ? { positions: opts.secondaryPositions } : {}),
        travelDistance,
        creeps: waveSecondary,
      });
    }
  }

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
        entrySide: side,
        secondaryEntrySide: secondarySide,
        nukePos,
        nukeLandTick,
        travelDistance,
        ...(opts.retreatThreshold !== undefined ? { retreatThreshold: opts.retreatThreshold } : {}),
      },
    },
    events,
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
