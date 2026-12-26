// sim/engine/npcAi.ts — Source Keepers, NPC Invaders, Invader Cores / Strongholds,
// and environment decay / regeneration timers.

import { SCREEPS_CONSTANTS as C } from "./constants.ts";
import { createPathFinder } from "./pathfinder.ts";
import { deltaToDirection, posRange } from "./coords.ts";
import {
  spawnCreepRecord,
  isFriendly,
  addStore,
  type WorldState,
  type CreepState,
  type StructureState,
} from "./worldState.ts";

const SK_BODY: string[] = [
  ...Array(17).fill("tough"),
  ...Array(13).fill("move"),
  ...Array(10).fill("attack"),
  ...Array(10).fill("ranged_attack"),
];

export function emitNpcIntents(world: WorldState): void {
  const pf = createPathFinder((rn) => world.rooms[rn]?.terrain);

  // 1. Source Keepers AI
  if (world.config.enableKeepers) {
    for (const creep of Object.values(world.creeps)) {
      if (creep.ownerId !== "Source Keeper" || creep.spawning) continue;
      runSourceKeeper(world, creep, pf);
    }
  }

  // 2. NPC Invaders AI
  if (world.config.enableInvaders) {
    for (const creep of Object.values(world.creeps)) {
      if (creep.ownerId !== "Invader" || creep.spawning) continue;
      runInvaderCreep(world, creep, pf);
    }
  }
}

function findNearestOpenStep(
  world: WorldState,
  creep: CreepState,
  tx: number,
  ty: number,
  pf: ReturnType<typeof createPathFinder>,
): number {
  const room = world.rooms[creep.pos.roomName];
  if (!room) return 0;
  const res = pf.search(
    creep.pos,
    { pos: { x: tx, y: ty, roomName: creep.pos.roomName }, range: 1 },
    { maxOps: 600, maxRooms: 1 },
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

function runSourceKeeper(
  world: WorldState,
  sk: CreepState,
  pf: ReturnType<typeof createPathFinder>,
): void {
  const rn = sk.pos.roomName;
  const hostiles = Object.values(world.creeps).filter(
    (c) =>
      c.pos.roomName === rn &&
      !c.spawning &&
      c.ownerId !== "Source Keeper" &&
      !isFriendly(world, "Source Keeper", c.ownerId),
  );

  // Pick nearest intruder within range 5
  let target: CreepState | null = null;
  let bestRange = Infinity;
  for (const h of hostiles) {
    const r = posRange(sk.pos.x, sk.pos.y, h.pos.x, h.pos.y);
    if (r <= 5 && r < bestRange) {
      bestRange = r;
      target = h;
    }
  }

  if (target) {
    if (bestRange <= 1) {
      pushIntent(world, "Source Keeper", "attack", sk.id, { targetId: target.id });
    }
    if (bestRange <= 3) {
      if (bestRange === 1) {
        pushIntent(world, "Source Keeper", "ranged_mass_attack", sk.id, {});
      } else {
        pushIntent(world, "Source Keeper", "ranged_attack", sk.id, { targetId: target.id });
      }
    }
    if (bestRange > 1 && sk.fatigue === 0) {
      const dir = findNearestOpenStep(world, sk, target.pos.x, target.pos.y, pf);
      if (dir > 0) pushIntent(world, "Source Keeper", "move", sk.id, { direction: dir });
    }
    return;
  }

  // Guard nearest source or mineral to home lair (or current position)
  const anchor = (sk.lairId ? world.structures[sk.lairId]?.pos : undefined) ?? sk.pos;
  let guardPos: { x: number; y: number } | null = null;
  let bestAnchorDist = Infinity;
  for (const s of Object.values(world.sources)) {
    if (s.pos.roomName !== rn) continue;
    const d = posRange(anchor.x, anchor.y, s.pos.x, s.pos.y);
    if (d < bestAnchorDist) {
      bestAnchorDist = d;
      guardPos = s.pos;
    }
  }
  for (const m of Object.values(world.minerals)) {
    if (m.pos.roomName !== rn) continue;
    const d = posRange(anchor.x, anchor.y, m.pos.x, m.pos.y);
    if (d < bestAnchorDist) {
      bestAnchorDist = d;
      guardPos = m.pos;
    }
  }
  if (guardPos && posRange(sk.pos.x, sk.pos.y, guardPos.x, guardPos.y) > 1 && sk.fatigue === 0) {
    const dir = findNearestOpenStep(world, sk, guardPos.x, guardPos.y, pf);
    if (dir > 0) pushIntent(world, "Source Keeper", "move", sk.id, { direction: dir });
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
  // 1. Source Keepers lair respawns
  if (world.config.enableKeepers) {
    for (const s of Object.values(world.structures)) {
      if (s.structureType !== "keeperLair") continue;
      const aliveKeeper = Object.values(world.creeps).find(
        (c) => c.ownerId === "Source Keeper" && c.lairId === s.id,
      );
      if (aliveKeeper) {
        s.ticksToSpawn = undefined;
        continue;
      }
      if (s.ticksToSpawn === undefined || s.ticksToSpawn === null) {
        s.ticksToSpawn = 300;
      } else if (s.ticksToSpawn > 0) {
        s.ticksToSpawn -= 1;
      }
      if (s.ticksToSpawn <= 0) {
        spawnCreepRecord(world, {
          name: `Keeper_${world.time}_${s.id.slice(-4)}`,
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

function spawnInvaderWave(world: WorldState, roomName: string): void {
  const room = world.rooms[roomName];
  if (!room) return;
  let spawnPos = { x: 2, y: 25, roomName };
  for (let y = 1; y < 49; y++) {
    if ((room.terrain[y * 50 + 0] & 1) === 0) {
      spawnPos = { x: 1, y, roomName };
      break;
    }
  }
  const comps = [
    ["tough", "tough", "ranged_attack", "ranged_attack", "move", "move"],
    ["heal", "heal", "move", "move"],
  ];
  comps.forEach((body, idx) => {
    spawnCreepRecord(world, {
      name: `Invader_${world.time}_${idx}`,
      ownerId: "Invader",
      pos: { x: Math.min(48, spawnPos.x + idx), y: spawnPos.y, roomName },
      body,
      roleHint: idx === 0 ? "archer" : "healer",
    });
  });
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
  // Level 0 cores reserve neutral controllers; higher levels spawn stronghold defenders periodically.
  if (level === 0 && world.time % 5 === 0) {
    const ctrl = Object.values(world.structures).find(
      (s) => s.pos.roomName === core.pos.roomName && s.structureType === "controller",
    );
    if (ctrl && !ctrl.ownerId) {
      ctrl.reservation = {
        username: "Invader",
        ownerId: "Invader",
        ticksToEnd: Math.min(C.CONTROLLER_RESERVE_MAX, (ctrl.reservation?.ticksToEnd ?? 0) + C.INVADER_CORE_CONTROLLER_POWER),
      };
    }
  } else if (level >= 2) {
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
