// sim/engine/npcAi.ts — Source Keepers, NPC Invaders, Invader Cores / Strongholds,
// and environment decay / regeneration timers.

import { SCREEPS_CONSTANTS as C } from "./constants.ts";
import { createPathFinder } from "./pathfinder.ts";
import { deltaToDirection, posRange } from "./coords.ts";
import { createPrng } from "./prng.ts";
import {
  spawnCreepRecord,
  isFriendly,
  addStore,
  type WorldState,
  type CreepState,
  type StructureState,
} from "./worldState.ts";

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

const SK_BODY: string[] = [
  ...Array(17).fill("tough"),
  ...Array(13).fill("move"),
  ...Array(10).fill("attack"),
  ...Array(10).fill("ranged_attack"),
];

export function emitNpcIntents(world: WorldState): void {
  const pf = createPathFinder((rn) => world.rooms[rn]?.terrain);

  // 1. Source Keepers AI (N1 — always active for any Source Keeper creep when keepers enabled)
  if (world.config.enableKeepers) {
    for (const creep of Object.values(world.creeps)) {
      if (creep.ownerId !== "Source Keeper" || creep.spawning) continue;
      runSourceKeeper(world, creep, pf);
    }
  }

  // 2. NPC Invaders AI & Level 0 Invader Core reservation (N3, N4)
  if (world.config.enableInvaders) {
    for (const creep of Object.values(world.creeps)) {
      if (creep.ownerId !== "Invader" || creep.spawning) continue;
      runInvaderCreep(world, creep, pf);
    }
    for (const s of Object.values(world.structures)) {
      if (s.structureType !== "invaderCore") continue;
      const lvl = s.level ?? 0;
      if (lvl !== 0) continue;
      const ctrl = Object.values(world.structures).find(
        (o) => o.pos.roomName === s.pos.roomName && o.structureType === "controller",
      );
      if (!ctrl || ctrl.ownerId) continue;
      if (!ctrl.reservation || ctrl.reservation.ownerId === "Invader") {
        pushIntent(world, "Invader", "invader_core_reserve", s.id, { targetId: ctrl.id });
      } else {
        pushIntent(world, "Invader", "invader_core_attack_controller", s.id, { targetId: ctrl.id });
      }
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

  if (guardTarget && posRange(guardTarget.pos.x, guardTarget.pos.y, sk.pos.x, sk.pos.y) > 1 && sk.fatigue === 0) {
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

export function tickEnvironmentAndNpcs(world: WorldState, skipResourceDecayIds?: Set<string>): void {
  // 1. Source Keepers lair respawns (N2 — exact port of @screeps/engine keeper-lairs/tick.js)
  if (world.config.enableKeepers) {
    for (const s of Object.values(world.structures)) {
      if (s.structureType !== "keeperLair") continue;
      const expectedName = `Keeper${s.id}`;
      const keeper = Object.values(world.creeps).find(
        (c) => c.ownerId === "Source Keeper" && (c.name === expectedName || c.lairId === s.id),
      );
      if (s.ticksToSpawn === undefined || s.ticksToSpawn === null) {
        if (!keeper || keeper.hits < 5000) {
          s.ticksToSpawn = C.ENERGY_REGEN_TIME;
        }
        continue;
      }
      if (s.ticksToSpawn > 0) s.ticksToSpawn -= 1;
      if (s.ticksToSpawn <= 0) {
        if (keeper) delete world.creeps[keeper.id];
        spawnCreepRecord(world, {
          name: expectedName,
          ownerId: "Source Keeper",
          pos: { ...s.pos },
          body: SK_BODY,
          roleHint: "keeper",
          lairId: s.id,
        });
        s.ticksToSpawn = undefined;
      }
    }
  }

  // 2. NPC Invader raid triggers & Invader Cores
  if (world.config.enableInvaders) {
    for (const room of Object.values(world.rooms)) {
      if (room.roomType === "normal" && room.harvestedEnergyTotal >= C.INVADERS_ENERGY_GOAL) {
        room.harvestedEnergyTotal = 0;
        spawnInvaderWave(world, room.name);
      }
    }
    for (const core of Object.values(world.structures)) {
      if (core.structureType !== "invaderCore") continue;
      tickInvaderCore(world, core);
    }
  }

  // 3. Sources & Minerals regeneration + PowerCreep periodic effects
  for (const src of Object.values(world.sources)) {
    const regenEff = src.effects.find((e) => e.effect === C.PWR_REGEN_SOURCE);
    if (regenEff) {
      const info = C.POWER_INFO[C.PWR_REGEN_SOURCE];
      const period = info.period ?? 15;
      if (world.time % period === 0) {
        const amt = info.effect?.[(regenEff.level ?? 1) - 1] ?? 50;
        src.energy = Math.min(src.energyCapacity, src.energy + amt);
      }
    }
    if (src.energy < src.energyCapacity) {
      if (src.ticksToRegeneration > 0) src.ticksToRegeneration--;
      if (src.ticksToRegeneration <= 0) {
        src.energy = src.energyCapacity;
        src.ticksToRegeneration = C.ENERGY_REGEN_TIME;
      }
    } else {
      src.ticksToRegeneration = C.ENERGY_REGEN_TIME;
    }
    tickEffects(src.effects);
  }

  for (const min of Object.values(world.minerals)) {
    const regenEff = min.effects.find((e) => e.effect === C.PWR_REGEN_MINERAL);
    if (regenEff && world.time % 10 === 0) {
      const amt = C.POWER_INFO[C.PWR_REGEN_MINERAL].effect?.[(regenEff.level ?? 1) - 1] ?? 2;
      min.mineralAmount += amt;
    }
    if (min.mineralAmount <= 0) {
      if (min.ticksToRegeneration > 0) min.ticksToRegeneration--;
      if (min.ticksToRegeneration <= 0) {
        min.mineralAmount = C.MINERAL_DENSITY[min.density] ?? 35000;
        min.ticksToRegeneration = C.MINERAL_REGEN_TIME;
      }
    }
    tickEffects(min.effects);
  }

  for (const dep of Object.values(world.deposits)) {
    if (dep.cooldown > 0) dep.cooldown--;
    if (world.config.enableDecay) {
      dep.ticksToDecay--;
      if (dep.ticksToDecay <= 0) delete world.deposits[dep.id];
    }
  }

  // 4. Decay (resources, tombstones, ruins, roads, containers, ramparts, powerBanks, portals)
  if (world.config.enableDecay) {
    for (const [id, r] of Object.entries(world.resources)) {
      if (skipResourceDecayIds?.has(id)) continue;
      const decay = Math.ceil(r.amount / C.ENERGY_DECAY);
      r.amount -= decay;
      if (r.amount <= 0) delete world.resources[id];
    }
    for (const [id, t] of Object.entries(world.tombstones)) {
      t.ticksToDecay--;
      if (t.ticksToDecay <= 0) delete world.tombstones[id];
    }
    for (const [id, ru] of Object.entries(world.ruins)) {
      ru.ticksToDecay--;
      if (ru.ticksToDecay <= 0) delete world.ruins[id];
    }
  }

  // 5. Structure cooldowns, controller timers, decay
  for (const [id, s] of Object.entries(world.structures)) {
    if (s.cooldown && s.cooldown > 0) s.cooldown--;
    tickEffects(s.effects);

    if (s.structureType === "controller") {
      if (s.upgradeBlocked && s.upgradeBlocked > 0) s.upgradeBlocked--;
      if (s.safeMode && s.safeMode > 0) s.safeMode--;
      if (s.safeModeCooldown && s.safeModeCooldown > 0) s.safeModeCooldown--;
      if (s.reservation) {
        s.reservation.ticksToEnd--;
        if (s.reservation.ticksToEnd <= 0) s.reservation = null;
      }
      if (world.config.enableDecay && s.ownerId && s.level && s.level > 0) {
        s.ticksToDowngrade = (s.ticksToDowngrade ?? C.CONTROLLER_DOWNGRADE[s.level]) - 1;
        if (s.ticksToDowngrade <= 0) {
          s.level -= 1;
          if (s.level === 0) {
            s.ownerId = undefined;
            s.progress = 0;
          } else {
            s.ticksToDowngrade = C.CONTROLLER_DOWNGRADE[s.level] ?? 10000;
          }
        }
      }
    }

    if (world.config.enableDecay) {
      if (s.structureType === "rampart" || s.structureType === "road" || s.structureType === "container") {
        if (s.ticksToDecay !== undefined) {
          s.ticksToDecay--;
          if (s.ticksToDecay <= 0) {
            const amt =
              s.structureType === "rampart"
                ? C.RAMPART_DECAY_AMOUNT
                : s.structureType === "road"
                  ? C.ROAD_DECAY_AMOUNT
                  : C.CONTAINER_DECAY;
            const interval =
              s.structureType === "rampart"
                ? C.RAMPART_DECAY_TIME
                : s.structureType === "road"
                  ? C.ROAD_DECAY_TIME
                  : s.ownerId
                    ? C.CONTAINER_DECAY_TIME_OWNED
                    : C.CONTAINER_DECAY_TIME;
            s.hits -= amt;
            s.ticksToDecay = interval;
            if (s.hits <= 0) delete world.structures[id];
          }
        }
      } else if (s.structureType === "powerBank" || s.structureType === "portal") {
        if (s.ticksToDecay !== undefined) {
          s.ticksToDecay--;
          if (s.ticksToDecay <= 0) delete world.structures[id];
        }
      }
    }
  }

  // 6. Creep & PowerCreep TTL & effects
  for (const [id, c] of Object.entries(world.creeps)) {
    tickEffects(c.effects);
    if (c.spawning) continue;
    if (c.ownerId !== "Source Keeper") {
      c.ticksToLive--;
      if (c.ticksToLive <= 0) {
        const tombId = world.ids.nextId();
        world.tombstones[tombId] = {
          id: tombId,
          pos: { ...c.pos },
          creepName: c.name,
          creepId: c.id,
          ownerId: c.ownerId,
          deathTime: world.time,
          ticksToDecay: c.body.length * C.TOMBSTONE_DECAY_PER_PART,
          store: { ...c.store },
        };
        const f = world.factions[c.ownerId];
        if (f) f.ledger.creepsLost++;
        delete world.creeps[id];
      }
    }
  }

  for (const pc of Object.values(world.powerCreeps)) {
    tickEffects(pc.effects);
    for (const ps of Object.values(pc.powers)) {
      if (ps.cooldown > 0) ps.cooldown--;
    }
    if (pc.pos) {
      pc.ticksToLive--;
      if (pc.ticksToLive <= 0) {
        const tombId = world.ids.nextId();
        world.tombstones[tombId] = {
          id: tombId,
          pos: { ...pc.pos },
          creepName: pc.name,
          creepId: pc.id,
          ownerId: pc.ownerId,
          deathTime: world.time,
          ticksToDecay: C.TOMBSTONE_DECAY_POWER_CREEP,
          store: { ...pc.store },
        };
        pc.pos = null;
        pc.ticksToLive = 0;
        pc.spawnCooldownTime = world.time + 1000;
      }
    }
  }
}

function tickEffects(effects: Array<{ ticksRemaining: number }>): void {
  for (let i = effects.length - 1; i >= 0; i--) {
    effects[i].ticksRemaining--;
    if (effects[i].ticksRemaining <= 0) effects.splice(i, 1);
  }
}

// N3: Ported from github.com/screeps/backend-local/blob/master/lib/cronjobs.js (createRaid / createCreep)
export function spawnInvaderWave(world: WorldState, roomName: string, controllerLevel = 0): CreepState[] {
  const room = world.rooms[roomName];
  if (!room) return [];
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
  const size = controllerLevel >= 4 ? "big" : "small";
  let max = 1;
  let count = 1;
  let boostChance = 0.5;
  if (rng() > 0.9 || isCenter) {
    max = 2;
    boostChance = size === "big" ? 0 : 0.5;
    if (rng() > 0.8 || isCenter) {
      max = 5;
      if (size === "big") {
        if (controllerLevel < 6) max = 2;
        else if (controllerLevel < 7) max = 3;
        else if (controllerLevel < 8) { boostChance = 0.4; max = 3; }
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

function tickInvaderCore(world: WorldState, core: StructureState): void {
  const level = core.level ?? 0;
  if (core.ticksToDecay !== undefined) {
    core.ticksToDecay--;
    if (core.ticksToDecay <= 0) {
      const ruId = world.ids.nextId();
      const loot: Record<string, number> = { energy: 1000 * (level + 1) };
      if (level >= 1) addStore(loot, "G", 500 * level);
      world.ruins[ruId] = {
        id: ruId,
        pos: { ...core.pos },
        structureType: "invaderCore",
        structureId: core.id,
        ownerId: "Invader",
        destroyTime: world.time,
        ticksToDecay: C.RUIN_DECAY,
        store: loot,
      };
      delete world.structures[core.id];
      return;
    }
  }
  // Level 0 cores reserve via emitNpcIntents + invader_core_reserve intent (N4);
  // higher levels spawn stronghold defenders periodically.
  if (level >= 2) {
    const existing = Object.values(world.creeps).filter(
      (c) => c.pos.roomName === core.pos.roomName && c.ownerId === "Invader",
    ).length;
    if (existing < level && world.time % 50 === 0) {
      spawnCreepRecord(world, {
        name: `CoreDef_${world.time}_${core.id.slice(-3)}`,
        ownerId: "Invader",
        pos: { x: Math.min(48, core.pos.x + 1), y: core.pos.y, roomName: core.pos.roomName },
        body: ["tough", "ranged_attack", "ranged_attack", "attack", "heal", "move", "move", "move"],
        roleHint: "archer",
      });
    }
  }
}
