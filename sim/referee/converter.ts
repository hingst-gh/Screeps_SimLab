// sim/referee/converter.ts — Bidirectional converter & state differ between
// Sim Lab WorldState and @screeps/engine@4.4.4 processRoom objects/intents.

import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import { encodeTerrain } from "../maps/mapGenerator.ts";
import { createPathFinder } from "../engine/pathfinder.ts";
import {
  calcBodyCost,
  calcCreepCarryCapacity,
  isIndestructibleStructure,
  type WorldState,
  type IntentRecord,
  type CreepState,
  type PowerCreepState,
  type StructureState,
  type TombstoneState,
  type RuinState,
  type NukeState,
  type ConstructionSiteState,
  type CombatBeam,
  type CombatBeamKind,
} from "../engine/worldState.ts";
import { loadReferenceEngine } from "./loadEngine.ts";

const terrainStringCache = new WeakMap<Uint8Array, string>();
function encodeTerrainCached(terrain: Uint8Array): string {
  const hit = terrainStringCache.get(terrain);
  if (hit !== undefined) return hit;
  const encoded = encodeTerrain(terrain);
  terrainStringCache.set(terrain, encoded);
  return encoded;
}

const pathFinderCache = new WeakMap<WorldState, ReturnType<typeof createPathFinder>>();
function getPathFinderForWorld(world: WorldState): ReturnType<typeof createPathFinder> {
  let pf = pathFinderCache.get(world);
  if (!pf) {
    pf = createPathFinder((rn) => world.rooms[rn]?.terrain);
    pathFinderCache.set(world, pf);
  }
  return pf;
}

export const REF_INVADER_USER = "2";
export const REF_KEEPER_USER = "3";

export function toRefUserId(factionId: string | undefined): string | undefined {
  if (!factionId) return undefined;
  if (factionId === "Invader") return REF_INVADER_USER;
  if (factionId === "Source Keeper") return REF_KEEPER_USER;
  return factionId;
}

export function fromRefUserId(uid: string | undefined): string | undefined {
  if (!uid) return undefined;
  if (uid === REF_INVADER_USER) return "Invader";
  if (uid === REF_KEEPER_USER) return "Source Keeper";
  return uid;
}

export interface RuleDiff {
  roomName: string;
  tick: number;
  objectId: string;
  objectType: string;
  field: string;
  fastValue: any;
  refValue: any;
  intents?: any[];
}

export interface InterRoomMove {
  creepId: string;
  room: string;
  x: number;
  y: number;
  isPowerCreep?: boolean;
  isPortal?: boolean;
}

const RESOURCE_CAP_STRUCTS = new Set(["spawn", "extension", "tower", "link"]);

export function worldRoomToEnginePayload(
  world: WorldState,
  roomName: string,
  intents: IntentRecord[],
): {
  roomObjects: Record<string, any>;
  users: Record<string, any>;
  roomTerrain: Array<{ terrain: string }>;
  intents: { users: Record<string, { objects: Record<string, Record<string, any>> }> };
  gameTime: number;
  roomInfo: Record<string, any>;
  flags: any[];
} {
  const room = world.rooms[roomName];
  const gameTime = world.time;
  const roomObjects: Record<string, any> = {};
  const users: Record<string, any> = {};
  const ownedRoomsByUser = new Map<string, string[]>();
  for (const sid in world.structures) {
    const st = world.structures[sid];
    if (st.structureType === "controller" && st.ownerId) {
      const uid = toRefUserId(st.ownerId)!;
      let list = ownedRoomsByUser.get(uid);
      if (!list) { list = []; ownedRoomsByUser.set(uid, list); }
      list.push(st.pos.roomName);
    }
  }

  const ensureUser = (uid: string | undefined) => {
    if (!uid) return;
    if (!users[uid]) {
      const f = world.factions[uid];
      const gclTotal = f
        ? C.GCL_MULTIPLY * Math.pow(Math.max(0, f.gcl.level - 1), C.GCL_POW) + f.gcl.progress
        : 1e6;
      users[uid] = {
        _id: uid,
        username: uid === "2" ? "Invader" : uid === "3" ? "Source Keeper" : f?.username ?? uid,
        gcl: gclTotal,
        rooms: ownedRoomsByUser.get(uid) ?? [],
      };
    }
  };

  for (const sid in world.structures) {
    const s = world.structures[sid];
    if (s.pos.roomName !== roomName) continue;
    const uid = toRefUserId(s.ownerId);
    ensureUser(uid);
    const obj: Record<string, any> = {
      _id: s.id,
      type: s.structureType,
      room: roomName,
      x: s.pos.x,
      y: s.pos.y,
      ...(isIndestructibleStructure(s) ? {} : { hits: s.hits, hitsMax: s.hitsMax }),
      store: { ...s.store },
    };
    if (RESOURCE_CAP_STRUCTS.has(s.structureType)) {
      obj.storeCapacityResource = { energy: s.storeCapacity };
    } else if (s.structureType === "powerSpawn") {
      obj.storeCapacityResource = { energy: C.POWER_SPAWN_ENERGY_CAPACITY, power: C.POWER_SPAWN_POWER_CAPACITY };
    } else if (s.structureType === "nuker") {
      obj.storeCapacityResource = { energy: C.NUKER_ENERGY_CAPACITY, G: C.NUKER_GHODIUM_CAPACITY };
    } else if (s.structureType === "lab") {
      obj.storeCapacity = C.LAB_ENERGY_CAPACITY + C.LAB_MINERAL_CAPACITY;
      obj.storeCapacityResource = { energy: C.LAB_ENERGY_CAPACITY };
      if (s.mineralType) obj.storeCapacityResource[s.mineralType] = C.LAB_MINERAL_CAPACITY;
    } else {
      obj.storeCapacity = s.storeCapacity;
    }
    if (uid) obj.user = uid;
    if (s.name) obj.name = s.name;
    if (s.structureType === "controller") {
      obj.level = s.level ?? 0;
      obj.progress = s.progress ?? 0;
      obj.progressTotal = C.CONTROLLER_LEVELS[obj.level] ?? 0;
      if (obj.user && obj.level > 0 && s.ticksToDowngrade !== undefined) {
        obj.downgradeTime = gameTime + s.ticksToDowngrade;
      }
      obj.safeMode = s.safeMode && s.safeMode > 0 ? gameTime + s.safeMode : undefined;
      obj.safeModeAvailable = s.safeModeAvailable ?? 0;
      obj.safeModeCooldown = s.safeModeCooldown && s.safeModeCooldown > 0 ? gameTime + s.safeModeCooldown : undefined;
      obj.upgradeBlocked = s.upgradeBlocked && s.upgradeBlocked > 0 ? gameTime + s.upgradeBlocked : undefined;
      obj.isPowerEnabled = Boolean(s.isPowerEnabled);
      if (s.reservation && s.reservation.ticksToEnd > 0) {
        obj.reservation = {
          user: toRefUserId(s.reservation.ownerId),
          endTime: gameTime + s.reservation.ticksToEnd,
        };
      }
      if (s.sign) obj.sign = { ...s.sign };
    }
    if (s.structureType === "rampart") {
      obj.isPublic = Boolean(s.isPublic);
      const isShield = s.effects && s.effects.some((e) => e.effect === C.PWR_SHIELD);
      obj.nextDecayTime = world.config.enableDecay || isShield
        ? (s.ticksToDecay !== undefined ? gameTime + s.ticksToDecay : undefined)
        : gameTime + Math.max(2, s.ticksToDecay ?? C.RAMPART_DECAY_TIME);
    }
    if (s.structureType === "road" || s.structureType === "container") {
      obj.nextDecayTime = world.config.enableDecay
        ? (s.ticksToDecay !== undefined ? gameTime + s.ticksToDecay : undefined)
        : gameTime + Math.max(2, s.ticksToDecay ?? 1000);
    }
    if (s.structureType === "spawn") {
      obj.spawning = s.spawning
        ? {
            name: s.spawning.name,
            needTime: s.spawning.needTime,
            remainingTime: s.spawning.remainingTime,
            spawnTime: gameTime + s.spawning.remainingTime,
            directions: s.spawning.directions,
          }
        : null;
    }
    if (s.structureType === "link" || s.structureType === "extractor") {
      obj.cooldown = s.cooldown ?? 0;
    } else if (s.structureType === "terminal" || s.structureType === "lab" || s.structureType === "factory" || s.structureType === "nuker") {
      obj.cooldownTime = (s.cooldown ?? 0) > 0 ? gameTime + (s.cooldown ?? 0) : 0;
    }
    if (s.structureType === "factory" && s.level !== undefined) {
      obj.level = s.level;
    }
    if (s.structureType === "observer") {
      obj.observeRoom = s.observeRoom ?? null;
    }
    if (s.strongholdId) {
      obj.strongholdId = s.strongholdId;
    }
    if (s.hitsTarget !== undefined) {
      obj.hitsTarget = s.hitsTarget;
    }
    if (s.structureType === "keeperLair") {
      obj.nextSpawnTime = s.ticksToSpawn !== undefined ? gameTime + s.ticksToSpawn : null;
    }
    if (s.structureType === "invaderCore") {
      obj.level = s.level ?? 0;
      obj.user = uid ?? REF_INVADER_USER;
      if (s.ticksToDeploy !== undefined) obj.deployTime = gameTime + s.ticksToDeploy;
      if (s.ticksToDecay !== undefined) obj.decayTime = gameTime + s.ticksToDecay;
      if (s.templateName !== undefined) obj.templateName = s.templateName;
      if (s.strongholdBehavior !== undefined) obj.strongholdBehavior = s.strongholdBehavior;
      if (s.depositType !== undefined) obj.depositType = s.depositType;
      if (s.population !== undefined) obj.population = s.population;
      obj.spawning = s.spawning
        ? {
            name: s.spawning.name,
            needTime: s.spawning.needTime,
            remainingTime: s.spawning.remainingTime,
            spawnTime: gameTime + s.spawning.remainingTime,
            directions: s.spawning.directions,
          }
        : null;
    }
    if (s.structureType === "powerBank") {
      obj.store = { power: s.store.power ?? s.power ?? C.POWER_BANK_CAPACITY_MIN };
      obj.decayTime = world.config.enableDecay
        ? gameTime + (s.ticksToDecay ?? C.POWER_BANK_DECAY)
        : gameTime + Math.max(2, s.ticksToDecay ?? C.POWER_BANK_DECAY);
    }
    if (s.structureType === "portal") {
      if (s.destination) {
        obj.destination = { room: s.destination.roomName, x: s.destination.x, y: s.destination.y };
      }
      if (s.ticksToDecay !== undefined) {
        obj.decayTime = world.config.enableDecay
          ? gameTime + s.ticksToDecay
          : gameTime + Math.max(2, s.ticksToDecay);
      }
    }
    if (s.effects && s.effects.length > 0) {
      obj.effects = s.effects.map((e) => ({
        effect: e.effect,
        power: e.effect,
        level: e.level,
        endTime: gameTime + e.ticksRemaining,
      }));
    }
    roomObjects[s.id] = obj;
  }

  for (const src of Object.values(world.sources)) {
    if (src.pos.roomName !== roomName) continue;
    const srcObj: Record<string, any> = {
      _id: src.id,
      type: "source",
      room: roomName,
      x: src.pos.x,
      y: src.pos.y,
      energy: src.energy,
      energyCapacity: src.energyCapacity,
      ticksToRegeneration: src.ticksToRegeneration,
      nextRegenerationTime: src.regenActive
        ? gameTime + src.ticksToRegeneration
        : (src.energy < src.energyCapacity && src.ticksToRegeneration < C.ENERGY_REGEN_TIME
          ? gameTime + src.ticksToRegeneration
          : null),
      invaderHarvested: 0,
    };
    if (src.effects && src.effects.length > 0) {
      srcObj.effects = src.effects.map((e) => ({
        effect: e.effect,
        power: e.effect,
        level: e.level,
        endTime: gameTime + e.ticksRemaining,
      }));
    }
    roomObjects[src.id] = srcObj;
  }

  for (const m of Object.values(world.minerals)) {
    if (m.pos.roomName !== roomName) continue;
    const minObj: Record<string, any> = {
      _id: m.id,
      type: "mineral",
      room: roomName,
      x: m.pos.x,
      y: m.pos.y,
      mineralType: m.mineralType,
      mineralAmount: m.mineralAmount,
      density: m.density,
      nextRegenerationTime: m.regenActive
        ? gameTime + m.ticksToRegeneration
        : (m.mineralAmount <= 0 && m.ticksToRegeneration < C.MINERAL_REGEN_TIME
          ? gameTime + m.ticksToRegeneration
          : undefined),
    };
    if (m.effects && m.effects.length > 0) {
      minObj.effects = m.effects.map((e) => ({
        effect: e.effect,
        power: e.effect,
        level: e.level,
        endTime: gameTime + e.ticksRemaining,
      }));
    }
    roomObjects[m.id] = minObj;
  }

  for (const d of Object.values(world.deposits)) {
    if (d.pos.roomName !== roomName) continue;
    roomObjects[d.id] = {
      _id: d.id,
      type: "deposit",
      room: roomName,
      x: d.pos.x,
      y: d.pos.y,
      depositType: d.depositType,
      harvested: d.harvested,
      lastCooldown: d.lastCooldown,
      cooldownTime: d.cooldown > 0 ? gameTime + d.cooldown : 0,
      decayTime: gameTime + d.ticksToDecay,
    };
  }

  for (const cs of Object.values(world.constructionSites)) {
    if (cs.pos.roomName !== roomName) continue;
    const uid = toRefUserId(cs.ownerId);
    ensureUser(uid);
    roomObjects[cs.id] = {
      _id: cs.id,
      type: "constructionSite",
      room: roomName,
      x: cs.pos.x,
      y: cs.pos.y,
      user: uid,
      structureType: cs.structureType,
      progress: cs.progress,
      progressTotal: cs.progressTotal,
      name: cs.name,
    };
  }

  for (const r of Object.values(world.resources)) {
    if (r.pos.roomName !== roomName) continue;
    roomObjects[r.id] = {
      _id: r.id,
      type: "energy",
      room: roomName,
      x: r.pos.x,
      y: r.pos.y,
      resourceType: r.resourceType,
      [r.resourceType]: r.amount,
    };
  }

  for (const t of Object.values(world.tombstones)) {
    if (t.pos.roomName !== roomName) continue;
    roomObjects[t.id] = {
      _id: t.id,
      type: "tombstone",
      room: roomName,
      x: t.pos.x,
      y: t.pos.y,
      user: toRefUserId(t.ownerId),
      creepId: t.creepId,
      creepName: t.creepName,
      deathTime: t.deathTime,
      decayTime: gameTime + t.ticksToDecay,
      store: { ...t.store },
    };
  }

  for (const ru of Object.values(world.ruins)) {
    if (ru.pos.roomName !== roomName) continue;
    roomObjects[ru.id] = {
      _id: ru.id,
      type: "ruin",
      room: roomName,
      x: ru.pos.x,
      y: ru.pos.y,
      user: toRefUserId(ru.ownerId),
      structure: { id: ru.structureId, type: ru.structureType },
      destroyTime: ru.destroyTime,
      decayTime: gameTime + ru.ticksToDecay,
      store: { ...ru.store },
    };
  }

  for (const c of Object.values(world.creeps)) {
    if (c.pos.roomName !== roomName) continue;
    const uid = toRefUserId(c.ownerId);
    ensureUser(uid);
    roomObjects[c.id] = {
      _id: c.id,
      type: "creep",
      room: roomName,
      x: c.pos.x,
      y: c.pos.y,
      user: uid,
      name: c.name,
      body: c.body.map((p) => ({ type: p.type, hits: p.hits, ...(p.boost ? { boost: p.boost } : {}) })),
      hits: c.hits,
      hitsMax: c.hitsMax,
      fatigue: c.fatigue,
      store: { ...c.store },
      storeCapacity: c.storeCapacity,
      ...(c.spawning ? {} : { ageTime: gameTime + c.ticksToLive }),
      spawning: c.spawning,
      ...(c.memorySourceId ? { memory_sourceId: c.memorySourceId } : {}),
      ...(c.strongholdId ? { strongholdId: c.strongholdId } : {}),
      actionLog: {},
    };
  }

  for (const pcId in world.powerCreeps) {
    const pc = world.powerCreeps[pcId];
    if (!pc.pos || pc.pos.roomName !== roomName) continue;
    const uid = toRefUserId(pc.ownerId);
    ensureUser(uid);
    const powers: Record<number, { level: number; cooldownTime: number }> = {};
    for (const [pk, pv] of Object.entries(pc.powers)) {
      powers[Number(pk)] = {
        level: pv.level,
        cooldownTime: pv.cooldown > 0 ? gameTime + pv.cooldown : 0,
      };
    }
    roomObjects[pc.id] = {
      _id: pc.id,
      type: "powerCreep",
      room: roomName,
      x: pc.pos.x,
      y: pc.pos.y,
      user: uid,
      name: pc.name,
      className: pc.className,
      level: pc.level,
      hits: pc.hits,
      hitsMax: pc.hitsMax,
      store: { ...pc.store },
      storeCapacity: pc.storeCapacity,
      ageTime: gameTime + Math.max(1, pc.ticksToLive),
      powers,
      effects: (pc.effects ?? []).map((e) => ({
        effect: e.effect,
        power: e.effect,
        level: e.level,
        endTime: gameTime + e.ticksRemaining,
      })),
      actionLog: {},
    };
  }

  for (const n of Object.values(world.nukes)) {
    if (n.pos.roomName !== roomName) continue;
    roomObjects[n.id] = {
      _id: n.id,
      type: "nuke",
      room: roomName,
      x: n.pos.x,
      y: n.pos.y,
      landTime: gameTime + n.timeToLand,
      launchRoomName: n.launchRoomName,
      actionLog: {},
    };
  }

  const userIntents: Record<string, { objects: Record<string, Record<string, any>> }> = {};
  const ensureUserObj = (factionId: string, actorId: string) => {
    const uid = toRefUserId(factionId);
    if (!uid) return null;
    ensureUser(uid);
    if (!userIntents[uid]) userIntents[uid] = { objects: {} };
    if (!userIntents[uid].objects[actorId]) userIntents[uid].objects[actorId] = {};
    return userIntents[uid].objects[actorId];
  };
  const addObjIntent = (factionId: string, actorId: string, name: string, data: Record<string, any>) => {
    const obj = ensureUserObj(factionId, actorId);
    if (obj) obj[name] = data;
  };
  const addRoomIntentArr = (factionId: string, name: string, item: Record<string, any>) => {
    const obj = ensureUserObj(factionId, "room");
    if (!obj) return;
    if (!Array.isArray(obj[name])) obj[name] = [];
    obj[name].push(item);
  };

  for (const it of intents) {
    // Room-level intents (actorId === roomName or object id inside this room)
    if (it.kind === "create_site" && it.actorId === roomName) {
      addRoomIntentArr(it.factionId, "createConstructionSite", {
        x: it.args.x,
        y: it.args.y,
        structureType: it.args.structureType,
        roomName,
        name: it.args.name,
      });
      continue;
    }
    if (it.kind === "remove_site") {
      const cs = world.constructionSites[it.actorId];
      if (cs && cs.pos.roomName === roomName) {
        addRoomIntentArr(it.factionId, "removeConstructionSite", { id: it.actorId });
      }
      continue;
    }
    if (it.kind === "structure_destroy") {
      const s = world.structures[it.actorId];
      if (s && s.pos.roomName === roomName) {
        addRoomIntentArr(it.factionId, "destroyStructure", { id: it.actorId });
      }
      continue;
    }

    const actor = roomObjects[it.actorId];
    if (!actor) continue;
    switch (it.kind) {
      case "move":
        addObjIntent(it.factionId, it.actorId, "move", { direction: it.args.direction });
        break;
      case "move_follow":
        addObjIntent(it.factionId, it.actorId, "move", { id: it.args.targetId });
        break;
      case "pull":
        addObjIntent(it.factionId, it.actorId, "pull", { id: it.args.targetId });
        break;
      case "attack":
        addObjIntent(it.factionId, it.actorId, "attack", { id: it.args.targetId, x: roomObjects[it.args.targetId]?.x, y: roomObjects[it.args.targetId]?.y });
        break;
      case "ranged_attack":
        addObjIntent(it.factionId, it.actorId, "rangedAttack", { id: it.args.targetId });
        break;
      case "ranged_mass_attack":
        addObjIntent(it.factionId, it.actorId, "rangedMassAttack", {});
        break;
      case "heal":
        addObjIntent(it.factionId, it.actorId, "heal", { id: it.args.targetId });
        break;
      case "ranged_heal":
        addObjIntent(it.factionId, it.actorId, "rangedHeal", { id: it.args.targetId });
        break;
      case "harvest":
        addObjIntent(it.factionId, it.actorId, "harvest", { id: it.args.targetId });
        break;
      case "build":
        addObjIntent(it.factionId, it.actorId, "build", { id: it.args.targetId });
        break;
      case "repair":
        addObjIntent(it.factionId, it.actorId, "repair", { id: it.args.targetId });
        break;
      case "dismantle":
        addObjIntent(it.factionId, it.actorId, "dismantle", { id: it.args.targetId });
        break;
      case "upgrade_controller":
        addObjIntent(it.factionId, it.actorId, "upgradeController", { id: it.args.targetId });
        break;
      case "claim_controller":
        addObjIntent(it.factionId, it.actorId, "claimController", { id: it.args.targetId });
        break;
      case "reserve_controller":
        addObjIntent(it.factionId, it.actorId, "reserveController", { id: it.args.targetId });
        break;
      case "attack_controller":
        addObjIntent(it.factionId, it.actorId, "attackController", { id: it.args.targetId });
        break;
      case "sign_controller":
        addObjIntent(it.factionId, it.actorId, "signController", { id: it.args.targetId, sign: it.args.text });
        break;
      case "generate_safe_mode":
        addObjIntent(it.factionId, it.actorId, "generateSafeMode", { id: it.args.targetId });
        break;
      case "transfer":
        addObjIntent(it.factionId, it.actorId, "transfer", {
          id: it.args.targetId,
          resourceType: it.args.resourceType,
          amount: it.args.amount,
        });
        break;
      case "withdraw":
        addObjIntent(it.factionId, it.actorId, "withdraw", {
          id: it.args.targetId,
          resourceType: it.args.resourceType,
          amount: it.args.amount,
        });
        break;
      case "pickup":
        addObjIntent(it.factionId, it.actorId, "pickup", { id: it.args.targetId });
        break;
      case "drop":
        addObjIntent(it.factionId, it.actorId, "drop", {
          resourceType: it.args.resourceType,
          amount: it.args.amount,
        });
        break;
      case "say":
        addObjIntent(it.factionId, it.actorId, "say", { message: it.args.message, isPublic: Boolean(it.args.isPublic) });
        break;
      case "suicide":
        addObjIntent(it.factionId, it.actorId, "suicide", {});
        break;
      case "spawn_creep":
        addObjIntent(it.factionId, it.actorId, "createCreep", {
          name: it.args.name,
          body: it.args.body,
          directions: it.args.directions,
          energyStructures: it.args.energyStructures,
        });
        break;
      case "spawn_cancel":
        addObjIntent(it.factionId, it.actorId, "cancelSpawning", {});
        break;
      case "renew_creep":
        addObjIntent(it.factionId, it.actorId, "renewCreep", { id: it.args.targetId });
        break;
      case "recycle_creep":
        addObjIntent(it.factionId, it.actorId, "recycleCreep", { id: it.args.targetId });
        break;
      case "tower_attack":
        addObjIntent(it.factionId, it.actorId, "attack", { id: it.args.targetId });
        break;
      case "tower_heal":
        addObjIntent(it.factionId, it.actorId, "heal", { id: it.args.targetId });
        break;
      case "tower_repair":
        addObjIntent(it.factionId, it.actorId, "repair", { id: it.args.targetId });
        break;
      case "rampart_set_public":
        addObjIntent(it.factionId, it.actorId, "setPublic", { isPublic: Boolean(it.args.isPublic) });
        break;
      case "link_transfer":
        // Match @screeps/engine processor/intents/links/intents.js:5 (expects `transfer`, not `transferEnergy`)
        addObjIntent(it.factionId, it.actorId, "transfer", { id: it.args.targetId, amount: it.args.amount, resourceType: "energy" });
        break;
      case "lab_reaction":
        addObjIntent(it.factionId, it.actorId, "runReaction", { lab1: it.args.lab1Id, lab2: it.args.lab2Id });
        break;
      case "lab_reverse_reaction":
        addObjIntent(it.factionId, it.actorId, "reverseReaction", { lab1: it.args.lab1Id, lab2: it.args.lab2Id });
        break;
      case "lab_boost":
        addObjIntent(it.factionId, it.actorId, "boostCreep", { id: it.args.creepId, bodyPartsCount: it.args.bodyPartsCount });
        break;
      case "lab_unboost":
        addObjIntent(it.factionId, it.actorId, "unboostCreep", { id: it.args.creepId });
        break;
      case "pc_move":
        addObjIntent(it.factionId, it.actorId, "move", { direction: it.args.direction });
        break;
      case "pc_enable_room":
        addObjIntent(it.factionId, it.actorId, "enableRoom", { id: it.args.targetId });
        break;
      case "pc_use_power":
        addObjIntent(it.factionId, it.actorId, "usePower", { power: it.args.power, id: it.args.targetId });
        break;
      case "pc_transfer":
        addObjIntent(it.factionId, it.actorId, "transfer", { id: it.args.targetId, resourceType: it.args.resourceType, amount: it.args.amount });
        break;
      case "pc_withdraw":
        addObjIntent(it.factionId, it.actorId, "withdraw", { id: it.args.targetId, resourceType: it.args.resourceType, amount: it.args.amount });
        break;
      case "pc_pickup":
        addObjIntent(it.factionId, it.actorId, "pickup", { id: it.args.targetId });
        break;
      case "pc_drop":
        addObjIntent(it.factionId, it.actorId, "drop", { resourceType: it.args.resourceType, amount: it.args.amount });
        break;
      case "pc_renew":
        addObjIntent(it.factionId, it.actorId, "renew", { id: it.args.targetId });
        break;
      case "factory_produce":
        addObjIntent(it.factionId, it.actorId, "produce", { resourceType: it.args.resourceType });
        break;
      case "terminal_send":
        addObjIntent(it.factionId, it.actorId, "send", {
          resourceType: it.args.resourceType,
          amount: it.args.amount,
          targetRoomName: it.args.destination,
          description: it.args.description,
        });
        break;
      case "activate_safe_mode":
        addObjIntent(it.factionId, it.actorId, "activateSafeMode", {});
        break;
      case "unclaim_controller":
        addObjIntent(it.factionId, it.actorId, "unclaim", {});
        break;
      case "observe_room":
        addObjIntent(it.factionId, it.actorId, "observeRoom", { roomName: it.args.roomName });
        break;
      case "process_power":
        addObjIntent(it.factionId, it.actorId, "processPower", {});
        break;
      case "launch_nuke":
        addObjIntent(it.factionId, it.actorId, "launchNuke", { x: it.args.pos?.x, y: it.args.pos?.y, roomName: it.args.pos?.roomName });
        break;
    }
  }

  return {
    roomObjects,
    users,
    roomTerrain: [{ terrain: room ? encodeTerrainCached(room.terrain) : "0".repeat(2500) }],
    intents: { users: userIntents },
    gameTime,
    roomInfo: { status: "normal" },
    flags: [],
  };
}

export async function runRefereeTickForRoom(
  world: WorldState,
  roomName: string,
  intents: IntentRecord[],
): Promise<Record<string, any>> {
  const eng = loadReferenceEngine();
  // Wire real @xxscreeps/pathfinder into the in-memory driver so Source Keeper / Invader
  // pretick AI (fake-runtime.js) navigates using the real pathfinder inside the referee too.
  (eng.driver as any).pathFinder.search = (origin: any, goal: any, opts: any) => {
    const pf = getPathFinderForWorld(world);
    const res = pf.search(origin, goal, opts);
    return {
      path: res.path.map((p) => ({
        x: p.x,
        y: p.y,
        roomName: p.roomName,
        sPackLocal: () => String.fromCharCode(32 + ((p.x << 6) | p.y)),
        getRangeTo: (t: any) => (t.roomName === p.roomName ? Math.max(Math.abs(p.x - t.x), Math.abs(p.y - t.y)) : Infinity),
      })),
      ops: res.ops,
      cost: res.cost,
      incomplete: res.incomplete,
    };
  };
  const payload = worldRoomToEnginePayload(world, roomName, intents);
  eng.driver.resetWorld(payload.roomObjects);
  await eng.processRoom(roomName, payload);
  return eng.driver.world.objects;
}

export function getLastRefereeEventLog(): any[] {
  const eng = loadReferenceEngine();
  const log = (eng.driver as any)?.world?.lastEventLog;
  return Array.isArray(log) ? log : [];
}

export function extractRefereeBeams(
  world: WorldState,
  roomName: string,
  preObjMeta: Map<string, { x: number; y: number; type: string; owner?: string }>,
  eventLog: any[],
): CombatBeam[] {
  const out: CombatBeam[] = [];
  const lookup = (id: string | undefined): { x: number; y: number; type: string; owner?: string } | undefined => {
    if (!id) return undefined;
    const pre = preObjMeta.get(id);
    if (pre) return pre;
    const c = world.creeps[id];
    if (c) return { x: c.pos.x, y: c.pos.y, type: "creep", owner: c.ownerId };
    const pc = world.powerCreeps[id];
    if (pc && pc.pos) return { x: pc.pos.x, y: pc.pos.y, type: "powerCreep", owner: pc.ownerId };
    const s = world.structures[id];
    if (s) return { x: s.pos.x, y: s.pos.y, type: s.structureType, owner: s.ownerId };
    const cs = world.constructionSites[id];
    if (cs) return { x: cs.pos.x, y: cs.pos.y, type: "constructionSite", owner: cs.ownerId };
    return undefined;
  };
  for (let i = 0; i < eventLog.length; i++) {
    const ev = eventLog[i];
    if (!ev || !ev.objectId) continue;
    const data = ev.data ?? {};
    const targetId: string | undefined = data.targetId;
    const from = lookup(ev.objectId);
    const to = lookup(targetId);
    if (!from || !to) continue;

    let kind: CombatBeamKind | null = null;
    let amount: number | undefined;
    if (ev.event === C.EVENT_ATTACK) {
      amount = typeof data.damage === "number" ? data.damage : undefined;
      if (from.type === "tower") kind = "tower_attack";
      else if (data.attackType === C.EVENT_ATTACK_TYPE_DISMANTLE) kind = "dismantle";
      else if (data.attackType === C.EVENT_ATTACK_TYPE_RANGED_MASS) kind = "ranged_mass";
      else if (data.attackType === C.EVENT_ATTACK_TYPE_RANGED) kind = "ranged";
      else kind = "attack";
    } else if (ev.event === C.EVENT_HEAL) {
      amount = typeof data.amount === "number" ? data.amount : undefined;
      if (from.type === "tower") kind = "tower_heal";
      else if (data.healType === C.EVENT_HEAL_TYPE_RANGED) kind = "ranged_heal";
      else kind = "heal";
    } else if (ev.event === C.EVENT_REPAIR) {
      amount = typeof data.amount === "number" ? data.amount : undefined;
      kind = from.type === "tower" ? "tower_repair" : "repair";
    } else if (ev.event === C.EVENT_BUILD) {
      amount = typeof data.amount === "number" ? data.amount : undefined;
      kind = "build";
    }
    if (kind) {
      out.push({
        roomName,
        fromId: ev.objectId,
        ...(from.owner ? { fromOwner: from.owner } : {}),
        toId: targetId,
        fromX: from.x,
        fromY: from.y,
        toX: to.x,
        toY: to.y,
        kind,
        amount,
      });
    }
  }
  return out;
}

function parseRoomXY(roomName: string): [number, number] | null {
  const m = /^([WE])(\d+)([NS])(\d+)$/.exec(roomName);
  if (!m) return null;
  let x = Number(m[2]);
  let y = Number(m[4]);
  if (m[1] === "W") x = -x - 1;
  if (m[3] === "N") y = -y - 1;
  return [x, y];
}

// Execute @screeps/engine processor/global-intents/market.js terminal sends across all rooms.
export function runRefereeMarketTick(
  roomObjectsList: Array<Record<string, any>>,
  gameTime: number,
  worldRoomNames: string[],
): boolean {
  const terminals: any[] = [];
  let hasSend = false;
  for (const objs of roomObjectsList) {
    for (const key in objs) {
      const o = objs[key];
      if (o && o.type === "terminal") {
        terminals.push(o);
        if (o.send) hasSend = true;
      }
    }
  }
  if (!hasSend) return false;

  const eng = loadReferenceEngine();
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const rn of worldRoomNames) {
    const xy = parseRoomXY(rn);
    if (!xy) continue;
    if (xy[0] < minX) minX = xy[0];
    if (xy[1] < minY) minY = xy[1];
    if (xy[0] > maxX) maxX = xy[0];
    if (xy[1] > maxY) maxY = xy[1];
  }
  const bounds = Number.isFinite(minX)
    ? { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 }
    : { x: 0, y: 0, width: 0, height: 0 };
  const terminalConnectivity = eng.terminalNetwork.buildGrid([], bounds);
  const byId: Record<string, any> = {};
  for (const t of terminals) byId[t._id] = t;
  eng.driver.resetWorld(byId);

  eng.marketProcessor({
    orders: [],
    userIntents: null,
    usersById: {},
    gameTime,
    roomObjectsByType: { terminal: terminals },
    bulkObjects: eng.driver.bulkObjectsWrite(),
    bulkUsers: eng.driver.bulkUsersWrite(),
    bulkTransactions: eng.driver.bulkTransactionsWrite(),
    bulkUsersMoney: eng.driver.bulkUsersMoney(),
    bulkUsersResources: eng.driver.bulkUsersResources(),
    bulkMarketOrders: eng.driver.bulkMarketOrders(),
    bulkMarketIntershardOrders: eng.driver.bulkMarketIntershardOrders(),
    terminalConnectivity,
  });
  return true;
}

function makeMapBulk(store?: Record<string, any>, listOut?: any[]) {
  let seq = 1;
  const setDot = (obj: any, path: string, val: any) => {
    const parts = path.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      if (cur[parts[i]] == null || typeof cur[parts[i]] !== "object") cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = val;
  };
  const getDot = (obj: any, path: string): any => {
    const parts = path.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length; i++) {
      if (cur == null) return undefined;
      cur = cur[parts[i]];
    }
    return cur;
  };
  const apply = (target: any, data: any) => {
    for (const k in data) {
      const v = data[k];
      if (k.includes(".")) setDot(target, k, v);
      else if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date) && target[k] && typeof target[k] === "object" && !Array.isArray(target[k])) {
        Object.assign(target[k], v);
      } else {
        target[k] = v;
      }
    }
  };
  return {
    update(obj: any, data: any) {
      if (!obj || !data) return;
      const target = typeof obj === "object" ? obj : store?.[obj];
      if (!target) return;
      apply(target, data);
      if (store && target._id && store[target._id] && store[target._id] !== target) {
        apply(store[target._id], data);
      }
    },
    insert(data: any, id?: string) {
      const copy = JSON.parse(JSON.stringify(data));
      const newId = id || copy._id || `m${seq++}`;
      copy._id = newId;
      if (store) store[newId] = copy;
      if (listOut) listOut.push(copy);
      return newId;
    },
    remove(id: any) {
      const key = typeof id === "object" && id ? id._id : id;
      if (store && key !== undefined) delete store[key];
    },
    inc(obj: any, k: string, v: number) {
      const target = typeof obj === "object" ? obj : store?.[obj];
      if (!target) return;
      if (k.includes(".")) setDot(target, k, (getDot(target, k) || 0) + v);
      else target[k] = (target[k] || 0) + v;
      if (store && target._id && store[target._id] && store[target._id] !== target) {
        const w = store[target._id];
        if (k.includes(".")) setDot(w, k, (getDot(w, k) || 0) + v);
        else w[k] = (w[k] || 0) + v;
      }
    },
    addToSet() {},
    pull() {},
    execute() { return Promise.resolve(); },
  };
}

// Execute @screeps/engine processor/global-intents/market.js with isolated in-memory bulks for market orders & deals.
export function runRefereeMarketGlobalTick(params: {
  roomObjectsList: Array<Record<string, any>>;
  usersById: Record<string, any>;
  orders: any[];
  userIntents: Array<{ user: string; intents: Record<string, any[]> }> | null;
  gameTime: number;
  worldRoomNames: string[];
  activeNodeRooms?: string[];
}): { transactions: any[]; orders: Record<string, any>; usersById: Record<string, any> } {
  const { roomObjectsList, usersById, orders, userIntents, gameTime, worldRoomNames, activeNodeRooms = [] } = params;
  const eng = loadReferenceEngine();
  const terminals: any[] = [];
  const byId: Record<string, any> = {};
  for (const objs of roomObjectsList) {
    for (const key in objs) {
      const o = objs[key];
      if (o && o.type === "terminal") {
        terminals.push(o);
        byId[o._id] = o;
      }
    }
  }
  const orderMap: Record<string, any> = {};
  for (const o of orders) orderMap[o._id] = o;
  const transactions: any[] = [];

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const rn of worldRoomNames) {
    const xy = parseRoomXY(rn);
    if (!xy) continue;
    if (xy[0] < minX) minX = xy[0];
    if (xy[1] < minY) minY = xy[1];
    if (xy[0] > maxX) maxX = xy[0];
    if (xy[1] > maxY) maxY = xy[1];
  }
  const bounds = Number.isFinite(minX)
    ? { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 }
    : { x: 0, y: 0, width: 0, height: 0 };
  const terminalConnectivity = eng.terminalNetwork.buildGrid(activeNodeRooms, bounds);
  eng.driver.resetWorld(byId);

  eng.marketProcessor({
    orders,
    userIntents,
    usersById,
    gameTime,
    roomObjectsByType: { terminal: terminals },
    bulkObjects: eng.driver.bulkObjectsWrite(),
    bulkUsers: makeMapBulk(usersById),
    bulkTransactions: makeMapBulk(undefined, transactions),
    bulkUsersMoney: makeMapBulk(),
    bulkUsersResources: makeMapBulk(),
    bulkMarketOrders: makeMapBulk(orderMap),
    bulkMarketIntershardOrders: makeMapBulk(),
    terminalConnectivity,
  });

  return { transactions, orders: orderMap, usersById };
}

// Execute @screeps/engine processor/global-intents/power.js dying powerCreep cleanup across rooms.
export function runRefereePowerTick(
  roomObjectsList: Array<Record<string, any>>,
  gameTime: number,
): boolean {
  let eng: ReturnType<typeof loadReferenceEngine> | null = null;
  let ran = false;
  for (const objs of roomObjectsList) {
    const pcs: any[] = [];
    let hasDying = false;
    for (const key in objs) {
      const o = objs[key];
      if (o && o.type === "powerCreep") {
        pcs.push(o);
        if (gameTime >= (o.ageTime ?? Infinity) - 1 || (o.hits ?? 0) <= 0 || Boolean(o.killedByNuke)) {
          hasDying = true;
        }
      }
    }
    if (!hasDying) continue;
    if (!eng) eng = loadReferenceEngine();
    eng.driver.resetWorld(objs);
    eng.powerProcessor({
      usersById: {},
      userIntents: null,
      roomObjects: objs,
      roomObjectsByType: { powerCreep: pcs },
      bulkObjects: eng.driver.bulkObjectsWrite(),
      bulkUsersPowerCreeps: eng.driver.bulkUsersPowerCreeps(),
      gameTime,
    });
    const wObjs = eng.driver.world.objects;
    for (const k of Object.keys(objs)) {
      if (!(k in wObjs)) delete objs[k];
    }
    for (const k of Object.keys(wObjs)) {
      if (!(k in objs)) objs[k] = wObjs[k];
    }
    ran = true;
  }
  return ran;
}

export function applyRefereeObjectsToWorld(
  world: WorldState,
  roomName: string,
  refObjects: Record<string, any>,
  intentsForLedger?: IntentRecord[],
  crossRoomNewNukeIds?: Set<string>,
): InterRoomMove[] {
  const interRoomMoves: InterRoomMove[] = [];

  // Snapshot pre-tick source energies & creep ids for ledger tracking
  const prevSourceEnergy = new Map<string, number>();
  for (const s of Object.values(world.sources)) {
    if (s.pos.roomName === roomName) prevSourceEnergy.set(s.id, s.energy);
  }
  const prevCreepIds = new Set<string>();
  const seenCreepIds = new Set<string>();
  const prevPowerCreepIds = new Set<string>();
  const seenPowerCreepIds = new Set<string>();
  const seenDepositIds = new Set<string>();
  const prevExitedOnTick = new Map<string, number | undefined>();
  for (const c of Object.values(world.creeps)) {
    if (c.pos.roomName === roomName) {
      prevCreepIds.add(c.id);
      prevExitedOnTick.set(c.id, c.exitedOnTick);
    }
  }
  for (const pc of Object.values(world.powerCreeps)) {
    if (pc.pos?.roomName === roomName) {
      prevPowerCreepIds.add(pc.id);
    }
  }
  const ctrlOwner = Object.values(world.structures).find(
    (s) => s.pos.roomName === roomName && s.structureType === "controller",
  )?.ownerId;

  for (const [id, s] of Object.entries(world.structures)) {
    if (s.pos.roomName === roomName) delete world.structures[id];
  }
  for (const [id, cs] of Object.entries(world.constructionSites)) {
    if (cs.pos.roomName === roomName) delete world.constructionSites[id];
  }
  for (const [id, r] of Object.entries(world.resources)) {
    if (r.pos.roomName === roomName) delete world.resources[id];
  }
  for (const [id, t] of Object.entries(world.tombstones)) {
    if (t.pos.roomName === roomName) delete world.tombstones[id];
  }
  for (const [id, ru] of Object.entries(world.ruins)) {
    if (ru.pos.roomName === roomName) delete world.ruins[id];
  }
  for (const [id, n] of Object.entries(world.nukes)) {
    if (n.pos.roomName === roomName && (!crossRoomNewNukeIds || !crossRoomNewNukeIds.has(id))) {
      delete world.nukes[id];
    }
  }

  for (const [id, o] of Object.entries(refObjects)) {
    if (!o) continue;
    if (o.type === "creep") {
      seenCreepIds.add(id);
      const ownerId = fromRefUserId(o.user) ?? "blue";
      const body = (o.body ?? []).map((p: any) => ({ type: p.type, hits: p.hits, boost: p.boost }));
      const ageTime = o.ageTime ?? world.time + (body.some((p: any) => p.type === C.CLAIM) ? C.CREEP_CLAIM_LIFE_TIME : C.CREEP_LIFE_TIME);
      const existing = world.creeps[id];
      const nextTtl = o.spawning
        ? (body.some((p: any) => p.type === C.CLAIM) ? C.CREEP_CLAIM_LIFE_TIME : C.CREEP_LIFE_TIME)
        : Math.max(0, ageTime - world.time);
      if (existing) {
        existing.name = o.name ?? id;
        existing.ownerId = ownerId;
        existing.pos = { x: o.x, y: o.y, roomName: o.room };
        existing.body = body;
        existing.hits = o.hits;
        existing.hitsMax = o.hitsMax;
        existing.fatigue = o.fatigue ?? 0;
        existing.store = { energy: 0, ...(o.store ?? {}) };
        existing.storeCapacity = o.storeCapacity ?? calcCreepCarryCapacity(body);
        existing.ticksToLive = nextTtl;
        existing.spawning = Boolean(o.spawning);
        existing.exitedOnTick = prevExitedOnTick.get(id);
        existing.memorySourceId = o.memory_sourceId;
        existing.strongholdId = o.strongholdId;
        existing.saying = o.actionLog?.say?.message;
        existing.notifyWhenAttacked = true;
        existing.effects = [];
      } else {
        world.creeps[id] = {
          id,
          name: o.name ?? id,
          ownerId,
          pos: { x: o.x, y: o.y, roomName: o.room },
          body,
          hits: o.hits,
          hitsMax: o.hitsMax,
          fatigue: o.fatigue ?? 0,
          store: { energy: 0, ...(o.store ?? {}) },
          storeCapacity: o.storeCapacity ?? calcCreepCarryCapacity(body),
          ticksToLive: nextTtl,
          spawning: Boolean(o.spawning),
          exitedOnTick: prevExitedOnTick.get(id),
          memorySourceId: o.memory_sourceId,
          strongholdId: o.strongholdId,
          saying: o.actionLog?.say?.message,
          notifyWhenAttacked: true,
          effects: [],
        };
      }
      if (o.interRoom && world.rooms[o.interRoom.room]) {
        const onPortal = Object.values(refObjects).some(
          (p: any) => p && p.type === "portal" && p.x === o.x && p.y === o.y,
        );
        interRoomMoves.push({
          creepId: id,
          room: o.interRoom.room,
          x: o.interRoom.x,
          y: o.interRoom.y,
          ...(onPortal ? { isPortal: true } : {}),
        });
      }
      if (!prevCreepIds.has(id)) {
        const fac = world.factions[ownerId];
        if (fac) {
          fac.ledger.creepsSpawned++;
          fac.ledger.bodyEnergyCost += calcBodyCost(body.map((p: any) => p.type));
        }
      }
    } else if (o.type === "source") {
      if (world.sources[id]) {
        const prev = prevSourceEnergy.get(id) ?? o.energy;
        const delta = prev - o.energy;
        if (delta > 0 && delta <= 150) {
          // Attribute harvested energy to the harvesting faction
          const harvester = intentsForLedger?.find((it) => it.kind === "harvest" && it.args.targetId === id);
          const fid = harvester?.factionId ?? ctrlOwner ?? "blue";
          const f = world.factions[fid];
          if (f) {
            f.ledger.energyHarvested += delta;
            if (ctrlOwner === fid) f.ledger.ownEnergyHarvested += delta;
            else f.ledger.remoteEnergyHarvested += delta;
          }
        }
        world.sources[id].energy = o.energy;
        if (o.energyCapacity != null) world.sources[id].energyCapacity = o.energyCapacity;
        if (o.nextRegenerationTime != null) {
          world.sources[id].regenActive = true;
          world.sources[id].ticksToRegeneration = o.nextRegenerationTime - world.time;
        } else {
          world.sources[id].regenActive = false;
          world.sources[id].ticksToRegeneration = C.ENERGY_REGEN_TIME;
        }
        world.sources[id].effects = Array.isArray(o.effects)
          ? o.effects
              .filter((e: any) => e && (e.endTime ?? 0) >= world.time)
              .map((e: any) => ({
                effect: e.power ?? e.effect,
                level: e.level,
                ticksRemaining: Math.max(0, (e.endTime ?? world.time) - world.time),
              }))
          : [];
      }
    } else if (o.type === "mineral") {
      if (world.minerals[id]) {
        world.minerals[id].mineralAmount = o.mineralAmount;
        if (o.density != null) world.minerals[id].density = o.density;
        if (o.nextRegenerationTime != null) {
          world.minerals[id].regenActive = true;
          world.minerals[id].ticksToRegeneration = o.nextRegenerationTime - world.time;
        } else {
          world.minerals[id].regenActive = false;
          world.minerals[id].ticksToRegeneration = C.MINERAL_REGEN_TIME;
        }
        world.minerals[id].effects = Array.isArray(o.effects)
          ? o.effects
              .filter((e: any) => e && (e.endTime ?? 0) >= world.time)
              .map((e: any) => ({
                effect: e.power ?? e.effect,
                level: e.level,
                ticksRemaining: Math.max(0, (e.endTime ?? world.time) - world.time),
              }))
          : [];
      }
    } else if (o.type === "deposit") {
      seenDepositIds.add(id);
      if (world.deposits[id]) {
        world.deposits[id].harvested = o.harvested ?? 0;
        world.deposits[id].lastCooldown = o.lastCooldown ?? 0;
        world.deposits[id].cooldown = o.cooldownTime ? Math.max(0, o.cooldownTime - world.time) : 0;
        if (o.decayTime != null) world.deposits[id].ticksToDecay = o.decayTime - world.time;
      }
    } else if (o.type === "constructionSite") {
      world.constructionSites[id] = {
        id,
        ownerId: fromRefUserId(o.user) ?? "blue",
        pos: { x: o.x, y: o.y, roomName: o.room },
        structureType: o.structureType,
        progress: o.progress ?? 0,
        progressTotal: o.progressTotal ?? 100,
        name: o.name,
      };
    } else if (o.type === "energy") {
      const rt = o.resourceType ?? "energy";
      world.resources[id] = {
        id,
        pos: { x: o.x, y: o.y, roomName: o.room },
        resourceType: rt,
        amount: o[rt] ?? 0,
      };
    } else if (o.type === "tombstone") {
      world.tombstones[id] = {
        id,
        pos: { x: o.x, y: o.y, roomName: o.room },
        creepName: o.creepName ?? o.powerCreepName ?? id,
        creepId: o.creepId ?? o.powerCreepId ?? id,
        ownerId: fromRefUserId(o.user) ?? "blue",
        deathTime: o.deathTime ?? world.time,
        ticksToDecay: Math.max(0, (o.decayTime ?? world.time) - world.time),
        store: { ...(o.store ?? {}) },
      };
    } else if (o.type === "ruin") {
      world.ruins[id] = {
        id,
        pos: { x: o.x, y: o.y, roomName: o.room },
        structureType: o.structure?.type ?? "unknown",
        structureId: o.structure?.id ?? id,
        ownerId: fromRefUserId(o.user),
        destroyTime: o.destroyTime ?? world.time,
        ticksToDecay: Math.max(0, (o.decayTime ?? world.time) - world.time),
        store: { ...(o.store ?? {}) },
      };
    } else if (o.type === "nuke") {
      world.nukes[id] = {
        id,
        pos: { x: o.x, y: o.y, roomName: o.room },
        launchRoomName: o.launchRoomName ?? roomName,
        ownerId: fromRefUserId(o.user) ?? "blue",
        timeToLand: Math.max(0, (o.landTime ?? world.time) - world.time),
      };
      if (crossRoomNewNukeIds && o.room !== roomName) {
        crossRoomNewNukeIds.add(id);
      }
    } else if (o.type === "powerCreep") {
      seenPowerCreepIds.add(id);
      let pc: PowerCreepState | undefined = world.powerCreeps[id];
      const ownerId = fromRefUserId(o.user) ?? "blue";
      const powers: Record<number, { level: number; cooldown: number }> = {};
      if (o.powers) {
        for (const [pk, pv] of Object.entries<any>(o.powers)) {
          powers[Number(pk)] = {
            level: pv.level ?? 0,
            cooldown: pv.cooldownTime ? Math.max(0, pv.cooldownTime - world.time) : 0,
          };
        }
      }
      const nextPc: PowerCreepState = {
        id,
        name: o.name ?? id,
        ownerId,
        className: o.className ?? "operator",
        level: o.level ?? 0,
        pos: { x: o.x, y: o.y, roomName: o.room },
        hits: o.hits ?? 0,
        hitsMax: o.hitsMax ?? 1000,
        store: { ...(o.store ?? {}) },
        storeCapacity: o.storeCapacity ?? 100,
        ticksToLive: o.ageTime ? Math.max(0, o.ageTime - world.time) : 0,
        spawnCooldownTime: pc?.spawnCooldownTime ?? 0,
        powers,
        saying: o.actionLog?.say?.message,
        notifyWhenAttacked: true,
        effects: Array.isArray(o.effects)
          ? o.effects
              .filter((e: any) => e && (e.endTime ?? 0) >= world.time)
              .map((e: any) => ({
                effect: e.power ?? e.effect,
                level: e.level,
                ticksRemaining: Math.max(0, (e.endTime ?? world.time) - world.time),
              }))
          : [],
      };
      world.powerCreeps[id] = nextPc;
      if (o.interRoom && world.rooms[o.interRoom.room]) {
        interRoomMoves.push({ creepId: id, room: o.interRoom.room, x: o.interRoom.x, y: o.interRoom.y, isPowerCreep: true });
      }
    } else if (o.type === "flag") {
      // flags tracked separately
    } else {
      const ownerId = fromRefUserId(o.user);
      const s: StructureState = {
        id,
        structureType: o.type,
        ownerId,
        pos: { x: o.x, y: o.y, roomName: o.room },
        hits: o.hits ?? 0,
        hitsMax: o.hitsMax ?? 0,
        store: { energy: 0, ...(o.store ?? {}) },
        storeCapacity: o.storeCapacityResource
          ? Object.values<number>(o.storeCapacityResource).reduce((a, b) => a + (Number(b) || 0), 0)
          : (o.storeCapacity ?? 0),
        effects: Array.isArray(o.effects)
          ? o.effects
              .filter((e: any) => e && (e.endTime ?? 0) >= world.time)
              .map((e: any) => ({
                effect: e.power ?? e.effect,
                level: e.level,
                ticksRemaining: Math.max(0, (e.endTime ?? world.time) - world.time),
              }))
          : [],
        notifyWhenAttacked: true,
        name: o.name,
        level: o.level,
        progress: o.progress,
        progressTotal: o.progressTotal,
        isPublic: o.isPublic,
        isPowerEnabled: o.type === "controller" ? Boolean(o.isPowerEnabled) : undefined,
        cooldown:
          o.type === "link" || o.type === "extractor"
            ? (o.cooldown ?? 0)
            : (o.cooldownTime ? Math.max(0, o.cooldownTime - world.time) : (o.cooldown ?? 0)),
        observeRoom: o.type === "observer" ? (o.observeRoom ?? null) : undefined,
        strongholdId: o.strongholdId,
        hitsTarget: o.hitsTarget,
        templateName: o.templateName,
        strongholdBehavior: o.strongholdBehavior,
        depositType: o.depositType,
        population: o.population,
        ticksToDowngrade: o.downgradeTime ? Math.max(0, o.downgradeTime - world.time) : undefined,
        safeMode: o.safeMode ? Math.max(0, o.safeMode - world.time) : undefined,
        safeModeAvailable: o.safeModeAvailable,
        safeModeCooldown: o.safeModeCooldown ? Math.max(0, o.safeModeCooldown - world.time) : undefined,
        upgradeBlocked: o.upgradeBlocked ? Math.max(0, o.upgradeBlocked - world.time) : undefined,
        ticksToDecay: o.nextDecayTime != null ? o.nextDecayTime - world.time : undefined,
      };
      if (o.type === "lab") {
        const minKey = Object.keys(s.store).find((k) => k !== "energy" && (s.store[k] ?? 0) > 0);
        s.mineralType = minKey ?? null;
      }
      if (o.type === "controller" && o.reservation) {
        const resOwner = fromRefUserId(o.reservation.user) ?? "";
        s.reservation = {
          ownerId: resOwner,
          username: world.factions[resOwner]?.username ?? resOwner,
          ticksToEnd: Math.max(0, o.reservation.endTime - world.time),
        };
      }
      if (o.type === "controller" && o.sign) {
        s.sign = { ...o.sign };
      }
      if (o.type === "keeperLair") {
        s.ticksToSpawn = o.nextSpawnTime != null ? Math.max(0, o.nextSpawnTime - world.time) : undefined;
      }
      if (o.type === "powerBank") {
        const pAmt: number = o.store?.power ?? o.power ?? C.POWER_BANK_CAPACITY_MIN;
        s.power = pAmt;
        s.store = { power: pAmt };
        s.ticksToDecay = o.decayTime != null ? Math.max(0, o.decayTime - world.time) : undefined;
      }
      if (o.type === "portal") {
        if (o.destination) {
          s.destination = { x: o.destination.x, y: o.destination.y, roomName: o.destination.room };
        }
        s.ticksToDecay = o.decayTime != null ? o.decayTime - world.time : undefined;
      }
      if (o.type === "invaderCore") {
        s.ticksToDeploy = o.deployTime != null ? Math.max(0, o.deployTime - world.time) : undefined;
        s.ticksToDecay = o.decayTime != null ? o.decayTime - world.time : undefined;
        if (o.spawning) {
          const rem = Math.max(0, (o.spawning.spawnTime ?? world.time) - world.time);
          s.spawning = {
            name: o.spawning.name,
            needTime: o.spawning.needTime,
            remainingTime: rem,
            directions: o.spawning.directions,
            body: [],
            ownerId: ownerId ?? "Invader",
            cost: 0,
          };
        } else {
          s.spawning = null;
        }
      }
      if (o.type === "spawn" && o.spawning) {
        const rem = Math.max(0, (o.spawning.spawnTime ?? world.time) - world.time);
        s.spawning = {
          name: o.spawning.name,
          needTime: o.spawning.needTime,
          remainingTime: rem,
          directions: o.spawning.directions,
          body: [],
          ownerId: ownerId ?? "blue",
          cost: 0,
        };
        if (ownerId && world.factions[ownerId]) world.factions[ownerId].ledger.spawnBusyTicks++;
      } else if (o.type === "spawn") {
        s.spawning = null;
      }
      world.structures[id] = s;
    }
  }

  for (const oldId of prevCreepIds) {
    if (!seenCreepIds.has(oldId)) delete world.creeps[oldId];
  }
  for (const [did, d] of Object.entries(world.deposits)) {
    if (d.pos.roomName === roomName && !seenDepositIds.has(did)) delete world.deposits[did];
  }
  for (const oldPcId of prevPowerCreepIds) {
    if (!seenPowerCreepIds.has(oldPcId) && world.powerCreeps[oldPcId]) {
      world.powerCreeps[oldPcId].pos = null;
      world.powerCreeps[oldPcId].ticksToLive = 0;
    }
  }

  return interRoomMoves;
}

export function applyInterRoomMoves(world: WorldState, moves: InterRoomMove[]): void {
  for (const m of moves) {
    if (m.isPowerCreep) {
      const pc = world.powerCreeps[m.creepId];
      if (!pc) continue;
      pc.pos = { x: m.x, y: m.y, roomName: m.room };
      if (!m.isPortal) pc.exitedOnTick = world.time;
      continue;
    }
    const c = world.creeps[m.creepId];
    if (!c) continue;
    if (m.isPortal) {
      c.pos = { x: m.x, y: m.y, roomName: m.room };
      continue;
    }
    if (c.exitedOnTick === world.time - 1) {
      const f = world.factions[c.ownerId];
      if (f) f.ledger.borderBounces++;
    }
    c.pos = { x: m.x, y: m.y, roomName: m.room };
    c.exitedOnTick = world.time;
  }
}

export function diffRoomStates(
  fastWorld: WorldState,
  refObjects: Record<string, any>,
  roomName: string,
  tick: number,
  preRoomCreepIds?: Set<string>,
  tickIntents?: IntentRecord[],
): RuleDiff[] {
  const diffs: RuleDiff[] = [];
  const intentsFor = (actorId: string) =>
    tickIntents
      ? tickIntents.filter((i) => i.actorId === actorId).map((i) => ({ kind: i.kind, args: i.args }))
      : [];

  const push = (objectId: string, objectType: string, field: string, fastValue: any, refValue: any) => {
    if (fastValue === refValue) return;
    diffs.push({ roomName, tick, objectId, objectType, field, fastValue, refValue, intents: intentsFor(objectId) });
  };

  const fastCreepsById = new Map<string, CreepState>();
  for (const c of Object.values(fastWorld.creeps)) {
    fastCreepsById.set(c.id, c);
  }
  const refCreepsInRoom = Object.values(refObjects).filter((o) => o?.type === "creep");
  const seenIds = new Set<string>();

  const fastCreepsList = Object.values(fastWorld.creeps);
  for (const rc of refCreepsInRoom) {
    seenIds.add(rc._id);
    let fc = fastCreepsById.get(rc._id);
    if (!fc) {
      // Match newborn or respawned creeps inserted by referee with auto-generated IDs (e.g. "n1")
      fc = fastCreepsList.find(
        (c) => c.name === rc.name && Boolean(c.spawning) === Boolean(rc.spawning) && c.pos.roomName === roomName,
      );
      if (fc) seenIds.add(fc.id);
    }
    if (!fc) {
      diffs.push({
        roomName, tick, objectId: rc._id, objectType: "creep", field: "alive",
        fastValue: false, refValue: true, intents: intentsFor(rc._id),
      });
      continue;
    }
    const rx = rc.interRoom ? rc.interRoom.x : rc.x;
    const ry = rc.interRoom ? rc.interRoom.y : rc.y;
    const rRoom = rc.interRoom ? rc.interRoom.room : rc.room;
    push(rc._id, "creep", "pos", `${fc.pos.roomName}:${fc.pos.x},${fc.pos.y}`, `${rRoom}:${rx},${ry}`);
    push(rc._id, "creep", "hits", fc.hits, rc.hits);
    push(rc._id, "creep", "fatigue", fc.fatigue, rc.fatigue ?? 0);
    push(rc._id, "creep", "store.energy", fc.store.energy ?? 0, rc.store?.energy ?? 0);
    const fBoosts = fc.body.map((p) => p.boost ?? "").join(",");
    const rBoosts = (rc.body ?? []).map((p: any) => p.boost ?? "").join(",");
    push(rc._id, "creep", "bodyBoosts", fBoosts, rBoosts);
    push(rc._id, "creep", "storeCapacity", fc.storeCapacity, rc.storeCapacity ?? 0);
    if (!fc.spawning && !rc.spawning && rc.ageTime != null) {
      const refTtl = Math.max(0, rc.ageTime - (tick + 1));
      push(rc._id, "creep", "ticksToLive", fc.ticksToLive, refTtl);
    }
  }
  for (const c of Object.values(fastWorld.creeps)) {
    if (c.pos.roomName !== roomName || seenIds.has(c.id)) continue;
    // Ignore creeps that just entered from another room during this tick (invisible to single-room processRoom)
    if (preRoomCreepIds && !preRoomCreepIds.has(c.id) && !c.spawning) continue;
    // Ignore newborn/respawned creeps inserted by referee with auto-generated IDs when checking by name
    if (refCreepsInRoom.some((rc: any) => rc.name === c.name && Boolean(rc.spawning) === Boolean(c.spawning))) continue;
    diffs.push({
      roomName, tick, objectId: c.id, objectType: "creep", field: "alive",
      fastValue: true, refValue: false, intents: intentsFor(c.id),
    });
  }

  // PowerCreeps comparison
  const refPcsInRoom = Object.values(refObjects).filter((o: any) => o && o.type === "powerCreep");
  const seenPcIds = new Set<string>();
  for (const rpc of refPcsInRoom) {
    seenPcIds.add(rpc._id);
    const fpc = fastWorld.powerCreeps[rpc._id];
    if (!fpc || !fpc.pos) {
      diffs.push({
        roomName, tick, objectId: rpc._id, objectType: "powerCreep", field: "alive",
        fastValue: false, refValue: true, intents: intentsFor(rpc._id),
      });
      continue;
    }
    const rx = rpc.interRoom ? rpc.interRoom.x : rpc.x;
    const ry = rpc.interRoom ? rpc.interRoom.y : rpc.y;
    const rRoom = rpc.interRoom ? rpc.interRoom.room : rpc.room;
    push(rpc._id, "powerCreep", "pos", `${fpc.pos.roomName}:${fpc.pos.x},${fpc.pos.y}`, `${rRoom}:${rx},${ry}`);
    push(rpc._id, "powerCreep", "hits", fpc.hits, rpc.hits ?? 0);
    push(rpc._id, "powerCreep", "store.ops", fpc.store.ops ?? 0, rpc.store?.ops ?? 0);
    const refPcTtl = rpc.ageTime != null ? Math.max(0, rpc.ageTime - (tick + 1)) : 0;
    push(rpc._id, "powerCreep", "ticksToLive", fpc.ticksToLive, refPcTtl);
    const powerIds = new Set([
      ...Object.keys(fpc.powers ?? {}),
      ...Object.keys(rpc.powers ?? {}),
    ]);
    for (const pk of powerIds) {
      const fCd = fpc.powers?.[Number(pk)]?.cooldown ?? 0;
      const rCdTime = rpc.powers?.[pk]?.cooldownTime ?? 0;
      const rCd = rCdTime > tick + 1 ? rCdTime - (tick + 1) : 0;
      push(rpc._id, "powerCreep", `powers.${pk}.cooldown`, fCd, rCd);
    }
  }
  for (const pcId in fastWorld.powerCreeps) {
    const fpc = fastWorld.powerCreeps[pcId];
    if (!fpc.pos || fpc.pos.roomName !== roomName || seenPcIds.has(pcId)) continue;
    if (fpc.exitedOnTick === tick) continue;
    diffs.push({
      roomName, tick, objectId: pcId, objectType: "powerCreep", field: "alive",
      fastValue: true, refValue: false, intents: intentsFor(pcId),
    });
  }

  const encodeFastEffects = (effs: Array<{ effect: number; level?: number; ticksRemaining: number }> | undefined) =>
    (effs ?? [])
      .filter((e) => e.ticksRemaining > 0)
      .map((e) => `${e.effect}:${e.level ?? 1}:${e.ticksRemaining}`)
      .sort()
      .join("|");
  const encodeRefEffects = (effs: any[] | undefined) =>
    (effs ?? [])
      .filter((e: any) => e && (e.endTime ?? 0) > tick + 1)
      .map((e: any) => `${e.power ?? e.effect}:${e.level ?? 1}:${e.endTime - (tick + 1)}`)
      .sort()
      .join("|");

  const fastStructsInRoom = Object.values(fastWorld.structures).filter((s) => s.pos.roomName === roomName);
  const matchedFastStructIds = new Set<string>();
  for (const rs of Object.values(refObjects)) {
    if (
      !rs ||
      rs.type === "creep" ||
      rs.type === "source" ||
      rs.type === "mineral" ||
      rs.type === "deposit" ||
      rs.type === "constructionSite" ||
      rs.type === "energy" ||
      rs.type === "tombstone" ||
      rs.type === "ruin" ||
      rs.type === "nuke" ||
      rs.type === "powerCreep" ||
      rs.type === "flag"
    ) continue;
    let fs: StructureState | undefined = fastWorld.structures[rs._id];
    if (!fs) {
      // Match structures newly built during this tick (ref uses auto-ID like "n50", fast uses world.ids.nextId())
      fs = fastStructsInRoom.find(
        (s) => !matchedFastStructIds.has(s.id) && s.structureType === rs.type && s.pos.x === rs.x && s.pos.y === rs.y,
      );
    }
    if (!fs) {
      diffs.push({
        roomName, tick, objectId: rs._id, objectType: rs.type, field: "exists",
        fastValue: false, refValue: true, intents: intentsFor(rs._id),
      });
      continue;
    }
    matchedFastStructIds.add(fs.id);
    const hasShieldEffect = Boolean(
      (rs.effects && rs.effects.some((e: any) => (e.power ?? e.effect) === C.PWR_SHIELD)) ||
      (fs.effects && fs.effects.some((e) => e.effect === C.PWR_SHIELD)),
    );
    if (rs.hitsMax > 0 || (rs.type === "rampart" && hasShieldEffect)) {
      push(rs._id, rs.type, "hits", fs.hits, rs.hits);
    }
    if (isIndestructibleStructure({ structureType: rs.type }) && fs.hits !== 0) {
      push(rs._id, rs.type, "hits", fs.hits, undefined);
    }
    push(rs._id, rs.type, "effects", encodeFastEffects(fs.effects), encodeRefEffects(rs.effects));
    if (rs.type === "rampart") {
      push(rs._id, rs.type, "isPublic", Boolean(fs.isPublic), Boolean(rs.isPublic));
      push(rs._id, rs.type, "hitsMax", fs.hitsMax, rs.hitsMax);
      if (fastWorld.config.enableDecay && !hasShieldEffect) {
        const refTtd = rs.nextDecayTime != null ? rs.nextDecayTime - (tick + 1) : undefined;
        push(rs._id, rs.type, "ticksToDecay", fs.ticksToDecay, refTtd);
      }
    }
    if (rs.type === "controller") {
      push(rs._id, rs.type, "ownerId", fs.ownerId ?? null, fromRefUserId(rs.user) ?? null);
      push(rs._id, rs.type, "level", fs.level ?? 0, rs.level ?? 0);
      push(rs._id, rs.type, "progress", fs.progress ?? 0, rs.progress ?? 0);
      push(rs._id, rs.type, "isPowerEnabled", Boolean(fs.isPowerEnabled), Boolean(rs.isPowerEnabled));
      const refDowngrade = rs.downgradeTime != null ? Math.max(0, rs.downgradeTime - (tick + 1)) : undefined;
      if (fastWorld.config.enableDecay || (fs.ownerId && rs.user)) {
        push(rs._id, rs.type, "ticksToDowngrade", fs.ticksToDowngrade, refDowngrade);
      }
      const refUb = rs.upgradeBlocked != null && rs.upgradeBlocked > tick + 1 ? rs.upgradeBlocked - (tick + 1) : 0;
      push(rs._id, rs.type, "upgradeBlocked", fs.upgradeBlocked && fs.upgradeBlocked > 0 ? fs.upgradeBlocked : 0, refUb);
      const refSm = rs.safeMode != null && rs.safeMode > tick + 1 ? rs.safeMode - (tick + 1) : 0;
      push(rs._id, rs.type, "safeMode", fs.safeMode && fs.safeMode > 0 ? fs.safeMode : 0, refSm);
      push(rs._id, rs.type, "safeModeAvailable", fs.safeModeAvailable ?? 0, rs.safeModeAvailable ?? 0);
      const refSmc = rs.safeModeCooldown != null && rs.safeModeCooldown > tick + 1 ? rs.safeModeCooldown - (tick + 1) : 0;
      push(rs._id, rs.type, "safeModeCooldown", fs.safeModeCooldown && fs.safeModeCooldown > 0 ? fs.safeModeCooldown : 0, refSmc);
      const fResOwner = fs.reservation ? fs.reservation.ownerId : null;
      const rResOwner = rs.reservation ? (fromRefUserId(rs.reservation.user) ?? null) : null;
      push(rs._id, rs.type, "reservation.ownerId", fResOwner, rResOwner);
      const fResEnd = fs.reservation ? fs.reservation.ticksToEnd : 0;
      const rResEnd = rs.reservation ? Math.max(0, rs.reservation.endTime - (tick + 1)) : 0;
      push(rs._id, rs.type, "reservation.ticksToEnd", fResEnd, rResEnd);
    }
    if (rs.type === "keeperLair" && fastWorld.config.enableKeepers) {
      const refTts = rs.nextSpawnTime != null ? rs.nextSpawnTime - (tick + 1) : undefined;
      push(rs._id, rs.type, "ticksToSpawn", fs.ticksToSpawn, refTts);
    }
    if ((rs.type === "road" || rs.type === "container") && fastWorld.config.enableDecay) {
      const refTtd = rs.nextDecayTime != null ? rs.nextDecayTime - (tick + 1) : undefined;
      push(rs._id, rs.type, "ticksToDecay", fs.ticksToDecay, refTtd);
    }
    if (rs.type === "container") {
      push(rs._id, rs.type, "store.energy", fs.store.energy ?? 0, rs.store?.energy ?? 0);
    }
    if (rs.type === "tower" || rs.type === "spawn" || rs.type === "extension") {
      push(rs._id, rs.type, "store.energy", fs.store.energy ?? 0, rs.store?.energy ?? 0);
    }
    if (rs.type === "spawn") {
      const fSp = fs.spawning;
      const rSp = rs.spawning;
      push(rs._id, rs.type, "spawning.active", Boolean(fSp), Boolean(rSp));
      if (fSp && rSp) {
        push(rs._id, rs.type, "spawning.needTime", fSp.needTime, rSp.needTime);
        const refRem = Math.max(0, (rSp.spawnTime ?? tick + 1) - (tick + 1));
        push(rs._id, rs.type, "spawning.remainingTime", fSp.remainingTime, refRem);
      }
    }
    if (rs.type === "link") {
      push(rs._id, rs.type, "store.energy", fs.store.energy ?? 0, rs.store?.energy ?? 0);
      push(rs._id, rs.type, "cooldown", fs.cooldown ?? 0, rs.cooldown ?? 0);
    }
    if (rs.type === "lab") {
      const keys = new Set([...Object.keys(fs.store ?? {}), ...Object.keys(rs.store ?? {})]);
      for (const rk of keys) {
        push(rs._id, rs.type, `store.${rk}`, fs.store?.[rk] ?? 0, rs.store?.[rk] ?? 0);
      }
      const refCd = rs.cooldownTime != null && rs.cooldownTime > tick + 1 ? rs.cooldownTime - (tick + 1) : 0;
      push(rs._id, rs.type, "cooldown", fs.cooldown ?? 0, refCd);
    }
    if (rs.type === "terminal") {
      const keys = new Set([...Object.keys(fs.store ?? {}), ...Object.keys(rs.store ?? {})]);
      for (const rk of keys) {
        push(rs._id, rs.type, `store.${rk}`, fs.store?.[rk] ?? 0, rs.store?.[rk] ?? 0);
      }
      push(rs._id, rs.type, "storeCapacity", fs.storeCapacity ?? 0, rs.storeCapacity ?? 0);
      const refCd = rs.cooldownTime != null && rs.cooldownTime > tick + 1 ? rs.cooldownTime - (tick + 1) : 0;
      push(rs._id, rs.type, "cooldown", fs.cooldown ?? 0, refCd);
    }
    if (rs.type === "nuker") {
      push(rs._id, rs.type, "store.energy", fs.store.energy ?? 0, rs.store?.energy ?? 0);
      push(rs._id, rs.type, "store.G", fs.store.G ?? 0, rs.store?.G ?? 0);
      const refCd = rs.cooldownTime != null && rs.cooldownTime > tick + 1 ? rs.cooldownTime - (tick + 1) : 0;
      push(rs._id, rs.type, "cooldown", fs.cooldown ?? 0, refCd);
    }
    if (rs.type === "extractor") {
      push(rs._id, rs.type, "cooldown", fs.cooldown ?? 0, rs.cooldown ?? 0);
    }
    if (rs.type === "factory") {
      const keys = new Set([...Object.keys(fs.store ?? {}), ...Object.keys(rs.store ?? {})]);
      for (const rk of keys) {
        push(rs._id, rs.type, `store.${rk}`, fs.store?.[rk] ?? 0, rs.store?.[rk] ?? 0);
      }
      push(rs._id, rs.type, "level", fs.level ?? 0, rs.level ?? 0);
      push(rs._id, rs.type, "storeCapacity", fs.storeCapacity ?? 0, rs.storeCapacity ?? 0);
      const refCd = rs.cooldownTime != null && rs.cooldownTime > tick + 1 ? rs.cooldownTime - (tick + 1) : 0;
      push(rs._id, rs.type, "cooldown", fs.cooldown ?? 0, refCd);
    }
    if (rs.type === "observer") {
      push(rs._id, rs.type, "observeRoom", fs.observeRoom ?? null, rs.observeRoom ?? null);
    }
    if (rs.type === "powerSpawn") {
      push(rs._id, rs.type, "store.energy", fs.store.energy ?? 0, rs.store?.energy ?? 0);
      push(rs._id, rs.type, "store.power", fs.store.power ?? 0, rs.store?.power ?? 0);
    }
    if (rs.type === "powerBank") {
      push(rs._id, rs.type, "store.power", fs.store.power ?? fs.power ?? 0, rs.store?.power ?? 0);
      if (fastWorld.config.enableDecay) {
        const refTtd = rs.decayTime != null ? rs.decayTime - (tick + 1) : undefined;
        push(rs._id, rs.type, "ticksToDecay", fs.ticksToDecay, refTtd);
      }
    }
    if (rs.type === "portal" && fastWorld.config.enableDecay && (fs.ticksToDecay !== undefined || rs.decayTime != null)) {
      const refTtd = rs.decayTime != null ? rs.decayTime - (tick + 1) : undefined;
      push(rs._id, rs.type, "ticksToDecay", fs.ticksToDecay, refTtd);
    }
    if (rs.type === "storage") {
      const keys = new Set([...Object.keys(fs.store ?? {}), ...Object.keys(rs.store ?? {})]);
      for (const rk of keys) {
        push(rs._id, rs.type, `store.${rk}`, fs.store?.[rk] ?? 0, rs.store?.[rk] ?? 0);
      }
      push(rs._id, rs.type, "storeCapacity", fs.storeCapacity ?? 0, rs.storeCapacity ?? 0);
    }
    if (rs.type === "invaderCore") {
      push(rs._id, rs.type, "level", fs.level ?? 0, rs.level ?? 0);
      const fSp = fs.spawning;
      const rSp = rs.spawning;
      push(rs._id, rs.type, "spawning.active", Boolean(fSp), Boolean(rSp));
      if (fSp && rSp) {
        const refRem = Math.max(0, (rSp.spawnTime ?? tick + 1) - (tick + 1));
        push(rs._id, rs.type, "spawning.remainingTime", fSp.remainingTime, refRem);
      }
      if (fs.ticksToDeploy !== undefined || rs.deployTime != null) {
        const refTtd = rs.deployTime != null ? Math.max(0, rs.deployTime - (tick + 1)) : undefined;
        push(rs._id, rs.type, "ticksToDeploy", fs.ticksToDeploy, refTtd);
      }
    }
  }

  // Detect extra structures that exist only in fastWorld (catches asymmetric destruction in both directions)
  for (const fs of fastStructsInRoom) {
    if (matchedFastStructIds.has(fs.id)) continue;
    diffs.push({
      roomName, tick, objectId: fs.id, objectType: fs.structureType, field: "exists",
      fastValue: true, refValue: false, intents: intentsFor(fs.id),
    });
  }

  // S4: Compare construction sites matching by ID or (x,y,structureType,ownerId)
  const fastSites = Object.values(fastWorld.constructionSites).filter((cs) => cs.pos.roomName === roomName);
  const refSites = Object.values(refObjects).filter((o: any) => o && o.type === "constructionSite");
  const matchedFastSites = new Set<string>();
  for (const rs of refSites) {
    const rOwner = fromRefUserId(rs.user) ?? "";
    let fs: ConstructionSiteState | undefined = fastWorld.constructionSites[rs._id];
    if (!fs || fs.pos.roomName !== roomName) {
      fs = fastSites.find(
        (cs) =>
          !matchedFastSites.has(cs.id) &&
          cs.pos.x === rs.x &&
          cs.pos.y === rs.y &&
          cs.structureType === rs.structureType &&
          cs.ownerId === rOwner,
      );
    }
    if (!fs) {
      diffs.push({
        roomName, tick, objectId: rs._id, objectType: "constructionSite", field: "exists",
        fastValue: false, refValue: true, intents: intentsFor(rs._id),
      });
      continue;
    }
    matchedFastSites.add(fs.id);
    push(rs._id, "constructionSite", "progress", fs.progress, rs.progress ?? 0);
    push(rs._id, "constructionSite", "progressTotal", fs.progressTotal, rs.progressTotal ?? 0);
  }
  for (const fs of fastSites) {
    if (matchedFastSites.has(fs.id)) continue;
    diffs.push({
      roomName, tick, objectId: fs.id, objectType: "constructionSite", field: "exists",
      fastValue: true, refValue: false, intents: intentsFor(fs.id),
    });
  }

  if (fastWorld.config.enableDecay) {
    const fastDrops = new Map<string, number>();
    for (const r of Object.values(fastWorld.resources)) {
      if (r.pos.roomName !== roomName || r.amount <= 0) continue;
      const k = `${roomName}:${r.pos.x},${r.pos.y}:${r.resourceType}`;
      fastDrops.set(k, (fastDrops.get(k) ?? 0) + r.amount);
    }
    const refDrops = new Map<string, number>();
    for (const o of Object.values(refObjects)) {
      if (!o || o.type !== "energy") continue;
      const rt = o.resourceType ?? "energy";
      const amt = o[rt] ?? 0;
      if (amt <= 0) continue;
      const k = `${roomName}:${o.x},${o.y}:${rt}`;
      refDrops.set(k, (refDrops.get(k) ?? 0) + amt);
    }
    const allDropKeys = new Set([...fastDrops.keys(), ...refDrops.keys()]);
    for (const k of allDropKeys) {
      const fv = fastDrops.get(k) ?? 0;
      const rv = refDrops.get(k) ?? 0;
      if (fv !== rv) {
        diffs.push({ roomName, tick, objectId: k, objectType: "energy", field: "amount", fastValue: fv, refValue: rv, intents: [] });
      }
    }
  }

  // S7 (Review 4 §2.1): Always compare tombstones (exists, deathTime, store, and ticksToDecay when
  // enableDecay is on or the tombstone was created on this tick), even when enableDecay is false.
  const fastTombs = Object.values(fastWorld.tombstones).filter((t) => t.pos.roomName === roomName);
  const refTombs = Object.values(refObjects).filter((o: any) => o && o.type === "tombstone");
  const matchedFastTombs = new Set<string>();
  for (const rt of refTombs) {
    let ft: TombstoneState | undefined = fastWorld.tombstones[rt._id];
    if (!ft || ft.pos.roomName !== roomName) {
      ft = fastTombs.find(
        (t) =>
          !matchedFastTombs.has(t.id) &&
          t.pos.x === rt.x &&
          t.pos.y === rt.y &&
          t.creepName === (rt.creepName ?? rt.powerCreepName ?? rt._id) &&
          t.deathTime === (rt.deathTime ?? tick),
      );
    }
    if (!ft) {
      diffs.push({
        roomName, tick, objectId: rt._id, objectType: "tombstone", field: "exists",
        fastValue: false, refValue: true, intents: [],
      });
      continue;
    }
    matchedFastTombs.add(ft.id);
    push(rt._id, "tombstone", "deathTime", ft.deathTime, rt.deathTime ?? tick);
    if (fastWorld.config.enableDecay || ft.deathTime === tick) {
      const refTtd = Math.max(0, (rt.decayTime ?? tick + 1) - (tick + 1));
      push(rt._id, "tombstone", "ticksToDecay", ft.ticksToDecay, refTtd);
    }
    const resKeys = new Set([...Object.keys(ft.store ?? {}), ...Object.keys(rt.store ?? {})]);
    for (const rk of resKeys) {
      push(rt._id, "tombstone", `store.${rk}`, ft.store?.[rk] ?? 0, rt.store?.[rk] ?? 0);
    }
  }
  for (const ft of fastTombs) {
    if (matchedFastTombs.has(ft.id)) continue;
    diffs.push({
      roomName, tick, objectId: ft.id, objectType: "tombstone", field: "exists",
      fastValue: true, refValue: false, intents: [],
    });
  }

  // C8: Compare ruins (verifies nuke destroys structures with NO ruins)
  const fastRuins = Object.values(fastWorld.ruins).filter((r) => r.pos.roomName === roomName);
  const refRuins = Object.values(refObjects).filter((o: any) => o && o.type === "ruin");
  const matchedFastRuins = new Set<string>();
  for (const rr of refRuins) {
    let fr: RuinState | undefined = fastWorld.ruins[rr._id];
    if (!fr || fr.pos.roomName !== roomName) {
      fr = fastRuins.find(
        (r) => !matchedFastRuins.has(r.id) && r.pos.x === rr.x && r.pos.y === rr.y && r.structureType === (rr.structure?.type ?? "unknown"),
      );
    }
    if (!fr) {
      diffs.push({ roomName, tick, objectId: rr._id, objectType: "ruin", field: "exists", fastValue: false, refValue: true, intents: [] });
      continue;
    }
    matchedFastRuins.add(fr.id);
    if (fastWorld.config.enableDecay || fr.destroyTime === tick) {
      const refTtd = Math.max(0, (rr.decayTime ?? tick + 1) - (tick + 1));
      push(rr._id, "ruin", "ticksToDecay", fr.ticksToDecay, refTtd);
    }
    const rKeys = new Set([...Object.keys(fr.store ?? {}), ...Object.keys(rr.store ?? {})]);
    for (const rk of rKeys) {
      push(rr._id, "ruin", `store.${rk}`, fr.store?.[rk] ?? 0, rr.store?.[rk] ?? 0);
    }
  }
  for (const fr of fastRuins) {
    if (matchedFastRuins.has(fr.id)) continue;
    diffs.push({ roomName, tick, objectId: fr.id, objectType: "ruin", field: "exists", fastValue: true, refValue: false, intents: [] });
  }

  // C8: Compare nukes targeting this room
  const fastNukes = Object.values(fastWorld.nukes).filter((n) => n.pos.roomName === roomName);
  const refNukes = Object.values(refObjects).filter((o: any) => o && o.type === "nuke" && o.room === roomName);
  const matchedFastNukes = new Set<string>();
  for (const rn of refNukes) {
    let fn: NukeState | undefined = fastWorld.nukes[rn._id];
    if (!fn || fn.pos.roomName !== roomName) {
      fn = fastNukes.find(
        (n) => !matchedFastNukes.has(n.id) && n.pos.x === rn.x && n.pos.y === rn.y && n.launchRoomName === rn.launchRoomName,
      );
    }
    if (!fn) {
      diffs.push({ roomName, tick, objectId: rn._id, objectType: "nuke", field: "exists", fastValue: false, refValue: true, intents: [] });
      continue;
    }
    matchedFastNukes.add(fn.id);
    const refTtl = Math.max(0, (rn.landTime ?? tick + 1) - (tick + 1));
    push(rn._id, "nuke", "timeToLand", fn.timeToLand, refTtl);
  }
  for (const fn of fastNukes) {
    if (matchedFastNukes.has(fn.id)) continue;
    diffs.push({ roomName, tick, objectId: fn.id, objectType: "nuke", field: "exists", fastValue: true, refValue: false, intents: [] });
  }

  for (const rSrc of Object.values(refObjects)) {
    if (!rSrc || rSrc.type !== "source") continue;
    const fSrc = fastWorld.sources[rSrc._id];
    if (!fSrc) continue;
    push(rSrc._id, "source", "energy", fSrc.energy, rSrc.energy);
    push(rSrc._id, "source", "energyCapacity", fSrc.energyCapacity, rSrc.energyCapacity);
    push(rSrc._id, "source", "effects", encodeFastEffects(fSrc.effects), encodeRefEffects(rSrc.effects));
    if (fSrc.regenActive || rSrc.nextRegenerationTime != null) {
      const fTtr = fSrc.regenActive ? fSrc.ticksToRegeneration : null;
      const rTtr = rSrc.nextRegenerationTime != null ? rSrc.nextRegenerationTime - (tick + 1) : null;
      push(rSrc._id, "source", "ticksToRegeneration", fTtr, rTtr);
    }
  }

  for (const rMin of Object.values(refObjects)) {
    if (!rMin || rMin.type !== "mineral") continue;
    const fMin = fastWorld.minerals[rMin._id];
    if (!fMin) continue;
    push(rMin._id, "mineral", "mineralAmount", fMin.mineralAmount, rMin.mineralAmount);
    push(rMin._id, "mineral", "effects", encodeFastEffects(fMin.effects), encodeRefEffects(rMin.effects));
    if (fMin.regenActive || rMin.nextRegenerationTime != null) {
      const fTtr = fMin.regenActive ? fMin.ticksToRegeneration : null;
      const rTtr = rMin.nextRegenerationTime != null ? rMin.nextRegenerationTime - (tick + 1) : null;
      push(rMin._id, "mineral", "ticksToRegeneration", fTtr, rTtr);
    }
  }

  const fastDeposits = Object.values(fastWorld.deposits).filter((d) => d.pos.roomName === roomName);
  const matchedFastDeposits = new Set<string>();
  for (const rDep of Object.values(refObjects)) {
    if (!rDep || rDep.type !== "deposit") continue;
    const fDep = fastWorld.deposits[rDep._id];
    if (!fDep) {
      diffs.push({ roomName, tick, objectId: rDep._id, objectType: "deposit", field: "exists", fastValue: false, refValue: true, intents: [] });
      continue;
    }
    matchedFastDeposits.add(fDep.id);
    push(rDep._id, "deposit", "harvested", fDep.harvested, rDep.harvested ?? 0);
    const refCd = rDep.cooldownTime && rDep.cooldownTime > tick + 1 ? rDep.cooldownTime - (tick + 1) : 0;
    push(rDep._id, "deposit", "cooldown", fDep.cooldown, refCd);
    if (fastWorld.config.enableDecay) {
      const refTtd = rDep.decayTime != null ? rDep.decayTime - (tick + 1) : undefined;
      push(rDep._id, "deposit", "ticksToDecay", fDep.ticksToDecay, refTtd);
    }
  }
  for (const fDep of fastDeposits) {
    if (matchedFastDeposits.has(fDep.id)) continue;
    diffs.push({ roomName, tick, objectId: fDep.id, objectType: "deposit", field: "exists", fastValue: true, refValue: false, intents: [] });
  }

  return diffs;
}
