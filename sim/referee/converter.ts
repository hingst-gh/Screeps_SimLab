// sim/referee/converter.ts — Bidirectional converter & state differ between
// Sim Lab WorldState and @screeps/engine@4.4.4 processRoom objects/intents.

import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import { encodeTerrain } from "../maps/mapGenerator.ts";
import {
  calcCreepCarryCapacity,
  type WorldState,
  type IntentRecord,
  type CreepState,
  type StructureState,
} from "../engine/worldState.ts";
import { loadReferenceEngine } from "./loadEngine.ts";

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
}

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

  const ensureUser = (uid: string | undefined) => {
    if (!uid) return;
    if (!users[uid]) {
      users[uid] = {
        _id: uid,
        username: uid === "2" ? "Invader" : uid === "3" ? "Source Keeper" : world.factions[uid]?.username ?? uid,
        gcl: 1e6,
        rooms: [roomName],
      };
    }
  };

  for (const s of Object.values(world.structures)) {
    if (s.pos.roomName !== roomName) continue;
    const uid = toRefUserId(s.ownerId);
    ensureUser(uid);
    const obj: Record<string, any> = {
      _id: s.id,
      type: s.structureType,
      room: roomName,
      x: s.pos.x,
      y: s.pos.y,
      hits: s.hits,
      hitsMax: s.hitsMax,
      store: { ...s.store },
      storeCapacity: s.storeCapacity,
      storeCapacityResource:
        s.structureType === "spawn" || s.structureType === "extension" || s.structureType === "tower" || s.structureType === "link"
          ? { energy: s.storeCapacity }
          : undefined,
    };
    if (uid) obj.user = uid;
    if (s.name) obj.name = s.name;
    if (s.structureType === "controller") {
      obj.level = s.level ?? 0;
      obj.progress = s.progress ?? 0;
      obj.progressTotal = C.CONTROLLER_LEVELS[obj.level] ?? 0;
      obj.downgradeTime = gameTime + (s.ticksToDowngrade ?? C.CONTROLLER_DOWNGRADE[obj.level] ?? 20000);
      obj.safeMode = s.safeMode && s.safeMode > 0 ? gameTime + s.safeMode : undefined;
      obj.safeModeAvailable = s.safeModeAvailable ?? 0;
      obj.safeModeCooldown = s.safeModeCooldown && s.safeModeCooldown > 0 ? gameTime + s.safeModeCooldown : undefined;
      obj.upgradeBlocked = s.upgradeBlocked && s.upgradeBlocked > 0 ? gameTime + s.upgradeBlocked : undefined;
    }
    if (s.structureType === "rampart") {
      obj.isPublic = Boolean(s.isPublic);
      obj.nextDecayTime = gameTime + (s.ticksToDecay ?? C.RAMPART_DECAY_TIME);
    }
    if (s.structureType === "road" || s.structureType === "container") {
      obj.nextDecayTime = gameTime + (s.ticksToDecay ?? 100);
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
    if (s.structureType === "link" || s.structureType === "terminal" || s.structureType === "lab" || s.structureType === "factory" || s.structureType === "extractor") {
      obj.cooldown = s.cooldown ?? 0;
      obj.cooldownTime = (s.cooldown ?? 0) > 0 ? gameTime + (s.cooldown ?? 0) : 0;
    }
    if (s.structureType === "keeperLair") {
      obj.nextSpawnTime = s.ticksToSpawn !== undefined ? gameTime + s.ticksToSpawn : undefined;
    }
    roomObjects[s.id] = obj;
  }

  for (const src of Object.values(world.sources)) {
    if (src.pos.roomName !== roomName) continue;
    roomObjects[src.id] = {
      _id: src.id,
      type: "source",
      room: roomName,
      x: src.pos.x,
      y: src.pos.y,
      energy: src.energy,
      energyCapacity: src.energyCapacity,
      ticksToRegeneration: src.ticksToRegeneration,
      nextRegenerationTime: gameTime + src.ticksToRegeneration,
      invaderHarvested: 0,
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
      ageTime: gameTime + c.ticksToLive,
      spawning: c.spawning,
      actionLog: {},
    };
  }

  const userIntents: Record<string, { objects: Record<string, Record<string, any>> }> = {};
  const addObjIntent = (factionId: string, actorId: string, name: string, data: Record<string, any>) => {
    const uid = toRefUserId(factionId);
    if (!uid) return;
    ensureUser(uid);
    if (!userIntents[uid]) userIntents[uid] = { objects: {} };
    if (!userIntents[uid].objects[actorId]) userIntents[uid].objects[actorId] = {};
    userIntents[uid].objects[actorId][name] = data;
  };

  for (const it of intents) {
    const actor = roomObjects[it.actorId];
    if (!actor) continue;
    switch (it.kind) {
      case "move":
        addObjIntent(it.factionId, it.actorId, "move", { direction: it.args.direction });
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
      case "pull":
        addObjIntent(it.factionId, it.actorId, "pull", { id: it.args.targetId });
        break;
    }
  }

  return {
    roomObjects,
    users,
    roomTerrain: [{ terrain: room ? encodeTerrain(room.terrain) : "0".repeat(2500) }],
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
  const payload = worldRoomToEnginePayload(world, roomName, intents);
  eng.driver.resetWorld(payload.roomObjects);
  await eng.processRoom(roomName, payload);
  return eng.driver.world.objects;
}

export function applyRefereeObjectsToWorld(
  world: WorldState,
  roomName: string,
  refObjects: Record<string, any>,
): void {
  for (const [id, c] of Object.entries(world.creeps)) {
    if (c.pos.roomName === roomName) delete world.creeps[id];
  }
  for (const [id, s] of Object.entries(world.structures)) {
    if (s.pos.roomName === roomName) delete world.structures[id];
  }
  for (const [id, cs] of Object.entries(world.constructionSites)) {
    if (cs.pos.roomName === roomName) delete world.constructionSites[id];
  }
  for (const [id, r] of Object.entries(world.resources)) {
    if (r.pos.roomName === roomName) delete world.resources[id];
  }

  for (const [id, o] of Object.entries(refObjects)) {
    if (!o) continue;
    if (o.type === "creep") {
      const pos = o.interRoom
        ? { x: o.interRoom.x, y: o.interRoom.y, roomName: o.interRoom.room }
        : { x: o.x, y: o.y, roomName: o.room };
      const body = (o.body ?? []).map((p: any) => ({ type: p.type, hits: p.hits, boost: p.boost }));
      const creep: CreepState = {
        id,
        name: o.name ?? id,
        ownerId: fromRefUserId(o.user) ?? "blue",
        pos,
        body,
        hits: o.hits,
        hitsMax: o.hitsMax,
        fatigue: o.fatigue ?? 0,
        store: { energy: 0, ...(o.store ?? {}) },
        storeCapacity: calcCreepCarryCapacity(body),
        ticksToLive: Math.max(0, (o.ageTime ?? world.time + 1500) - world.time),
        spawning: Boolean(o.spawning),
        notifyWhenAttacked: true,
        effects: [],
      };
      world.creeps[id] = creep;
    } else if (o.type === "source") {
      if (world.sources[id]) {
        world.sources[id].energy = o.energy;
        if (o.ticksToRegeneration !== undefined) world.sources[id].ticksToRegeneration = o.ticksToRegeneration;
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
    } else if (o.type === "tombstone" || o.type === "ruin" || o.type === "flag") {
      // handled cleanly
    } else {
      const s: StructureState = {
        id,
        structureType: o.type,
        ownerId: fromRefUserId(o.user),
        pos: { x: o.x, y: o.y, roomName: o.room },
        hits: o.hits ?? 0,
        hitsMax: o.hitsMax ?? 0,
        store: { energy: 0, ...(o.store ?? {}) },
        storeCapacity: o.storeCapacity ?? 0,
        effects: [],
        notifyWhenAttacked: true,
        name: o.name,
        level: o.level,
        progress: o.progress,
        progressTotal: o.progressTotal,
        isPublic: o.isPublic,
        cooldown: o.cooldown,
        ticksToDowngrade: o.downgradeTime ? Math.max(0, o.downgradeTime - world.time) : undefined,
      };
      world.structures[id] = s;
    }
  }
}

export function diffRoomStates(
  fastWorld: WorldState,
  refObjects: Record<string, any>,
  roomName: string,
  tick: number,
): RuleDiff[] {
  const diffs: RuleDiff[] = [];
  const push = (objectId: string, objectType: string, field: string, fastValue: any, refValue: any) => {
    if (fastValue === refValue) return;
    diffs.push({ roomName, tick, objectId, objectType, field, fastValue, refValue });
  };

  const fastCreepsById = new Map<string, CreepState>();
  for (const c of Object.values(fastWorld.creeps)) {
    fastCreepsById.set(c.id, c);
  }
  const refCreepsInRoom = Object.values(refObjects).filter((o) => o?.type === "creep");
  const seenIds = new Set<string>();

  for (const rc of refCreepsInRoom) {
    seenIds.add(rc._id);
    const fc = fastCreepsById.get(rc._id);
    if (!fc) {
      diffs.push({ roomName, tick, objectId: rc._id, objectType: "creep", field: "alive", fastValue: false, refValue: true });
      continue;
    }
    const rx = rc.interRoom ? rc.interRoom.x : rc.x;
    const ry = rc.interRoom ? rc.interRoom.y : rc.y;
    const rRoom = rc.interRoom ? rc.interRoom.room : rc.room;
    push(rc._id, "creep", "pos", `${fc.pos.roomName}:${fc.pos.x},${fc.pos.y}`, `${rRoom}:${rx},${ry}`);
    push(rc._id, "creep", "hits", fc.hits, rc.hits);
    push(rc._id, "creep", "fatigue", fc.fatigue, rc.fatigue ?? 0);
    push(rc._id, "creep", "store.energy", fc.store.energy ?? 0, rc.store?.energy ?? 0);
  }
  for (const c of Object.values(fastWorld.creeps)) {
    if (c.pos.roomName === roomName && !seenIds.has(c.id)) {
      diffs.push({ roomName, tick, objectId: c.id, objectType: "creep", field: "alive", fastValue: true, refValue: false });
    }
  }

  for (const rs of Object.values(refObjects)) {
    if (!rs || rs.type === "creep" || rs.type === "source" || rs.type === "constructionSite" || rs.type === "energy" || rs.type === "tombstone" || rs.type === "ruin" || rs.type === "flag") continue;
    const fs = fastWorld.structures[rs._id];
    if (!fs) {
      diffs.push({ roomName, tick, objectId: rs._id, objectType: rs.type, field: "exists", fastValue: false, refValue: true });
      continue;
    }
    if (rs.hitsMax > 0) push(rs._id, rs.type, "hits", fs.hits, rs.hits);
    if (rs.type === "rampart") push(rs._id, rs.type, "isPublic", Boolean(fs.isPublic), Boolean(rs.isPublic));
    if (rs.type === "controller") {
      push(rs._id, rs.type, "level", fs.level ?? 0, rs.level ?? 0);
      push(rs._id, rs.type, "progress", fs.progress ?? 0, rs.progress ?? 0);
    }
    if (rs.type === "tower" || rs.type === "spawn" || rs.type === "extension") {
      push(rs._id, rs.type, "store.energy", fs.store.energy ?? 0, rs.store?.energy ?? 0);
    }
  }

  for (const rSrc of Object.values(refObjects)) {
    if (!rSrc || rSrc.type !== "source") continue;
    const fSrc = fastWorld.sources[rSrc._id];
    if (fSrc) push(rSrc._id, "source", "energy", fSrc.energy, rSrc.energy);
  }

  return diffs;
}
