// sim/engine/tickResolver.ts — Spatially indexed deterministic Screeps tick resolver.
// Verified against @screeps/engine@4.4.4 via sim/referee/fuzzer.ts.
// Implements all Must rules: C1, C2, M1, M2, M3, M4, M5, M6, M7, S2, L3.

import { SCREEPS_CONSTANTS as C } from "./constants.ts";
import { DIRECTION_DELTAS, getAdjacentRoomName, getRoomLinearDistance, posRange } from "./coords.ts";
import { SpatialIndex } from "./spatialIndex.ts";
import {
  addStore,
  applyDamageToCreep,
  applyHealToCreep,
  calcActiveBodyparts,
  calcBodyCost,
  calcCreepCarryCapacity,
  calcPartBoostMultiplier,
  getStructureMaxHits,
  getStructureStoreCapacity,
  isFriendly,
  removeStore,
  spawnCreepRecord,
  sumStore,
  type WorldState,
  type IntentRecord,
  type CreepState,
  type PowerCreepState,
  type StructureState,
} from "./worldState.ts";
import { emitNpcIntents, tickEnvironmentAndNpcs } from "./npcAi.ts";

const OBSTACLE_SET = new Set<string>(C.OBSTACLE_OBJECT_TYPES);
const sharedIndex = new SpatialIndex();

// Test-only mutation switch used exclusively by the fuzzer self-test in sim/tests/rules.test.ts.
export type TestMutation = "none" | "no_hitback" | "per_creep_l3" | "delayed_border";
let activeTestMutation: TestMutation = "none";

export function setTestMutation(m: TestMutation): void {
  activeTestMutation = m;
}

export function getLastSpatialIndex(): SpatialIndex {
  return sharedIndex;
}

export function computeFactionVision(world: WorldState, factionId: string): Set<string> {
  const visible = new Set<string>();
  const faction = world.factions[factionId];
  if (!faction) return visible;

  for (const c of Object.values(world.creeps)) {
    if (c.ownerId === factionId) visible.add(c.pos.roomName);
  }
  for (const pc of Object.values(world.powerCreeps)) {
    if (pc.ownerId === factionId && pc.pos) visible.add(pc.pos.roomName);
  }
  for (const s of Object.values(world.structures)) {
    if (s.ownerId === factionId) visible.add(s.pos.roomName);
  }
  for (const f of Object.values(world.flags)) {
    if (f.ownerId === factionId) visible.add(f.pos.roomName);
  }
  for (const rn of faction.observedRoomsNextTick) {
    if (world.rooms[rn]) visible.add(rn);
  }
  faction.observedRoomsNextTick.clear();
  return visible;
}

function isAtEdge(x: number, y: number): boolean {
  return x === 0 || x === 49 || y === 0 || y === 49;
}

function logEvent(
  world: WorldState,
  roomName: string,
  event: number,
  objectId: string,
  data: Record<string, any>,
): void {
  const room = world.rooms[roomName];
  if (!room) return;
  if (room.eventLog.length < 300) {
    room.eventLog.push({ event, objectId, data });
  }
}

function dropResource(
  world: WorldState,
  idx: SpatialIndex,
  pos: { x: number; y: number; roomName: string },
  res: string,
  amount: number,
  createdIds?: Set<string>,
): void {
  if (amount <= 0) return;
  const atTile = idx.getResourcesAt(pos.roomName, pos.x, pos.y);
  const existing = atTile.find((r) => r.resourceType === res && world.resources[r.id] && r.amount > 0);
  if (existing) {
    existing.amount += amount;
    return;
  }
  const id = world.ids.nextId();
  const rec = { id, pos: { ...pos }, resourceType: res, amount };
  world.resources[id] = rec;
  idx.addResource(rec);
  if (createdIds) createdIds.add(id);
}

function getRoomSafeModeOwner(idx: SpatialIndex, roomName: string): string | null {
  const ctrl = idx.controllersByRoom.get(roomName);
  if (ctrl && ctrl.safeMode && ctrl.safeMode > 0 && ctrl.ownerId) return ctrl.ownerId;
  return null;
}

function getEffectLevel(effects: Array<{ effect: number; level?: number }>, effectId: number): number {
  for (let i = 0; i < effects.length; i++) {
    if (effects[i].effect === effectId) return effects[i].level ?? 1;
  }
  return 0;
}

function towerRangeFactor(dist: number, optimal: number, falloffRange: number, falloff: number): number {
  if (dist <= optimal) return 1;
  const clamped = Math.min(falloffRange, dist);
  return 1 - falloff * ((clamped - optimal) / (falloffRange - optimal));
}

function calcCarryWeight(c: CreepState): number {
  let totalCarry = sumStore(c.store);
  let weight = 0;
  for (let i = c.body.length - 1; i >= 0 && totalCarry > 0; i--) {
    const part = c.body[i];
    if (part.type !== C.CARRY || part.hits <= 0) continue;
    const boost = part.boost ? C.BOOSTS.carry?.[part.boost]?.capacity ?? 1 : 1;
    totalCarry -= Math.min(totalCarry, C.CARRY_CAPACITY * boost);
    weight++;
  }
  return weight;
}

function calcCreepWeightParts(c: CreepState): number {
  let w = 0;
  for (let i = 0; i < c.body.length; i++) {
    const p = c.body[i];
    if (p.type !== C.MOVE && p.type !== C.CARRY) w++;
  }
  return w + calcCarryWeight(c);
}

// Exact mutually exclusive action priority table from @screeps/engine creeps/intents.js:3-13
const ACTION_OVERRIDDEN_BY: Record<string, string[]> = {
  ranged_heal: ["heal"],
  attack_controller: ["ranged_heal", "heal"],
  dismantle: ["attack_controller", "ranged_heal", "heal"],
  repair: ["dismantle", "attack_controller", "ranged_heal", "heal"],
  build: ["repair", "dismantle", "attack_controller", "ranged_heal", "heal"],
  attack: ["build", "repair", "dismantle", "attack_controller", "ranged_heal", "heal"],
  harvest: ["attack", "build", "repair", "dismantle", "attack_controller", "ranged_heal", "heal"],
  ranged_mass_attack: ["build", "repair", "ranged_heal"],
  ranged_attack: ["ranged_mass_attack", "build", "repair", "ranged_heal"],
};

function arbitrateIntents(intents: IntentRecord[]): IntentRecord[] {
  const byCreepKind = new Map<string, Map<string, IntentRecord>>();
  const other: IntentRecord[] = [];

  for (let i = 0; i < intents.length; i++) {
    const intent = intents[i];
    const k = intent.kind;
    if (
      k === "move" || k === "move_follow" || k === "pull" || k === "say" || k === "suicide" ||
      k === "transfer" || k === "withdraw" || k === "pickup" || k === "drop" ||
      k === "upgrade_controller" || k === "claim_controller" || k === "reserve_controller" ||
      k === "sign_controller" || k === "generate_safe_mode" || k === "harvest" ||
      k === "attack" || k === "build" || k === "repair" || k === "dismantle" ||
      k === "attack_controller" || k === "heal" || k === "ranged_heal" ||
      k === "ranged_attack" || k === "ranged_mass_attack"
    ) {
      let slots = byCreepKind.get(intent.actorId);
      if (!slots) { slots = new Map(); byCreepKind.set(intent.actorId, slots); }
      const slot = k === "move_follow" ? "move" : k;
      slots.set(slot, intent);
    } else {
      other.push(intent);
    }
  }

  const out: IntentRecord[] = [...other];
  for (const slots of byCreepKind.values()) {
    for (const [k, intent] of slots.entries()) {
      const blockers = ACTION_OVERRIDDEN_BY[k];
      if (blockers && blockers.some((b) => slots.has(b))) continue;
      out.push(intent);
    }
  }
  out.sort((a, b) => a.seq - b.seq);
  return out;
}

export function resolveTick(world: WorldState, skipNpcAi = false): void {
  world.lastBeams = [];
  for (const room of Object.values(world.rooms)) {
    room.eventLog = [];
  }

  if (!skipNpcAi) emitNpcIntents(world);

  const idx = sharedIndex;
  idx.rebuild(world);

  const intents = arbitrateIntents(world.intents);
  world.intents = [];

  // Record orders count per faction
  for (let i = 0; i < intents.length; i++) {
    const f = world.factions[intents[i].factionId];
    if (f) f.ledger.ordersCount++;
  }

  // ── 1. Pre-movement intents: setPublic (S2), flags, sites, say, suicide ─
  // Per @screeps/engine set-public.js + @screeps/driver bulk.update (mutates in place),
  // setPublic takes effect BEFORE movement.check().
  for (let i = 0; i < intents.length; i++) {
    const it = intents[i];
    if (it.kind === "rampart_set_public") {
      const s = world.structures[it.actorId];
      if (s && s.ownerId === it.factionId && s.structureType === "rampart") {
        s.isPublic = Boolean(it.args.isPublic);
      }
    } else if (it.kind === "say") {
      const c = world.creeps[it.actorId];
      if (c && c.ownerId === it.factionId) c.saying = it.args.message;
    } else if (it.kind === "pc_say") {
      const pc = world.powerCreeps[it.actorId];
      if (pc && pc.ownerId === it.factionId) pc.saying = it.args.message;
    } else if (it.kind === "create_site") {
      const room = world.rooms[it.actorId];
      if (!room) continue;
      const { x, y, structureType, name } = it.args;
      const cost = C.CONSTRUCTION_COST[structureType];
      if (!cost) continue;
      const id = world.ids.nextId();
      world.constructionSites[id] = {
        id,
        ownerId: it.factionId,
        pos: { x, y, roomName: room.name },
        structureType,
        progress: 0,
        progressTotal: cost,
        name,
      };
    } else if (it.kind === "remove_site") {
      const cs = world.constructionSites[it.actorId];
      if (cs && cs.ownerId === it.factionId) delete world.constructionSites[it.actorId];
    } else if (it.kind === "create_flag") {
      const key = `${it.factionId}:${it.args.name}`;
      if (!world.flags[key]) {
        world.flags[key] = {
          id: world.ids.nextId(),
          name: it.args.name,
          ownerId: it.factionId,
          pos: { x: it.args.x, y: it.args.y, roomName: it.actorId },
          color: it.args.color ?? C.COLOR_WHITE,
          secondaryColor: it.args.secondaryColor ?? C.COLOR_WHITE,
        };
      }
    } else if (it.kind === "remove_flag") {
      delete world.flags[`${it.factionId}:${it.actorId}`];
    } else if (it.kind === "flag_color") {
      const f = world.flags[`${it.factionId}:${it.actorId}`];
      if (f) { f.color = it.args.color; f.secondaryColor = it.args.secondaryColor; }
    } else if (it.kind === "flag_pos") {
      const f = world.flags[`${it.factionId}:${it.actorId}`];
      if (f && it.args.pos) f.pos = { ...it.args.pos };
    } else if (it.kind === "structure_destroy") {
      const s = world.structures[it.actorId];
      if (s && (s.ownerId === it.factionId || s.structureType === "road" || s.structureType === "container")) {
        idx.removeStructure(s);
        delete world.structures[it.actorId];
      }
    } else if (it.kind === "suicide") {
      const c = world.creeps[it.actorId];
      if (c && c.ownerId === it.factionId) killCreep(world, c);
    } else if (it.kind === "pc_suicide") {
      const pc = world.powerCreeps[it.actorId];
      if (pc && pc.ownerId === it.factionId && pc.pos) {
        pc.pos = null;
        pc.ticksToLive = 0;
        pc.spawnCooldownTime = world.time + 1000;
      }
    }
  }

  // Snapshot start-of-tick positions before movement so M1/M2 border crossing checks old pos!
  const startPos = new Map<string, { x: number; y: number; roomName: string }>();
  for (const c of Object.values(world.creeps)) {
    if (!c.spawning) startPos.set(c.id, { x: c.pos.x, y: c.pos.y, roomName: c.pos.roomName });
  }
  for (const pc of Object.values(world.powerCreeps)) {
    if (pc.pos) startPos.set(pc.id, { x: pc.pos.x, y: pc.pos.y, roomName: pc.pos.roomName });
  }

  // ── 2 & 3. Unified per-faction, per-actor Spawn + Logistics + Combat + Work + move.add check
  //           (processor.js:242 + creeps/intents.js:15 + creeps/move.js:40):
  //           Mirror intents.users[userId].objects[actorId] insertion order; within each creep,
  //           run drop/transfer/withdraw/pickup -> heal/rangedHeal/dismantle/attack/harvest
  //           -> move.checkAdd -> repair/build/rangedMassAttack/rangedAttack/etc.
  const canEnterTileForMoveAdd = (roomName: string, x: number, y: number, ownerId: string, kind: "creep" | "pc"): boolean => {
    const structs = idx.getStructuresAt(roomName, x, y);
    for (let j = 0; j < structs.length; j++) {
      const s = structs[j];
      if (!world.structures[s.id]) continue;
      if (s.structureType === "road") continue;
      if (s.structureType === "rampart") {
        if (!s.isPublic && !isFriendly(world, s.ownerId, ownerId)) return false;
      } else if (OBSTACLE_SET.has(s.structureType)) {
        return false;
      } else if (kind === "pc" && s.structureType === "portal" && s.destination?.roomName && !world.rooms[s.destination.roomName]) {
        return false;
      }
    }
    return true;
  };
  const rejectedMoveIds = new Set<IntentRecord>();
  const pendingCombat = { creepDamage: new Map<string, number>(), creepHeal: new Map<string, number>() };
  const factionActorGroups = new Map<string, Map<string, IntentRecord[]>>();
  const LOGISTICS_KINDS = new Set(["drop", "transfer", "withdraw", "pickup", "pc_drop", "pc_transfer", "pc_withdraw", "pc_pickup"]);
  const PRE_MOVE_COMBAT_KINDS = new Set(["heal", "ranged_heal", "attack", "tower_attack", "tower_heal", "tower_repair"]);
  const POST_MOVE_COMBAT_KINDS = new Set(["ranged_mass_attack", "ranged_attack"]);
  const PRE_MOVE_WORK_KINDS = new Set(["dismantle", "harvest"]);
  const POST_MOVE_WORK_KINDS = new Set(["repair", "build", "upgrade_controller", "claim_controller", "reserve_controller", "attack_controller", "sign_controller", "generate_safe_mode"]);
  const MOVE_ADD_KINDS = new Set(["move", "move_follow", "pc_move"]);
  for (let i = 0; i < intents.length; i++) {
    const it = intents[i];
    // Touch faction key for ANY intent so user iteration order matches
    // converter.ts userIntents[uid] insertion order in @screeps/engine processor.js.
    let actorMap = factionActorGroups.get(it.factionId);
    if (!actorMap) { actorMap = new Map(); factionActorGroups.set(it.factionId, actorMap); }
    if (
      it.kind === "spawn_creep" ||
      LOGISTICS_KINDS.has(it.kind) ||
      PRE_MOVE_COMBAT_KINDS.has(it.kind) ||
      POST_MOVE_COMBAT_KINDS.has(it.kind) ||
      PRE_MOVE_WORK_KINDS.has(it.kind) ||
      POST_MOVE_WORK_KINDS.has(it.kind) ||
      MOVE_ADD_KINDS.has(it.kind)
    ) {
      let arr = actorMap.get(it.actorId);
      if (!arr) { arr = []; actorMap.set(it.actorId, arr); }
      arr.push(it);
    }
  }
  const upgradedPerController = new Map<string, number>();
  for (const actorMap of factionActorGroups.values()) {
    for (const arr of actorMap.values()) {
      const logi: IntentRecord[] = [];
      const preCombat: IntentRecord[] = [];
      const postCombat: IntentRecord[] = [];
      const preWork: IntentRecord[] = [];
      const postWork: IntentRecord[] = [];
      const moves: IntentRecord[] = [];
      for (let i = 0; i < arr.length; i++) {
        const it = arr[i];
        if (it.kind === "spawn_creep") {
          const sp = world.structures[it.actorId];
          if (!sp || sp.structureType !== "spawn" || sp.ownerId !== it.factionId || sp.spawning) continue;
          const body: string[] = it.args.body;
          const cost = calcBodyCost(body);
          const roomStructs = idx.structuresByRoom.get(sp.pos.roomName) ?? [];
          const pool = roomStructs.filter(
            (s) => s.ownerId === it.factionId && (s.structureType === "spawn" || s.structureType === "extension"),
          );
          let avail = 0;
          for (const s of pool) avail += s.store.energy ?? 0;
          if (avail < cost) continue;
          let rem = cost;
          for (const s of pool) {
            if (rem <= 0) break;
            rem -= removeStore(s.store, "energy", rem);
          }
          const opLvl = getEffectLevel(sp.effects, C.PWR_OPERATE_SPAWN);
          const speedMult = opLvl > 0 ? C.POWER_INFO[C.PWR_OPERATE_SPAWN].effect?.[opLvl - 1] ?? 1 : 1;
          const needTime = Math.max(1, Math.round(body.length * C.CREEP_SPAWN_TIME * speedMult));
          sp.spawning = { name: it.args.name, needTime, remainingTime: needTime, directions: it.args.directions, body, ownerId: it.factionId, cost };
          const f = world.factions[it.factionId];
          if (f) { f.ledger.bodyEnergyCost += cost; f.ledger.creepsSpawned++; }
          spawnCreepRecord(world, { name: it.args.name, ownerId: it.factionId, pos: { ...sp.pos }, body, spawning: true });
        } else if (LOGISTICS_KINDS.has(it.kind)) {
          logi.push(it);
        } else if (PRE_MOVE_COMBAT_KINDS.has(it.kind)) {
          preCombat.push(it);
        } else if (POST_MOVE_COMBAT_KINDS.has(it.kind)) {
          postCombat.push(it);
        } else if (PRE_MOVE_WORK_KINDS.has(it.kind)) {
          preWork.push(it);
        } else if (MOVE_ADD_KINDS.has(it.kind)) {
          moves.push(it);
        } else {
          postWork.push(it);
        }
      }
      if (logi.length > 0) resolveLogistics(world, idx, logi);
      if (preCombat.length > 0) resolveCombatAndTowers(world, idx, preCombat, pendingCombat);
      if (preWork.length > 0) resolveWork(world, idx, preWork, upgradedPerController);
      // Evaluate creeps/move.js:40 obstacle/private-rampart check at the exact point `move` runs in creeps/intents.js:15!
      for (let i = 0; i < moves.length; i++) {
        const it = moves[i];
        const actor = it.kind === "pc_move" ? world.powerCreeps[it.actorId] : world.creeps[it.actorId];
        if (!actor || !actor.pos || actor.ownerId !== it.factionId) continue;
        if (it.kind !== "pc_move" && (actor as CreepState).spawning) continue;
        let tx = actor.pos.x;
        let ty = actor.pos.y;
        if (it.kind === "move_follow") {
          const target = world.creeps[it.args.targetId];
          if (!target || target.pos.roomName !== actor.pos.roomName || posRange(actor.pos.x, actor.pos.y, target.pos.x, target.pos.y) !== 1) {
            rejectedMoveIds.add(it);
            continue;
          }
          tx = target.pos.x;
          ty = target.pos.y;
        } else {
          const delta = DIRECTION_DELTAS[it.args.direction];
          if (!delta) { rejectedMoveIds.add(it); continue; }
          tx = actor.pos.x + delta[0];
          ty = actor.pos.y + delta[1];
          if (tx < 0 || tx > 49 || ty < 0 || ty > 49) { rejectedMoveIds.add(it); continue; }
        }
        if (!canEnterTileForMoveAdd(actor.pos.roomName, tx, ty, actor.ownerId, it.kind === "pc_move" ? "pc" : "creep")) {
          rejectedMoveIds.add(it);
        }
      }
      if (postWork.length > 0) resolveWork(world, idx, postWork, upgradedPerController);
      if (postCombat.length > 0) resolveCombatAndTowers(world, idx, postCombat, pendingCombat);
    }
  }

  // ── 4. Movement Resolution (M1, M2, M3, M5, M6, M7, M8) ──────────────────
  const tickPhaseNewResources = new Set<string>();
  const moveFilteredIntents = rejectedMoveIds.size > 0 ? intents.filter((it) => !rejectedMoveIds.has(it)) : intents;
  const busyDestKeys = resolveMovement(world, idx, moveFilteredIntents, startPos, tickPhaseNewResources);

  // ── 6. Structures, Market, PowerCreeps, Nukes (C7, M9) ───────────────────
  resolveStructuresAndPowers(world, idx, intents, busyDestKeys);

  // ── 7. Apply queued creep damage/heal/death + Environment & NPCs ─────────
  applyCreepDamageAndHeal(world, idx, pendingCombat.creepDamage, pendingCombat.creepHeal, tickPhaseNewResources);
  tickEnvironmentAndNpcs(world, tickPhaseNewResources);

  // ── 8. Advance World Clock & Reset rawMemory flags ───────────────────────
  world.time += 1;
  for (const f of Object.values(world.factions)) {
    f.rawMemorySetThisTick = false;
  }
}

function isTileBlockedForCreep(
  world: WorldState,
  idx: SpatialIndex,
  roomName: string,
  x: number,
  y: number,
  moverOwnerId: string,
  movingIds: Map<string, { x: number; y: number }>,
): boolean {
  const room = world.rooms[roomName];
  if (!room || x < 0 || x >= 50 || y < 0 || y >= 50) return true;

  // M7: block exit tiles whose neighboring room does not exist
  if (isAtEdge(x, y)) {
    const dir = y === 0 ? 1 : x === 49 ? 3 : y === 49 ? 5 : 7;
    const adj = getAdjacentRoomName(roomName, dir);
    if (!adj || !world.rooms[adj]) return true;
  }

  if (idx.hasNaturalObstacleAt(roomName, x, y)) return true;

  const structs = idx.getStructuresAt(roomName, x, y);
  let hasRoad = false;
  for (let i = 0; i < structs.length; i++) {
    const s = structs[i];
    if (s.structureType === "road") {
      hasRoad = true;
    } else if (s.structureType === "rampart") {
      // M7 / S2: other players' private ramparts block movement
      if (!s.isPublic && !isFriendly(world, s.ownerId, moverOwnerId)) return true;
    } else if (OBSTACLE_SET.has(s.structureType)) {
      return true;
    }
  }

  // M7: mover's own construction sites of non-walkable structure types block movement
  const sites = idx.getSitesAt(roomName, x, y);
  for (let i = 0; i < sites.length; i++) {
    const cs = sites[i];
    if (cs.ownerId === moverOwnerId && OBSTACLE_SET.has(cs.structureType)) return true;
  }

  // Non-moving creep / powerCreep occupant
  const occ = idx.getOccupantAt(roomName, x, y);
  if (occ && !movingIds.has(occ.id)) {
    const safeOwner = getRoomSafeModeOwner(idx, roomName);
    if (!(safeOwner && safeOwner === moverOwnerId && occ.ownerId !== moverOwnerId)) {
      return true;
    }
  }

  if ((room.terrain[y * 50 + x] & 1) !== 0 && !hasRoad) return true;
  return false;
}

function resolveMovement(
  world: WorldState,
  idx: SpatialIndex,
  intents: IntentRecord[],
  startPos: Map<string, { x: number; y: number; roomName: string }>,
  newResources?: Set<string>,
): Set<string> {
  // Pull pairs: puller -> target
  const pulledBy = new Map<string, string>(); // targetId -> pullerId
  const pulling = new Map<string, string>(); // pullerId -> targetId
  for (let i = 0; i < intents.length; i++) {
    const it = intents[i];
    if (it.kind !== "pull") continue;
    const puller = world.creeps[it.actorId];
    const target = world.creeps[it.args.targetId];
    if (!puller || !target || puller.spawning || target.spawning) continue;
    if (puller.pos.roomName !== target.pos.roomName) continue;
    if (posRange(puller.pos.x, puller.pos.y, target.pos.x, target.pos.y) > 1) continue;
    // Prevent pull cycles
    let cur: string | undefined = target.id;
    let cyclic = false;
    while (cur) {
      if (cur === puller.id) { cyclic = true; break; }
      cur = pulling.get(cur);
    }
    if (!cyclic) {
      pulling.set(puller.id, target.id);
      pulledBy.set(target.id, puller.id);
    }
  }

  interface MoveCandidate {
    kind: "creep" | "pc";
    actor: CreepState | PowerCreepState;
    fromX: number;
    fromY: number;
    roomName: string;
    toX: number;
    toY: number;
  }

  const destBuckets = new Map<string, MoveCandidate[]>();
  const affectedCnt = new Map<string, number>();

  const addCandidate = (cand: MoveCandidate) => {
    const destKey = `${cand.roomName}:${cand.toX}:${cand.toY}`;
    let list = destBuckets.get(destKey);
    if (!list) { list = []; destBuckets.set(destKey, list); }
    list.push(cand);
    affectedCnt.set(destKey, (affectedCnt.get(destKey) ?? 0) + 1);
  };

  const canEnterTileForAdd = (roomName: string, x: number, y: number, ownerId: string, kind: "creep" | "pc"): boolean => {
    const structs = idx.getStructuresAt(roomName, x, y);
    for (let j = 0; j < structs.length; j++) {
      const s = structs[j];
      if (s.structureType === "road") continue;
      if (s.structureType === "rampart") {
        if (!s.isPublic && !isFriendly(world, s.ownerId, ownerId)) return false;
      } else if (OBSTACLE_SET.has(s.structureType)) {
        return false;
      } else if (kind === "pc" && s.structureType === "portal" && s.destination?.roomName && !world.rooms[s.destination.roomName]) {
        return false;
      }
    }
    return true;
  };

  for (let i = 0; i < intents.length; i++) {
    const it = intents[i];
    if (it.kind === "move" || it.kind === "move_follow") {
      const c = world.creeps[it.actorId];
      if (!c || c.spawning || c.ownerId !== it.factionId) continue;
      let tx = c.pos.x;
      let ty = c.pos.y;
      if (it.kind === "move_follow") {
        const target = world.creeps[it.args.targetId];
        if (!target || target.pos.roomName !== c.pos.roomName) continue;
        if (posRange(c.pos.x, c.pos.y, target.pos.x, target.pos.y) !== 1) continue;
        tx = target.pos.x;
        ty = target.pos.y;
      } else {
        const delta = DIRECTION_DELTAS[it.args.direction];
        if (!delta) continue;
        if (c.pos.x + delta[0] < 0 || c.pos.x + delta[0] > 49 || c.pos.y + delta[1] < 0 || c.pos.y + delta[1] > 49) continue;
        tx = c.pos.x + delta[0];
        ty = c.pos.y + delta[1];
      }
      if (tx === c.pos.x && ty === c.pos.y) continue;
      // Match @screeps/engine creeps/move.js:40: reject moves into obstacle structures or
      // hostile private ramparts before movement.add() so they don't contest the tile.
      if (!canEnterTileForAdd(c.pos.roomName, tx, ty, c.ownerId, "creep")) continue;
      addCandidate({ kind: "creep", actor: c, fromX: c.pos.x, fromY: c.pos.y, roomName: c.pos.roomName, toX: tx, toY: ty });
    } else if (it.kind === "pc_move") {
      const pc = world.powerCreeps[it.actorId];
      if (!pc || !pc.pos || pc.ownerId !== it.factionId) continue;
      const delta = DIRECTION_DELTAS[it.args.direction];
      if (!delta) continue;
      if (pc.pos.x + delta[0] < 0 || pc.pos.x + delta[0] > 49 || pc.pos.y + delta[1] < 0 || pc.pos.y + delta[1] > 49) continue;
      const tx = pc.pos.x + delta[0];
      const ty = pc.pos.y + delta[1];
      if (tx === pc.pos.x && ty === pc.pos.y) continue;
      if (!canEnterTileForAdd(pc.pos.roomName, tx, ty, pc.ownerId, "pc")) continue;
      addCandidate({ kind: "pc", actor: pc, fromX: pc.pos.x, fromY: pc.pos.y, roomName: pc.pos.roomName, toX: tx, toY: ty });
    }
  }

  // M5: Resolve contested destinations using exact @screeps/engine movement.js priority:
  // (1) swap = 100 else affectedCnt at mover's tile, (2) _pulled, (3) _pull, (4) moves / weight.
  // On exact 4-way tie, order by faction's first-intent order (matching processor.js intents.users).
  const factionOrder = new Map<string, number>();
  for (let i = 0; i < intents.length; i++) {
    if (!factionOrder.has(intents[i].factionId)) factionOrder.set(intents[i].factionId, factionOrder.size);
  }
  const winnersByActor = new Map<string, { x: number; y: number }>();
  const winnersByDest = new Map<string, MoveCandidate>();

  for (const [destKey, list] of destBuckets.entries()) {
    let winner: MoveCandidate;
    if (list.length === 1) {
      winner = list[0];
    } else {
      const scored = list.map((cand) => {
        const fromKey = `${cand.roomName}:${cand.fromX}:${cand.fromY}`;
        const fromList = destBuckets.get(fromKey);
        const isSwap = Boolean(fromList && fromList.some((o) => o.fromX === cand.toX && o.fromY === cand.toY));
        const rate1 = isSwap ? 100 : (affectedCnt.get(fromKey) ?? 0);
        const rate2 = pulledBy.has(cand.actor.id) ? 1 : 0;
        const rate3 = pulling.has(cand.actor.id) ? 1 : 0;
        let rate4 = 0;
        if (cand.kind === "creep") {
          const c = cand.actor as CreepState;
          const moves = calcPartBoostMultiplier(c, C.MOVE, "fatigue");
          const weight = Math.max(1, calcCreepWeightParts(c));
          rate4 = moves / weight;
        }
        const fOrd = factionOrder.get(cand.actor.ownerId) ?? 999;
        return { cand, rate1, rate2, rate3, rate4, fOrd };
      });
      scored.sort((a, b) => b.rate1 - a.rate1 || b.rate2 - a.rate2 || b.rate3 - a.rate3 || b.rate4 - a.rate4 || a.fOrd - b.fOrd);
      winner = scored[0].cand;
    }
    winnersByActor.set(winner.actor.id, { x: winner.toX, y: winner.toY });
    winnersByDest.set(destKey, winner);
  }

  // M6: Transitive failure removal (ring/cycle moves stay intact because all remain in winnersByDest!)
  const canMoveActor = (cand: MoveCandidate): boolean => {
    if (cand.kind === "pc") return true;
    const c = cand.actor as CreepState;
    if (pulledBy.has(c.id)) return true;
    return c.fatigue <= 0 && calcActiveBodyparts(c, C.MOVE) > 0;
  };

  const removeFromMatrix = (destKey: string) => {
    const cand = winnersByDest.get(destKey);
    if (!cand) return;
    winnersByActor.delete(cand.actor.id);
    winnersByDest.delete(destKey);
    const fromKey = `${cand.roomName}:${cand.fromX}:${cand.fromY}`;
    if (winnersByDest.has(fromKey)) {
      removeFromMatrix(fromKey);
    }
  };

  for (const [destKey, cand] of Array.from(winnersByDest.entries())) {
    if (!winnersByDest.has(destKey)) continue;
    const pId = pulledBy.get(cand.actor.id);
    if (pId) {
      const puller = world.creeps[pId];
      if (!puller || pulling.get(pId) !== cand.actor.id || cand.toX !== puller.pos.x || cand.toY !== puller.pos.y) {
        pulledBy.delete(cand.actor.id);
        pulling.delete(pId);
      }
    }
    if (
      !canMoveActor(cand) ||
      isTileBlockedForCreep(world, idx, cand.roomName, cand.toX, cand.toY, cand.actor.ownerId, winnersByActor)
    ) {
      removeFromMatrix(destKey);
    }
  }

  // Apply approved moves + fatigue (M3: inner->exit leaves fatigue 0) + road wearout
  for (const cand of winnersByDest.values()) {
    const actor = cand.actor;
    if (!actor.pos) continue;
    const oldX = actor.pos.x;
    const oldY = actor.pos.y;
    actor.pos.x = cand.toX;
    actor.pos.y = cand.toY;

    // Match @screeps/engine movement.js:224-233: stepping onto a hostile construction site
    // stomps it (unless enemy room safeMode is active) and drops floor(progress / 2) energy.
    const safeOwner = getRoomSafeModeOwner(idx, cand.roomName);
    if (!safeOwner || safeOwner === actor.ownerId) {
      const sitesAtNew = idx.getSitesAt(cand.roomName, cand.toX, cand.toY);
      const hostileSite = sitesAtNew.find((cs) => cs.ownerId !== actor.ownerId && world.constructionSites[cs.id]);
      if (hostileSite) {
        if (hostileSite.progress > 1) {
          dropResource(world, idx, hostileSite.pos, "energy", Math.floor(hostileSite.progress / 2), newResources);
        }
        delete world.constructionSites[hostileSite.id];
      }
    }

    if (cand.kind === "creep") {
      const c = actor as CreepState;
      const room = world.rooms[cand.roomName];
      const road = idx.getRoadAt(cand.roomName, cand.toX, cand.toY);
      const isSwamp = room ? (room.terrain[cand.toY * 50 + cand.toX] & 2) !== 0 : false;
      const fatigueRate = road ? 1 : isSwamp ? 10 : 2;
      if (road) {
        // Match @screeps/engine movement.js:218: walking wears road.ticksToDecay (nextDecayTime),
        // NOT road.hits directly (hits drops when roads/tick.js decays).
        road.ticksToDecay = (road.ticksToDecay ?? C.ROAD_DECAY_TIME) - C.ROAD_WEAROUT * c.body.length;
      }
      // M3: stepping from an inner tile onto an exit tile leaves fatigue at 0.
      // M8: fatigue from pulled creeps transfers up the pull chain to the root puller (_add-fatigue.js).
      if (isAtEdge(cand.toX, cand.toY) && !isAtEdge(oldX, oldY)) {
        c.fatigue = 0;
      } else {
        let fTarget: CreepState = c;
        while (pulledBy.has(fTarget.id)) {
          const pId = pulledBy.get(fTarget.id)!;
          const puller = world.creeps[pId];
          if (!puller) break;
          fTarget = puller;
        }
        fTarget.fatigue += calcCreepWeightParts(c) * fatigueRate;
      }
    }

    // Portal jump check
    const structsAtNew = idx.getStructuresAt(cand.roomName, cand.toX, cand.toY);
    const portal = structsAtNew.find((s) => s.structureType === "portal" && s.destination);
    if (portal && portal.destination && world.rooms[portal.destination.roomName]) {
      actor.pos = { ...portal.destination };
    }
  }

  // M1 & M2: Authentic @screeps/engine@4.4.4 creeps/tick.js:31-58 + global.js:43.
  // Because @screeps/driver mutates object.{x,y} in place during movement.execute(),
  // isAtEdge(object) checks the POST-MOVEMENT position:
  // - Stepping 48 -> 49 on Tick T transitions immediately to 0 in the new room at start of Tick T+1 (fatigue 0 per M3).
  // - Idling on 0 on Tick T+1 bounces back to 49 in the old room at start of Tick T+2 and increments borderBounces (M2).
  for (const c of Object.values(world.creeps)) {
    if (c.spawning || c.ownerId === "Invader" || c.ownerId === "Source Keeper") continue;
    if (activeTestMutation === "delayed_border") {
      const prev = startPos.get(c.id);
      if (!prev || !isAtEdge(prev.x, prev.y) || c.pos.roomName !== prev.roomName) continue;
    }
    if (!isAtEdge(c.pos.x, c.pos.y)) continue;

    let exitDir = 0;
    let nx = c.pos.x;
    let ny = c.pos.y;
    if (c.pos.y === 0) { exitDir = 1; ny = 49; }
    else if (c.pos.x === 49) { exitDir = 3; nx = 0; }
    else if (c.pos.y === 49) { exitDir = 5; ny = 0; }
    else if (c.pos.x === 0) { exitDir = 7; nx = 49; }
    if (exitDir === 0) continue;

    const nextRoom = getAdjacentRoomName(c.pos.roomName, exitDir);
    if (!nextRoom || !world.rooms[nextRoom]) continue;

    const fromRoom = c.pos.roomName;
    if (c.exitedOnTick === world.time - 1) {
      const f = world.factions[c.ownerId];
      if (f) f.ledger.borderBounces++;
    }
    c.pos = { x: nx, y: ny, roomName: nextRoom };
    c.exitedOnTick = world.time;
    logEvent(world, fromRoom, C.EVENT_EXIT, c.id, { room: nextRoom, x: nx, y: ny });
  }

  // Fatigue decay at end of tick (matching @screeps/engine creeps/tick.js + _add-fatigue.js):
  // MOVE parts clear own fatigue first, then pass any leftover negative fatigue up to the puller.
  for (const c of Object.values(world.creeps)) {
    if (c.spawning) continue;
    const movePower = calcPartBoostMultiplier(c, C.MOVE, "fatigue") * 2;
    if (movePower <= 0) continue;
    let rem = movePower;
    if (c.fatigue > 0) {
      const resting = Math.min(c.fatigue, rem);
      c.fatigue -= resting;
      rem -= resting;
    }
    if (rem > 0 && pulledBy.has(c.id)) {
      let cur: CreepState = c;
      while (pulledBy.has(cur.id)) {
        const puller = world.creeps[pulledBy.get(cur.id)!];
        if (!puller) break;
        cur = puller;
      }
      if (cur !== c && cur.fatigue > 0) {
        cur.fatigue = Math.max(0, cur.fatigue - rem);
      }
    }
  }

  return new Set(winnersByDest.keys());
}

function resolveCombatAndTowers(
  world: WorldState,
  idx: SpatialIndex,
  intents: IntentRecord[],
  pending: { creepDamage: Map<string, number>; creepHeal: Map<string, number> } = {
    creepDamage: new Map<string, number>(),
    creepHeal: new Map<string, number>(),
  },
): { creepDamage: Map<string, number>; creepHeal: Map<string, number> } {
  const { creepDamage, creepHeal } = pending;
  const structDamage = new Map<string, number>();
  const structRepair = new Map<string, number>();

  const addCreepDmg = (targetId: string, amt: number, attackerFaction: string) => {
    creepDamage.set(targetId, (creepDamage.get(targetId) ?? 0) + amt);
    const f = world.factions[attackerFaction];
    if (f) f.ledger.damageDealtCreeps += amt;
    const target = world.creeps[targetId];
    if (target) {
      const tf = world.factions[target.ownerId];
      if (tf) tf.ledger.damageTaken += amt;
    }
  };
  const addStructDmg = (targetId: string, amt: number, attackerFaction: string) => {
    const s = world.structures[targetId];
    if (!s || s.hits <= 0) return;
    s.hits -= amt;
    const f = world.factions[attackerFaction];
    if (f) f.ledger.damageDealtStructures += amt;
    if (s.hits <= 0) destroyStructure(world, idx, s);
  };
  const addCreepHeal = (targetId: string, amt: number, healerFaction: string) => {
    creepHeal.set(targetId, (creepHeal.get(targetId) ?? 0) + amt);
    const f = world.factions[healerFaction];
    if (f) f.ledger.healingDone += amt;
  };

  // Process combat intents grouped by faction in userIntents insertion order
  // (matching @screeps/engine processor.js: all of one user's creeps/towers run before the next user's).
  const combatFactionOrder = new Map<string, number>();
  for (let i = 0; i < intents.length; i++) {
    if (!combatFactionOrder.has(intents[i].factionId)) {
      combatFactionOrder.set(intents[i].factionId, combatFactionOrder.size);
    }
  }
  const combatIntents = intents.slice().sort(
    (a, b) => (combatFactionOrder.get(a.factionId)! - combatFactionOrder.get(b.factionId)!) || (a.seq - b.seq),
  );

  for (let i = 0; i < combatIntents.length; i++) {
    const it = combatIntents[i];

    // ── C1 & C2: Creep melee attack + automatic hit-back + any-rampart shielding
    if (it.kind === "attack") {
      const attacker = world.creeps[it.actorId];
      if (!attacker || attacker.spawning || attacker.ownerId !== it.factionId) continue;
      const safeOwner = getRoomSafeModeOwner(idx, attacker.pos.roomName);
      if (safeOwner && !isFriendly(world, safeOwner, attacker.ownerId)) continue;
      const dmg = C.ATTACK_POWER * calcPartBoostMultiplier(attacker, C.ATTACK, "attack");
      if (dmg <= 0) continue;

      const tCreep = world.creeps[it.args.targetId];
      if (tCreep && !tCreep.spawning && tCreep.pos.roomName === attacker.pos.roomName && posRange(attacker.pos.x, attacker.pos.y, tCreep.pos.x, tCreep.pos.y) <= 1) {
        // C2: ANY rampart on the tile shields the creep (even an enemy's public rampart!)
        const ramp = idx.getRampartAt(tCreep.pos.roomName, tCreep.pos.x, tCreep.pos.y);
        if (ramp) {
          if (getEffectLevel(ramp.effects, C.PWR_FORTIFY) === 0) addStructDmg(ramp.id, dmg, attacker.ownerId);
        } else {
          addCreepDmg(tCreep.id, dmg, attacker.ownerId);
          // C1: Automatic melee hit-back from start-of-tick active ATTACK parts.
          // Per @screeps/engine _damage.js: NO hit-back if attacker stands under ANY rampart
          // or if the room is in safeMode owned by the attacker (rampart is NOT damaged).
          const atkRamp = idx.getRampartAt(attacker.pos.roomName, attacker.pos.x, attacker.pos.y);
          const attackerInOwnSafeMode = Boolean(safeOwner && safeOwner === attacker.ownerId);
          if (activeTestMutation !== "no_hitback" && !atkRamp && !attackerInOwnSafeMode && !tCreep.spawning) {
            const backDmg = C.ATTACK_POWER * calcPartBoostMultiplier(tCreep, C.ATTACK, "attack");
            if (backDmg > 0) {
              addCreepDmg(attacker.id, backDmg, tCreep.ownerId);
              world.lastBeams.push({ roomName: attacker.pos.roomName, fromX: tCreep.pos.x, fromY: tCreep.pos.y, toX: attacker.pos.x, toY: attacker.pos.y, kind: "attack" });
              logEvent(world, attacker.pos.roomName, C.EVENT_ATTACK, tCreep.id, { targetId: attacker.id, attackType: C.EVENT_ATTACK_TYPE_HIT_BACK, damage: backDmg });
            }
          }
        }
        world.lastBeams.push({ roomName: attacker.pos.roomName, fromX: attacker.pos.x, fromY: attacker.pos.y, toX: tCreep.pos.x, toY: tCreep.pos.y, kind: "attack" });
        logEvent(world, attacker.pos.roomName, C.EVENT_ATTACK, attacker.id, { targetId: tCreep.id, attackType: C.EVENT_ATTACK_TYPE_MELEE, damage: dmg });
        continue;
      }

      const tStruct = world.structures[it.args.targetId];
      if (tStruct && tStruct.pos.roomName === attacker.pos.roomName && posRange(attacker.pos.x, attacker.pos.y, tStruct.pos.x, tStruct.pos.y) <= 1) {
        if (tStruct.structureType !== "controller" && getEffectLevel(tStruct.effects, C.PWR_FORTIFY) === 0) {
          addStructDmg(tStruct.id, dmg, attacker.ownerId);
          if (tStruct.structureType === "powerBank") {
            const hitBack = Math.floor(dmg * C.POWER_BANK_HIT_BACK);
            addCreepDmg(attacker.id, hitBack, "Source Keeper");
            logEvent(world, attacker.pos.roomName, C.EVENT_ATTACK, tStruct.id, { targetId: attacker.id, attackType: C.EVENT_ATTACK_TYPE_HIT_BACK, damage: hitBack });
          }
          world.lastBeams.push({ roomName: attacker.pos.roomName, fromX: attacker.pos.x, fromY: attacker.pos.y, toX: tStruct.pos.x, toY: tStruct.pos.y, kind: "attack" });
          logEvent(world, attacker.pos.roomName, C.EVENT_ATTACK, attacker.id, { targetId: tStruct.id, attackType: C.EVENT_ATTACK_TYPE_MELEE, damage: dmg });
        }
      }
    }

    // ── Ranged attack
    else if (it.kind === "ranged_attack") {
      const attacker = world.creeps[it.actorId];
      if (!attacker || attacker.spawning || attacker.ownerId !== it.factionId) continue;
      const safeOwner = getRoomSafeModeOwner(idx, attacker.pos.roomName);
      if (safeOwner && !isFriendly(world, safeOwner, attacker.ownerId)) continue;
      const dmg = C.RANGED_ATTACK_POWER * calcPartBoostMultiplier(attacker, C.RANGED_ATTACK, "rangedAttack");
      if (dmg <= 0) continue;

      const tCreep = world.creeps[it.args.targetId];
      if (tCreep && !tCreep.spawning && tCreep.pos.roomName === attacker.pos.roomName && posRange(attacker.pos.x, attacker.pos.y, tCreep.pos.x, tCreep.pos.y) <= 3) {
        const ramp = idx.getRampartAt(tCreep.pos.roomName, tCreep.pos.x, tCreep.pos.y);
        if (ramp) {
          if (getEffectLevel(ramp.effects, C.PWR_FORTIFY) === 0) addStructDmg(ramp.id, dmg, attacker.ownerId);
        } else {
          addCreepDmg(tCreep.id, dmg, attacker.ownerId);
        }
        world.lastBeams.push({ roomName: attacker.pos.roomName, fromX: attacker.pos.x, fromY: attacker.pos.y, toX: tCreep.pos.x, toY: tCreep.pos.y, kind: "ranged" });
        logEvent(world, attacker.pos.roomName, C.EVENT_ATTACK, attacker.id, { targetId: tCreep.id, attackType: C.EVENT_ATTACK_TYPE_RANGED, damage: dmg });
        continue;
      }

      const tStruct = world.structures[it.args.targetId];
      if (tStruct && tStruct.pos.roomName === attacker.pos.roomName && posRange(attacker.pos.x, attacker.pos.y, tStruct.pos.x, tStruct.pos.y) <= 3) {
        if (tStruct.structureType !== "controller" && getEffectLevel(tStruct.effects, C.PWR_FORTIFY) === 0) {
          addStructDmg(tStruct.id, dmg, attacker.ownerId);
          world.lastBeams.push({ roomName: attacker.pos.roomName, fromX: attacker.pos.x, fromY: attacker.pos.y, toX: tStruct.pos.x, toY: tStruct.pos.y, kind: "ranged" });
          logEvent(world, attacker.pos.roomName, C.EVENT_ATTACK, attacker.id, { targetId: tStruct.id, attackType: C.EVENT_ATTACK_TYPE_RANGED, damage: dmg });
        }
      }
    }

    // ── Ranged mass attack (exact match to @screeps/engine rangedMassAttack.js)
    else if (it.kind === "ranged_mass_attack") {
      const attacker = world.creeps[it.actorId];
      if (!attacker || attacker.spawning || attacker.ownerId !== it.factionId) continue;
      const safeOwner = getRoomSafeModeOwner(idx, attacker.pos.roomName);
      if (safeOwner && !isFriendly(world, safeOwner, attacker.ownerId)) continue;
      const attackPower = C.RANGED_ATTACK_POWER * calcPartBoostMultiplier(attacker, C.RANGED_ATTACK, "rangedMassAttack");
      if (attackPower <= 0) continue;

      const distRate: Record<number, number> = { 0: 1, 1: 1, 2: 0.4, 3: 0.1 };
      // Match @screeps/engine rangedMassAttack.js:27-55 + roomObjects insertion order (structures before creeps):
      // damage structures first so breaking a rampart exposes any creep underneath to RMA splash on the same tick.
      const roomStructs = (idx.structuresByRoom.get(attacker.pos.roomName) ?? []).slice();
      for (let j = 0; j < roomStructs.length; j++) {
        const s = roomStructs[j];
        if (!world.structures[s.id] || s.hits <= 0) continue;
        if (s.structureType !== "powerBank" && (!s.ownerId || s.ownerId === attacker.ownerId)) continue;
        const r = posRange(attacker.pos.x, attacker.pos.y, s.pos.x, s.pos.y);
        if (r > 3) continue;
        if (s.structureType !== "rampart" && idx.getRampartAt(s.pos.roomName, s.pos.x, s.pos.y)) continue;
        if ((s.structureType === "rampart" || s.structureType === "constructedWall") &&
            (getEffectLevel(s.effects, C.PWR_FORTIFY) > 0 || getEffectLevel(s.effects, C.EFFECT_INVULNERABILITY) > 0)) continue;
        const dmg = Math.round(attackPower * distRate[r]);
        addStructDmg(s.id, dmg, attacker.ownerId);
        world.lastBeams.push({ roomName: attacker.pos.roomName, fromX: attacker.pos.x, fromY: attacker.pos.y, toX: s.pos.x, toY: s.pos.y, kind: "ranged" });
        logEvent(world, attacker.pos.roomName, C.EVENT_ATTACK, attacker.id, { targetId: s.id, attackType: C.EVENT_ATTACK_TYPE_RANGED_MASS, damage: dmg });
      }
      const roomCreeps = idx.creepsByRoom.get(attacker.pos.roomName) ?? [];
      for (let j = 0; j < roomCreeps.length; j++) {
        const c = roomCreeps[j];
        if (c.ownerId === attacker.ownerId || c.spawning || c.hits <= 0) continue;
        const r = posRange(attacker.pos.x, attacker.pos.y, c.pos.x, c.pos.y);
        if (r > 3) continue;
        // Skip any creep covered by a surviving rampart (even attacker's own rampart).
        if (idx.getRampartAt(c.pos.roomName, c.pos.x, c.pos.y)) continue;
        const dmg = Math.round(attackPower * distRate[r]);
        addCreepDmg(c.id, dmg, attacker.ownerId);
        world.lastBeams.push({ roomName: attacker.pos.roomName, fromX: attacker.pos.x, fromY: attacker.pos.y, toX: c.pos.x, toY: c.pos.y, kind: "ranged" });
        logEvent(world, attacker.pos.roomName, C.EVENT_ATTACK, attacker.id, { targetId: c.id, attackType: C.EVENT_ATTACK_TYPE_RANGED_MASS, damage: dmg });
      }
    }

    // ── Healing
    else if (it.kind === "heal" || it.kind === "ranged_heal") {
      const healer = world.creeps[it.actorId];
      const target = world.creeps[it.args.targetId];
      if (!healer || !target || healer.spawning || healer.ownerId !== it.factionId) continue;
      if (healer.pos.roomName !== target.pos.roomName) continue;
      // C7: match @screeps/engine heal.js:22 / rangedHeal.js:22: hostile heal blocked in safe mode
      const safeOwner = getRoomSafeModeOwner(idx, healer.pos.roomName);
      if (safeOwner && !isFriendly(world, safeOwner, healer.ownerId)) continue;
      const r = posRange(healer.pos.x, healer.pos.y, target.pos.x, target.pos.y);
      const maxRange = it.kind === "heal" ? 1 : 3;
      if (r > maxRange) continue;
      const base = it.kind === "heal" ? C.HEAL_POWER : C.RANGED_HEAL_POWER;
      const amt = base * calcPartBoostMultiplier(healer, C.HEAL, it.kind === "heal" ? "heal" : "rangedHeal");
      if (amt <= 0) continue;
      addCreepHeal(target.id, amt, healer.ownerId);
      world.lastBeams.push({ roomName: healer.pos.roomName, fromX: healer.pos.x, fromY: healer.pos.y, toX: target.pos.x, toY: target.pos.y, kind: "heal" });
      logEvent(world, healer.pos.roomName, C.EVENT_HEAL, healer.id, { targetId: target.id, healType: it.kind === "heal" ? C.EVENT_HEAL_TYPE_MELEE : C.EVENT_HEAL_TYPE_RANGED, amount: amt });
    }

    // ── Towers (C2: ANY rampart shields creep even enemy's public rampart!)
    else if (it.kind === "tower_attack" || it.kind === "tower_heal" || it.kind === "tower_repair") {
      const tower = world.structures[it.actorId];
      if (!tower || tower.structureType !== "tower" || tower.ownerId !== it.factionId) continue;
      if ((tower.store.energy ?? 0) < C.TOWER_ENERGY_COST) continue;
      const opLvl = getEffectLevel(tower.effects, C.PWR_OPERATE_TOWER);
      const disLvl = getEffectLevel(tower.effects, C.PWR_DISRUPT_TOWER);
      let powerMult = 1;
      if (opLvl > 0) powerMult *= C.POWER_INFO[C.PWR_OPERATE_TOWER].effect?.[opLvl - 1] ?? 1;
      if (disLvl > 0) powerMult *= C.POWER_INFO[C.PWR_DISRUPT_TOWER].effect?.[disLvl - 1] ?? 1;

      if (it.kind === "tower_attack") {
        const target = world.creeps[it.args.targetId];
        if (!target || target.pos.roomName !== tower.pos.roomName) continue;
        removeStore(tower.store, "energy", C.TOWER_ENERGY_COST);
        world.factions[it.factionId].ledger.towerEnergySpent += C.TOWER_ENERGY_COST;
        const dist = posRange(tower.pos.x, tower.pos.y, target.pos.x, target.pos.y);
        const dmg = Math.round(C.TOWER_POWER_ATTACK * towerRangeFactor(dist, C.TOWER_OPTIMAL_RANGE, C.TOWER_FALLOFF_RANGE, C.TOWER_FALLOFF) * powerMult);
        const ramp = idx.getRampartAt(target.pos.roomName, target.pos.x, target.pos.y);
        if (ramp) {
          if (getEffectLevel(ramp.effects, C.PWR_FORTIFY) === 0) addStructDmg(ramp.id, dmg, tower.ownerId);
        } else {
          addCreepDmg(target.id, dmg, tower.ownerId);
        }
        world.lastBeams.push({ roomName: tower.pos.roomName, fromX: tower.pos.x, fromY: tower.pos.y, toX: target.pos.x, toY: target.pos.y, kind: "tower_attack" });
        logEvent(world, tower.pos.roomName, C.EVENT_ATTACK, tower.id, { targetId: target.id, attackType: C.EVENT_ATTACK_TYPE_RANGED, damage: dmg });
      } else if (it.kind === "tower_heal") {
        const target = world.creeps[it.args.targetId];
        if (!target || target.pos.roomName !== tower.pos.roomName) continue;
        removeStore(tower.store, "energy", C.TOWER_ENERGY_COST);
        world.factions[it.factionId].ledger.towerEnergySpent += C.TOWER_ENERGY_COST;
        const dist = posRange(tower.pos.x, tower.pos.y, target.pos.x, target.pos.y);
        const amt = Math.round(C.TOWER_POWER_HEAL * towerRangeFactor(dist, C.TOWER_OPTIMAL_RANGE, C.TOWER_FALLOFF_RANGE, C.TOWER_FALLOFF) * powerMult);
        addCreepHeal(target.id, amt, tower.ownerId);
        world.lastBeams.push({ roomName: tower.pos.roomName, fromX: tower.pos.x, fromY: tower.pos.y, toX: target.pos.x, toY: target.pos.y, kind: "tower_heal" });
      } else if (it.kind === "tower_repair") {
        const target = world.structures[it.args.targetId];
        if (!target || target.pos.roomName !== tower.pos.roomName) continue;
        removeStore(tower.store, "energy", C.TOWER_ENERGY_COST);
        world.factions[it.factionId].ledger.towerEnergySpent += C.TOWER_ENERGY_COST;
        world.factions[it.factionId].ledger.repairEnergySpent += C.TOWER_ENERGY_COST;
        const dist = posRange(tower.pos.x, tower.pos.y, target.pos.x, target.pos.y);
        const amt = Math.round(C.TOWER_POWER_REPAIR * towerRangeFactor(dist, C.TOWER_OPTIMAL_RANGE, C.TOWER_FALLOFF_RANGE, C.TOWER_FALLOFF) * powerMult);
        target.hits = Math.min(target.hitsMax, target.hits + amt);
        world.lastBeams.push({ roomName: tower.pos.roomName, fromX: tower.pos.x, fromY: tower.pos.y, toX: target.pos.x, toY: target.pos.y, kind: "tower_repair" });
      }
    }
  }

  void structDamage;
  void structRepair;
  return { creepDamage, creepHeal };
}

function applyCreepDamageAndHeal(
  world: WorldState,
  idx: SpatialIndex,
  creepDamage: Map<string, number>,
  creepHeal: Map<string, number>,
  newResources?: Set<string>,
): void {
  // Apply net damage & heal simultaneously (C4: match @screeps/engine creeps/tick.js exact order:
  // subtract raw damage (after TOUGH mitigation) from hits, then add heal (allowing overkill to beat heal!),
  // clamp to hitsMax, then check <= 0 for death.)
  const touchedCreeps = new Set([...creepDamage.keys(), ...creepHeal.keys()]);
  for (const id of touchedCreeps) {
    const c = world.creeps[id];
    if (!c) continue;
    const oldHits = c.hits;
    const dmg = creepDamage.get(id) ?? 0;
    const heal = creepHeal.get(id) ?? 0;
    // C6: Match @screeps/engine utils.js:642 calcBodyDamage exactly (damage - Math.round(damageReduce))
    let mitigated = 0;
    if (dmg > 0) {
      let damageReduce = 0;
      let damageEffective = dmg;
      if (c.body.some((bp) => Boolean(bp.boost))) {
        for (let i = 0; i < c.body.length && damageEffective > 0; i++) {
          const part = c.body[i];
          if (part.hits <= 0) continue;
          const damageRatio = part.boost ? (C.BOOSTS[part.type]?.[part.boost]?.damage ?? 1) : 1;
          const bodyPartHitsEffective = part.hits / damageRatio;
          const absorbed = Math.min(bodyPartHitsEffective, damageEffective);
          damageReduce += absorbed * (1 - damageRatio);
          damageEffective -= absorbed;
        }
      }
      mitigated = dmg - Math.round(damageReduce);
    }
    const nextHits = Math.min(c.hitsMax, c.hits - mitigated + heal);
    if (nextHits <= 0) {
      c.hits = 0;
      killCreep(world, c);
      continue;
    }
    c.hits = nextHits;
    // Match @screeps/engine creeps/tick.js:122-126: recalc body & storeCapacity when hits change,
    // and drop excess carried resources when CARRY parts are destroyed.
    if (c.hits !== oldHits) {
      let remHits = c.hits;
      for (let i = c.body.length - 1; i >= 0; i--) {
        if (remHits > 100) {
          c.body[i].hits = 100;
          remHits -= 100;
        } else {
          c.body[i].hits = remHits;
          remHits = 0;
        }
      }
      c.storeCapacity = calcCreepCarryCapacity(c.body);
      if (c.hits < oldHits) {
        let excess = sumStore(c.store) - c.storeCapacity;
        if (excess > 0) {
          const keys = Object.keys(c.store).sort((a, b) => (a === "energy" ? 1 : b === "energy" ? -1 : a.localeCompare(b)));
          for (const res of keys) {
            if (excess <= 0) break;
            const have = c.store[res] ?? 0;
            if (have <= 0) continue;
            const dropAmt = Math.min(have, excess);
            removeStore(c.store, res, dropAmt);
            dropResource(world, idx, c.pos, res, dropAmt, newResources);
            excess -= dropAmt;
          }
        }
      }
    }
  }
}

function killCreep(world: WorldState, c: CreepState): void {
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
  logEvent(world, c.pos.roomName, C.EVENT_OBJECT_DESTROYED, c.id, { type: "creep" });
  delete world.creeps[c.id];
}

function destroyStructure(world: WorldState, idx: SpatialIndex, s: StructureState): void {
  const ruId = world.ids.nextId();
  const loot: Record<string, number> = { ...s.store };
  if (s.structureType === "powerBank" && s.power) addStore(loot, "power", s.power);
  world.ruins[ruId] = {
    id: ruId,
    pos: { ...s.pos },
    structureType: s.structureType,
    structureId: s.id,
    ownerId: s.ownerId,
    destroyTime: world.time,
    ticksToDecay: s.structureType === "powerBank" ? C.RUIN_DECAY_STRUCTURES.powerBank : C.RUIN_DECAY,
    store: loot,
  };
  if (s.ownerId && world.factions[s.ownerId]) world.factions[s.ownerId].ledger.structuresLost++;
  logEvent(world, s.pos.roomName, C.EVENT_OBJECT_DESTROYED, s.id, { type: s.structureType });
  idx.removeStructure(s);
  delete world.structures[s.id];
}

function resolveWork(
  world: WorldState,
  idx: SpatialIndex,
  intents: IntentRecord[],
  upgradedPerController: Map<string, number> = new Map(),
): void {

  for (let i = 0; i < intents.length; i++) {
    const it = intents[i];
    const c = world.creeps[it.actorId];
    if (!c || c.spawning || c.ownerId !== it.factionId) continue;

    if (it.kind === "harvest") {
      const workPower = calcPartBoostMultiplier(c, C.WORK, "harvest");
      if (workPower <= 0) continue;

      const src = world.sources[it.args.targetId];
      if (src && src.pos.roomName === c.pos.roomName && posRange(c.pos.x, c.pos.y, src.pos.x, src.pos.y) <= 1 && src.energy > 0) {
        const ctrl = idx.controllersByRoom.get(c.pos.roomName);
        if (ctrl && ((ctrl.ownerId && ctrl.ownerId !== c.ownerId) || (ctrl.reservation && ctrl.reservation.ownerId !== c.ownerId))) {
          continue;
        }
        if (getEffectLevel(src.effects, C.PWR_DISRUPT_SOURCE) > 0) continue;
        const amt = Math.min(src.energy, Math.round(C.HARVEST_POWER * workPower));
        src.energy -= amt;
        const free = Math.max(0, c.storeCapacity - sumStore(c.store));
        const stored = Math.min(free, amt);
        addStore(c.store, "energy", stored);
        if (amt > stored) dropResource(world, idx, c.pos, "energy", amt - stored);
        const f = world.factions[c.ownerId];
        if (f) {
          f.ledger.energyHarvested += amt;
          const ctrl = idx.controllersByRoom.get(c.pos.roomName);
          if (ctrl?.ownerId === c.ownerId) f.ledger.ownEnergyHarvested += amt;
          else f.ledger.remoteEnergyHarvested += amt;
        }
        const room = world.rooms[c.pos.roomName];
        if (room) room.harvestedEnergyTotal += amt;
        logEvent(world, c.pos.roomName, C.EVENT_HARVEST, c.id, { targetId: src.id, amount: amt });
        continue;
      }

      const min = world.minerals[it.args.targetId];
      if (min && min.pos.roomName === c.pos.roomName && posRange(c.pos.x, c.pos.y, min.pos.x, min.pos.y) <= 1 && min.mineralAmount > 0) {
        const ext = idx.getStructuresAt(min.pos.roomName, min.pos.x, min.pos.y).find((s) => s.structureType === "extractor");
        if (!ext || (ext.cooldown ?? 0) > 0) continue;
        const amt = Math.min(min.mineralAmount, Math.round(C.HARVEST_MINERAL_POWER * workPower));
        min.mineralAmount -= amt;
        ext.cooldown = C.EXTRACTOR_COOLDOWN;
        const free = Math.max(0, c.storeCapacity - sumStore(c.store));
        const stored = Math.min(free, amt);
        addStore(c.store, min.mineralType, stored);
        if (amt > stored) dropResource(world, idx, c.pos, min.mineralType, amt - stored);
        world.factions[c.ownerId].ledger.mineralsHarvested += amt;
        continue;
      }

      const dep = world.deposits[it.args.targetId];
      if (dep && dep.pos.roomName === c.pos.roomName && posRange(c.pos.x, c.pos.y, dep.pos.x, dep.pos.y) <= 1 && dep.cooldown === 0) {
        const amt = Math.round(C.HARVEST_DEPOSIT_POWER * workPower);
        dep.harvested += amt;
        dep.lastCooldown = Math.ceil(C.DEPOSIT_EXHAUST_MULTIPLY * Math.pow(dep.harvested, C.DEPOSIT_EXHAUST_POW));
        dep.cooldown = dep.lastCooldown;
        const free = Math.max(0, c.storeCapacity - sumStore(c.store));
        const stored = Math.min(free, amt);
        addStore(c.store, dep.depositType, stored);
        if (amt > stored) dropResource(world, idx, c.pos, dep.depositType, amt - stored);
        world.factions[c.ownerId].ledger.mineralsHarvested += amt;
      }
    } else if (it.kind === "build") {
      const site = world.constructionSites[it.args.targetId];
      if (!site || site.pos.roomName !== c.pos.roomName || posRange(c.pos.x, c.pos.y, site.pos.x, site.pos.y) > 3) continue;
      // Match @screeps/engine build.js:46-63: reject building non-walkable site if blocked by
      // obstacle object or creep (enemy creeps ignored in own safe mode), or wall terrain (except road/extractor).
      if (idx.getStructuresAt(site.pos.roomName, site.pos.x, site.pos.y).some((s) => s.structureType === site.structureType)) continue;
      if (OBSTACLE_SET.has(site.structureType)) {
        if (idx.hasNaturalObstacleAt(site.pos.roomName, site.pos.x, site.pos.y)) continue;
        if (idx.getStructuresAt(site.pos.roomName, site.pos.x, site.pos.y).some((s) => OBSTACLE_SET.has(s.structureType))) continue;
        const occ = idx.getOccupantAt(site.pos.roomName, site.pos.x, site.pos.y);
        if (occ) {
          const safeOwner = getRoomSafeModeOwner(idx, site.pos.roomName);
          if (!(safeOwner && safeOwner === c.ownerId && occ.ownerId !== c.ownerId)) continue;
        }
      }
      if (site.structureType !== "extractor" && site.structureType !== "road") {
        const room = world.rooms[site.pos.roomName];
        if (room && (room.terrain[site.pos.y * 50 + site.pos.x] & 1) !== 0) continue;
      }
      // C6: Match @screeps/engine build.js:68-82 (boosted WORK adds bonus progress without extra energy cost)
      const buildPower = calcActiveBodyparts(c, C.WORK) * C.BUILD_POWER;
      const buildRemaining = site.progressTotal - site.progress;
      const buildEffect = Math.min(buildPower, buildRemaining, c.store.energy ?? 0);
      if (buildEffect <= 0) continue;
      const boostedBonuses = c.body.map((p) =>
        p.type === C.WORK && p.boost && C.BOOSTS.work?.[p.boost]?.build > 0
          ? (C.BOOSTS.work[p.boost].build - 1) * C.BUILD_POWER
          : 0,
      );
      boostedBonuses.sort((a, b) => b - a);
      let bonusSum = 0;
      for (let bi = 0; bi < Math.min(buildEffect, boostedBonuses.length); bi++) bonusSum += boostedBonuses[bi];
      const boostedEffect = Math.min(Math.floor(buildEffect + bonusSum), buildRemaining);
      removeStore(c.store, "energy", buildEffect);
      world.factions[c.ownerId].ledger.buildEnergySpent += buildEffect;
      site.progress += boostedEffect;
      world.lastBeams.push({ roomName: c.pos.roomName, fromX: c.pos.x, fromY: c.pos.y, toX: site.pos.x, toY: site.pos.y, kind: "build" });
      logEvent(world, c.pos.roomName, C.EVENT_BUILD, c.id, { targetId: site.id, amount: boostedEffect, energySpent: buildEffect });
      if (site.progress >= site.progressTotal) {
        const ctrl = idx.controllersByRoom.get(site.pos.roomName);
        const rcl = ctrl?.level ?? 1;
        const id = world.ids.nextId();
        const isOwned = site.structureType !== "road" && site.structureType !== "container" && site.structureType !== "constructedWall";
        const hitsMax = getStructureMaxHits(site.structureType, rcl);
        const newStruct: StructureState = {
          id,
          structureType: site.structureType,
          ownerId: isOwned ? site.ownerId : undefined,
          pos: { ...site.pos },
          hits: site.structureType === "rampart" ? C.RAMPART_HITS : site.structureType === "constructedWall" ? C.WALL_HITS : hitsMax,
          hitsMax,
          store: { energy: 0 },
          storeCapacity: getStructureStoreCapacity(site.structureType, rcl),
          effects: [],
          notifyWhenAttacked: true,
          name: site.name,
          ticksToDecay:
            site.structureType === "rampart"
              ? C.RAMPART_DECAY_TIME
              : site.structureType === "road"
                ? C.ROAD_DECAY_TIME
                : site.structureType === "container"
                  ? C.CONTAINER_DECAY_TIME_OWNED
                  : undefined,
        };
        world.structures[id] = newStruct;
        idx.addStructure(newStruct);
        world.factions[c.ownerId].ledger.structuresBuilt++;
        delete world.constructionSites[site.id];
      }
    } else if (it.kind === "repair") {
      const s = world.structures[it.args.targetId];
      if (!s || s.pos.roomName !== c.pos.roomName || posRange(c.pos.x, c.pos.y, s.pos.x, s.pos.y) > 3) continue;
      if (s.hits >= s.hitsMax) continue;
      // C6: Match @screeps/engine repair.js:24-41 (boosted WORK adds bonus hits without extra energy cost)
      const repairPower = calcActiveBodyparts(c, C.WORK) * C.REPAIR_POWER;
      const repairEnergyRemaining = (c.store.energy ?? 0) / C.REPAIR_COST;
      const repairHitsMax = s.hitsMax - s.hits;
      const repairEffect = Math.min(repairPower, repairEnergyRemaining, repairHitsMax);
      const repairCost = Math.min(c.store.energy ?? 0, Math.ceil(repairEffect * C.REPAIR_COST));
      if (repairCost <= 0 && repairEffect <= 0) continue;
      const boostedBonuses = c.body.map((p) =>
        p.type === C.WORK && p.boost && C.BOOSTS.work?.[p.boost]?.repair > 0
          ? (C.BOOSTS.work[p.boost].repair - 1) * C.REPAIR_POWER
          : 0,
      );
      boostedBonuses.sort((a, b) => b - a);
      let bonusSum = 0;
      for (let bi = 0; bi < Math.min(repairEffect, boostedBonuses.length); bi++) bonusSum += boostedBonuses[bi];
      const boostedEffect = Math.min(Math.floor(repairEffect + bonusSum), repairHitsMax);
      if (!boostedEffect) continue;
      removeStore(c.store, "energy", repairCost);
      world.factions[c.ownerId].ledger.repairEnergySpent += repairCost;
      s.hits = Math.min(s.hitsMax, s.hits + boostedEffect);
      world.lastBeams.push({ roomName: c.pos.roomName, fromX: c.pos.x, fromY: c.pos.y, toX: s.pos.x, toY: s.pos.y, kind: "repair" });
      logEvent(world, c.pos.roomName, C.EVENT_REPAIR, c.id, { targetId: s.id, amount: boostedEffect, energySpent: repairCost });
    } else if (it.kind === "dismantle") {
      let s = world.structures[it.args.targetId];
      if (!s || s.pos.roomName !== c.pos.roomName || posRange(c.pos.x, c.pos.y, s.pos.x, s.pos.y) > 1) continue;
      if (s.structureType === "controller") continue;
      const safeOwner = getRoomSafeModeOwner(idx, s.pos.roomName);
      if (safeOwner && !isFriendly(world, safeOwner, c.ownerId)) continue;
      // Match @screeps/engine dismantle.js:27-30: any rampart on the tile redirects dismantle to the rampart.
      const ramp = idx.getRampartAt(s.pos.roomName, s.pos.x, s.pos.y);
      if (ramp) s = ramp;
      const dmg = Math.round(C.DISMANTLE_POWER * calcPartBoostMultiplier(c, C.WORK, "dismantle"));
      const actual = Math.min(s.hits, dmg);
      const gain = getEffectLevel(s.effects, C.PWR_FORTIFY) > 0 ? 0 : Math.floor(actual * C.DISMANTLE_COST);
      if (actual > 0) {
        s.hits -= actual;
        const free = Math.max(0, c.storeCapacity - sumStore(c.store));
        const stored = Math.min(free, gain);
        if (stored > 0) addStore(c.store, "energy", stored);
        if (gain > stored) dropResource(world, idx, c.pos, "energy", gain - stored);
        world.factions[c.ownerId].ledger.damageDealtStructures += actual;
        world.lastBeams.push({ roomName: c.pos.roomName, fromX: c.pos.x, fromY: c.pos.y, toX: s.pos.x, toY: s.pos.y, kind: "dismantle" });
        logEvent(world, c.pos.roomName, C.EVENT_ATTACK, c.id, { targetId: s.id, attackType: C.EVENT_ATTACK_TYPE_DISMANTLE, damage: actual });
        if (s.hits <= 0) destroyStructure(world, idx, s);
      }
    } else if (it.kind === "upgrade_controller") {
      const ctrl = world.structures[it.args.targetId];
      if (!ctrl || ctrl.structureType !== "controller" || ctrl.ownerId !== c.ownerId) continue;
      if (ctrl.pos.roomName !== c.pos.roomName || posRange(c.pos.x, c.pos.y, ctrl.pos.x, ctrl.pos.y) > 3) continue;
      if (ctrl.upgradeBlocked && ctrl.upgradeBlocked > 0) continue;
      // C6: Match @screeps/engine upgradeController.js:33-57 (boosted WORK adds bonus progress without extra energy)
      const workParts = calcActiveBodyparts(c, C.WORK);
      let energySpend = Math.min(c.store.energy ?? 0, workParts * C.UPGRADE_CONTROLLER_POWER);
      // L3: Controller level 8 cap is 15 energy PER CONTROLLER PER TICK summed over all creeps!
      if ((ctrl.level ?? 0) >= 8) {
        const opLvl = getEffectLevel(ctrl.effects, C.PWR_OPERATE_CONTROLLER);
        const bonus = opLvl > 0 ? C.POWER_INFO[C.PWR_OPERATE_CONTROLLER].effect?.[opLvl - 1] ?? 0 : 0;
        const already = activeTestMutation === "per_creep_l3" ? 0 : (upgradedPerController.get(ctrl.id) ?? 0);
        const remaining = Math.max(0, C.CONTROLLER_MAX_UPGRADE_PER_TICK + bonus - already);
        energySpend = Math.min(energySpend, remaining);
      }
      if (energySpend <= 0) continue;
      const boostedBonuses = c.body.map((p) =>
        p.type === C.WORK && p.boost && C.BOOSTS.work?.[p.boost]?.upgradeController > 0
          ? C.BOOSTS.work[p.boost].upgradeController - 1
          : 0,
      );
      boostedBonuses.sort((a, b) => b - a);
      let bonusSum = 0;
      for (let bi = 0; bi < Math.min(energySpend, boostedBonuses.length); bi++) bonusSum += boostedBonuses[bi];
      const progressGain = Math.floor(energySpend + bonusSum);
      upgradedPerController.set(ctrl.id, (upgradedPerController.get(ctrl.id) ?? 0) + energySpend);
      removeStore(c.store, "energy", energySpend);
      if ((ctrl.level ?? 0) < 8) {
        ctrl.progress = (ctrl.progress ?? 0) + progressGain;
      }
      const lvl = ctrl.level ?? 1;
      ctrl.ticksToDowngrade = Math.min(
        C.CONTROLLER_DOWNGRADE[lvl] ?? 20000,
        (ctrl.ticksToDowngrade ?? 0) + C.CONTROLLER_DOWNGRADE_RESTORE,
      );
      const faction = world.factions[c.ownerId];
      faction.ledger.upgradeEnergySpent += energySpend;
      faction.gcl.progress += progressGain;
      while (faction.gcl.progress >= faction.gcl.progressTotal) {
        faction.gcl.level += 1;
        faction.gcl.progressTotal = Math.round(C.GCL_MULTIPLY * Math.pow(faction.gcl.level, C.GCL_POW));
      }
      ctrl.progress = ctrl.progress ?? 0;
      if (lvl < 8 && ctrl.progress >= (C.CONTROLLER_LEVELS[lvl] ?? Infinity)) {
        ctrl.progress -= C.CONTROLLER_LEVELS[lvl];
        ctrl.level = lvl + 1;
        ctrl.progressTotal = C.CONTROLLER_LEVELS[ctrl.level] ?? 0;
        ctrl.ticksToDowngrade = Math.floor((C.CONTROLLER_DOWNGRADE[ctrl.level] ?? 20000) / 2);
        ctrl.safeModeAvailable = (ctrl.safeModeAvailable ?? 0) + 1;
      }
      logEvent(world, c.pos.roomName, C.EVENT_UPGRADE_CONTROLLER, c.id, { amount: progressGain, energySpent: energySpend });
    } else if (it.kind === "claim_controller") {
      const ctrl = world.structures[it.args.targetId];
      if (!ctrl || ctrl.structureType !== "controller" || ctrl.ownerId) continue;
      const safeOwner = getRoomSafeModeOwner(idx, ctrl.pos.roomName);
      if (safeOwner && !isFriendly(world, safeOwner, c.ownerId)) continue;
      const faction = world.factions[c.ownerId];
      const ownedCount = Object.values(world.structures).filter(
        (s) => s.structureType === "controller" && s.ownerId === c.ownerId,
      ).length;
      if (ownedCount >= faction.gcl.level) continue;
      ctrl.ownerId = c.ownerId;
      ctrl.level = 1;
      ctrl.progress = 0;
      ctrl.progressTotal = C.CONTROLLER_LEVELS[1];
      ctrl.ticksToDowngrade = C.CONTROLLER_DOWNGRADE[1];
      ctrl.safeModeAvailable = 1;
      ctrl.reservation = null;
    } else if (it.kind === "reserve_controller") {
      const ctrl = world.structures[it.args.targetId];
      if (!ctrl || ctrl.structureType !== "controller" || ctrl.ownerId) continue;
      const safeOwner = getRoomSafeModeOwner(idx, ctrl.pos.roomName);
      if (safeOwner && !isFriendly(world, safeOwner, c.ownerId)) continue;
      const power = calcActiveBodyparts(c, C.CLAIM) * C.CONTROLLER_RESERVE;
      ctrl.reservation = {
        username: world.factions[c.ownerId].username,
        ownerId: c.ownerId,
        ticksToEnd: Math.min(C.CONTROLLER_RESERVE_MAX, (ctrl.reservation?.ticksToEnd ?? 0) + power),
      };
      logEvent(world, c.pos.roomName, C.EVENT_RESERVE_CONTROLLER, c.id, { amount: power });
    } else if (it.kind === "attack_controller") {
      const ctrl = world.structures[it.args.targetId];
      if (!ctrl || ctrl.structureType !== "controller") continue;
      if (ctrl.safeMode && ctrl.safeMode > 0) continue;
      const power = calcActiveBodyparts(c, C.CLAIM) * C.CONTROLLER_CLAIM_DOWNGRADE;
      if (ctrl.ownerId) {
        ctrl.ticksToDowngrade = Math.max(0, (ctrl.ticksToDowngrade ?? 0) - power);
        ctrl.upgradeBlocked = C.CONTROLLER_ATTACK_BLOCKED_UPGRADE;
      } else if (ctrl.reservation) {
        ctrl.reservation.ticksToEnd -= calcActiveBodyparts(c, C.CLAIM);
        if (ctrl.reservation.ticksToEnd <= 0) ctrl.reservation = null;
      }
      logEvent(world, c.pos.roomName, C.EVENT_ATTACK_CONTROLLER, c.id, {});
    } else if (it.kind === "generate_safe_mode") {
      const ctrl = world.structures[it.args.targetId];
      if (!ctrl || ctrl.structureType !== "controller" || ctrl.ownerId !== c.ownerId) continue;
      if ((c.store.G ?? 0) >= 1000) {
        removeStore(c.store, "G", 1000);
        ctrl.safeModeAvailable = (ctrl.safeModeAvailable ?? 0) + 1;
      }
    } else if (it.kind === "sign_controller") {
      const ctrl = world.structures[it.args.targetId];
      if (!ctrl || ctrl.structureType !== "controller") continue;
      ctrl.sign = {
        username: world.factions[c.ownerId].username,
        text: it.args.text,
        time: world.time,
        datetime: new Date(),
      };
    }
  }
}

function resolveLogistics(world: WorldState, idx: SpatialIndex, intents: IntentRecord[]): void {
  const findStoreTarget = (id: string) => {
    const c = world.creeps[id];
    if (c) return { pos: c.pos, store: c.store, cap: c.storeCapacity as number | null };
    const pc = world.powerCreeps[id];
    if (pc && pc.pos) return { pos: pc.pos, store: pc.store, cap: pc.storeCapacity as number | null };
    const s = world.structures[id];
    if (s) return { pos: s.pos, store: s.store, cap: s.storeCapacity as number | null };
    const t = world.tombstones[id];
    if (t) return { pos: t.pos, store: t.store, cap: null };
    const ru = world.ruins[id];
    if (ru) return { pos: ru.pos, store: ru.store, cap: null };
    return null;
  };

  for (let i = 0; i < intents.length; i++) {
    const it = intents[i];
    if (it.kind === "transfer" || it.kind === "pc_transfer") {
      const src = findStoreTarget(it.actorId);
      const dst = findStoreTarget(it.args.targetId);
      if (!src || !dst || src.pos.roomName !== dst.pos.roomName || posRange(src.pos.x, src.pos.y, dst.pos.x, dst.pos.y) > 1) continue;
      const res = it.args.resourceType;
      const avail = src.store[res] ?? 0;
      const free = dst.cap === null ? avail : Math.max(0, dst.cap - sumStore(dst.store));
      const amt = Math.min(avail, free, it.args.amount ?? avail);
      if (amt <= 0) continue;
      removeStore(src.store, res, amt);
      addStore(dst.store, res, amt);
      logEvent(world, src.pos.roomName, C.EVENT_TRANSFER, it.actorId, { targetId: it.args.targetId, resourceType: res, amount: amt });
    } else if (it.kind === "withdraw" || it.kind === "pc_withdraw") {
      const dst = findStoreTarget(it.actorId);
      const src = findStoreTarget(it.args.targetId);
      if (!src || !dst || src.pos.roomName !== dst.pos.roomName || posRange(src.pos.x, src.pos.y, dst.pos.x, dst.pos.y) > 1) continue;
      const res = it.args.resourceType;
      const avail = src.store[res] ?? 0;
      const free = dst.cap === null ? avail : Math.max(0, dst.cap - sumStore(dst.store));
      const amt = Math.min(avail, free, it.args.amount ?? avail);
      if (amt <= 0) continue;
      removeStore(src.store, res, amt);
      addStore(dst.store, res, amt);
      logEvent(world, dst.pos.roomName, C.EVENT_TRANSFER, it.args.targetId, { targetId: it.actorId, resourceType: res, amount: amt });
    } else if (it.kind === "pickup" || it.kind === "pc_pickup") {
      const dst = findStoreTarget(it.actorId);
      const r = world.resources[it.args.targetId];
      if (!dst || !r || dst.pos.roomName !== r.pos.roomName || posRange(dst.pos.x, dst.pos.y, r.pos.x, r.pos.y) > 1) continue;
      const free = dst.cap === null ? r.amount : Math.max(0, dst.cap - sumStore(dst.store));
      const amt = Math.min(r.amount, free);
      if (amt <= 0) continue;
      r.amount -= amt;
      addStore(dst.store, r.resourceType, amt);
      if (r.amount <= 0) {
        idx.removeResource(r);
        delete world.resources[r.id];
      }
    } else if (it.kind === "drop" || it.kind === "pc_drop") {
      const src = findStoreTarget(it.actorId);
      if (!src) continue;
      const taken = removeStore(src.store, it.args.resourceType, it.args.amount ?? (src.store[it.args.resourceType] ?? 0));
      if (taken > 0) dropResource(world, idx, src.pos, it.args.resourceType, taken);
    }
  }
}

function findSpawnDropTile(
  world: WorldState,
  idx: SpatialIndex,
  spawn: StructureState,
  dirs?: number[],
  busyDestKeys?: Set<string>,
): { x: number; y: number } | null {
  const order = dirs && dirs.length > 0 ? dirs : [1, 2, 3, 4, 5, 6, 7, 8];
  const room = world.rooms[spawn.pos.roomName];
  if (!room) return null;
  const safeOwner = getRoomSafeModeOwner(idx, spawn.pos.roomName);
  const safeModeOwner = Boolean(safeOwner && safeOwner === spawn.ownerId);
  for (const d of order) {
    const delta = DIRECTION_DELTAS[d];
    if (!delta) continue;
    const x = spawn.pos.x + delta[0];
    const y = spawn.pos.y + delta[1];
    if (x < 0 || x >= 50 || y < 0 || y >= 50) continue;
    // M9: match @screeps/engine _born-creep.js:32 (movement.isTileBusy)
    if (busyDestKeys && busyDestKeys.has(`${spawn.pos.roomName}:${x}:${y}`)) continue;
    if (idx.hasNaturalObstacleAt(spawn.pos.roomName, x, y)) continue;
    const structs = idx.getStructuresAt(spawn.pos.roomName, x, y);
    let hasRoad = false;
    let blocked = false;
    for (let i = 0; i < structs.length; i++) {
      const s = structs[i];
      if (s.structureType === "road") hasRoad = true;
      else if (OBSTACLE_SET.has(s.structureType)) { blocked = true; break; }
    }
    if (blocked) continue;
    // Match @screeps/engine _born-creep.js:18: ANY unwalkable construction site (own OR hostile) blocks spawn birth.
    const sites = idx.getSitesAt(spawn.pos.roomName, x, y);
    if (sites.some((cs) => OBSTACLE_SET.has(cs.structureType))) continue;
    const occ = idx.getOccupantAt(spawn.pos.roomName, x, y);
    if (occ && !(safeModeOwner && occ.ownerId !== spawn.ownerId)) continue;
    if ((room.terrain[y * 50 + x] & 1) !== 0 && !hasRoad) continue;
    return { x, y };
  }
  return null;
}

function resolveStructuresAndPowers(
  world: WorldState,
  idx: SpatialIndex,
  intents: IntentRecord[],
  busyDestKeys?: Set<string>,
): void {
  for (let i = 0; i < intents.length; i++) {
    const it = intents[i];
    if (it.kind === "spawn_cancel") {
      const sp = world.structures[it.actorId];
      if (sp?.spawning && sp.ownerId === it.factionId) {
        const name = sp.spawning.name;
        const c = (idx.creepsByRoom.get(sp.pos.roomName) ?? []).find((cr) => cr.name === name && cr.ownerId === it.factionId && cr.spawning);
        if (c) delete world.creeps[c.id];
        sp.spawning = null;
      }
    } else if (it.kind === "spawn_set_directions") {
      const sp = world.structures[it.actorId];
      if (sp?.spawning && sp.ownerId === it.factionId) sp.spawning.directions = it.args.directions;
    } else if (it.kind === "renew_creep") {
      const sp = world.structures[it.actorId];
      const c = world.creeps[it.args.targetId];
      if (!sp || !c || sp.spawning || sp.ownerId !== it.factionId) continue;
      if (c.body.some((p) => p.type === C.CLAIM)) continue;
      const cost = Math.ceil(calcBodyCost(c.body.map((p) => p.type)) / 2.5 / c.body.length);
      if ((sp.store.energy ?? 0) >= cost) {
        removeStore(sp.store, "energy", cost);
        c.ticksToLive = Math.min(C.CREEP_LIFE_TIME, c.ticksToLive + Math.floor(600 / c.body.length));
      }
    } else if (it.kind === "recycle_creep") {
      const sp = world.structures[it.actorId];
      const c = world.creeps[it.args.targetId];
      if (!sp || !c || sp.ownerId !== it.factionId) continue;
      const refund = Math.min(125, Math.floor(calcBodyCost(c.body.map((p) => p.type)) * (c.ticksToLive / C.CREEP_LIFE_TIME)));
      dropResource(world, idx, sp.pos, "energy", refund);
      for (const [res, amt] of Object.entries(c.store)) if (amt > 0) dropResource(world, idx, c.pos, res, amt);
      delete world.creeps[c.id];
    } else if (it.kind === "activate_safe_mode") {
      // C7: Match @screeps/engine controllers/activateSafeMode.js + global single-room safe mode guard
      const ctrl = world.structures[it.actorId];
      if (!ctrl || ctrl.structureType !== "controller" || ctrl.ownerId !== it.factionId) continue;
      const lvl = ctrl.level ?? 0;
      if (lvl <= 0 || (ctrl.safeModeAvailable ?? 0) <= 0) continue;
      if ((ctrl.safeMode ?? 0) > 0 || (ctrl.safeModeCooldown ?? 0) > 0 || (ctrl.upgradeBlocked ?? 0) > 0) continue;
      const threshold = (C.CONTROLLER_DOWNGRADE[lvl] ?? 0) / 2 - C.CONTROLLER_DOWNGRADE_SAFEMODE_THRESHOLD;
      if (ctrl.ticksToDowngrade !== undefined && ctrl.ticksToDowngrade < threshold) continue;
      const factionHasActiveSafeMode = Object.values(world.structures).some(
        (s) => s.structureType === "controller" && s.ownerId === it.factionId && (s.safeMode ?? 0) > 0,
      );
      if (factionHasActiveSafeMode) continue;
      ctrl.safeModeAvailable = (ctrl.safeModeAvailable ?? 1) - 1;
      ctrl.safeMode = C.SAFE_MODE_DURATION;
      ctrl.safeModeCooldown = C.SAFE_MODE_COOLDOWN;
    } else if (it.kind === "unclaim_controller") {
      const ctrl = world.structures[it.actorId];
      if (ctrl && ctrl.structureType === "controller" && ctrl.ownerId === it.factionId) {
        ctrl.ownerId = undefined; ctrl.level = 0; ctrl.progress = 0;
      }
    } else if (it.kind === "link_transfer") {
      const src = world.structures[it.actorId];
      const dst = world.structures[it.args.targetId];
      if (!src || !dst || src.structureType !== "link" || dst.structureType !== "link" || src.ownerId !== it.factionId) continue;
      if ((src.cooldown ?? 0) > 0) continue;
      const free = Math.max(0, C.LINK_CAPACITY - (dst.store.energy ?? 0));
      const sendAmt = Math.min(src.store.energy ?? 0, it.args.amount ?? 0, free);
      if (sendAmt <= 0) continue;
      removeStore(src.store, "energy", sendAmt);
      addStore(dst.store, "energy", sendAmt - Math.ceil(sendAmt * C.LINK_LOSS_RATIO));
      src.cooldown = C.LINK_COOLDOWN * posRange(src.pos.x, src.pos.y, dst.pos.x, dst.pos.y);
    } else if (it.kind === "lab_reaction") {
      const outLab = world.structures[it.actorId];
      const lab1 = world.structures[it.args.lab1Id];
      const lab2 = world.structures[it.args.lab2Id];
      if (!outLab || !lab1 || !lab2 || outLab.ownerId !== it.factionId || (outLab.cooldown ?? 0) > 0) continue;
      const m1 = Object.keys(lab1.store).find((k) => k !== "energy" && lab1.store[k] > 0);
      const m2 = Object.keys(lab2.store).find((k) => k !== "energy" && lab2.store[k] > 0);
      if (!m1 || !m2) continue;
      const prod = C.REACTIONS[m1]?.[m2];
      if (!prod) continue;
      const amt = Math.min(5, lab1.store[m1], lab2.store[m2], C.LAB_MINERAL_CAPACITY - (outLab.store[prod] ?? 0));
      if (amt <= 0) continue;
      removeStore(lab1.store, m1, amt); removeStore(lab2.store, m2, amt);
      addStore(outLab.store, prod, amt);
      outLab.mineralType = prod;
      outLab.cooldown = C.REACTION_TIME[prod] ?? 5;
    } else if (it.kind === "lab_boost") {
      const lab = world.structures[it.actorId];
      const creep = world.creeps[it.args.creepId];
      if (!lab || !creep || lab.ownerId !== it.factionId || !lab.mineralType) continue;
      const comp = lab.mineralType;
      let boosted = 0;
      for (const part of creep.body) {
        if (it.args.bodyPartsCount && boosted >= it.args.bodyPartsCount) break;
        if (part.boost || !C.BOOSTS[part.type]?.[comp]) continue;
        if ((lab.store[comp] ?? 0) < C.LAB_BOOST_MINERAL || (lab.store.energy ?? 0) < C.LAB_BOOST_ENERGY) break;
        removeStore(lab.store, comp, C.LAB_BOOST_MINERAL);
        removeStore(lab.store, "energy", C.LAB_BOOST_ENERGY);
        part.boost = comp;
        boosted++;
        const f = world.factions[it.factionId];
        if (f) { f.ledger.boostMineralCost += C.LAB_BOOST_MINERAL; f.ledger.boostEnergyCost += C.LAB_BOOST_ENERGY; }
      }
      creep.storeCapacity = calcCreepCarryCapacity(creep.body);
    } else if (it.kind === "factory_produce") {
      const fac = world.structures[it.actorId];
      if (!fac || fac.structureType !== "factory" || fac.ownerId !== it.factionId || (fac.cooldown ?? 0) > 0) continue;
      const recipe = C.COMMODITIES[it.args.resourceType];
      if (!recipe) continue;
      if (recipe.level && recipe.level > 0 && (fac.level ?? 0) !== recipe.level) continue;
      let ok = true;
      for (const [comp, amt] of Object.entries(recipe.components)) {
        if ((fac.store[comp] ?? 0) < (amt as number)) { ok = false; break; }
      }
      if (!ok) continue;
      for (const [comp, amt] of Object.entries(recipe.components)) removeStore(fac.store, comp, amt as number);
      addStore(fac.store, it.args.resourceType, recipe.amount);
      fac.cooldown = recipe.cooldown;
    } else if (it.kind === "terminal_send") {
      const term = world.structures[it.actorId];
      if (!term || term.structureType !== "terminal" || term.ownerId !== it.factionId || (term.cooldown ?? 0) > 0) continue;
      const dstTerm = (idx.structuresByRoom.get(it.args.destination) ?? []).find((s) => s.structureType === "terminal");
      if (!dstTerm) continue;
      const dist = getRoomLinearDistance(term.pos.roomName, it.args.destination);
      const fee = Math.ceil(it.args.amount * (1 - Math.exp(-dist / 30)));
      const needEnergy = it.args.resourceType === "energy" ? it.args.amount + fee : fee;
      if ((term.store.energy ?? 0) < needEnergy || (term.store[it.args.resourceType] ?? 0) < it.args.amount) continue;
      removeStore(term.store, "energy", fee);
      removeStore(term.store, it.args.resourceType, it.args.amount);
      addStore(dstTerm.store, it.args.resourceType, it.args.amount);
      term.cooldown = C.TERMINAL_COOLDOWN;
      world.factions[it.factionId].ledger.terminalFeeSpent += fee;
    } else if (it.kind === "observe_room") {
      const f = world.factions[it.factionId];
      if (f && world.rooms[it.args.roomName]) f.observedRoomsNextTick.add(it.args.roomName);
    } else if (it.kind === "process_power") {
      const ps = world.structures[it.actorId];
      if (!ps || ps.structureType !== "powerSpawn" || ps.ownerId !== it.factionId) continue;
      if ((ps.store.power ?? 0) >= 1 && (ps.store.energy ?? 0) >= C.POWER_SPAWN_ENERGY_RATIO) {
        removeStore(ps.store, "power", 1);
        removeStore(ps.store, "energy", C.POWER_SPAWN_ENERGY_RATIO);
        const f = world.factions[it.factionId];
        f.ledger.powerProcessed += 1;
        f.gpl.progress += 1;
      }
    } else if (it.kind === "market_deal") {
      const order = world.marketOrders[it.args.orderId];
      if (!order || !order.active) continue;
      const amt = Math.min(it.args.amount ?? 0, order.remainingAmount);
      if (amt <= 0) continue;
      const faction = world.factions[it.factionId];
      const term = (idx.structuresByRoom.get(it.args.yourRoomName) ?? []).find(
        (s) => s.structureType === "terminal" && s.ownerId === it.factionId,
      );
      if (!term || !faction) continue;
      const costCredits = amt * order.price;
      if (order.type === "sell") {
        if (faction.credits < costCredits) continue;
        faction.credits -= costCredits;
        addStore(term.store, order.resourceType, amt);
        order.remainingAmount -= amt;
      } else {
        if ((term.store[order.resourceType] ?? 0) < amt) continue;
        removeStore(term.store, order.resourceType, amt);
        faction.credits += costCredits;
        order.remainingAmount -= amt;
      }
      if (order.remainingAmount <= 0) order.active = false;
    } else if (it.kind === "pc_use_power") {
      const pc = world.powerCreeps[it.actorId];
      if (!pc || !pc.pos || pc.ownerId !== it.factionId) continue;
      const pState = pc.powers[it.args.power];
      if (!pState || pState.cooldown > 0) continue;
      const info = C.POWER_INFO[it.args.power];
      if (!info) continue;
      const opsNeed = Array.isArray(info.ops) ? info.ops[pState.level - 1] ?? info.ops[0] : (info.ops ?? 0);
      if ((pc.store.ops ?? 0) < opsNeed) continue;
      removeStore(pc.store, "ops", opsNeed);
      pState.cooldown = info.cooldown ?? 0;
      const target = it.args.targetId ? world.structures[it.args.targetId] : undefined;
      if (target) {
        target.effects.push({
          effect: it.args.power,
          level: pState.level,
          ticksRemaining: info.duration ?? 1000,
        });
      }
    } else if (it.kind === "invader_core_reserve") {
      // N4: Match @screeps/engine invader-core/reserveController.js
      const core = world.structures[it.actorId];
      const ctrl = world.structures[it.args.targetId];
      if (!core || core.structureType !== "invaderCore" || !ctrl || ctrl.structureType !== "controller") continue;
      if (ctrl.ownerId || (ctrl.reservation && ctrl.reservation.ownerId !== "Invader")) continue;
      const effect = C.INVADER_CORE_CONTROLLER_POWER * C.CONTROLLER_RESERVE;
      const baseEnd = ctrl.reservation ? ctrl.reservation.ticksToEnd : 1;
      if (baseEnd + effect > C.CONTROLLER_RESERVE_MAX + 1) continue;
      ctrl.reservation = {
        ownerId: "Invader",
        username: "Invader",
        ticksToEnd: baseEnd + effect,
      };
      logEvent(world, ctrl.pos.roomName, C.EVENT_RESERVE_CONTROLLER, core.id, { amount: effect });
    } else if (it.kind === "invader_core_attack_controller") {
      const core = world.structures[it.actorId];
      const ctrl = world.structures[it.args.targetId];
      if (!core || core.structureType !== "invaderCore" || !ctrl || ctrl.structureType !== "controller") continue;
      if (ctrl.reservation) {
        ctrl.reservation.ticksToEnd -= C.INVADER_CORE_CONTROLLER_POWER;
        if (ctrl.reservation.ticksToEnd <= 0) ctrl.reservation = null;
      }
      logEvent(world, ctrl.pos.roomName, C.EVENT_ATTACK_CONTROLLER, core.id, {});
    } else if (it.kind === "launch_nuke") {
      const nuker = world.structures[it.actorId];
      if (!nuker || nuker.structureType !== "nuker" || nuker.ownerId !== it.factionId || (nuker.cooldown ?? 0) > 0) continue;
      if ((nuker.store.energy ?? 0) < C.NUKER_ENERGY_CAPACITY || (nuker.store.G ?? 0) < C.NUKER_GHODIUM_CAPACITY) continue;
      removeStore(nuker.store, "energy", C.NUKER_ENERGY_CAPACITY);
      removeStore(nuker.store, "G", C.NUKER_GHODIUM_CAPACITY);
      nuker.cooldown = C.NUKER_COOLDOWN;
      const id = world.ids.nextId();
      world.nukes[id] = { id, pos: { ...it.args.pos }, launchRoomName: nuker.pos.roomName, ownerId: it.factionId, timeToLand: world.config.nukeLandTime ?? C.NUKE_LAND_TIME };
    }
  }

  // Spawn countdowns, busy tick counter & passive <300 energy regen
  for (const sp of Object.values(world.structures)) {
    if (sp.structureType !== "spawn") continue;
    if (sp.spawning) {
      const f = sp.ownerId ? world.factions[sp.ownerId] : undefined;
      if (f) f.ledger.spawnBusyTicks++;
      if (sp.spawning.remainingTime > 0) sp.spawning.remainingTime -= 1;
      if (sp.spawning.remainingTime <= 0) {
        const drop = findSpawnDropTile(world, idx, sp, sp.spawning.directions, busyDestKeys);
        if (drop) {
          const c = (idx.creepsByRoom.get(sp.pos.roomName) ?? []).find(
            (cr) => cr.name === sp.spawning!.name && cr.ownerId === sp.spawning!.ownerId && cr.spawning,
          );
          if (c) { c.spawning = false; c.pos = { x: drop.x, y: drop.y, roomName: sp.pos.roomName }; }
          sp.spawning = null;
        } else {
          // M9: keep remainingTime = 1 so spawn retries next tick (spawns/tick.js:24)
          sp.spawning.remainingTime = 1;
        }
      }
    }
    if (sp.ownerId) {
      let roomAvail = 0;
      const roomStructs = idx.structuresByRoom.get(sp.pos.roomName) ?? [];
      for (const s of roomStructs) {
        if (s.ownerId === sp.ownerId && (s.structureType === "spawn" || s.structureType === "extension")) {
          roomAvail += s.store.energy ?? 0;
        }
      }
      if (roomAvail < C.SPAWN_ENERGY_CAPACITY && (sp.store.energy ?? 0) < C.SPAWN_ENERGY_CAPACITY) {
        addStore(sp.store, "energy", 1);
      }
    }
  }

  // Nuke countdowns
  for (const [id, nuke] of Object.entries(world.nukes)) {
    nuke.timeToLand -= 1;
    if (nuke.timeToLand <= 0) {
      resolveNukeImpact(world, idx, nuke.pos);
      delete world.nukes[id];
    }
  }
}

function resolveNukeImpact(world: WorldState, idx: SpatialIndex, pos: { x: number; y: number; roomName: string }): void {
  for (const cs of idx.sitesByRoom.get(pos.roomName) ?? []) delete world.constructionSites[cs.id];
  const affected = (idx.structuresByRoom.get(pos.roomName) ?? []).filter((s) => posRange(s.pos.x, s.pos.y, pos.x, pos.y) <= 2);
  for (const s of affected) {
    if (s.structureType === "controller") {
      s.upgradeBlocked = C.CONTROLLER_NUKE_BLOCKED_UPGRADE;
      s.safeMode = undefined;
      continue;
    }
    const dmg = pos.x === s.pos.x && pos.y === s.pos.y ? C.NUKE_DAMAGE[0] : C.NUKE_DAMAGE[2];
    const ramp = s.structureType !== "rampart" ? idx.getRampartAt(pos.roomName, s.pos.x, s.pos.y) : undefined;
    if (ramp) {
      ramp.hits -= dmg;
      if (ramp.hits <= 0) destroyStructure(world, idx, ramp);
    } else {
      s.hits -= dmg;
      if (s.hits <= 0) destroyStructure(world, idx, s);
    }
  }
  for (const c of idx.creepsByRoom.get(pos.roomName) ?? []) killCreep(world, c);
}
