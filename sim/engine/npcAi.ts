// sim/engine/npcAi.ts — Source Keepers, NPC Invaders, Invader Cores / Strongholds,
// and environment decay / regeneration timers.
//
// Portions ported from @screeps/engine (keepers/pretick.js, keeper-lairs/tick.js,
// invader-core/*) and @screeps/backend-local (lib/cronjobs.js).
// Copyright (c) Artem Chivchalov / Screeps — licensed under the ISC License.
// See THIRD_PARTY.md for details.

import { SCREEPS_CONSTANTS as C, STRONGHOLDS } from "./constants.ts";
import { createPathFinder } from "./pathfinder.ts";
import { deltaToDirection, posRange } from "./coords.ts";
import { createPrng } from "./prng.ts";
import { SpatialIndex } from "./spatialIndex.ts";
import {
  spawnCreepRecord,
  addStore,
  calcPartBoostMultiplier,
  type WorldState,
  type CreepState,
  type PowerCreepState,
  type StructureState,
  type EffectState,
} from "./worldState.ts";

export type DropResourceFn = (
  world: WorldState,
  idx: SpatialIndex,
  pos: { x: number; y: number; roomName: string },
  res: string,
  amount: number,
  createdIds?: Set<string>,
) => void;

// Invader body templates ported from github.com/screeps/backend-local/blob/master/lib/cronjobs.js
export const INVADER_BODIES: Record<string, string[]> = {
  smallMelee: ["tough", "tough", "move", "move", "move", "move", "ranged_attack", "work", "attack", "move"],
  smallRanged: ["tough", "tough", "move", "move", "move", "move", "ranged_attack", "ranged_attack", "ranged_attack", "move"],
  smallHealer: ["move", "move", "move", "move", "heal", "heal", "heal", "heal", "heal", "move"],
  bigMelee: [
    ...Array(16).fill("tough"),
    ...Array(24).fill("move"),
    ...Array(3).fill("ranged_attack"),
    ...Array(4).fill("work"),
    ...Array(2).fill("attack"),
    "move",
  ],
  bigRanged: [
    ...Array(6).fill("tough"),
    ...Array(24).fill("move"),
    ...Array(18).fill("ranged_attack"),
    "work",
    "move",
  ],
  bigHealer: [
    ...Array(24).fill("move"),
    ...Array(25).fill("heal"),
    "move",
  ],
};

// Match @screeps/engine keeper-lairs/tick.js:27-48 (17 tough, 13 move, 10 alternating attack/ranged_attack)
const SK_BODY: string[] = [
  ...Array(17).fill("tough"),
  ...Array(13).fill("move"),
  ...Array.from({ length: 10 }, () => ["attack", "ranged_attack"]).flat(),
];

export function emitNpcIntents(world: WorldState): void {
  const keepersOn = world.config.enableKeepers;
  const invadersOn = world.config.enableInvaders;
  if (!keepersOn && !invadersOn) return;

  let pf: ReturnType<typeof createPathFinder> | null = null;
  const getPf = () => {
    if (!pf) pf = createPathFinder((rn) => world.rooms[rn]?.terrain);
    return pf;
  };

  // 1. Source Keepers AI (N1 — always active for any Source Keeper creep when keepers enabled)
  if (keepersOn) {
    for (const creep of Object.values(world.creeps)) {
      if (creep.ownerId !== "Source Keeper" || creep.spawning) continue;
      runSourceKeeper(world, creep, getPf());
    }
  }

  // 2. NPC Invaders AI & Invader Core / Stronghold behaviors (N3, N4, N5)
  if (invadersOn) {
    for (const creep of Object.values(world.creeps)) {
      if (creep.ownerId !== "Invader" || creep.spawning || creep.strongholdId) continue;
      runInvaderCreep(world, creep, getPf());
    }
    for (const s of Object.values(world.structures)) {
      if (s.structureType !== "invaderCore") continue;
      runInvaderCoreBehavior(world, s, getPf());
    }
  }
}

const OBSTACLE_SET = new Set<string>(C.OBSTACLE_OBJECT_TYPES);

function findNearestOpenStep(
  world: WorldState,
  creep: CreepState,
  tx: number,
  ty: number,
  pf: ReturnType<typeof createPathFinder>,
): number {
  const room = world.rooms[creep.pos.roomName];
  if (!room) return 0;
  // Match @screeps/engine processor/common/fake-runtime.js defaultCostMatrix + findPath
  const res = pf.search(
    creep.pos,
    { pos: { x: tx, y: ty, roomName: creep.pos.roomName }, range: 1 },
    {
      maxOps: 2000,
      maxRooms: 1,
      plainCost: 2,
      swampCost: 10,
      roomCallback: (rn) => {
        if (rn !== creep.pos.roomName) return false;
        const bits = new Uint8Array(2500);
        for (const s of Object.values(world.structures)) {
          if (s.pos.roomName !== rn) continue;
          if (s.structureType === "road") {
            if (bits[s.pos.x * 50 + s.pos.y] < 255) bits[s.pos.x * 50 + s.pos.y] = 1;
          } else if (
            OBSTACLE_SET.has(s.structureType) ||
            s.structureType === "portal" ||
            (s.structureType === "rampart" && !s.isPublic && s.ownerId !== creep.ownerId)
          ) {
            bits[s.pos.x * 50 + s.pos.y] = 255;
          }
        }
        for (const c of Object.values(world.creeps)) {
          if (c.pos.roomName === rn && c.id !== creep.id && !c.spawning) {
            bits[c.pos.x * 50 + c.pos.y] = 255;
          }
        }
        for (const src of Object.values(world.sources)) {
          if (src.pos.roomName === rn) bits[src.pos.x * 50 + src.pos.y] = 255;
        }
        for (const m of Object.values(world.minerals)) {
          if (m.pos.roomName === rn) bits[m.pos.x * 50 + m.pos.y] = 255;
        }
        return { _bits: bits, get: (x: number, y: number) => bits[x * 50 + y] } as any;
      },
    },
  );
  if (res.path.length === 0) return 0;
  return deltaToDirection(res.path[0].x - creep.pos.x, res.path[0].y - creep.pos.y);
}

function pushIntent(
  world: WorldState,
  factionId: string,
  kind: string,
  actorId: string,
  args: Record<string, any>,
): void {
  world.intents.push({ factionId, kind, actorId, args, seq: world.intentSeq++ });
}

// N1: Exact port of @screeps/engine processor/intents/creeps/keepers/pretick.js
function runSourceKeeper(
  world: WorldState,
  sk: CreepState,
  pf: ReturnType<typeof createPathFinder>,
): void {
  const rn = sk.pos.roomName;
  const hostilesInMelee: CreepState[] = [];
  const hostilesInRanged: CreepState[] = [];
  for (const obj of Object.values(world.creeps)) {
    // Match @screeps/engine keepers/pretick.js:27 (includes spawning creeps in range check)
    if (obj.pos.roomName !== rn) continue;
    if (obj.ownerId === "Invader" || obj.ownerId === "Source Keeper") continue;
    const d = posRange(sk.pos.x, sk.pos.y, obj.pos.x, obj.pos.y);
    if (d <= 1) hostilesInMelee.push(obj);
    if (d <= 3) hostilesInRanged.push(obj);
  }

  // Cache nearest source or mineral within range <= 5 in memorySourceId
  let guardTarget: { id: string; pos: { x: number; y: number; roomName: string } } | undefined;
  if (sk.memorySourceId) {
    const s = world.sources[sk.memorySourceId] ?? world.minerals[sk.memorySourceId];
    if (s && s.pos.roomName === rn) guardTarget = s;
  }
  if (!guardTarget) {
    for (const s of Object.values(world.sources)) {
      if (s.pos.roomName === rn && posRange(sk.pos.x, sk.pos.y, s.pos.x, s.pos.y) <= 5) {
        guardTarget = s;
        sk.memorySourceId = s.id;
        break;
      }
    }
  }
  if (!guardTarget) {
    for (const m of Object.values(world.minerals)) {
      if (m.pos.roomName === rn && posRange(sk.pos.x, sk.pos.y, m.pos.x, m.pos.y) <= 5) {
        guardTarget = m;
        sk.memorySourceId = m.id;
        break;
      }
    }
  }

  if (guardTarget && posRange(guardTarget.pos.x, guardTarget.pos.y, sk.pos.x, sk.pos.y) > 1) {
    const dir = findNearestOpenStep(world, sk, guardTarget.pos.x, guardTarget.pos.y, pf);
    if (dir > 0) pushIntent(world, "Source Keeper", "move", sk.id, { direction: dir });
  }

  if (hostilesInMelee.length > 0) {
    let meleeTarget = hostilesInMelee[0];
    for (let i = 1; i < hostilesInMelee.length; i++) {
      if (hostilesInMelee[i].hits < meleeTarget.hits) meleeTarget = hostilesInMelee[i];
    }
    pushIntent(world, "Source Keeper", "attack", sk.id, { targetId: meleeTarget.id });
  }

  if (hostilesInRanged.length > 0) {
    const damageByRange = [10, 10, 4, 1];
    let massDamage = 0;
    let rangedTarget = hostilesInRanged[0];
    for (let i = 0; i < hostilesInRanged.length; i++) {
      const c = hostilesInRanged[i];
      massDamage += damageByRange[posRange(sk.pos.x, sk.pos.y, c.pos.x, c.pos.y)];
      if (c.hits < rangedTarget.hits) rangedTarget = c;
    }
    if (massDamage > 13) {
      pushIntent(world, "Source Keeper", "ranged_mass_attack", sk.id, {});
    } else {
      pushIntent(world, "Source Keeper", "ranged_attack", sk.id, { targetId: rangedTarget.id });
    }
  }
}

function runInvaderCreep(
  world: WorldState,
  creep: CreepState,
  pf: ReturnType<typeof createPathFinder>,
): void {
  const rn = creep.pos.roomName;
  const hasHeal = creep.body.some((p) => p.type === "heal" && p.hits > 0);
  const hasAttack = creep.body.some((p) => p.type === "attack" && p.hits > 0);
  const hasRanged = creep.body.some((p) => p.type === "ranged_attack" && p.hits > 0);

  if (hasHeal) {
    const allies = Object.values(world.creeps).filter(
      (c) => c.pos.roomName === rn && c.ownerId === "Invader" && c.hits < c.hitsMax,
    );
    allies.sort((a, b) => a.hits / a.hitsMax - b.hits / b.hitsMax);
    const injured = allies[0];
    if (injured) {
      const r = posRange(creep.pos.x, creep.pos.y, injured.pos.x, injured.pos.y);
      if (r <= 1) pushIntent(world, "Invader", "heal", creep.id, { targetId: injured.id });
      else if (r <= 3) pushIntent(world, "Invader", "ranged_heal", creep.id, { targetId: injured.id });
    }
  }

  const targets = Object.values(world.creeps).filter(
    (c) => c.pos.roomName === rn && !c.spawning && c.ownerId !== "Invader" && c.ownerId !== "Source Keeper",
  );
  targets.sort(
    (a, b) =>
      posRange(creep.pos.x, creep.pos.y, a.pos.x, a.pos.y) -
      posRange(creep.pos.x, creep.pos.y, b.pos.x, b.pos.y),
  );
  const target = targets[0];
  if (target) {
    const r = posRange(creep.pos.x, creep.pos.y, target.pos.x, target.pos.y);
    if (hasAttack && r <= 1) pushIntent(world, "Invader", "attack", creep.id, { targetId: target.id });
    if (hasRanged && r <= 3) pushIntent(world, "Invader", "ranged_attack", creep.id, { targetId: target.id });
    if (r > (hasAttack ? 1 : 3) && creep.fatigue === 0) {
      const dir = findNearestOpenStep(world, creep, target.pos.x, target.pos.y, pf);
      if (dir > 0) pushIntent(world, "Invader", "move", creep.id, { direction: dir });
    }
    return;
  }

  const struct = Object.values(world.structures).find(
    (s) => s.pos.roomName === rn && s.ownerId && s.ownerId !== "Invader" && s.structureType !== "controller",
  );
  if (struct) {
    const r = posRange(creep.pos.x, creep.pos.y, struct.pos.x, struct.pos.y);
    if (hasAttack && r <= 1) pushIntent(world, "Invader", "attack", creep.id, { targetId: struct.id });
    if (hasRanged && r <= 3) pushIntent(world, "Invader", "ranged_attack", creep.id, { targetId: struct.id });
    if (r > 1 && creep.fatigue === 0) {
      const dir = findNearestOpenStep(world, creep, struct.pos.x, struct.pos.y, pf);
      if (dir > 0) pushIntent(world, "Invader", "move", creep.id, { direction: dir });
    }
  }
}

export function tickKeeperLairs(
  world: WorldState,
  newlySpawnedKeeperIds?: Set<string>,
  mutation: string = "none",
  replacedKeeperIds?: Set<string>,
  activeRooms?: Set<string>,
): void {
  // 1. Source Keepers lair respawns (N2 — exact port of @screeps/engine keeper-lairs/tick.js)
  if (!world.config.enableKeepers) return;
  const hpThreshold = mutation === "lair_4000" ? 4000 : 5000;
  for (const id in world.structures) {
    const s = world.structures[id];
    if (s.structureType !== "keeperLair") continue;
    if (activeRooms && !activeRooms.has(s.pos.roomName)) continue;
    const expectedName = `Keeper${s.id}`;
    const keeper = Object.values(world.creeps).find(
      (c) => c.ownerId === "Source Keeper" && (c.name === expectedName || c.lairId === s.id),
    );
    if (s.ticksToSpawn === undefined || s.ticksToSpawn === null) {
      if (!keeper || keeper.hits < hpThreshold) {
        // keeper-lairs/tick.js:15 sets nextSpawnTime = gameTime + 300; post-tick relative is 299.
        s.ticksToSpawn = mutation === "lair_short" ? C.ENERGY_REGEN_TIME - 2 : C.ENERGY_REGEN_TIME - 1;
      }
      continue;
    }
    // keeper-lairs/tick.js:19 triggers when gameTime >= nextSpawnTime - 1 (relative ticksToSpawn <= 1).
    if (s.ticksToSpawn <= 1) {
      if (keeper) {
        if (replacedKeeperIds) replacedKeeperIds.add(keeper.id);
        else delete world.creeps[keeper.id];
      }
      const fresh = spawnCreepRecord(world, {
        name: expectedName,
        ownerId: "Source Keeper",
        pos: { ...s.pos },
        body: SK_BODY,
        roleHint: "keeper",
        lairId: s.id,
      });
      if (newlySpawnedKeeperIds) newlySpawnedKeeperIds.add(fresh.id);
      s.ticksToSpawn = undefined;
    } else {
      s.ticksToSpawn -= 1;
    }
  }
}

export function tickInvaderTriggersAndCores(world: WorldState, activeRooms?: Set<string>): void {
  if (!world.config.enableInvaders) return;
  for (const rn in world.rooms) {
    if (activeRooms && !activeRooms.has(rn)) continue;
    const room = world.rooms[rn];
    if (room.roomType === "normal" && room.harvestedEnergyTotal >= C.INVADERS_ENERGY_GOAL) {
      room.harvestedEnergyTotal = 0;
      const ctrl = Object.values(world.structures).find(
        (s) => s.pos.roomName === room.name && s.structureType === "controller",
      );
      spawnInvaderWave(world, room.name, ctrl?.level ?? 0);
    }
  }
  for (const id in world.structures) {
    const core = world.structures[id];
    if (core.structureType !== "invaderCore") continue;
    if (activeRooms && !activeRooms.has(core.pos.roomName)) continue;
    if (core.ticksToDeploy !== undefined && core.ticksToDeploy > 0) {
      core.ticksToDeploy -= 1;
    }
    if (core.ticksToDecay !== undefined && !core.effects.some((e) => e.effect === C.EFFECT_COLLAPSE_TIMER)) {
      core.ticksToDecay -= 1;
    }
  }
}

export function tickSourcesMineralsDeposits(
  world: WorldState,
  idx: SpatialIndex,
  activeRooms?: Set<string>,
  pendingDepositCooldowns?: Map<string, number>,
  testMutation?: string,
): void {
  const sources = world.sources;
  for (const id in sources) {
    const src = sources[id];
    if (activeRooms && !activeRooms.has(src.pos.roomName)) continue;
    const hasDisrupt =
      testMutation !== "s6_source_disrupt_noop" &&
      src.effects.length > 0 &&
      src.effects.some((e) => e.effect === C.PWR_DISRUPT_SOURCE && e.ticksRemaining > 0);
    const regenEff =
      src.effects.length > 0
        ? src.effects.find((e) => e.effect === C.PWR_REGEN_SOURCE && e.ticksRemaining > 0)
        : undefined;
    if (src.energy < src.energyCapacity) {
      // Exact port of @screeps/engine sources/tick.js:10-42
      if (!src.regenActive && src.ticksToRegeneration === C.ENERGY_REGEN_TIME) {
        src.regenActive = true;
        src.ticksToRegeneration = hasDisrupt ? C.ENERGY_REGEN_TIME : C.ENERGY_REGEN_TIME - 1;
      } else {
        src.regenActive = true;
        if (!hasDisrupt) {
          if (src.ticksToRegeneration <= 1) {
            src.energy = src.energyCapacity;
            src.regenActive = false;
            src.ticksToRegeneration = C.ENERGY_REGEN_TIME;
          } else {
            src.ticksToRegeneration -= 1;
          }
        } else if (src.ticksToRegeneration <= 0) {
          src.energy = src.energyCapacity;
          src.regenActive = false;
          src.ticksToRegeneration = C.ENERGY_REGEN_TIME;
        }
      }
      if (regenEff) {
        const info = C.POWER_INFO[C.PWR_REGEN_SOURCE];
        const period = info.period ?? 15;
        if ((regenEff.ticksRemaining - 1) % period === 0) {
          const amt = info.effect?.[(regenEff.level ?? 1) - 1] ?? 50;
          src.energy = Math.min(src.energyCapacity, src.energy + amt);
        }
      }
    } else if (src.regenActive) {
      // In @screeps/engine sources/tick.js:10, nextRegenerationTime is NOT cleared when energy is full
      // by PWR_REGEN_SOURCE or transfer; keep counting relative time until energy dips or timer ends.
      src.ticksToRegeneration -= 1;
    }
    if (src.effects.length > 0) tickEffects(src.effects);
    const ctrl = idx.controllersByRoom.get(src.pos.roomName);
    if (ctrl) {
      if (!ctrl.ownerId && !ctrl.reservation && src.energyCapacity !== C.SOURCE_ENERGY_NEUTRAL_CAPACITY) {
        src.energyCapacity = C.SOURCE_ENERGY_NEUTRAL_CAPACITY;
        if (src.energy > C.SOURCE_ENERGY_NEUTRAL_CAPACITY) src.energy = C.SOURCE_ENERGY_NEUTRAL_CAPACITY;
      } else if ((ctrl.ownerId || ctrl.reservation) && src.energyCapacity !== C.SOURCE_ENERGY_CAPACITY) {
        src.energyCapacity = C.SOURCE_ENERGY_CAPACITY;
      }
    } else if (src.energyCapacity !== C.SOURCE_ENERGY_KEEPER_CAPACITY) {
      src.energyCapacity = C.SOURCE_ENERGY_KEEPER_CAPACITY;
    }
  }

  const minerals = world.minerals;
  for (const id in minerals) {
    const min = minerals[id];
    if (activeRooms && !activeRooms.has(min.pos.roomName)) continue;
    const regenEff =
      min.effects.length > 0
        ? min.effects.find((e) => e.effect === C.PWR_REGEN_MINERAL && e.ticksRemaining > 0)
        : undefined;
    // Exact port of @screeps/engine minerals/tick.js:8-47
    if (min.mineralAmount <= 0) {
      if (!min.regenActive && min.ticksToRegeneration === C.MINERAL_REGEN_TIME) {
        min.regenActive = true;
        min.ticksToRegeneration = C.MINERAL_REGEN_TIME - 1;
      } else if (min.ticksToRegeneration <= 1) {
        // Assign mineralAmount from PRE-reroll density (minerals/tick.js:17)
        min.mineralAmount = C.MINERAL_DENSITY[min.density] ?? 35000;
        min.regenActive = false;
        min.ticksToRegeneration = C.MINERAL_REGEN_TIME;
        if (
          min.density === C.DENSITY_LOW ||
          min.density === C.DENSITY_ULTRA ||
          world.rng() < C.MINERAL_DENSITY_CHANGE
        ) {
          const oldDensity = min.density;
          let newDensity = oldDensity;
          let guard = 0;
          do {
            const random = world.rng();
            for (const densityKey of Object.keys(C.MINERAL_DENSITY_PROBABILITY)) {
              if (random <= C.MINERAL_DENSITY_PROBABILITY[densityKey]) {
                newDensity = Number(densityKey);
                break;
              }
            }
            guard++;
          } while (newDensity === oldDensity && guard < 32);
          min.density = newDensity;
        }
      } else {
        min.regenActive = true;
        min.ticksToRegeneration -= 1;
      }
    }
    if (regenEff && !min.regenActive && min.mineralAmount > 0) {
      const info = C.POWER_INFO[C.PWR_REGEN_MINERAL];
      const period = info.period ?? 10;
      if ((regenEff.ticksRemaining - 1) % period === 0) {
        const amt = info.effect?.[(regenEff.level ?? 1) - 1] ?? 2;
        min.mineralAmount += amt;
      }
    }
    if (min.effects.length > 0) tickEffects(min.effects);
  }

  const deposits = world.deposits;
  for (const id in deposits) {
    const dep = deposits[id];
    if (activeRooms && !activeRooms.has(dep.pos.roomName)) continue;
    if (pendingDepositCooldowns && pendingDepositCooldowns.has(id)) {
      dep.cooldown = Math.max(0, pendingDepositCooldowns.get(id)! - 1);
    } else if (dep.cooldown > 0) {
      dep.cooldown--;
    }
    if (world.config.enableDecay) {
      if (dep.ticksToDecay <= 1) {
        delete deposits[id];
      } else {
        dep.ticksToDecay--;
      }
    }
  }
}

export function tickStructuresDecayAndTimers(
  world: WorldState,
  idx: SpatialIndex,
  containerDecayNewResources?: Set<string>,
  dropFn?: DropResourceFn,
  upgradedControllerIds?: Set<string>,
  pendingUpgradeBlocked?: Map<string, number>,
  testMutation?: string,
  pendingSafeModeActivated?: Set<string>,
  activeRooms?: Set<string>,
  pendingExtractorCooldowns?: Set<string>,
  onInvaderCoreCollapse?: (roomName: string) => void,
): void {
  const structures = world.structures;
  const decayEnabled = world.config.enableDecay;
  for (const id in structures) {
    const s = structures[id];
    if (activeRooms && !activeRooms.has(s.pos.roomName)) continue;
    const st = s.structureType;

    // N5: Match processor.js:424-431 & invader-core/tick.js:11-27 — EFFECT_COLLAPSE_TIMER stays at 0
    // until the tick when endTime <= gameTime removes the structure (with NO ruin).
    let hasCollapseEffect = false;
    if (s.effects.length > 0) {
      const collapseEff = s.effects.find((e) => e.effect === C.EFFECT_COLLAPSE_TIMER);
      if (collapseEff) {
        hasCollapseEffect = true;
        if (collapseEff.ticksRemaining <= 0 && testMutation !== "n5_stronghold_no_collapse") {
          if (st === "invaderCore" && onInvaderCoreCollapse) {
            onInvaderCoreCollapse(s.pos.roomName);
          }
          idx.removeStructure(s);
          delete structures[id];
          continue;
        }
      }
    }

    // S1: Match ramparts/tick.js:10-17 — PWR_SHIELD stays until endTime <= gameTime removes the rampart.
    if (st === "rampart" && s.effects.length > 0) {
      let shieldIdx = -1;
      for (let ei = 0; ei < s.effects.length; ei++) {
        if (s.effects[ei].effect === C.PWR_SHIELD) {
          shieldIdx = ei;
          break;
        }
      }
      if (shieldIdx >= 0) {
        const shield = s.effects[shieldIdx];
        if (shield.ticksRemaining <= 0) {
          idx.removeStructure(s);
          delete structures[id];
          continue;
        }
        if (s.cooldown && s.cooldown > 0) s.cooldown--;
        for (let ei = s.effects.length - 1; ei >= 0; ei--) {
          const eff = s.effects[ei];
          eff.ticksRemaining--;
          if (ei !== shieldIdx && eff.effect !== C.EFFECT_COLLAPSE_TIMER && eff.ticksRemaining <= 0) {
            s.effects.splice(ei, 1);
          }
        }
        if (decayEnabled && s.ticksToDecay !== undefined) s.ticksToDecay -= 1;
        continue;
      }
    }

    if (s.cooldown && s.cooldown > 0) s.cooldown--;
    // S6: Match extractors/tick.js:21-25 — apply Stage 1 _cooldown AFTER decrementing existing cooldown
    if (st === "extractor" && pendingExtractorCooldowns && pendingExtractorCooldowns.has(id)) {
      s.cooldown = C.EXTRACTOR_COOLDOWN;
    }

    // Keep EFFECT_COLLAPSE_TIMER at ticksRemaining=0 until next tick removes the structure;
    // snapshot active PWR_OPERATE_STORAGE before decrementing so storage/tick.js sees endTime > gameTime.
    const preOpStorageLvl =
      st === "storage" && s.effects.length > 0
        ? (s.effects.find((e) => e.effect === C.PWR_OPERATE_STORAGE && e.ticksRemaining > 0)?.level ?? 0)
        : 0;
    if (s.effects.length > 0) {
      if (hasCollapseEffect) {
        for (let ei = s.effects.length - 1; ei >= 0; ei--) {
          const eff = s.effects[ei];
          if (eff.effect === C.EFFECT_COLLAPSE_TIMER) {
            if (eff.ticksRemaining > 0) eff.ticksRemaining--;
          } else {
            eff.ticksRemaining--;
            if (eff.ticksRemaining <= 0) s.effects.splice(ei, 1);
          }
        }
      } else {
        tickEffects(s.effects);
      }
    }

    if (st === "controller") {
      // L4: Exact port of @screeps/engine controllers/tick.js:10-83
      if (s.reservation) {
        if (s.ownerId || s.reservation.ticksToEnd <= 1) {
          s.reservation = null;
        } else {
          s.reservation.ticksToEnd -= 1;
        }
      }
      if (s.upgradeBlocked && s.upgradeBlocked > 0) s.upgradeBlocked--;
      if (s.safeMode && s.safeMode > 0) s.safeMode--;
      if (s.safeModeCooldown && s.safeModeCooldown > 0) s.safeModeCooldown--;

      if (!s.ownerId) continue;
      if (s.ownerId === "Invader") {
        if (s.ticksToDowngrade !== undefined && s.ticksToDowngrade > 0) s.ticksToDowngrade -= 1;
        continue;
      }

      if (pendingUpgradeBlocked) {
        const blk = pendingUpgradeBlocked.get(id);
        if (blk !== undefined) {
          s.upgradeBlocked = blk;
        }
      }
      const blocked = (s.upgradeBlocked ?? 0) > 0;

      if (pendingSafeModeActivated && pendingSafeModeActivated.has(id) && !blocked) {
        s.safeModeAvailable = (s.safeModeAvailable ?? 1) - 1;
        s.safeMode = C.SAFE_MODE_DURATION - 1;
        s.safeModeCooldown = C.SAFE_MODE_COOLDOWN - 1;
      }

      if ((s.ticksToDowngrade === undefined || world.time + s.ticksToDowngrade === 0) && (s.level ?? 0) > 0) {
        s.ticksToDowngrade = C.CONTROLLER_DOWNGRADE[s.level ?? 1] ?? 20000;
        continue;
      }
      if (upgradedControllerIds && upgradedControllerIds.has(id) && !blocked) {
        const lvl = s.level ?? 1;
        s.ticksToDowngrade = Math.min(
          (s.ticksToDowngrade ?? 0) + C.CONTROLLER_DOWNGRADE_RESTORE,
          C.CONTROLLER_DOWNGRADE[lvl] ?? 20000,
        );
        continue;
      }
      if ((s.level ?? 0) > 0) {
        let downgradeTime = world.time + (s.ticksToDowngrade ?? C.CONTROLLER_DOWNGRADE[s.level ?? 1] ?? 20000);
        let level = s.level ?? 1;
        while (world.time >= downgradeTime - 1 && level > 0) {
          level--;
          if (level === 0) {
            s.ownerId = undefined;
            s.level = 0;
            s.progress = 0;
            s.progressTotal = 0;
            s.ticksToDowngrade = undefined;
            s.upgradeBlocked = undefined;
            s.safeMode = undefined;
            s.safeModeAvailable = 0;
            s.safeModeCooldown = C.SAFE_MODE_COOLDOWN - 1;
            s.isPowerEnabled = false;
            downgradeTime = world.time + 1;
            break;
          } else {
            const fullDowngrade = C.CONTROLLER_DOWNGRADE[level] ?? 10000;
            downgradeTime += (testMutation === "l4_leveldown_downgrade" ? fullDowngrade : Math.floor(fullDowngrade / 2)) + 1;
            if (testMutation !== "l4_downgrade_progress") {
              s.progress = (s.progress ?? 0) + Math.round((C.CONTROLLER_LEVELS[level] ?? 0) * 0.9);
            }
            s.progressTotal = C.CONTROLLER_LEVELS[level] ?? 0;
            s.safeModeAvailable = 0;
            s.safeModeCooldown = C.SAFE_MODE_COOLDOWN - 1;
          }
        }
        if (level > 0) {
          s.level = level;
          s.ticksToDowngrade = downgradeTime - (world.time + 1);
        }
      }
      continue;
    }

    if (st === "rampart") {
      // S1: Exact port of @screeps/engine ramparts/tick.js:10-40
      const ctrl = idx.controllersByRoom.get(s.pos.roomName);
      if (ctrl && s.ownerId !== "Invader") {
        const targetMax = s.ownerId && s.ownerId === ctrl.ownerId ? (C.RAMPART_HITS_MAX[ctrl.level ?? 0] ?? 0) : 0;
        if (targetMax !== s.hitsMax) s.hitsMax = targetMax;
      }
      if (!decayEnabled) continue;
      if (s.ticksToDecay === undefined || s.ticksToDecay <= 1) {
        const amt = testMutation === "s1_rampart_decay" ? C.RAMPART_DECAY_AMOUNT + 100 : C.RAMPART_DECAY_AMOUNT;
        s.hits = (s.hits || 0) - amt;
        if (s.hits <= 0) {
          idx.removeStructure(s);
          delete structures[id];
        } else {
          s.ticksToDecay = C.RAMPART_DECAY_TIME - 1;
        }
      } else {
        s.ticksToDecay -= 1;
      }
      continue;
    }

    if (st === "terminal") {
      // Match @screeps/engine processor/intents/terminal/tick.js:8-13
      const ctrl = idx.controllersByRoom.get(s.pos.roomName);
      if (ctrl) {
        s.storeCapacity =
          (ctrl.level ?? 0) > 0 && ctrl.ownerId === s.ownerId && C.CONTROLLER_STRUCTURES.terminal[ctrl.level ?? 0]
            ? C.TERMINAL_CAPACITY
            : 0;
      }
      continue;
    }

    if (st === "factory") {
      // S8: Match @screeps/engine processor/intents/factories/tick.js:6-12
      const ctrl = idx.controllersByRoom.get(s.pos.roomName);
      if (ctrl) {
        s.storeCapacity =
          (ctrl.level ?? 0) > 0 && ctrl.ownerId === s.ownerId && C.CONTROLLER_STRUCTURES.factory[ctrl.level ?? 0]
            ? C.FACTORY_CAPACITY
            : 0;
      }
      continue;
    }

    if (st === "storage") {
      // S8: Match @screeps/engine processor/intents/storages/tick.js:6-18
      const ctrl = idx.controllersByRoom.get(s.pos.roomName);
      if (ctrl) {
        let cap =
          (ctrl.level ?? 0) > 0 && ctrl.ownerId === s.ownerId && C.CONTROLLER_STRUCTURES.storage[ctrl.level ?? 0] > 0
            ? C.STORAGE_CAPACITY
            : 0;
        if (cap > 0 && preOpStorageLvl > 0) {
          cap += C.POWER_INFO[C.PWR_OPERATE_STORAGE]?.effect?.[preOpStorageLvl - 1] ?? 0;
        }
        s.storeCapacity = cap;
      }
      continue;
    }

    if (!decayEnabled) continue;

    if (st === "road") {
      // Match @screeps/engine roads/tick.js:10-32
      if (s.ticksToDecay === undefined || s.ticksToDecay <= 1) {
        let decayAmount = C.ROAD_DECAY_AMOUNT;
        const room = world.rooms[s.pos.roomName];
        if (room) {
          const tile = room.terrain[s.pos.y * 50 + s.pos.x];
          if ((tile & 2) !== 0) decayAmount *= C.CONSTRUCTION_COST_ROAD_SWAMP_RATIO;
          if ((tile & 1) !== 0) decayAmount *= C.CONSTRUCTION_COST_ROAD_WALL_RATIO;
        }
        s.hits -= decayAmount;
        if (s.hits <= 0) {
          idx.removeStructure(s);
          delete structures[id];
        } else {
          s.ticksToDecay = C.ROAD_DECAY_TIME - 1;
        }
      } else {
        s.ticksToDecay -= 1;
      }
    } else if (st === "container") {
      // Match @screeps/engine containers/tick.js:10-32
      if (s.ticksToDecay === undefined || s.ticksToDecay <= 1) {
        s.hits = (s.hits || 0) - C.CONTAINER_DECAY;
        if (s.hits <= 0) {
          idx.removeStructure(s);
          if (dropFn) {
            for (const res in s.store) {
              const amt = s.store[res];
              if (amt > 0) dropFn(world, idx, s.pos, res, amt, containerDecayNewResources);
            }
          }
          delete structures[id];
        } else {
          const ctrl = idx.controllersByRoom.get(s.pos.roomName);
          const interval = ctrl && (ctrl.level ?? 0) > 0 ? C.CONTAINER_DECAY_TIME_OWNED : C.CONTAINER_DECAY_TIME;
          s.ticksToDecay = interval - 1;
        }
      } else {
        s.ticksToDecay -= 1;
      }
    } else if (st === "powerBank") {
      // Match processor.js:433-438 (gameTime >= decayTime - 1 <=> ticksToDecay <= 1)
      if (s.ticksToDecay !== undefined) {
        if (s.ticksToDecay <= 1) {
          idx.removeStructure(s);
          delete structures[id];
        } else {
          s.ticksToDecay--;
        }
      }
    } else if (st === "portal") {
      // N6: Exact port of @screeps/engine portals/tick.js:15-24 (gameTime > decayTime <=> ticksToDecay < 0)
      if (s.ticksToDecay !== undefined) {
        const expired = testMutation === "n6_portal_early_decay" ? s.ticksToDecay <= 1 : s.ticksToDecay < 0;
        if (expired) {
          const wx = s.pos.x + 1;
          const wy = s.pos.y + 1;
          const rn = s.pos.roomName;
          idx.removeStructure(s);
          delete structures[id];
          const wall = idx.getStructuresAt(rn, wx, wy).find((o) => o.structureType === "constructedWall" && structures[o.id]);
          if (wall) {
            idx.removeStructure(wall);
            delete structures[wall.id];
          }
        } else {
          s.ticksToDecay--;
        }
      }
    }
  }
}

export function tickEnergyDecay(
  world: WorldState,
  idx: SpatialIndex,
  skipResourceDecayIds?: Set<string>,
  activeRooms?: Set<string>,
): void {
  if (!world.config.enableDecay) return;
  const resources = world.resources;
  for (const id in resources) {
    if (skipResourceDecayIds && skipResourceDecayIds.has(id)) continue;
    const r = resources[id];
    if (activeRooms && !activeRooms.has(r.pos.roomName)) continue;
    const decay = Math.ceil(r.amount / C.ENERGY_DECAY);
    r.amount -= decay;
    if (r.amount <= 0) {
      idx.removeResource(r);
      delete resources[id];
    }
  }
}

export function tickTombstonesAndRuins(
  world: WorldState,
  idx: SpatialIndex,
  dropFn?: DropResourceFn,
  skipTombstoneIds?: Set<string> | null,
  skipRuinIds?: Set<string> | null,
  testMutation?: string,
  activeRooms?: Set<string>,
): void {
  if (!world.config.enableDecay) return;
  const tombstones = world.tombstones;
  for (const id in tombstones) {
    if (skipTombstoneIds && skipTombstoneIds.has(id)) continue;
    const t = tombstones[id];
    if (activeRooms && !activeRooms.has(t.pos.roomName)) continue;
    if (testMutation === "s7_tombstone_expire" ? t.ticksToDecay <= 0 : t.ticksToDecay <= 1) {
      if (dropFn) {
        for (const res in t.store) {
          const amt = t.store[res];
          if (amt > 0) dropFn(world, idx, t.pos, res, amt);
        }
      }
      delete tombstones[id];
    } else {
      t.ticksToDecay -= 1;
    }
  }
  const ruins = world.ruins;
  for (const id in ruins) {
    if (skipRuinIds && skipRuinIds.has(id)) continue;
    const ru = ruins[id];
    if (activeRooms && !activeRooms.has(ru.pos.roomName)) continue;
    if (ru.ticksToDecay <= 1) {
      if (dropFn) {
        for (const res in ru.store) {
          const amt = ru.store[res];
          if (amt > 0) dropFn(world, idx, ru.pos, res, amt);
        }
      }
      delete ruins[id];
    } else {
      ru.ticksToDecay -= 1;
    }
  }
}

export function tickEffects(effects: Array<{ ticksRemaining: number }>): void {
  for (let i = effects.length - 1; i >= 0; i--) {
    effects[i].ticksRemaining--;
    if (effects[i].ticksRemaining < 0) effects.splice(i, 1);
  }
}

// N3: Ported from github.com/screeps/backend-local/blob/master/lib/cronjobs.js (createRaid / createCreep)
export function spawnInvaderWave(world: WorldState, roomName: string, controllerLevel?: number): CreepState[] {
  const room = world.rooms[roomName];
  if (!room) return [];
  const resolvedLevel =
    controllerLevel ??
    Object.values(world.structures).find(
      (s) => s.pos.roomName === roomName && s.structureType === "controller",
    )?.level ??
    0;
  const rng = createPrng((world.seed ^ (world.time * 2654435761)) >>> 0);
  const exits: Array<[number, number]> = [];
  for (let i = 1; i < 49; i++) {
    if ((room.terrain[i] & 1) === 0) exits.push([i, 0]);
    if ((room.terrain[49 * 50 + i] & 1) === 0) exits.push([i, 49]);
    if ((room.terrain[i * 50] & 1) === 0) exits.push([0, i]);
    if ((room.terrain[i * 50 + 49] & 1) === 0) exits.push([49, i]);
  }
  if (exits.length === 0) exits.push([2, 25]);

  const isCenter = room.roomType === "sk";
  const size = resolvedLevel >= 4 ? "big" : "small";
  let max = 1;
  let count = 1;
  let boostChance = 0.5;
  if (rng() > 0.9 || isCenter) {
    max = 2;
    boostChance = size === "big" ? 0 : 0.5;
    if (rng() > 0.8 || isCenter) {
      max = 5;
      if (size === "big") {
        if (resolvedLevel < 6) max = 2;
        else if (resolvedLevel < 7) max = 3;
        else if (resolvedLevel < 8) { boostChance = 0.4; max = 3; }
        else { boostChance = 0.4; max = 5; }
      }
    }
    count = Math.min(exits.length, Math.floor(rng() * (max - 1)) + 2);
  }

  const spawned: CreepState[] = [];
  let lastSq: [number, number] | null = null;
  for (let i = 0; i < count; i++) {
    const subtype =
      i === 0 && !isCenter
        ? "Melee"
        : i === 0 || ((i === 1 || (i === 2 && count === 5)) && rng() > 0.5)
          ? "Ranged"
          : "Healer";
    const key = `${size}${subtype}`;
    const body = INVADER_BODIES[key];
    let idx = 0;
    if (lastSq) {
      let best = Infinity;
      for (let j = 0; j < exits.length; j++) {
        const d = Math.max(Math.abs(exits[j][0] - lastSq[0]), Math.abs(exits[j][1] - lastSq[1]));
        if (d < best) { best = d; idx = j; }
      }
    } else {
      idx = Math.floor(rng() * exits.length);
    }
    const sq = exits.splice(idx, 1)[0] ?? [2, 25];
    lastSq = sq;
    const boosted = rng() < boostChance;
    const boosts = boosted
      ? isCenter
        ? { heal: "XLHO2", ranged_attack: "XKHO2", work: "XZH2O", attack: "XUH2O", tough: "XGHO2" }
        : { heal: "LO", ranged_attack: "KO", work: "ZH", attack: "UH", tough: "GO" }
      : undefined;
    spawned.push(
      spawnCreepRecord(world, {
        name: `invader_${roomName}_${world.time}_${i}`,
        ownerId: "Invader",
        pos: { x: sq[0], y: sq[1], roomName },
        body,
        boosts,
        roleHint: subtype === "Healer" ? "healer" : subtype === "Ranged" ? "archer" : "melee",
      }),
    );
  }
  return spawned;
}

// ── N5: Strongholds levels 1–5 (exact port of @screeps/engine invader-core/*) ──

const TOWER_REFILL_CHANCE = [0, 0.01, 0.1, 0.3, 1, 1];
const ESTIMATE_NOISE = 0.15;
const MASS_ATTACK_TARGETS = 3;

function makeBody(
  description: Array<{ part: string; count: number; boost?: string }>,
): { body: string[]; boosts: Array<string | undefined> } {
  const body: string[] = [];
  const boosts: Array<string | undefined> = [];
  for (const seg of description) {
    for (let i = 0; i < seg.count; i++) {
      body.push(seg.part);
      boosts.push(seg.boost);
    }
  }
  return { body, boosts };
}

export const STRONGHOLD_CREEP_BODIES: Record<string, { body: string[]; boosts: Array<string | undefined> }> = {
  fortifier: makeBody([
    { part: C.WORK, count: 15, boost: "XLH2O" },
    { part: C.CARRY, count: 15 },
    { part: C.MOVE, count: 15 },
  ]),
  weakDefender: makeBody([
    { part: C.ATTACK, count: 15 },
    { part: C.MOVE, count: 15 },
  ]),
  fullDefender: makeBody([
    { part: C.ATTACK, count: 25 },
    { part: C.MOVE, count: 25 },
  ]),
  boostedDefender: makeBody([
    { part: C.ATTACK, count: 25, boost: "UH2O" },
    { part: C.MOVE, count: 25 },
  ]),
  boostedRanger: makeBody([
    { part: C.RANGED_ATTACK, count: 25, boost: "KHO2" },
    { part: C.MOVE, count: 25 },
  ]),
  fullBoostedMelee: makeBody([
    { part: C.ATTACK, count: 44, boost: "XUH2O" },
    { part: C.MOVE, count: 6, boost: "XZHO2" },
  ]),
  fullBoostedRanger: makeBody([
    { part: C.RANGED_ATTACK, count: 44, boost: "XKHO2" },
    { part: C.MOVE, count: 6, boost: "XZHO2" },
  ]),
};

function shuffleWithRng<T>(arr: T[], rng: () => number): T[] {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

// Exact port of @screeps/engine utils.js:702-724 calcReward
export function calcStrongholdReward(
  resourceDensities: Record<string, number>,
  targetDensity: number,
  itemsLimit?: number,
  rng: () => number = Math.random,
): Record<string, number> {
  const resources = Object.keys(resourceDensities);
  const densities = resources.map((r) => resourceDensities[r]);
  let order = shuffleWithRng(
    resources.map((_, i) => i),
    rng,
  );
  if (itemsLimit) {
    order = order.slice(0, itemsLimit);
  }
  const result: number[] = new Array(order.length).fill(0);
  let currentDensity = 0;
  for (let i = 0; i < order.length - 1; i++) {
    const amt = Math.max(0, Math.round((rng() * (targetDensity - currentDensity)) / densities[order[i]]));
    result[i] = amt;
    currentDensity += amt * densities[order[i]];
  }
  if (order.length > 0) {
    const last = order.length - 1;
    result[last] = Math.max(0, Math.round((targetDensity - currentDensity) / densities[order[last]]));
  }
  const out: Record<string, number> = {};
  for (let i = 0; i < order.length; i++) {
    if (result[i] > 0) out[resources[order[i]]] = result[i];
  }
  return out;
}

export function deployStronghold(
  world: WorldState,
  core: StructureState,
  forcedDuration?: number,
): void {
  const rn = core.pos.roomName;
  const tplName = core.templateName ?? `bunker${core.level ?? 1}`;
  const template = STRONGHOLDS.templates[tplName];
  if (!template) return;

  const duration =
    forcedDuration !== undefined
      ? forcedDuration
      : Math.round(C.STRONGHOLD_DECAY_TICKS * (0.9 + world.rng() * 0.2));

  core.ticksToDeploy = undefined;
  core.ticksToDecay = duration;
  core.hits = C.INVADER_CORE_HITS;
  core.hitsMax = C.INVADER_CORE_HITS;
  core.effects = [
    ...core.effects.filter((e) => e.effect !== C.EFFECT_COLLAPSE_TIMER),
    { effect: C.EFFECT_COLLAPSE_TIMER, ticksRemaining: duration },
  ];

  // Remove existing Invader ramparts in room (pre-deploy shield rampart)
  for (const sid of Object.keys(world.structures)) {
    const st = world.structures[sid];
    if (st.pos.roomName === rn && st.structureType === "rampart" && st.ownerId === core.ownerId) {
      delete world.structures[sid];
    }
  }

  for (const item of template.structures) {
    const x = core.pos.x + item.dx;
    const y = core.pos.y + item.dy;
    if (x < 0 || x > 49 || y < 0 || y > 49) continue;

    // Clear non-stronghold objects at (x, y) matching stronghold.js:81-99
    for (const cid of Object.keys(world.creeps)) {
      const c = world.creeps[cid];
      if (c.pos.roomName !== rn || c.pos.x !== x || c.pos.y !== y || c.strongholdId) continue;
      const tombId = world.ids.nextId();
      world.tombstones[tombId] = {
        id: tombId,
        pos: { ...c.pos },
        creepName: c.name,
        creepId: c.id,
        ownerId: c.ownerId,
        deathTime: world.time,
        ticksToDecay: Math.max(0, c.body.length * C.TOMBSTONE_DECAY_PER_PART - 1),
        store: { ...c.store },
      };
      delete world.creeps[cid];
    }
    for (const pcId of Object.keys(world.powerCreeps)) {
      const pc = world.powerCreeps[pcId];
      if (!pc.pos || pc.pos.roomName !== rn || pc.pos.x !== x || pc.pos.y !== y) continue;
      pc.pos = null;
      pc.ticksToLive = 0;
      pc.spawnCooldownTime = world.time + 1000;
    }
    for (const csId of Object.keys(world.constructionSites)) {
      const cs = world.constructionSites[csId];
      if (cs.pos.roomName !== rn || cs.pos.x !== x || cs.pos.y !== y) continue;
      if (cs.progress > 1) {
        const dropId = world.ids.nextId();
        world.resources[dropId] = {
          id: dropId,
          pos: { x, y, roomName: rn },
          resourceType: "energy",
          amount: Math.floor(cs.progress / 2),
        };
      }
      delete world.constructionSites[csId];
    }
    for (const sid of Object.keys(world.structures)) {
      const s = world.structures[sid];
      if (s.pos.roomName !== rn || s.pos.x !== x || s.pos.y !== y || s.strongholdId) continue;
      if (C.CONSTRUCTION_COST[s.structureType]) {
        const ruId = world.ids.nextId();
        world.ruins[ruId] = {
          id: ruId,
          pos: { x, y, roomName: rn },
          structureType: s.structureType,
          structureId: s.id,
          ownerId: s.ownerId,
          destroyTime: world.time,
          ticksToDecay: Math.max(0, C.RUIN_DECAY - 1),
          store: { ...s.store },
        };
        delete world.structures[sid];
      }
    }

    if (item.type === C.STRUCTURE_INVADER_CORE) continue;

    const id = world.ids.nextId();
    const collapseEffects: EffectState[] = [{ effect: C.EFFECT_COLLAPSE_TIMER, ticksRemaining: duration }];
    if (item.type === C.STRUCTURE_RAMPART) {
      world.structures[id] = {
        id,
        structureType: "rampart",
        ownerId: core.ownerId ?? "Invader",
        pos: { x, y, roomName: rn },
        hits: C.STRONGHOLD_RAMPART_HITS[template.rewardLevel] ?? 100000,
        hitsMax: C.RAMPART_HITS_MAX[8],
        hitsTarget: C.STRONGHOLD_RAMPART_HITS[core.level ?? template.rewardLevel] ?? 100000,
        store: {},
        storeCapacity: 0,
        isPublic: false,
        ticksToDecay: duration,
        strongholdId: core.strongholdId,
        effects: collapseEffects,
        notifyWhenAttacked: true,
      };
    } else if (item.type === C.STRUCTURE_TOWER) {
      world.structures[id] = {
        id,
        structureType: "tower",
        ownerId: core.ownerId ?? "Invader",
        pos: { x, y, roomName: rn },
        hits: C.TOWER_HITS,
        hitsMax: C.TOWER_HITS,
        store: { energy: C.TOWER_CAPACITY },
        storeCapacity: C.TOWER_CAPACITY,
        ticksToDecay: duration,
        strongholdId: core.strongholdId,
        effects: collapseEffects,
        notifyWhenAttacked: true,
      };
    } else if (item.type === C.STRUCTURE_CONTAINER) {
      const store = calcStrongholdReward(
        STRONGHOLDS.containerRewards,
        STRONGHOLDS.containerAmounts[template.rewardLevel] ?? 0,
        3,
        world.rng,
      );
      world.structures[id] = {
        id,
        structureType: "container",
        pos: { x, y, roomName: rn },
        hits: C.CONTAINER_HITS,
        hitsMax: C.CONTAINER_HITS,
        store,
        storeCapacity: 0,
        ticksToDecay: duration,
        strongholdId: core.strongholdId,
        effects: collapseEffects,
        notifyWhenAttacked: false,
      };
    } else if (item.type === C.STRUCTURE_ROAD) {
      world.structures[id] = {
        id,
        structureType: "road",
        pos: { x, y, roomName: rn },
        hits: C.ROAD_HITS,
        hitsMax: C.ROAD_HITS,
        store: {},
        storeCapacity: 0,
        ticksToDecay: duration,
        strongholdId: core.strongholdId,
        effects: collapseEffects,
        notifyWhenAttacked: false,
      };
    }
  }
}

export function spawnStronghold(
  world: WorldState,
  roomName: string,
  x: number,
  y: number,
  level: 1 | 2 | 3 | 4 | 5,
  opts: {
    strongholdId?: string;
    depositType?: string;
    deployTime?: number;
    deployed?: boolean;
    duration?: number;
  } = {},
): StructureState {
  const strongholdId = opts.strongholdId ?? world.ids.nextId();
  const templateName = `bunker${level}`;
  const coreId = world.ids.nextId();
  const deployTime = opts.deployed ? 1 : (opts.deployTime ?? 5000);
  const core: StructureState = {
    id: coreId,
    structureType: "invaderCore",
    ownerId: "Invader",
    pos: { x, y, roomName },
    hits: C.INVADER_CORE_HITS,
    hitsMax: C.INVADER_CORE_HITS,
    store: {},
    storeCapacity: 0,
    level,
    strongholdId,
    templateName,
    strongholdBehavior: `bunker${level}`,
    depositType: opts.depositType ?? C.RESOURCE_SILICON,
    ticksToDeploy: deployTime,
    effects: [],
    notifyWhenAttacked: true,
  };
  world.structures[coreId] = core;
  if (opts.deployed) {
    deployStronghold(world, core, opts.duration);
  } else {
    const rampId = world.ids.nextId();
    world.structures[rampId] = {
      id: rampId,
      structureType: "rampart",
      ownerId: "Invader",
      pos: { x, y, roomName },
      hits: C.INVADER_CORE_HITS,
      hitsMax: C.RAMPART_HITS_MAX[8],
      store: {},
      storeCapacity: 0,
      isPublic: false,
      strongholdId,
      effects: [{ effect: C.EFFECT_INVULNERABILITY, ticksRemaining: deployTime }],
      notifyWhenAttacked: true,
    };
  }
  return core;
}

interface StrongholdContext {
  world: WorldState;
  core: StructureState;
  ctrl?: StructureState;
  defenders: CreepState[];
  damagedDefenders: CreepState[];
  hostiles: Array<CreepState | PowerCreepState>;
  towers: StructureState[];
  ramparts: StructureState[];
  damagedRoads: StructureState[];
  pf: ReturnType<typeof createPathFinder>;
  spots?: Record<number, string>;
  spawningQueued?: boolean;
}

function isDangerousHostile(obj: CreepState | PowerCreepState): boolean {
  if ("powers" in obj) {
    const p = obj.powers?.[C.PWR_DISRUPT_TOWER];
    return Boolean(p && p.level > 0);
  }
  return obj.body.some(
    (part) =>
      part.hits > 0 &&
      (part.type === C.ATTACK || part.type === C.RANGED_ATTACK || part.type === C.WORK || part.type === C.HEAL),
  );
}

function distributePositions(
  positions: Array<{ x: number; y: number }>,
  agentIds: string[],
): Record<number, string> {
  if (agentIds.length === 0 || positions.length === 0) return {};
  const list = agentIds.slice(0, positions.length);
  const weights = positions.map((pos) => ({ pos, weight: 100 }));
  const result: Record<number, string> = {};
  for (const agentId of list) {
    let bestIdx = 0;
    for (let i = 1; i < weights.length; i++) {
      if (weights[i].weight > weights[bestIdx].weight) bestIdx = i;
    }
    const place = weights.splice(bestIdx, 1)[0];
    result[50 * place.pos.x + place.pos.y] = agentId;
    for (const w of weights) {
      w.weight -= Math.max(0, weights.length - posRange(w.pos.x, w.pos.y, place.pos.x, place.pos.y));
    }
  }
  return result;
}

function findSafeStep(
  ctx: StrongholdContext,
  creep: CreepState,
  tx: number,
  ty: number,
  range: number,
): number {
  const rn = creep.pos.roomName;
  const res = ctx.pf.search(
    creep.pos,
    { pos: { x: tx, y: ty, roomName: rn }, range },
    {
      maxOps: 2000,
      maxRooms: 1,
      roomCallback: (roomName) => {
        if (roomName !== rn) return false;
        const bits = new Uint8Array(2500);
        bits.fill(255);
        for (const r of ctx.ramparts) {
          bits[r.pos.x * 50 + r.pos.y] = 1;
        }
        for (const s of Object.values(ctx.world.structures)) {
          if (s.pos.roomName === rn && OBSTACLE_SET.has(s.structureType)) {
            bits[s.pos.x * 50 + s.pos.y] = 255;
          }
        }
        return { _bits: bits, get: (x: number, y: number) => bits[x * 50 + y] } as any;
      },
    },
  );
  if (res.path.length === 0) return 0;
  return deltaToDirection(res.path[0].x - creep.pos.x, res.path[0].y - creep.pos.y);
}

function strongholdHandleController(ctx: StrongholdContext): void {
  const { world, core, ctrl } = ctx;
  if (!ctrl) return;
  if (ctrl.ownerId === core.ownerId) {
    if ((ctrl.ticksToDowngrade ?? 0) < C.INVADER_CORE_CONTROLLER_DOWNGRADE - 25) {
      pushIntent(world, core.ownerId ?? "Invader", "invader_core_upgrade_controller", core.id, { targetId: ctrl.id });
    }
  } else if (!ctrl.reservation || ctrl.reservation.ownerId === core.ownerId) {
    pushIntent(world, core.ownerId ?? "Invader", "invader_core_reserve", core.id, { targetId: ctrl.id });
  } else {
    pushIntent(world, core.ownerId ?? "Invader", "invader_core_attack_controller", core.id, { targetId: ctrl.id });
  }
}

function strongholdRefillTowers(ctx: StrongholdContext): boolean {
  const { world, core, towers, ramparts } = ctx;
  const chance = TOWER_REFILL_CHANCE[core.level ?? 0] ?? 0;
  if (chance <= 0) return false;
  if (chance < 1 && chance < world.rng()) return false;
  const undercharged = towers.filter(
    (t) => (t.store.energy ?? 0) <= 2 * C.TOWER_ENERGY_COST && ramparts.some((r) => r.pos.x === t.pos.x && r.pos.y === t.pos.y),
  );
  if (undercharged.length === 0) return false;
  let tower = undercharged[0];
  for (let i = 1; i < undercharged.length; i++) {
    if ((undercharged[i].store.energy ?? 0) < (tower.store.energy ?? 0)) tower = undercharged[i];
  }
  pushIntent(world, core.ownerId ?? "Invader", "invader_core_transfer", core.id, {
    targetId: tower.id,
    amount: tower.storeCapacity - (tower.store.energy ?? 0),
    resourceType: C.RESOURCE_ENERGY,
  });
  return true;
}

function strongholdRefillCreeps(ctx: StrongholdContext): boolean {
  const { world, core, defenders } = ctx;
  const undercharged = defenders.filter((c) => c.storeCapacity > 0 && 2 * (c.store.energy ?? 0) <= c.storeCapacity);
  if (undercharged.length === 0) return false;
  let creep = undercharged[0];
  for (let i = 1; i < undercharged.length; i++) {
    if ((undercharged[i].store.energy ?? 0) < (creep.store.energy ?? 0)) creep = undercharged[i];
  }
  pushIntent(world, core.ownerId ?? "Invader", "invader_core_transfer", core.id, {
    targetId: creep.id,
    amount: creep.storeCapacity - (creep.store.energy ?? 0),
    resourceType: C.RESOURCE_ENERGY,
  });
  return true;
}

function strongholdTowersMaintenance(ctx: StrongholdContext): void {
  const { world, core, towers, ramparts, damagedDefenders, damagedRoads } = ctx;
  if (towers.length === 0 || (damagedDefenders.length === 0 && damagedRoads.length === 0)) return;
  const protectedCreep = damagedDefenders.find((d) => ramparts.some((r) => r.pos.x === d.pos.x && r.pos.y === d.pos.y));
  if (protectedCreep) {
    const tower = towers.shift()!;
    pushIntent(world, core.ownerId ?? "Invader", "tower_heal", tower.id, { targetId: protectedCreep.id });
    return;
  }
  const protectedRoad = damagedRoads.find((rd) => ramparts.some((r) => r.pos.x === rd.pos.x && r.pos.y === rd.pos.y));
  if (protectedRoad) {
    const tower = towers.shift()!;
    pushIntent(world, core.ownerId ?? "Invader", "tower_repair", tower.id, { targetId: protectedRoad.id });
  }
}

function strongholdFocusClosest(ctx: StrongholdContext): boolean {
  const { world, core, defenders, hostiles, towers } = ctx;
  if (hostiles.length === 0) return false;
  let target = hostiles[0];
  let bestDist = posRange(target.pos!.x, target.pos!.y, core.pos.x, core.pos.y);
  for (let i = 1; i < hostiles.length; i++) {
    const h = hostiles[i];
    const d = posRange(h.pos!.x, h.pos!.y, core.pos.x, core.pos.y);
    if (d < bestDist) {
      bestDist = d;
      target = h;
    }
  }
  const uid = core.ownerId ?? "Invader";
  for (const t of towers) {
    pushIntent(world, uid, "tower_attack", t.id, { targetId: target.id });
  }
  for (const d of defenders) {
    const r = posRange(d.pos.x, d.pos.y, target.pos!.x, target.pos!.y);
    if (r <= 1 && d.body.some((p) => p.type === C.ATTACK && p.hits > 0)) {
      pushIntent(world, uid, "attack", d.id, { targetId: target.id });
    }
    if (r <= 3 && d.body.some((p) => p.type === C.RANGED_ATTACK && p.hits > 0)) {
      if (r === 1) pushIntent(world, uid, "ranged_mass_attack", d.id, {});
      else pushIntent(world, uid, "ranged_attack", d.id, { targetId: target.id });
    }
  }
  return true;
}

function strongholdTowerDamage(tower: StructureState, target: { pos: { x: number; y: number } } | CreepState | PowerCreepState): number {
  let r = posRange(tower.pos.x, tower.pos.y, target.pos!.x, target.pos!.y);
  let amount = C.TOWER_POWER_ATTACK;
  if (r > C.TOWER_OPTIMAL_RANGE) {
    if (r > C.TOWER_FALLOFF_RANGE) r = C.TOWER_FALLOFF_RANGE;
    amount -= (amount * C.TOWER_FALLOFF * (r - C.TOWER_OPTIMAL_RANGE)) / (C.TOWER_FALLOFF_RANGE - C.TOWER_OPTIMAL_RANGE);
  }
  for (const power of [C.PWR_OPERATE_TOWER, C.PWR_DISRUPT_TOWER]) {
    const eff = tower.effects.find((e) => e.effect === power && e.ticksRemaining > 0);
    if (eff) amount *= C.POWER_INFO[power].effect[(eff.level ?? 1) - 1] ?? 1;
  }
  return Math.floor(amount);
}

function strongholdTargetingFocus(ctx: StrongholdContext): void {
  const { world, core, defenders, towers, hostiles } = ctx;
  const targets = hostiles.filter(isDangerousHostile);
  if (targets.length === 0) return;
  const activeTowers = towers.filter((t) => (t.store.energy ?? 0) >= C.TOWER_ENERGY_COST);
  const tiers: Array<Array<CreepState | PowerCreepState>> = [[], [], []];
  for (const target of targets) {
    const noise = 1 + (2 * world.rng() - 1) * ESTIMATE_NOISE;
    let volley = 0;
    for (const tw of activeTowers) volley += strongholdTowerDamage(tw, target);
    for (const d of defenders) {
      const r = posRange(d.pos.x, d.pos.y, target.pos!.x, target.pos!.y);
      if (r <= 3 && d.body.some((p) => p.type === C.RANGED_ATTACK)) {
        volley += C.RANGED_ATTACK_POWER * calcPartBoostMultiplier(d, C.RANGED_ATTACK, "rangedAttack");
      }
      if (r <= 1 && d.body.some((p) => p.type === C.ATTACK)) {
        volley += C.ATTACK_POWER * calcPartBoostMultiplier(d, C.ATTACK, "attack");
      }
    }
    volley *= noise;
    let dmg = volley;
    if ("body" in target) {
      let reduce = 0;
      let eff = volley;
      for (const p of target.body) {
        if (p.hits <= 0) continue;
        const ratio = p.boost ? (C.BOOSTS[p.type]?.[p.boost]?.damage ?? 1) : 1;
        const absorbed = Math.min(p.hits / ratio, eff);
        reduce += absorbed * (1 - ratio);
        eff -= absorbed;
        if (eff <= 0) break;
      }
      dmg = volley - Math.round(reduce);
    }
    let maxHeal = 0;
    for (const h of targets) {
      if (!("body" in h) || posRange(h.pos.x, h.pos.y, target.pos!.x, target.pos!.y) > 1) continue;
      maxHeal += C.HEAL_POWER * calcPartBoostMultiplier(h, C.HEAL, "heal");
    }
    if (dmg - maxHeal >= target.hits) tiers[0].push(target);
    else if (dmg >= target.hits) tiers[1].push(target);
    else tiers[2].push(target);
  }
  const uid = core.ownerId ?? "Invader";
  const pick = <T>(list: T[]): T => list[Math.floor(world.rng() * list.length)];
  const killable = tiers[0].length > 0 ? tiers[0] : tiers[1].length > 0 ? tiers[1] : null;
  if (killable) {
    const target = pick(killable);
    for (const tw of activeTowers) pushIntent(world, uid, "tower_attack", tw.id, { targetId: target.id });
    for (const d of defenders) {
      if (d.body.some((p) => p.type === C.ATTACK)) {
        const mt =
          posRange(d.pos.x, d.pos.y, target.pos!.x, target.pos!.y) <= 1
            ? target
            : targets.find((t) => posRange(d.pos.x, d.pos.y, t.pos!.x, t.pos!.y) <= 1);
        if (mt) pushIntent(world, uid, "attack", d.id, { targetId: mt.id });
      }
      if (d.body.some((p) => p.type === C.RANGED_ATTACK)) {
        let rt: CreepState | PowerCreepState | undefined = target;
        if (posRange(d.pos.x, d.pos.y, target.pos!.x, target.pos!.y) > 3) {
          const inR = targets.filter((t) => posRange(d.pos.x, d.pos.y, t.pos!.x, t.pos!.y) <= 3);
          rt = inR.sort((a, b) => posRange(d.pos.x, d.pos.y, a.pos!.x, a.pos!.y) - posRange(d.pos.x, d.pos.y, b.pos!.x, b.pos!.y))[0];
        }
        if (rt) {
          if (posRange(d.pos.x, d.pos.y, rt.pos!.x, rt.pos!.y) <= 1) pushIntent(world, uid, "ranged_mass_attack", d.id, {});
          else pushIntent(world, uid, "ranged_attack", d.id, { targetId: rt.id });
        }
      }
    }
  } else {
    for (const tw of activeTowers) pushIntent(world, uid, "tower_attack", tw.id, { targetId: pick(targets).id });
    for (const d of defenders) {
      if (d.body.some((p) => p.type === C.ATTACK)) {
        const adj = targets.filter((t) => posRange(d.pos.x, d.pos.y, t.pos!.x, t.pos!.y) <= 1);
        if (adj.length > 0) pushIntent(world, uid, "attack", d.id, { targetId: pick(adj).id });
      }
      if (d.body.some((p) => p.type === C.RANGED_ATTACK)) {
        const inR = targets.filter((t) => posRange(d.pos.x, d.pos.y, t.pos!.x, t.pos!.y) <= 3);
        if (inR.length >= MASS_ATTACK_TARGETS) pushIntent(world, uid, "ranged_mass_attack", d.id, {});
        else if (inR.length > 0) {
          const rt = pick(inR);
          if (posRange(d.pos.x, d.pos.y, rt.pos!.x, rt.pos!.y) <= 1) pushIntent(world, uid, "ranged_mass_attack", d.id, {});
          else pushIntent(world, uid, "ranged_attack", d.id, { targetId: rt.id });
        }
      }
    }
  }
}

function strongholdAssignDefenders(ctx: StrongholdContext): Record<number, string> {
  const meleeSpotSet = new Set<StructureState>();
  const rangerSpotSet = new Set<StructureState>();
  for (const h of ctx.hostiles) {
    for (const r of ctx.ramparts) {
      const d = posRange(h.pos!.x, h.pos!.y, r.pos.x, r.pos.y);
      if (d <= 1) meleeSpotSet.add(r);
      if (d <= 3) rangerSpotSet.add(r);
    }
  }
  const meleeSpots = Array.from(meleeSpotSet);
  const rangerSpots = Array.from(rangerSpotSet).filter((r) => !meleeSpotSet.has(r));
  const melees: string[] = [];
  const rangers: string[] = [];
  for (const d of ctx.defenders) {
    if (d.body.some((p) => p.type === C.ATTACK)) melees.push(d.id);
    if (d.body.some((p) => p.type === C.RANGED_ATTACK)) rangers.push(d.id);
  }
  return {
    ...distributePositions(meleeSpots.map((r) => r.pos), melees),
    ...distributePositions(rangerSpots.map((r) => r.pos), rangers),
  };
}

function strongholdMaintainPopulation(ctx: StrongholdContext): void {
  const { world, core, defenders, ramparts, hostiles } = ctx;
  if (!core.population) return;
  const uid = core.ownerId ?? "Invader";
  for (let i = 0; i < core.population.length; i++) {
    const entry = core.population[i];
    const name = `defender${i}`;
    const creep = defenders.find((d) => d.name === name);
    if (creep) {
      if (entry.behavior === "simple-melee" && hostiles.length > 0) {
        const target = hostiles[0];
        if (posRange(creep.pos.x, creep.pos.y, target.pos!.x, target.pos!.y) <= 1) {
          pushIntent(world, uid, "attack", creep.id, { targetId: target.id });
        } else {
          const dir = findSafeStep(ctx, creep, target.pos!.x, target.pos!.y, 1);
          if (dir > 0) pushIntent(world, uid, "move", creep.id, { direction: dir });
        }
      } else if (entry.behavior === "fortifier" && (creep.store.energy ?? 0) > 0) {
        const rep = ramparts.find((r) => r.hitsTarget !== undefined && r.hits < r.hitsTarget);
        if (rep) {
          if (posRange(creep.pos.x, creep.pos.y, rep.pos.x, rep.pos.y) <= 3) {
            pushIntent(world, uid, "repair", creep.id, { targetId: rep.id });
          } else {
            const dir = findSafeStep(ctx, creep, rep.pos.x, rep.pos.y, 3);
            if (dir > 0) pushIntent(world, uid, "move", creep.id, { direction: dir });
          }
        }
      } else if (entry.behavior === "coordinated" && ctx.spots) {
        const assignedSpot = Object.entries(ctx.spots).find(([, cid]) => cid === creep.id);
        if (assignedSpot) {
          const code = Number(assignedSpot[0]);
          const sx = Math.floor(code / 50);
          const sy = code % 50;
          if (creep.pos.x !== sx || creep.pos.y !== sy) {
            const dir = findSafeStep(ctx, creep, sx, sy, 0);
            if (dir > 0) pushIntent(world, uid, "move", creep.id, { direction: dir });
          }
        }
      }
      continue;
    }
    const setup = STRONGHOLD_CREEP_BODIES[entry.body];
    if (setup && !core.spawning && !ctx.spawningQueued) {
      pushIntent(world, uid, "invader_core_create_creep", core.id, {
        name,
        body: setup.body,
        boosts: setup.boosts,
      });
      ctx.spawningQueued = true;
    }
  }
}

function strongholdAntinuke(ctx: StrongholdContext): void {
  const { world, core, ramparts } = ctx;
  if (world.time % 10 !== 0) return;
  const rn = core.pos.roomName;
  const nukes = Object.values(world.nukes).filter((n) => n.pos.roomName === rn);
  const baseLevel = C.STRONGHOLD_RAMPART_HITS[core.level ?? 5] ?? 0;
  for (const r of ramparts) {
    const hasContainer = Object.values(world.structures).some(
      (s) => s.pos.roomName === rn && s.structureType === "container" && s.pos.x === r.pos.x && s.pos.y === r.pos.y,
    );
    if (hasContainer) continue;
    let hitsTarget = baseLevel;
    for (const n of nukes) {
      const dist = posRange(r.pos.x, r.pos.y, n.pos.x, n.pos.y);
      if (dist === 0) hitsTarget += C.NUKE_DAMAGE[0];
      else if (dist <= 2) hitsTarget += C.NUKE_DAMAGE[2];
    }
    if (r.hitsTarget !== hitsTarget) r.hitsTarget = hitsTarget;
  }
}

function runInvaderCoreBehavior(
  world: WorldState,
  core: StructureState,
  pf: ReturnType<typeof createPathFinder>,
): void {
  const rn = core.pos.roomName;
  const user = core.ownerId ?? "Invader";
  const behavior = core.ticksToDeploy !== undefined ? "deploy" : (core.strongholdBehavior ?? "default");

  const defenders: CreepState[] = [];
  const damagedDefenders: CreepState[] = [];
  const hostiles: Array<CreepState | PowerCreepState> = [];
  const towers: StructureState[] = [];
  const ramparts: StructureState[] = [];
  const damagedRoads: StructureState[] = [];
  let ctrl: StructureState | undefined;

  for (const c of Object.values(world.creeps)) {
    if (c.pos.roomName !== rn || c.spawning) continue;
    if (c.ownerId === user) {
      defenders.push(c);
      if (c.hits < c.hitsMax) damagedDefenders.push(c);
    } else if (c.ownerId !== "Source Keeper") {
      hostiles.push(c);
    }
  }
  for (const pc of Object.values(world.powerCreeps)) {
    if (!pc.pos || pc.pos.roomName !== rn) continue;
    if (pc.ownerId === user) continue;
    if (pc.ownerId !== "Source Keeper") hostiles.push(pc);
  }
  for (const s of Object.values(world.structures)) {
    if (s.pos.roomName !== rn) continue;
    if (s.structureType === "controller") ctrl = s;
    else if (s.structureType === "tower" && s.ownerId === user) towers.push(s);
    else if (s.structureType === "rampart" && s.ownerId === user) ramparts.push(s);
    else if (core.strongholdId && s.strongholdId === core.strongholdId && s.structureType === "road" && s.hits < s.hitsMax) {
      damagedRoads.push(s);
    }
  }

  const ctx: StrongholdContext = {
    world,
    core,
    ctrl,
    defenders,
    damagedDefenders,
    hostiles,
    towers,
    ramparts,
    damagedRoads,
    pf,
  };

  if (behavior === "deploy") {
    strongholdHandleController(ctx);
    if (core.ticksToDeploy !== undefined && core.ticksToDeploy <= 1) {
      deployStronghold(world, core);
    }
    return;
  }

  if (behavior === "default") {
    strongholdHandleController(ctx);
    strongholdRefillTowers(ctx);
    strongholdFocusClosest(ctx);
    return;
  }

  if (behavior === "bunker1") {
    strongholdHandleController(ctx);
    if (!strongholdRefillTowers(ctx)) strongholdRefillCreeps(ctx);
    strongholdFocusClosest(ctx);
    return;
  }

  if (behavior === "bunker2") {
    strongholdHandleController(ctx);
    if (!strongholdRefillTowers(ctx)) strongholdRefillCreeps(ctx);
    if (!core.population) {
      core.population = [{ body: "weakDefender", behavior: "simple-melee" }];
    }
    strongholdMaintainPopulation(ctx);
    strongholdFocusClosest(ctx);
    return;
  }

  if (behavior === "bunker3") {
    strongholdHandleController(ctx);
    strongholdRefillTowers(ctx);
    if (!core.population) {
      core.population = [
        { body: "fullDefender", behavior: "simple-melee" },
        { body: "fullDefender", behavior: "simple-melee" },
      ];
    }
    strongholdMaintainPopulation(ctx);
    strongholdFocusClosest(ctx);
    return;
  }

  if (behavior === "bunker4") {
    strongholdHandleController(ctx);
    if (!strongholdRefillTowers(ctx)) strongholdRefillCreeps(ctx);
    ctx.hostiles = ctx.hostiles.filter(isDangerousHostile);
    if (!core.population) {
      const deck = [
        { body: "fortifier", behavior: "fortifier" },
        ...Array(4).fill({ body: "boostedDefender", behavior: "coordinated" }),
        ...Array(3).fill({ body: "boostedRanger", behavior: "coordinated" }),
      ];
      core.population = shuffleWithRng(deck, world.rng).slice(0, 4);
    }
    ctx.spots = strongholdAssignDefenders(ctx);
    strongholdMaintainPopulation(ctx);
    strongholdTowersMaintenance(ctx);
    strongholdTargetingFocus(ctx);
    return;
  }

  if (behavior === "bunker5") {
    strongholdHandleController(ctx);
    if (!strongholdRefillTowers(ctx)) strongholdRefillCreeps(ctx);
    ctx.hostiles = ctx.hostiles.filter(isDangerousHostile);
    if (!core.population) {
      const deck = shuffleWithRng(
        [
          { body: "fortifier", behavior: "fortifier" },
          ...Array(7).fill({ body: "fullBoostedMelee", behavior: "coordinated" }),
          ...Array(9).fill({ body: "fullBoostedRanger", behavior: "coordinated" }),
        ],
        world.rng,
      );
      core.population = [
        { body: "fortifier", behavior: "fortifier" },
        ...shuffleWithRng(deck, world.rng).slice(0, 8),
      ];
    }
    strongholdAntinuke(ctx);
    ctx.spots = strongholdAssignDefenders(ctx);
    strongholdMaintainPopulation(ctx);
    strongholdTowersMaintenance(ctx);
    strongholdTargetingFocus(ctx);
  }
}
