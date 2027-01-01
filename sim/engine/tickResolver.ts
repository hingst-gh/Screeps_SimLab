// sim/engine/tickResolver.ts — Spatially indexed deterministic Screeps tick resolver.
// Verified against @screeps/engine@4.4.4 via sim/referee/fuzzer.ts.
// Implements Must + Phase 2 Groups 1-2 + S3 + S7 rules matching processor.js phase order.

import { SCREEPS_CONSTANTS as C, STRONGHOLDS } from "./constants.ts";
import { DIRECTION_DELTAS, getAdjacentRoomName, getRoomLinearDistance, posRange } from "./coords.ts";
import { SpatialIndex } from "./spatialIndex.ts";
import { computeActiveRooms } from "./roomActivity.ts";
import {
  addStore,
  calcActiveBodyparts,
  calcBodyCost,
  calcCreepCarryCapacity,
  calcPartBoostMultiplier,
  calcTotalReactionsTime,
  getRoomSeatEcon,
  getStructureMaxHits,
  getStructureStoreCapacity,
  isFriendly,
  isIndestructibleStructure,
  isStructureActive,
  removeStore,
  simTickToDate,
  spawnCreepRecord,
  sumStore,
  updateFactionGpl,
  validateConstructionSitePlacement,
  type CreepDeathCause,
  type EnergyDeliveryTarget,
  type WorldState,
  type IntentRecord,
  type CreepState,
  type PowerCreepState,
  type StructureState,
} from "./worldState.ts";
import {
  calcStrongholdReward,
  emitNpcIntents,
  tickEffects,
  tickEnergyDecay,
  tickInvaderTriggersAndCores,
  tickKeeperLairs,
  tickSourcesMineralsDeposits,
  tickStructuresDecayAndTimers,
  tickTombstonesAndRuins,
} from "./npcAi.ts";

const OBSTACLE_SET = new Set<string>(C.OBSTACLE_OBJECT_TYPES);
const ENERGY_DELIVERY_STRUCTURES = new Set<EnergyDeliveryTarget>(["spawn", "extension", "tower", "storage", "terminal", "link"]);
const sharedIndex = new SpatialIndex();

// Test-only mutation switch used exclusively by the fuzzer self-test in sim/tests/rules.test.ts.
export const TEST_MUTATIONS = [
  "none",
  "no_hitback",
  "per_creep_l3",
  "delayed_border",
  "lair_4000",
  "lair_short",
  "no_pull",
  "age_corpse_rate",
  "suicide_corpse_rate",
  "tombstone_decay_plus1",
  "s1_rampart_decay",
  "s2_setpublic_early",
  "s4_site_limit",
  "s5_downgrade_active",
  "l4_downgrade_progress",
  "l4_attack_controller",
  "l5_reserve_cap",
  "l5_gcl_claim",
  "c8_nuke_no_overflow",
  "c8_nuke_keeps_safemode",
  "c8_nuke_leaves_tombstone",
  "l4_levelup_downgrade",
  "l4_leveldown_downgrade",
  "l4_safemode_threshold",
  "s7_tombstone_expire",
  "lab_boost_order",
  "lab_boost_cost",
  "lab_unboost_return",
  "lab_unboost_cooldown",
  "link_loss_zero",
  "link_cooldown_fixed",
  "terminal_cost_wrong",
  "terminal_cooldown_short",
  "pc_ignore_power_enabled",
  "pc_no_ops_cost",
  "pc_tower_power_noop",
  "pc_fortify_allows_damage",
  "pc_shield_hits",
  "pc_operate_spawn_round",
  "pc_disrupt_spawn_noop",
  "damage_indestructible",
  "s6_source_disrupt_noop",
  "l1_energy_structures_ignore",
  "l1_renew_keep_boosts",
  "l2_renew_allow_claim",
  "s8_factory_no_operate_check",
  "s8_process_power_no_boost",
  "n6_powerbank_no_hitback",
  "n6_deposit_no_decay_reset",
  "n6_portal_early_decay",
  "n5_stronghold_no_collapse",
] as const;
export type TestMutation = (typeof TEST_MUTATIONS)[number];
let activeTestMutation: TestMutation = "none";

export function setTestMutation(m: TestMutation): void {
  activeTestMutation = m;
}

export function getLastSpatialIndex(): SpatialIndex {
  return sharedIndex;
}

export function computeFactionVision(
  world: WorldState,
  factionId: string,
  opts?: { preserveObserved?: boolean },
): Set<string> {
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
  if (!opts?.preserveObserved) {
    faction.observedRoomsNextTick.clear();
  }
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

// Match @screeps/engine processor/intents/_create-energy.js:6-54:
// deposit into a surviving container on the tile first, then merge/create a ground pile.
function dropResource(
  world: WorldState,
  idx: SpatialIndex,
  pos: { x: number; y: number; roomName: string },
  res: string,
  amount: number,
  createdIds?: Set<string>,
): void {
  let rem = Math.round(amount);
  if (rem <= 0) return;
  const container = idx.getContainerAt(pos.roomName, pos.x, pos.y);
  if (container && world.structures[container.id] && container.hits > 0) {
    const free = Math.max(0, container.storeCapacity - sumStore(container.store));
    const toContainer = Math.min(rem, free);
    if (toContainer > 0) {
      addStore(container.store, res, toContainer);
      rem -= toContainer;
    }
  }
  if (rem <= 0) return;
  const atTile = idx.getResourcesAt(pos.roomName, pos.x, pos.y);
  const existing = atTile.find((r) => r.resourceType === res && world.resources[r.id] && r.amount > 0);
  if (existing) {
    existing.amount += rem;
    return;
  }
  const id = world.ids.nextId();
  const rec = { id, pos: { ...pos }, resourceType: res, amount: rem };
  world.resources[id] = rec;
  idx.addResource(rec);
  if (createdIds) createdIds.add(id);
}

function getRoomSafeModeOwner(idx: SpatialIndex, roomName: string): string | null {
  const ctrl = idx.controllersByRoom.get(roomName);
  if (ctrl && ctrl.safeMode && ctrl.safeMode > 0 && ctrl.ownerId) return ctrl.ownerId;
  return null;
}

function getEffectLevel(
  effects: Array<{ effect: number; level?: number; ticksRemaining: number }>,
  effectId: number,
  includeZero = false,
): number {
  for (let i = 0; i < effects.length; i++) {
    if (effects[i].effect === effectId && (includeZero ? effects[i].ticksRemaining >= 0 : effects[i].ticksRemaining > 0)) {
      return effects[i].level ?? 1;
    }
  }
  return 0;
}

function isWallFortified(s: StructureState): boolean {
  return (
    activeTestMutation !== "pc_fortify_allows_damage" &&
    (s.structureType === "constructedWall" || s.structureType === "rampart") &&
    (getEffectLevel(s.effects, C.PWR_FORTIFY) > 0 || getEffectLevel(s.effects, C.EFFECT_INVULNERABILITY) > 0)
  );
}

function isStructIndestructible(s: StructureState): boolean {
  return activeTestMutation !== "damage_indestructible" && isIndestructibleStructure(s);
}

function hasInvulnerableEffect(effects: Array<{ effect: number; level?: number; ticksRemaining: number }>): boolean {
  return (
    activeTestMutation !== "pc_fortify_allows_damage" &&
    (getEffectLevel(effects, C.PWR_FORTIFY, true) > 0 || getEffectLevel(effects, C.EFFECT_INVULNERABILITY, true) > 0)
  );
}

function clearControllerOnInvaderCoreDestroy(idx: SpatialIndex, roomName: string): void {
  const ctrl = idx.controllersByRoom.get(roomName);
  if (!ctrl) return;
  ctrl.ownerId = undefined;
  ctrl.level = 0;
  ctrl.progress = 0;
  ctrl.progressTotal = 0;
  ctrl.ticksToDowngrade = undefined;
  ctrl.safeMode = undefined;
  ctrl.safeModeAvailable = 0;
  ctrl.safeModeCooldown = undefined;
  ctrl.isPowerEnabled = false;
  ctrl.effects = [];
}

function calcTowerEffect(base: number, dist: number, opEffect: number, disEffect: number): number {
  let amount = base;
  if (dist > C.TOWER_OPTIMAL_RANGE) {
    const range = dist > C.TOWER_FALLOFF_RANGE ? C.TOWER_FALLOFF_RANGE : dist;
    amount -= (amount * C.TOWER_FALLOFF * (range - C.TOWER_OPTIMAL_RANGE)) / (C.TOWER_FALLOFF_RANGE - C.TOWER_OPTIMAL_RANGE);
  }
  if (opEffect !== 1) amount *= opEffect;
  if (disEffect !== 1) amount *= disEffect;
  return Math.floor(amount);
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

// Exact execution order from @screeps/engine creeps/intents.js:15-17
const CREEP_ACTION_ORDER: Record<string, number> = {
  drop: 0,
  transfer: 1,
  withdraw: 2,
  pickup: 3,
  heal: 4,
  ranged_heal: 5,
  dismantle: 6,
  attack: 7,
  harvest: 8,
  move: 9,
  move_follow: 9,
  repair: 10,
  build: 11,
  ranged_mass_attack: 12,
  ranged_attack: 13,
  say: 14,
  suicide: 15,
  claim_controller: 16,
  upgrade_controller: 17,
  reserve_controller: 18,
  attack_controller: 19,
  generate_safe_mode: 20,
  sign_controller: 21,
  pull: 22,
};

function toRefFactionKey(factionId: string): string {
  if (factionId === "Invader") return "2";
  if (factionId === "Source Keeper") return "3";
  return factionId;
}

function isArrayIndexKey(k: string): boolean {
  const n = Number(k);
  return Number.isInteger(n) && n >= 0 && n < 0xffffffff && String(n) === k;
}

function orderFactionIdsLikeJs(factionIds: Iterable<string>): string[] {
  const intKeys: Array<{ fid: string; num: number }> = [];
  const otherKeys: string[] = [];
  for (const fid of factionIds) {
    const rk = toRefFactionKey(fid);
    if (isArrayIndexKey(rk)) intKeys.push({ fid, num: Number(rk) });
    else otherKeys.push(fid);
  }
  intKeys.sort((a, b) => a.num - b.num);
  return [...intKeys.map((e) => e.fid), ...otherKeys];
}

const SINGLE_SLOT_OBJECT_INTENT_KINDS = new Set([
  "spawn_creep",
  "spawn_cancel",
  "spawn_set_directions",
  "renew_creep",
  "recycle_creep",
  "tower_attack",
  "tower_heal",
  "tower_repair",
  "rampart_set_public",
  "link_transfer",
  "lab_reaction",
  "lab_reverse_reaction",
  "lab_boost",
  "lab_unboost",
  "pc_move",
  "pc_enable_room",
  "pc_use_power",
  "pc_transfer",
  "pc_withdraw",
  "pc_pickup",
  "pc_drop",
  "factory_produce",
  "terminal_send",
  "activate_safe_mode",
  "unclaim_controller",
  "observe_room",
  "process_power",
  "launch_nuke",
]);

function arbitrateIntents(intents: IntentRecord[]): IntentRecord[] {
  const byCreepKind = new Map<string, Map<string, IntentRecord>>();
  const byObjectKind = new Map<string, IntentRecord>();
  const other: IntentRecord[] = [];

  for (let i = 0; i < intents.length; i++) {
    const intent = intents[i];
    const k = intent.kind;
    if (k in CREEP_ACTION_ORDER) {
      let slots = byCreepKind.get(intent.actorId);
      if (!slots) { slots = new Map(); byCreepKind.set(intent.actorId, slots); }
      const slot = k === "move_follow" ? "move" : k;
      slots.set(slot, intent);
    } else if (SINGLE_SLOT_OBJECT_INTENT_KINDS.has(k)) {
      byObjectKind.set(`${intent.actorId}\0${k}`, intent);
    } else {
      other.push(intent);
    }
  }

  const out: IntentRecord[] = [...other, ...byObjectKind.values()];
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

interface MoveCandidate {
  kind: "creep" | "pc";
  actor: CreepState | PowerCreepState;
  fromX: number;
  fromY: number;
  roomName: string;
  toX: number;
  toY: number;
}

const LOGISTICS_KINDS = new Set(["drop", "transfer", "withdraw", "pickup", "pc_drop", "pc_transfer", "pc_withdraw", "pc_pickup"]);
const COMBAT_KINDS = new Set(["heal", "ranged_heal", "attack", "ranged_mass_attack", "ranged_attack", "tower_attack", "tower_heal", "tower_repair"]);
const WORK_KINDS = new Set(["dismantle", "harvest", "repair", "build", "upgrade_controller", "claim_controller", "reserve_controller", "attack_controller", "sign_controller", "generate_safe_mode"]);
const STRUCT_AND_ROOM_INTENT_KINDS = new Set([
  "spawn_creep",
  "spawn_cancel",
  "spawn_set_directions",
  "renew_creep",
  "recycle_creep",
  "activate_safe_mode",
  "unclaim_controller",
  "link_transfer",
  "lab_reaction",
  "lab_boost",
  "lab_unboost",
  "factory_produce",
  "terminal_send",
  "observe_room",
  "process_power",
  "invader_core_reserve",
  "invader_core_attack_controller",
  "invader_core_upgrade_controller",
  "invader_core_transfer",
  "invader_core_create_creep",
  "pc_enable_room",
  "pc_use_power",
  "pc_renew",
  "launch_nuke",
  "remove_site",
  "rampart_set_public",
  "create_site",
]);

const GLOBAL_POWER_KINDS = new Set([
  "pc_create",
  "pc_spawn",
  "pc_upgrade",
  "pc_delete",
  "pc_rename",
  "pc_suicide",
]);

const GLOBAL_MARKET_KINDS = new Set([
  "market_create_order",
  "market_cancel_order",
  "market_change_price",
  "market_extend_order",
  "market_deal",
]);

export function resolveTick(world: WorldState, skipNpcAi = false): void {
  world.lastBeams = [];
  world.lastDeaths = [];
  const rooms = world.rooms;
  for (const rn in rooms) {
    const room = rooms[rn];
    if (room.eventLog.length > 0) room.eventLog = [];
  }
  // Clear observer.observeRoom each tick (processor.js:116-118)
  for (const sid in world.structures) {
    const s = world.structures[sid];
    if (s.structureType === "observer" && s.observeRoom !== null && s.observeRoom !== undefined) {
      s.observeRoom = null;
    }
  }

  if (!skipNpcAi) emitNpcIntents(world);

  const activeRooms = world.config.idleRoomFastPath ? computeActiveRooms(world) : undefined;
  const idx = sharedIndex;
  idx.rebuild(world, activeRooms);

  const rawIntents = world.intents;
  const arbitratedIntents = arbitrateIntents(rawIntents);
  world.intents = [];

  // C8: nukes/pretick.js — null createCreep when landTime == 1 + gameTime
  let nukeLandingRooms: Set<string> | null = null;
  for (const id in world.nukes) {
    const n = world.nukes[id];
    if (n.timeToLand === 1) {
      if (!nukeLandingRooms) nukeLandingRooms = new Set<string>();
      nukeLandingRooms.add(n.pos.roomName);
    }
  }
  const intents = nukeLandingRooms
    ? arbitratedIntents.filter((it) => {
        if (it.kind !== "spawn_creep") return true;
        const sp = world.structures[it.actorId];
        return !sp || !nukeLandingRooms!.has(sp.pos.roomName);
      })
    : arbitratedIntents;
  let newlyLaunchedNukeIds: Set<string> | null = null;

  for (let i = 0; i < intents.length; i++) {
    const f = world.factions[intents[i].factionId];
    if (f) f.ledger.ordersCount++;
  }

  // Snapshot start-of-tick TTL, positions, and tombstone/ruin keys before any intents run (processor.js:50)
  const startPos = new Map<string, { x: number; y: number; roomName: string }>();
  const startTtlByCreep = new Map<string, number>();
  let preTombstones: Set<string> | null = null;
  for (const id in world.tombstones) {
    if (!preTombstones) preTombstones = new Set<string>();
    preTombstones.add(id);
  }
  let preRuins: Set<string> | null = null;
  for (const id in world.ruins) {
    if (!preRuins) preRuins = new Set<string>();
    preRuins.add(id);
  }
  const preCreeps = world.creeps;
  for (const id in preCreeps) {
    const c = preCreeps[id];
    startTtlByCreep.set(id, c.ticksToLive);
    if (!c.spawning) startPos.set(id, { x: c.pos.x, y: c.pos.y, roomName: c.pos.roomName });
  }
  const prePcs = world.powerCreeps;
  for (const id in prePcs) {
    const pc = prePcs[id];
    if (pc.pos) startPos.set(id, { x: pc.pos.x, y: pc.pos.y, roomName: pc.pos.roomName });
  }

  // ── Pre-movement room/meta intents ──
  for (let i = 0; i < intents.length; i++) {
    const it = intents[i];
    if (it.kind === "rampart_set_public" && activeTestMutation === "s2_setpublic_early") {
      const s = world.structures[it.actorId];
      if (s && s.ownerId === it.factionId && s.structureType === "rampart") {
        s.isPublic = Boolean(it.args.isPublic);
      }
    } else if (it.kind === "pc_say") {
      const pc = world.powerCreeps[it.actorId];
      if (pc && pc.ownerId === it.factionId) pc.saying = it.args.message;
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
      if (s && !isIndestructibleStructure(s) && (s.ownerId === it.factionId || s.structureType === "road" || s.structureType === "container")) {
        idx.removeStructure(s);
        delete world.structures[it.actorId];
      }
    }
  }

  let globalPowerIntents: IntentRecord[] | null = null;
  let globalMarketIntents: IntentRecord[] | null = null;
  for (let i = 0; i < intents.length; i++) {
    const it = intents[i];
    if (GLOBAL_POWER_KINDS.has(it.kind)) {
      if (!globalPowerIntents) globalPowerIntents = [];
      globalPowerIntents.push(it);
    } else if (GLOBAL_MARKET_KINDS.has(it.kind)) {
      if (!globalMarketIntents) globalMarketIntents = [];
      globalMarketIntents.push(it);
    }
  }

  // ── STAGE 1: Execute intents in exact processor.js order ─────────────────
  // JS Object.keys order puts array-index ref user IDs first ("2"=Invader, "3"=Source Keeper),
  // then player faction IDs in first-intent insertion order; within each faction, actors in
  // insertion order; within each creep, CREEP_ACTION_ORDER from creeps/intents.js:15-17.
  const canEnterTileForMoveAdd = (roomName: string, x: number, y: number, ownerId: string, kind: "creep" | "pc"): boolean => {
    if (idx.hasNaturalObstacleAt(roomName, x, y)) return false;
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

  const destBuckets = new Map<string, MoveCandidate[]>();
  const affectedCnt = new Map<string, number>();
  const pulledBy = new Map<string, string>(); // targetId -> pullerId
  const pulling = new Map<string, string>(); // pullerId -> targetId
  const addMoveCandidate = (cand: MoveCandidate) => {
    const destKey = `${cand.roomName}:${cand.toX}:${cand.toY}`;
    let list = destBuckets.get(destKey);
    if (!list) { list = []; destBuckets.set(destKey, list); }
    list.push(cand);
    affectedCnt.set(destKey, (affectedCnt.get(destKey) ?? 0) + 1);
  };

  const pendingCombat = { creepDamage: new Map<string, number>(), creepHeal: new Map<string, number>() };
  const upgradedPerController = new Map<string, number>();
  const upgradedControllerIds = new Set<string>();
  const pendingUpgradeBlocked = new Map<string, number>();
  const pendingSafeModeActivated = new Set<string>();
  const newlySpawnedBySpawnIds = new Set<string>();
  const pendingTerminalSends: Array<{ factionId: string; termId: string; resourceType: string; amount: number; destination: string; description?: string; preCooldown: number; preOperateTerminalLevel: number }> = [];
  let pendingExtractorCooldowns: Set<string> | null = null;
  let pendingDepositCooldowns: Map<string, number> | null = null;
  const markExtractorCooldown = (extId: string) => {
    if (!pendingExtractorCooldowns) pendingExtractorCooldowns = new Set<string>();
    pendingExtractorCooldowns.add(extId);
  };
  const markDepositCooldown = (depId: string, cd: number) => {
    if (!pendingDepositCooldowns) pendingDepositCooldowns = new Map<string, number>();
    pendingDepositCooldowns.set(depId, cd);
  };

  const isStage1Kind = (k: string): boolean =>
    k in CREEP_ACTION_ORDER ||
    k === "pc_move" ||
    LOGISTICS_KINDS.has(k) ||
    COMBAT_KINDS.has(k) ||
    WORK_KINDS.has(k) ||
    STRUCT_AND_ROOM_INTENT_KINDS.has(k);

  // Match processor.js:234 (_calc_spawns): snapshot `off` before Stage 1 intents (e.g. claim_controller).
  // Single O(N) pass per room with spawns; fast-path allocates nothing when within RCL limits.
  let preStage1OffIds: Set<string> | null = null;
  let newlyCreatedSiteIds: Set<string> | null = null;
  let newlyBuiltContainerIds: Set<string> | null = null;
  let newlyBuiltRoadIds: Set<string> | null = null;
  let newlyBuiltStructureIds: Set<string> | null = null;
  const markContainerBuilt = (id: string) => {
    if (!newlyBuiltContainerIds) newlyBuiltContainerIds = new Set<string>();
    newlyBuiltContainerIds.add(id);
  };
  const markRoadBuilt = (id: string) => {
    if (!newlyBuiltRoadIds) newlyBuiltRoadIds = new Set<string>();
    newlyBuiltRoadIds.add(id);
  };
  const markStructureBuilt = (id: string) => {
    if (!newlyBuiltStructureIds) newlyBuiltStructureIds = new Set<string>();
    newlyBuiltStructureIds.add(id);
  };
  if (idx.spawns.length > 0) {
    let checkedRooms: Set<string> | null = null;
    let firstCheckedRoom = "";
    for (let si = 0; si < idx.spawns.length; si++) {
      const rn = idx.spawns[si].pos.roomName;
      if (si === 0) {
        firstCheckedRoom = rn;
      } else if (rn === firstCheckedRoom || (checkedRooms && checkedRooms.has(rn))) {
        continue;
      } else {
        if (!checkedRooms) { checkedRooms = new Set<string>(); checkedRooms.add(firstCheckedRoom); }
        checkedRooms.add(rn);
      }
      const rStructs = idx.structuresByRoom.get(rn);
      if (!rStructs) continue;
      const ctrl = idx.controllersByRoom.get(rn);
      const ctrlLvl = ctrl && ctrl.ownerId && (ctrl.level ?? 0) >= 1 ? (ctrl.level ?? 0) : 0;
      const ctrlOwner = ctrlLvl >= 1 ? ctrl!.ownerId : undefined;
      const maxSp = C.CONTROLLER_STRUCTURES.spawn[ctrlLvl] ?? 0;
      const maxEx = C.CONTROLLER_STRUCTURES.extension[ctrlLvl] ?? 0;
      let spCount = 0;
      let exCount = 0;
      let hasForeignOwner = false;
      for (let j = 0; j < rStructs.length; j++) {
        const rs = rStructs[j];
        if (!world.structures[rs.id]) continue;
        if (rs.structureType === "spawn") {
          if (rs.ownerId !== ctrlOwner) hasForeignOwner = true;
          else spCount++;
        } else if (rs.structureType === "extension") {
          if (rs.ownerId !== ctrlOwner) hasForeignOwner = true;
          else exCount++;
        }
      }
      if (!hasForeignOwner && spCount <= maxSp && exCount <= maxEx) continue;
      if (!preStage1OffIds) preStage1OffIds = new Set<string>();
      const ownSpawns: StructureState[] = [];
      const ownExts: StructureState[] = [];
      for (let j = 0; j < rStructs.length; j++) {
        const rs = rStructs[j];
        if (!world.structures[rs.id]) continue;
        if (rs.structureType === "spawn") {
          if (rs.ownerId !== ctrlOwner) preStage1OffIds.add(rs.id);
          else ownSpawns.push(rs);
        } else if (rs.structureType === "extension") {
          if (rs.ownerId !== ctrlOwner) preStage1OffIds.add(rs.id);
          else ownExts.push(rs);
        }
      }
      if (ctrl && ownSpawns.length > maxSp) {
        const cx = ctrl.pos.x;
        const cy = ctrl.pos.y;
        ownSpawns.sort((a, b) =>
          Math.max(Math.abs(a.pos.x - cx), Math.abs(a.pos.y - cy)) -
          Math.max(Math.abs(b.pos.x - cx), Math.abs(b.pos.y - cy)),
        );
        for (let k = maxSp; k < ownSpawns.length; k++) preStage1OffIds.add(ownSpawns[k].id);
      }
      if (ctrl && ownExts.length > maxEx) {
        const cx = ctrl.pos.x;
        const cy = ctrl.pos.y;
        ownExts.sort((a, b) =>
          Math.max(Math.abs(a.pos.x - cx), Math.abs(a.pos.y - cy)) -
          Math.max(Math.abs(b.pos.x - cx), Math.abs(b.pos.y - cy)),
        );
        for (let k = maxEx; k < ownExts.length; k++) preStage1OffIds.add(ownExts[k].id);
      }
    }
  }

  const getIntentRoomName = (it: IntentRecord): string => {
    const c = world.creeps[it.actorId];
    if (c) return c.pos.roomName;
    const s = world.structures[it.actorId];
    if (s) return s.pos.roomName;
    const cs = world.constructionSites[it.actorId];
    if (cs) return cs.pos.roomName;
    const pc = world.powerCreeps[it.actorId];
    if (pc?.pos) return pc.pos.roomName;
    if (world.rooms[it.actorId]) return it.actorId;
    return "__global__";
  };

  const roomGroups = new Map<string, Map<string, Map<string, IntentRecord[]>>>();
  for (let i = 0; i < rawIntents.length; i++) {
    const it = rawIntents[i];
    const rn = getIntentRoomName(it);
    let factionActorGroups = roomGroups.get(rn);
    if (!factionActorGroups) { factionActorGroups = new Map(); roomGroups.set(rn, factionActorGroups); }
    let actorMap = factionActorGroups.get(it.factionId);
    if (!actorMap) { actorMap = new Map(); factionActorGroups.set(it.factionId, actorMap); }
    if (isStage1Kind(it.kind) && !actorMap.has(it.actorId)) {
      actorMap.set(it.actorId, []);
    }
  }
  for (let i = 0; i < intents.length; i++) {
    const it = intents[i];
    if (!isStage1Kind(it.kind)) continue;
    const rn = getIntentRoomName(it);
    let factionActorGroups = roomGroups.get(rn);
    if (!factionActorGroups) { factionActorGroups = new Map(); roomGroups.set(rn, factionActorGroups); }
    let actorMap = factionActorGroups.get(it.factionId);
    if (!actorMap) { actorMap = new Map(); factionActorGroups.set(it.factionId, actorMap); }
    let arr = actorMap.get(it.actorId);
    if (!arr) { arr = []; actorMap.set(it.actorId, arr); }
    arr.push(it);
  }

  for (const factionActorGroups of roomGroups.values()) {
    const orderedFactions = orderFactionIdsLikeJs(factionActorGroups.keys());
    for (let fi = 0; fi < orderedFactions.length; fi++) {
      const actorMap = factionActorGroups.get(orderedFactions[fi])!;
      for (const [actorId, arr] of actorMap.entries()) {
        if (arr.length === 0) continue;
        const isCreepActor = Boolean(world.creeps[actorId]);
        if (isCreepActor && arr.length > 1) {
          arr.sort((a, b) => (CREEP_ACTION_ORDER[a.kind] ?? 99) - (CREEP_ACTION_ORDER[b.kind] ?? 99) || a.seq - b.seq);
        }

        for (let i = 0; i < arr.length; i++) {
          const it = arr[i];
          // Per creeps/intents.js:28: if creep already died (e.g. suicide), stop processing its actions
          if (isCreepActor && !world.creeps[actorId]) break;

          if (LOGISTICS_KINDS.has(it.kind)) {
            resolveLogisticsIntent(world, idx, it);
          } else if (COMBAT_KINDS.has(it.kind)) {
            resolveCombatIntent(world, idx, it, pendingCombat, newlyBuiltStructureIds);
          } else if (WORK_KINDS.has(it.kind)) {
            resolveWorkIntent(
              world,
              idx,
              it,
              upgradedPerController,
              upgradedControllerIds,
              pendingUpgradeBlocked,
              markContainerBuilt,
              markRoadBuilt,
              markStructureBuilt,
              markExtractorCooldown,
              markDepositCooldown,
              newlyBuiltStructureIds,
            );
          } else if (it.kind === "move" || it.kind === "move_follow" || it.kind === "pc_move") {
            const isPc = it.kind === "pc_move";
            const actor = isPc ? world.powerCreeps[it.actorId] : world.creeps[it.actorId];
            if (!actor || !actor.pos || actor.ownerId !== it.factionId) continue;
            if (!isPc && (actor as CreepState).spawning) continue;
            let tx = actor.pos.x;
            let ty = actor.pos.y;
            if (it.kind === "move_follow") {
              const target = world.creeps[it.args.targetId];
              if (!target || target.pos.roomName !== actor.pos.roomName || posRange(actor.pos.x, actor.pos.y, target.pos.x, target.pos.y) !== 1) {
                continue;
              }
              tx = target.pos.x;
              ty = target.pos.y;
            } else {
              const delta = DIRECTION_DELTAS[it.args.direction];
              if (!delta) continue;
              tx = actor.pos.x + delta[0];
              ty = actor.pos.y + delta[1];
              if (tx < 0 || tx > 49 || ty < 0 || ty > 49) continue;
            }
            if (tx === actor.pos.x && ty === actor.pos.y) continue;
            if (!canEnterTileForMoveAdd(actor.pos.roomName, tx, ty, actor.ownerId, isPc ? "pc" : "creep")) continue;
            addMoveCandidate({
              kind: isPc ? "pc" : "creep",
              actor,
              fromX: actor.pos.x,
              fromY: actor.pos.y,
              roomName: actor.pos.roomName,
              toX: tx,
              toY: ty,
            });
          } else if (it.kind === "say") {
            const c = world.creeps[it.actorId];
            if (c && c.ownerId === it.factionId) c.saying = it.args.message;
          } else if (it.kind === "suicide") {
            const c = world.creeps[it.actorId];
            if (c && !c.spawning && c.ownerId === it.factionId) {
              const dropRate = c.ownerId === "Invader"
                ? 0
                : activeTestMutation === "suicide_corpse_rate"
                  ? 0.1
                  : C.CREEP_CORPSE_RATE;
              killCreep(world, idx, c, dropRate, startTtlByCreep.get(c.id), "suicide");
            }
          } else if (it.kind === "pull") {
            if (activeTestMutation === "no_pull") continue;
            const puller = world.creeps[it.actorId];
            const target = world.creeps[it.args.targetId];
            if (!puller || !target || puller.spawning || target.spawning || puller.ownerId !== it.factionId) continue;
            if (puller.pos.roomName !== target.pos.roomName) continue;
            if (posRange(puller.pos.x, puller.pos.y, target.pos.x, target.pos.y) > 1) continue;
            // Match @screeps/engine movement.js:69-75 recursive cycle check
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
          } else if (STRUCT_AND_ROOM_INTENT_KINDS.has(it.kind)) {
            if (it.kind === "create_site" && !newlyCreatedSiteIds) newlyCreatedSiteIds = new Set<string>();
            if (it.kind === "launch_nuke" && !newlyLaunchedNukeIds) newlyLaunchedNukeIds = new Set<string>();
            resolveStructureOrPowerIntent(
              world,
              idx,
              it,
              newlySpawnedBySpawnIds,
              startTtlByCreep,
              pendingSafeModeActivated,
              preStage1OffIds,
              newlyCreatedSiteIds,
              newlyLaunchedNukeIds,
              pendingTerminalSends,
              pendingUpgradeBlocked,
            );
          }
        }
      }
    }
  }

  // ── STAGE 2: Movement validation (movement.check) ────────────────────────
  const { winnersByActor, busyDestKeys } = checkMovement(world, idx, destBuckets, affectedCnt, pulling, pulledBy);

  // ── STAGE 3: Tick phases matching processor.js:354-422 ───────────────────
  // Snapshot roomEnergyAvailable before Stage 3 object ticks (processor.js:338).
  const roomEnergyAvailable = idx.spawns.length > 0 ? new Map<string, number>() : null;
  if (roomEnergyAvailable) {
    for (let si = 0; si < idx.spawns.length; si++) {
      const rn = idx.spawns[si].pos.roomName;
      if (roomEnergyAvailable.has(rn)) continue;
      const rStructs = idx.structuresByRoom.get(rn);
      let avail = 0;
      if (rStructs) {
        for (let j = 0; j < rStructs.length; j++) {
          const rs = rStructs[j];
          if ((rs.structureType === "spawn" || rs.structureType === "extension") && world.structures[rs.id]) {
            if (activeTestMutation === "s5_downgrade_active" || !preStage1OffIds || !preStage1OffIds.has(rs.id)) {
              avail += rs.store.energy ?? 0;
            }
          }
        }
      }
      roomEnergyAvailable.set(rn, avail);
    }
  }

  // Snapshot active PWR_DISRUPT_SPAWN before tickEffects decrements ticksRemaining (spawns/tick.js:13-15)
  let disruptedSpawnIds: Set<string> | null = null;
  if (idx.spawns.length > 0) {
    for (let si = 0; si < idx.spawns.length; si++) {
      const sp = idx.spawns[si];
      if (sp.effects.length > 0 && getEffectLevel(sp.effects, C.PWR_DISRUPT_SPAWN) > 0) {
        if (!disruptedSpawnIds) disruptedSpawnIds = new Set<string>();
        disruptedSpawnIds.add(sp.id);
      }
    }
  }

  // C8: Snapshot controller safeMode / upgradeBlocked before controllers/tick decrements them
  let preNukeCtrl: Map<string, { hadSafeMode: boolean; hadUpgradeBlocked: boolean; wasInvuln: boolean }> | null = null;
  let preInterRoomByCreep: Map<string, string> | null = null;
  if (nukeLandingRooms) {
    preNukeCtrl = new Map();
    for (const rn of nukeLandingRooms) {
      const ctrl = idx.controllersByRoom.get(rn);
      if (!ctrl) continue;
      preNukeCtrl.set(rn, {
        hadSafeMode: (ctrl.safeMode ?? 0) > 0 || pendingSafeModeActivated.has(ctrl.id),
        hadUpgradeBlocked: (ctrl.upgradeBlocked ?? 0) > 0 || pendingUpgradeBlocked.has(ctrl.id),
        wasInvuln: ctrl.effects.some((e) => e.effect === C.EFFECT_INVULNERABILITY && e.ticksRemaining > 0),
      });
    }
  }

  let newlySpawnedKeeperIds: Set<string> | null = null;
  let replacedKeeperIds: Set<string> | null = null;
  if (world.config.enableKeepers) {
    newlySpawnedKeeperIds = new Set<string>();
    replacedKeeperIds = new Set<string>();
    tickKeeperLairs(world, newlySpawnedKeeperIds, activeTestMutation, replacedKeeperIds, activeRooms);
  }

  const containerDecayNewResources = world.config.enableDecay ? new Set<string>() : undefined;
  tickStructuresDecayAndTimers(
    world,
    idx,
    containerDecayNewResources,
    dropResource,
    upgradedControllerIds,
    pendingUpgradeBlocked,
    activeTestMutation,
    pendingSafeModeActivated,
    activeRooms,
    pendingExtractorCooldowns ?? undefined,
    (rn) => clearControllerOnInvaderCoreDestroy(idx, rn),
  );

  // spawns/tick runs after controllers/tick so same-tick downgrade to level 0 suppresses +1 regen.
  if (roomEnergyAvailable) {
    for (let si = 0; si < idx.spawns.length; si++) {
      const sp = idx.spawns[si];
      if (!world.structures[sp.id]) continue;
      if (sp.spawning) {
        const f = sp.ownerId ? world.factions[sp.ownerId] : undefined;
        if (f) f.ledger.spawnBusyTicks++;
        const disrupted =
          activeTestMutation !== "pc_disrupt_spawn_noop" &&
          Boolean(disruptedSpawnIds && disruptedSpawnIds.has(sp.id));
        if (!disrupted) {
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
              // M9: keep remainingTime = 0 (spawnTime = gameTime + 1 => remainingTime = 0 next tick; spawns/tick.js:26, structures.js:1319) so spawn retries next tick
              sp.spawning.remainingTime = 0;
            }
          }
        }
      }
      // Match spawns/tick.js:32-47: passive regen only on active spawns in owned room with RCL >= 1
      const ctrl = idx.controllersByRoom.get(sp.pos.roomName);
      if (sp.ownerId && ctrl && (ctrl.level ?? 0) >= 1 && ctrl.ownerId === sp.ownerId) {
        if (activeTestMutation !== "s5_downgrade_active" && !isStructureActive(world, sp, ctrl)) continue;
        const roomAvail = roomEnergyAvailable.get(sp.pos.roomName) ?? 0;
        if (roomAvail < C.SPAWN_ENERGY_CAPACITY && (sp.store.energy ?? 0) < C.SPAWN_ENERGY_CAPACITY) {
          addStore(sp.store, "energy", 1);
        }
      }
    }
  }
  if (world.config.enableInvaders) {
    tickInvaderTriggersAndCores(world, activeRooms);
    // N5: Tick invaderCore.spawning birth (invader-core/tick.js:29-41)
    for (const sid in world.structures) {
      const core = world.structures[sid];
      if (core.structureType !== "invaderCore" || !core.spawning) continue;
      if (activeRooms && !activeRooms.has(core.pos.roomName)) continue;
      if (core.spawning.remainingTime > 0) core.spawning.remainingTime -= 1;
      if (core.spawning.remainingTime <= 0) {
        const drop = findSpawnDropTile(world, idx, core, undefined, busyDestKeys);
        if (drop) {
          const c = (idx.creepsByRoom.get(core.pos.roomName) ?? []).find(
            (cr) => cr.name === core.spawning!.name && cr.ownerId === core.ownerId && cr.spawning,
          );
          if (c) {
            c.spawning = false;
            c.pos = { x: drop.x, y: drop.y, roomName: core.pos.roomName };
          }
          core.spawning = null;
        } else {
          core.spawning.remainingTime = 0;
        }
      }
    }
  }

  // 3.2 Sources, minerals, deposits
  tickSourcesMineralsDeposits(world, idx, activeRooms, pendingDepositCooldowns ?? undefined, activeTestMutation);

  // 3.3 Energy decay (pre-existing ground piles decay before tombstone/ruin/stomp/damage drops)
  tickEnergyDecay(world, idx, containerDecayNewResources, activeRooms);

  // 3.4 Tombstones & ruins decay (skip Stage 1 creations matching bulk.insert snapshot behavior)
  let hasTombstonesOrRuins = false;
  let newlyCreatedTombstones: Set<string> | null = null;
  let newlyCreatedRuins: Set<string> | null = null;
  for (const id in world.tombstones) {
    hasTombstonesOrRuins = true;
    if (!preTombstones || !preTombstones.has(id)) {
      if (!newlyCreatedTombstones) newlyCreatedTombstones = new Set<string>();
      newlyCreatedTombstones.add(id);
    }
  }
  for (const id in world.ruins) {
    hasTombstonesOrRuins = true;
    if (!preRuins || !preRuins.has(id)) {
      if (!newlyCreatedRuins) newlyCreatedRuins = new Set<string>();
      newlyCreatedRuins.add(id);
    }
  }
  if (hasTombstonesOrRuins) {
    tickTombstonesAndRuins(world, idx, dropResource, newlyCreatedTombstones, newlyCreatedRuins, activeTestMutation, activeRooms);
  }

  // 3.5 Creeps & PowerCreeps tick (exact creeps/tick.js + _add-fatigue.js accumulator)
  const internalFatigue = new Map<string, number>();
  const addFatigue = (obj: CreepState, dFatigue: number) => {
    let cur = internalFatigue.get(obj.id);
    if (cur === undefined) { cur = obj.fatigue; internalFatigue.set(obj.id, cur); }
    let rem = dFatigue;
    if (cur > 0 && rem < 0) {
      const resting = Math.min(cur, -rem);
      cur -= resting;
      rem += resting;
      internalFatigue.set(obj.id, cur);
      obj.fatigue = Math.max(0, cur);
      if (rem === 0) return;
    }
    let target: CreepState = obj;
    while (pulledBy.has(target.id)) {
      const puller = world.creeps[pulledBy.get(target.id)!];
      if (!puller) break;
      target = puller;
    }
    let tCur = internalFatigue.get(target.id);
    if (tCur === undefined) { tCur = target.fatigue; internalFatigue.set(target.id, tCur); }
    tCur += rem;
    internalFatigue.set(target.id, tCur);
    target.fatigue = Math.max(0, tCur);
  };

  const creeps = world.creeps;
  for (const cid in creeps) {
    const c = creeps[cid];
    if (newlySpawnedKeeperIds && newlySpawnedKeeperIds.has(cid)) continue;
    if (newlySpawnedBySpawnIds.has(cid)) continue;
    if (!c) continue;
    if (c.effects.length > 0) tickEffects(c.effects);
    if (c.spawning) {
      const spawner = idx
        .getStructuresAt(c.pos.roomName, c.pos.x, c.pos.y)
        .find((s) => world.structures[s.id] && (s.structureType === "spawn" || s.structureType === "invaderCore"));
      if (!spawner) {
        idx.removeCreep(c);
        delete creeps[cid];
      }
      continue;
    }

    const startTtl = startTtlByCreep.get(c.id) ?? c.ticksToLive;

    // movement.execute(creep)
    const cand = winnersByActor.get(c.id);
    if (cand) {
      const oldX = c.pos.x;
      const oldY = c.pos.y;
      c.pos.x = cand.toX;
      c.pos.y = cand.toY;

      const room = world.rooms[cand.roomName];
      const road = idx.getRoadAt(cand.roomName, cand.toX, cand.toY);
      const isSwamp = room ? (room.terrain[cand.toY * 50 + cand.toX] & 2) !== 0 : false;
      const fatigueRate = road ? 1 : isSwamp ? 10 : 2;
      if (world.config.enableDecay && road && world.structures[road.id] && (!newlyBuiltRoadIds || !newlyBuiltRoadIds.has(road.id))) {
        // S3: movement.js:219 wears road.nextDecayTime AFTER roads/tick.js already ran this tick.
        // Match build.js:287-289: bulk.insert clones without _id so same-tick wearout bulk.update is a no-op.
        road.ticksToDecay = (road.ticksToDecay ?? C.ROAD_DECAY_TIME) - C.ROAD_WEAROUT * c.body.length;
      }

      // Stomp hostile construction site (movement.js:224-233)
      const safeOwner = getRoomSafeModeOwner(idx, cand.roomName);
      if (!safeOwner || safeOwner === c.ownerId) {
        const sitesAtNew = idx.getSitesAt(cand.roomName, cand.toX, cand.toY);
        const hostileSite = sitesAtNew.find(
          (cs) => cs.ownerId !== c.ownerId && world.constructionSites[cs.id] && (!newlyCreatedSiteIds || !newlyCreatedSiteIds.has(cs.id)),
        );
        if (hostileSite) {
          if (hostileSite.progress > 1) {
            dropResource(world, idx, hostileSite.pos, "energy", Math.floor(hostileSite.progress / 2));
          }
          delete world.constructionSites[hostileSite.id];
        }
      }

      // M3: stepping from inner tile onto exit tile leaves fatigue 0 (movement.js:242-246)
      if (isAtEdge(cand.toX, cand.toY) && !isAtEdge(oldX, oldY)) {
        internalFatigue.set(c.id, 0);
        c.fatigue = 0;
      } else {
        addFatigue(c, calcCreepWeightParts(c) * fatigueRate);
      }
    }

    // M1 & M2: Border crossing (exact creeps/tick.js:32-58 order: x==0, y==0, x==49, y==49)
    // Defer mutating c.pos until after TTL/combat death so tombstones & drops stay in the exit room.
    let pendingInterRoom: { x: number; y: number; roomName: string } | null = null;
    let isBorderExit = false;
    if (c.ownerId !== "Invader" && c.ownerId !== "Source Keeper") {
      const prev = startPos.get(c.id);
      const skipDelayed = activeTestMutation === "delayed_border" && (!prev || !isAtEdge(prev.x, prev.y) || c.pos.roomName !== prev.roomName);
      if (!skipDelayed && isAtEdge(c.pos.x, c.pos.y)) {
        let exitDir = 0;
        let nx = c.pos.x;
        let ny = c.pos.y;
        if (c.pos.x === 0) { exitDir = 7; nx = 49; }
        else if (c.pos.y === 0) { exitDir = 1; ny = 49; }
        else if (c.pos.x === 49) { exitDir = 3; nx = 0; }
        else if (c.pos.y === 49) { exitDir = 5; ny = 0; }
        if (exitDir !== 0) {
          const nextRoom = getAdjacentRoomName(c.pos.roomName, exitDir);
          if (nextRoom && world.rooms[nextRoom]) {
            const fromRoom = c.pos.roomName;
            pendingInterRoom = { x: nx, y: ny, roomName: nextRoom };
            isBorderExit = true;
            logEvent(world, fromRoom, C.EVENT_EXIT, c.id, { room: nextRoom, x: nx, y: ny });
          }
        }
      }
    }

    // Portal jump check
    const structsAtNew = idx.getStructuresAt(c.pos.roomName, c.pos.x, c.pos.y);
    const portal = structsAtNew.find((s) => s.structureType === "portal" && s.destination);
    if (portal && portal.destination && world.rooms[portal.destination.roomName]) {
      pendingInterRoom = { ...portal.destination };
      isBorderExit = false;
    }

    // TTL expiration (creeps/tick.js:73-76: gameTime >= ageTime - 1 <=> startTtl <= 1)
    if (startTtl <= 1) {
      const rate = activeTestMutation === "age_corpse_rate" ? 0.1 : C.CREEP_CORPSE_RATE;
      killCreep(world, idx, c, rate, startTtl, "expired");
      continue;
    }
    c.ticksToLive = startTtl - 1;

    // Fatigue decay (creeps/tick.js:86-89)
    const moves = calcPartBoostMultiplier(c, C.MOVE, "fatigue");
    if (moves > 0) addFatigue(c, -2 * moves);

    // Damage & heal resolution (C4, C6, creeps/tick.js:101-133)
    const oldHits = c.hits;
    const dmg = pendingCombat.creepDamage.get(c.id) ?? 0;
    const heal = pendingCombat.creepHeal.get(c.id) ?? 0;
    if (dmg > 0 || heal > 0 || c.hits <= 0) {
      let mitigated = 0;
      if (dmg > 0) {
        let damageReduce = 0;
        let damageEffective = dmg;
        if (c.body.some((bp) => Boolean(bp.boost))) {
          for (let j = 0; j < c.body.length && damageEffective > 0; j++) {
            const part = c.body[j];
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
        killCreep(world, idx, c, C.CREEP_CORPSE_RATE, startTtl, "killed");
        continue;
      }
      c.hits = nextHits;
      if (c.hits !== oldHits) {
        let remHits = c.hits;
        for (let j = c.body.length - 1; j >= 0; j--) {
          if (remHits > 100) {
            c.body[j].hits = 100;
            remHits -= 100;
          } else {
            c.body[j].hits = remHits;
            remHits = 0;
          }
        }
        c.storeCapacity = calcCreepCarryCapacity(c.body);
        if (c.hits < oldHits) {
          // Match creeps/_drop-resources-without-space.js:6-17 (C.RESOURCES_ALL order)
          let excess = sumStore(c.store) - c.storeCapacity;
          if (excess > 0) {
            for (let ri = 0; ri < C.RESOURCES_ALL.length && excess > 0; ri++) {
              const res = C.RESOURCES_ALL[ri];
              const have = c.store[res] ?? 0;
              if (have <= 0) continue;
              const dropAmt = Math.min(have, excess);
              removeStore(c.store, res, dropAmt);
              dropResource(world, idx, c.pos, res, dropAmt);
              excess -= dropAmt;
            }
          }
        }
      }
    }

    if (pendingInterRoom) {
      if (isBorderExit && c.exitedOnTick === world.time - 1) {
        const f = world.factions[c.ownerId];
        if (f) f.ledger.borderBounces++;
      }
      if (nukeLandingRooms && pendingInterRoom.roomName !== c.pos.roomName) {
        if (!preInterRoomByCreep) preInterRoomByCreep = new Map<string, string>();
        preInterRoomByCreep.set(c.id, c.pos.roomName);
      }
      c.pos = pendingInterRoom;
      if (isBorderExit) c.exitedOnTick = world.time;
    }
  }
  if (replacedKeeperIds) {
    for (const kid of replacedKeeperIds) {
      if (world.creeps[kid]) delete world.creeps[kid];
    }
  }

  // PowerCreeps movement, road wearout (ROAD_WEAROUT_POWER_CREEP), portal jump, cooldowns, TTL
  const powerCreeps = world.powerCreeps;
  const pendingPcInterRooms = new Map<string, { x: number; y: number; roomName: string }>();
  for (const pcId in powerCreeps) {
    const pc = powerCreeps[pcId];
    if (pc.effects.length > 0) tickEffects(pc.effects);
    for (const pk in pc.powers) {
      const ps = pc.powers[pk];
      if (ps.cooldown > 0) ps.cooldown--;
    }
    if (!pc.pos) continue;
    const cand = winnersByActor.get(pc.id);
    if (cand) {
      pc.pos.x = cand.toX;
      pc.pos.y = cand.toY;
      const road = idx.getRoadAt(cand.roomName, cand.toX, cand.toY);
      if (world.config.enableDecay && road && world.structures[road.id] && (!newlyBuiltRoadIds || !newlyBuiltRoadIds.has(road.id))) {
        road.ticksToDecay = (road.ticksToDecay ?? C.ROAD_DECAY_TIME) - C.ROAD_WEAROUT_POWER_CREEP;
      }
      const safeOwner = getRoomSafeModeOwner(idx, cand.roomName);
      if (!safeOwner || safeOwner === pc.ownerId) {
        const sitesAtNew = idx.getSitesAt(cand.roomName, cand.toX, cand.toY);
        const hostileSite = sitesAtNew.find(
          (cs) => cs.ownerId !== pc.ownerId && world.constructionSites[cs.id] && (!newlyCreatedSiteIds || !newlyCreatedSiteIds.has(cs.id)),
        );
        if (hostileSite) {
          if (hostileSite.progress > 1) {
            dropResource(world, idx, hostileSite.pos, "energy", Math.floor(hostileSite.progress / 2));
          }
          delete world.constructionSites[hostileSite.id];
        }
      }
    }
    // Match @screeps/engine processor/intents/power-creeps/tick.js:16-47 (border exit, then portal override)
    let pendingPcInterRoom: { x: number; y: number; roomName: string } | null = null;
    if (isAtEdge(pc.pos.x, pc.pos.y) && pc.ownerId !== "Invader" && pc.ownerId !== "Source Keeper") {
      let exitDir = 0;
      let nx = pc.pos.x;
      let ny = pc.pos.y;
      if (pc.pos.x === 0) { exitDir = 7; nx = 49; }
      else if (pc.pos.y === 0) { exitDir = 1; ny = 49; }
      else if (pc.pos.x === 49) { exitDir = 3; nx = 0; }
      else if (pc.pos.y === 49) { exitDir = 5; ny = 0; }
      if (exitDir !== 0) {
        const adjRn = getAdjacentRoomName(pc.pos.roomName, exitDir);
        if (adjRn && world.rooms[adjRn]) {
          pendingPcInterRoom = { x: nx, y: ny, roomName: adjRn };
        }
      }
    }
    const portalAtPc = idx.getStructuresAt(pc.pos.roomName, pc.pos.x, pc.pos.y).find((s) => s.structureType === "portal" && s.destination);
    if (portalAtPc && portalAtPc.destination && world.rooms[portalAtPc.destination.roomName]) {
      pendingPcInterRoom = { ...portalAtPc.destination };
    }
    if (pendingPcInterRoom) {
      pendingPcInterRooms.set(pc.id, pendingPcInterRoom);
    }
    // Match @screeps/engine processor/intents/power-creeps/tick.js:49-67 (damage & heal)
    const pcDmg = pendingCombat.creepDamage.get(pc.id) ?? 0;
    const pcHeal = pendingCombat.creepHeal.get(pc.id) ?? 0;
    if (pcDmg > 0 || pcHeal > 0) {
      pc.hits = Math.min(pc.hitsMax, pc.hits - pcDmg + pcHeal);
    }
    pc.ticksToLive--;
  }

  // 3.6 Nukes tick (exact port of @screeps/engine nukes/tick.js, after creeps/controllers/spawns)
  const killedByNukePcIds = new Set<string>();
  const nukes = world.nukes;
  for (const id in nukes) {
    if (newlyLaunchedNukeIds && newlyLaunchedNukeIds.has(id)) continue;
    const nuke = nukes[id];
    if (nuke.timeToLand <= 0) {
      delete nukes[id];
      continue;
    }
    if (nuke.timeToLand === 1) {
      resolveNukeImpact(
        world,
        idx,
        nuke.pos,
        preNukeCtrl?.get(nuke.pos.roomName),
        preInterRoomByCreep,
        newlyCreatedSiteIds,
        preTombstones,
        preRuins,
        killedByNukePcIds,
        newlyBuiltStructureIds,
      );
      nuke.timeToLand = 0; // Kept in room for 1 tick; deleted next tick (nukes/tick.js:80)
    } else {
      nuke.timeToLand -= 1;
    }
  }

  // 3.65 Global power creep intents & death (exact port of @screeps/engine global-intents/power.js & _diePowerCreep.js)
  let justSpawnedPcIds: Set<string> | null = null;
  if (globalPowerIntents) {
    const usedLevelsByUser = new Map<string, number>();
    const calcFreePowerLevels = (factionId: string): number => {
      const f = world.factions[factionId];
      if (!f) return 0;
      const gpl = f.gpl.level;
      let used = usedLevelsByUser.get(factionId) ?? 0;
      for (const pc of Object.values(world.powerCreeps)) {
        if (pc.ownerId === factionId) used += 1 + pc.level;
      }
      return gpl - used;
    };
    for (let i = 0; i < globalPowerIntents.length; i++) {
      const it = globalPowerIntents[i];
      const f = world.factions[it.factionId];
      if (!f) continue;
      if (it.kind === "pc_create") {
        if (calcFreePowerLevels(it.factionId) <= 0) continue;
        const className = it.args.className;
        if (!Object.values(C.POWER_CLASS).includes(className)) continue;
        const name = String(it.args.name ?? "").substring(0, 50);
        if (!name) continue;
        if (Object.values(world.powerCreeps).some((p) => p.ownerId === it.factionId && p.name === name)) continue;
        const id = world.ids.nextId();
        world.powerCreeps[id] = {
          id,
          name,
          ownerId: it.factionId,
          className,
          level: 0,
          pos: null,
          hits: 0,
          hitsMax: 1000,
          store: {},
          storeCapacity: 100,
          ticksToLive: 0,
          spawnCooldownTime: 0,
          powers: {},
          notifyWhenAttacked: true,
          effects: [],
        };
        usedLevelsByUser.set(it.factionId, (usedLevelsByUser.get(it.factionId) ?? 0) + 1);
      } else if (it.kind === "pc_spawn") {
        const ps = world.structures[it.args.powerSpawnId];
        if (!ps || ps.structureType !== "powerSpawn" || ps.ownerId !== it.factionId) continue;
        const pc = world.powerCreeps[it.actorId];
        if (!pc || pc.ownerId !== it.factionId || pc.pos !== null) continue;
        if (pc.spawnCooldownTime > world.time) continue;
        const occupied = Object.values(world.powerCreeps).some(
          (o) => o.pos && o.pos.roomName === ps.pos.roomName && o.pos.x === ps.pos.x && o.pos.y === ps.pos.y,
        );
        if (occupied) continue;
        pc.pos = { ...ps.pos };
        pc.hits = pc.hitsMax;
        pc.ticksToLive = C.POWER_CREEP_LIFE_TIME;
        pc.spawnCooldownTime = 0;
        pc.deleteTime = undefined;
        if (!justSpawnedPcIds) justSpawnedPcIds = new Set<string>();
        justSpawnedPcIds.add(pc.id);
      } else if (it.kind === "pc_upgrade") {
        if (calcFreePowerLevels(it.factionId) <= 0) continue;
        const pc = world.powerCreeps[it.actorId];
        if (!pc || pc.ownerId !== it.factionId || pc.level >= C.POWER_CREEP_MAX_LEVEL) continue;
        const power = Number(it.args.power);
        const info = C.POWER_INFO[power];
        if (!info || info.className !== pc.className) continue;
        if (!pc.powers[power]) pc.powers[power] = { level: 0, cooldown: 0 };
        if (pc.powers[power].level >= 5) continue;
        if (pc.level < info.level[pc.powers[power].level]) continue;
        pc.level += 1;
        pc.storeCapacity += 100;
        pc.hitsMax += 1000;
        pc.powers[power].level += 1;
      } else if (it.kind === "pc_delete") {
        const pc = world.powerCreeps[it.actorId];
        if (!pc || pc.ownerId !== it.factionId || pc.pos !== null) continue;
        if (it.args.cancel) {
          pc.deleteTime = undefined;
        } else if (!pc.deleteTime) {
          pc.deleteTime = world.time + 1000;
        }
      } else if (it.kind === "pc_rename") {
        const pc = world.powerCreeps[it.actorId];
        if (!pc || pc.ownerId !== it.factionId || pc.pos !== null) continue;
        const name = String(it.args.name ?? "").substring(0, 50);
        if (!name) continue;
        if (Object.values(world.powerCreeps).some((p) => p.ownerId === it.factionId && p.name === name)) continue;
        pc.name = name;
      } else if (it.kind === "pc_suicide") {
        const pc = world.powerCreeps[it.actorId];
        if (!pc || pc.ownerId !== it.factionId || !pc.pos) continue;
        pc.hits = 0; // handled in dying loop below (leaves tombstone)
      }
    }
  }
  for (const pcId in powerCreeps) {
    const pc = powerCreeps[pcId];
    if (!pc.pos) {
      if (pc.deleteTime !== undefined && pc.deleteTime <= world.time) {
        delete powerCreeps[pcId];
      }
      continue;
    }
    if (justSpawnedPcIds && justSpawnedPcIds.has(pc.id)) continue;
    const killedByNuke = killedByNukePcIds.has(pc.id);
    if (pc.ticksToLive <= 0 || pc.hits <= 0 || killedByNuke) {
      if (!killedByNuke) {
        const tombStore: Record<string, number> = {};
        const cont = idx
          .getStructuresAt(pc.pos.roomName, pc.pos.x, pc.pos.y)
          .find((s) => s.structureType === "container" && s.hits > 0 && world.structures[s.id]);
        for (const [res, rawAmt] of Object.entries(pc.store)) {
          let amt = rawAmt ?? 0;
          if (amt <= 0) continue;
          if (cont) {
            const cap = cont.storeCapacity || C.CONTAINER_CAPACITY;
            const toCont = Math.min(amt, Math.max(0, cap - sumStore(cont.store)));
            if (toCont > 0) {
              cont.store[res] = (cont.store[res] ?? 0) + toCont;
              amt -= toCont;
            }
          }
          if (amt > 0) {
            tombStore[res] = (tombStore[res] ?? 0) + amt;
          }
        }
        const tombId = world.ids.nextId();
        world.tombstones[tombId] = {
          id: tombId,
          pos: { ...pc.pos },
          creepName: pc.name,
          creepId: pc.id,
          ownerId: pc.ownerId,
          deathTime: world.time,
          ticksToDecay: Math.max(0, C.TOMBSTONE_DECAY_POWER_CREEP - 1),
          store: tombStore,
        };
      }
      pc.hits = Math.max(0, pc.hits);
      pc.pos = null;
      pc.ticksToLive = 0;
      pc.spawnCooldownTime = world.time + 1000;
    } else {
      const nextPos = pendingPcInterRooms.get(pc.id);
      if (nextPos) {
        pc.pos = nextPos;
        pc.exitedOnTick = world.time;
      }
    }
  }

  // Match @screeps/engine build.js:285-289: bulk.insert clones store:{energy:0} without assigning _id,
  // so same-tick _create-energy.js bulk.update calls on the new container are no-ops.
  const builtContainers = newlyBuiltContainerIds as Set<string> | null;
  if (builtContainers) {
    for (const cid of builtContainers) {
      const s = world.structures[cid];
      if (s && s.structureType === "container") {
        s.store = { energy: 0 };
      }
    }
  }

  // 3.7 Global market & terminal sends (exact port of @screeps/engine processor/global-intents/market.js)
  const hasUserMarketOrders =
    Boolean(globalMarketIntents) ||
    Object.values(world.marketOrders).some((o) => o.ownerId !== "npc");
  if (pendingTerminalSends.length > 0 || hasUserMarketOrders) {
    const terminalsByRoom = new Map<string, StructureState>();
    for (const sid in world.structures) {
      const s = world.structures[sid];
      if (s.structureType === "terminal") terminalsByRoom.set(s.pos.roomName, s);
    }
    const pushTx = (
      fromTerm: StructureState | null,
      toTerm: StructureState | null,
      resourceType: string,
      amount: number,
      fromRoom: string,
      toRoom: string,
      description: string,
      orderMeta?: { id: string; type: "buy" | "sell"; price: number },
    ) => {
      world.transactions.push({
        transactionId: world.ids.nextId(),
        time: world.time,
        sender: fromTerm?.ownerId && fromTerm.ownerId !== "npc" ? { username: world.factions[fromTerm.ownerId]?.username ?? fromTerm.ownerId } : undefined,
        recipient: toTerm?.ownerId && toTerm.ownerId !== "npc" ? { username: world.factions[toTerm.ownerId]?.username ?? toTerm.ownerId } : undefined,
        resourceType,
        amount,
        from: fromRoom,
        to: toRoom,
        description,
        ...(orderMeta ? { order: orderMeta } : {}),
      });
      if (world.transactions.length > 100) world.transactions.splice(0, world.transactions.length - 100);
    };
    const executeMarketTransfer = (
      fromTerm: StructureState | null,
      toTerm: StructureState | null,
      feeTerm: StructureState,
      fromRoom: string,
      toRoom: string,
      resourceType: string,
      reqAmount: number,
      opLvl: number,
      description: string,
      orderMeta?: { id: string; type: "buy" | "sell"; price: number },
    ): number => {
      let amount = reqAmount;
      if (fromTerm && fromTerm.ownerId && (fromTerm.store[resourceType] ?? 0) < amount) return 0;
      if (toTerm && toTerm.ownerId) {
        const freeSpace = Math.max(0, toTerm.storeCapacity - sumStore(toTerm.store));
        amount = Math.min(amount, freeSpace);
      }
      if (!(amount > 0)) return 0;
      const dist = getRoomLinearDistance(fromRoom, toRoom);
      const denom = activeTestMutation === "terminal_cost_wrong" ? 20 : 30;
      let fee = Math.ceil(amount * (1 - Math.exp(-dist / denom)));
      if (opLvl > 0) {
        fee = Math.ceil(fee * (C.POWER_INFO[C.PWR_OPERATE_TERMINAL].effect?.[opLvl - 1] ?? 1));
      }
      const needEnergy = feeTerm === fromTerm && resourceType === "energy" ? amount + fee : fee;
      if ((feeTerm.store.energy ?? 0) < needEnergy) return 0;
      if (toTerm && toTerm.ownerId) addStore(toTerm.store, resourceType, amount);
      if (fromTerm && fromTerm.ownerId) removeStore(fromTerm.store, resourceType, amount);
      removeStore(feeTerm.store, "energy", fee);
      const fac = feeTerm.ownerId ? world.factions[feeTerm.ownerId] : undefined;
      if (fac) fac.ledger.terminalFeeSpent += fee;
      pushTx(fromTerm, toTerm, resourceType, amount, fromRoom, toRoom, description, orderMeta);
      return amount;
    };

    for (let i = 0; i < pendingTerminalSends.length; i++) {
      const req = pendingTerminalSends[i];
      const term = world.structures[req.termId];
      if (!term || term.structureType !== "terminal" || term.ownerId !== req.factionId) continue;
      if (req.preCooldown > 0) continue;
      const dstTerm = terminalsByRoom.get(req.destination);
      if (!dstTerm || !dstTerm.ownerId) continue;
      const sent = executeMarketTransfer(
        term,
        dstTerm,
        term,
        term.pos.roomName,
        dstTerm.pos.roomName,
        req.resourceType,
        req.amount,
        req.preOperateTerminalLevel,
        req.description ? String(req.description).replace(/</g, "&lt;") : "",
      );
      if (sent > 0) {
        let cd = activeTestMutation === "terminal_cooldown_short" ? 5 : C.TERMINAL_COOLDOWN;
        if (req.preOperateTerminalLevel > 0) {
          cd = Math.round(cd * (C.POWER_INFO[C.PWR_OPERATE_TERMINAL].effect?.[req.preOperateTerminalLevel - 1] ?? 1));
        }
        term.cooldown = Math.max(0, cd - 1);
      }
    }

    const skipOrderIds = new Set<string>();
    const cancelledOrderIds = new Set<string>();
    const deals: Array<{ factionId: string; orderId: string; amount: number; yourRoomName: string }> = [];

    if (globalMarketIntents) {
      for (let i = 0; i < globalMarketIntents.length; i++) {
        const it = globalMarketIntents[i];
        const f = world.factions[it.factionId];
        if (!f) continue;
        if (it.kind === "market_create_order") {
          const { type, resourceType, price, totalAmount, roomName } = it.args;
          if (!price || price <= 0 || !totalAmount || totalAmount <= 0) continue;
          if (!C.RESOURCES_ALL.includes(resourceType)) continue;
          const term = roomName ? terminalsByRoom.get(roomName) : undefined;
          if (!term || term.ownerId !== it.factionId) continue;
          const priceM = Math.round(Number(price) * 1000);
          const feeM = Math.ceil(priceM * Number(totalAmount) * C.MARKET_FEE);
          const moneyM = Math.round(f.credits * 1000);
          if (priceM <= 0 || moneyM < feeM) continue;
          f.credits = (moneyM - feeM) / 1000;
          const id = world.ids.nextId();
          world.marketOrders[id] = {
            id,
            created: world.time,
            active: false,
            type: type === C.ORDER_SELL ? "sell" : "buy",
            resourceType,
            roomName,
            ownerId: it.factionId,
            amount: 0,
            remainingAmount: Math.floor(Number(totalAmount)),
            totalAmount: Math.floor(Number(totalAmount)),
            price: priceM / 1000,
          };
        } else if (it.kind === "market_change_price") {
          const order = world.marketOrders[it.args.orderId];
          if (!order || order.ownerId !== it.factionId) continue;
          const newPriceM = Math.round(Number(it.args.newPrice) * 1000);
          if (!newPriceM || newPriceM <= 0) continue;
          const oldPriceM = Math.round(order.price * 1000);
          if (newPriceM !== oldPriceM) skipOrderIds.add(order.id);
          if (newPriceM > oldPriceM) {
            const feeM = Math.ceil((newPriceM - oldPriceM) * order.remainingAmount * C.MARKET_FEE);
            const moneyM = Math.round(f.credits * 1000);
            if (moneyM < feeM) continue;
            f.credits = (moneyM - feeM) / 1000;
          }
          order.price = newPriceM / 1000;
        } else if (it.kind === "market_extend_order") {
          const order = world.marketOrders[it.args.orderId];
          if (!order || order.ownerId !== it.factionId) continue;
          const addAmt = Math.floor(Number(it.args.addAmount));
          if (!addAmt || addAmt <= 0) continue;
          const priceM = Math.round(order.price * 1000);
          const feeM = Math.ceil(priceM * addAmt * C.MARKET_FEE);
          const moneyM = Math.round(f.credits * 1000);
          if (moneyM < feeM) continue;
          f.credits = (moneyM - feeM) / 1000;
          order.remainingAmount += addAmt;
          order.totalAmount = (order.totalAmount ?? order.remainingAmount) + addAmt;
        } else if (it.kind === "market_cancel_order") {
          const order = world.marketOrders[it.args.orderId];
          if (!order || order.ownerId !== it.factionId) continue;
          order.remainingAmount = 0;
          cancelledOrderIds.add(order.id);
        } else if (it.kind === "market_deal") {
          const order = world.marketOrders[it.args.orderId];
          if (!order || skipOrderIds.has(order.id)) continue;
          const amt = Math.floor(Number(it.args.amount));
          if (!amt || amt <= 0) continue;
          const term = it.args.yourRoomName ? terminalsByRoom.get(it.args.yourRoomName) : undefined;
          if (!term || term.ownerId !== it.factionId) continue;
          deals.push({ factionId: it.factionId, orderId: order.id, amount: amt, yourRoomName: it.args.yourRoomName });
        }
      }
    }

    deals.sort((a, b) => {
      const oa = world.marketOrders[a.orderId];
      const ob = world.marketOrders[b.orderId];
      const da = oa?.roomName ? getRoomLinearDistance(a.yourRoomName, oa.roomName) : 0;
      const db = ob?.roomName ? getRoomLinearDistance(b.yourRoomName, ob.roomName) : 0;
      return da - db;
    });

    for (let i = 0; i < deals.length; i++) {
      const deal = deals[i];
      const order = world.marketOrders[deal.orderId];
      if (!order || order.remainingAmount <= 0 || cancelledOrderIds.has(order.id) || skipOrderIds.has(order.id)) continue;
      const targetTerm = terminalsByRoom.get(deal.yourRoomName);
      if (!targetTerm || targetTerm.ownerId !== deal.factionId) continue;
      if ((targetTerm.cooldown ?? 0) > 0) continue;
      const isNpcOrder = order.ownerId === "npc";
      const orderTerm = isNpcOrder ? null : (order.roomName ? terminalsByRoom.get(order.roomName) ?? null : null);
      if (!isNpcOrder && !orderTerm) continue;
      const sellerTerm = order.type === "sell" ? orderTerm : targetTerm;
      const buyerTerm = order.type === "sell" ? targetTerm : orderTerm;
      const sellerRoom = order.type === "sell" ? (order.roomName ?? deal.yourRoomName) : deal.yourRoomName;
      const buyerRoom = order.type === "sell" ? deal.yourRoomName : (order.roomName ?? deal.yourRoomName);
      const sellerFac = sellerTerm?.ownerId ? world.factions[sellerTerm.ownerId] : undefined;
      const buyerFac = buyerTerm?.ownerId ? world.factions[buyerTerm.ownerId] : undefined;

      let amount = Math.min(deal.amount, order.remainingAmount);
      if (sellerTerm && sellerTerm.ownerId) {
        amount = Math.min(amount, sellerTerm.store[order.resourceType] ?? 0);
      }
      if (buyerTerm && buyerTerm.ownerId) {
        const freeSpace = Math.max(0, buyerTerm.storeCapacity - sumStore(buyerTerm.store));
        amount = Math.min(amount, freeSpace);
      }
      if (!(amount > 0)) continue;
      const priceM = Math.round(order.price * 1000);
      let dealCostM = amount * priceM;
      if (buyerFac) {
        const buyerMoneyM = Math.round(buyerFac.credits * 1000);
        dealCostM = Math.min(dealCostM, buyerMoneyM);
        amount = Math.floor(dealCostM / priceM);
        dealCostM = amount * priceM;
        if (!(amount > 0)) continue;
      }
      const opLvl = getEffectLevel(targetTerm.effects, C.PWR_OPERATE_TERMINAL);
      const sent = executeMarketTransfer(
        sellerTerm,
        buyerTerm,
        targetTerm,
        sellerRoom,
        buyerRoom,
        order.resourceType,
        amount,
        opLvl,
        "",
        { id: order.id, type: order.type, price: order.price },
      );
      if (sent > 0) {
        if (sellerFac) sellerFac.credits = (Math.round(sellerFac.credits * 1000) + dealCostM) / 1000;
        if (buyerFac) buyerFac.credits = (Math.round(buyerFac.credits * 1000) - dealCostM) / 1000;
        order.amount = Math.max(0, order.amount - sent);
        order.remainingAmount = Math.max(0, order.remainingAmount - sent);
        let cd = activeTestMutation === "terminal_cooldown_short" ? 5 : C.TERMINAL_COOLDOWN;
        if (opLvl > 0) {
          cd = Math.round(cd * (C.POWER_INFO[C.PWR_OPERATE_TERMINAL].effect?.[opLvl - 1] ?? 1));
        }
        targetTerm.cooldown = Math.max(0, cd - 1);
      }
    }

    // Order active/amount refresh & cancellation sweep (market.js:500-592)
    for (const oid of Object.keys(world.marketOrders)) {
      if (cancelledOrderIds.has(oid)) {
        delete world.marketOrders[oid];
        continue;
      }
      const order = world.marketOrders[oid];
      if (order.ownerId === "npc") {
        if (order.remainingAmount <= 0) order.active = false;
        continue;
      }
      const term = order.roomName ? terminalsByRoom.get(order.roomName) : undefined;
      if (order.type === "sell") {
        const avail = term && term.ownerId === order.ownerId ? (term.store[order.resourceType] ?? 0) : 0;
        const nextAmt = Math.min(avail, order.remainingAmount);
        order.amount = Math.max(0, nextAmt);
        order.active = order.amount > 0;
      } else {
        const f = world.factions[order.ownerId];
        const moneyM = f ? Math.round(f.credits * 1000) : 0;
        const priceM = Math.round(order.price * 1000);
        const isOwner = Boolean(term && term.ownerId === order.ownerId);
        let newAmt = priceM > 0 ? Math.min(Math.floor(moneyM / priceM), order.remainingAmount) : 0;
        if (term && term.ownerId) {
          const freeSpace = Math.max(0, term.storeCapacity - sumStore(term.store));
          newAmt = Math.min(newAmt, freeSpace);
        }
        order.amount = Math.max(0, newAmt);
        order.active = isOwner && order.amount > 0;
      }
    }
  }

  // ── Advance World Clock, PRNG & Reset rawMemory flags ────────────────────
  world.rng();
  world.time += 1;
  for (const f of Object.values(world.factions)) {
    f.rawMemorySetThisTick = false;
  }
  resolveForeignSegments(world);
}

export function resolveForeignSegments(world: WorldState): void {
  const factions = Object.values(world.factions);
  for (const f of factions) {
    const req = f.activeForeignSegmentRequest;
    if (!req) {
      f.foreignSegment = null;
      continue;
    }
    const target = factions.find((o) => o.username === req.username || o.id === req.username);
    if (!target) {
      f.foreignSegment = null;
      continue;
    }
    const segId = req.id !== null ? req.id : target.defaultPublicSegment;
    if (segId === null || !target.publicSegments.includes(segId)) {
      f.foreignSegment = null;
      continue;
    }
    const data = target.segments[segId];
    if (data === undefined) {
      f.foreignSegment = null;
      continue;
    }
    f.foreignSegment = { username: target.username, id: segId, data };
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
    if (!world.structures[s.id]) continue;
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
    if (world.constructionSites[cs.id] && cs.ownerId === moverOwnerId && OBSTACLE_SET.has(cs.structureType)) return true;
  }

  // Non-moving creep / powerCreep occupants
  const safeOwner = getRoomSafeModeOwner(idx, roomName);
  const creepsAt = idx.getCreepsAt(roomName, x, y);
  for (let i = 0; i < creepsAt.length; i++) {
    const occ = creepsAt[i];
    if (world.creeps[occ.id] && !movingIds.has(occ.id)) {
      if (!(safeOwner && safeOwner === moverOwnerId && occ.ownerId !== moverOwnerId)) {
        return true;
      }
    }
  }
  const pcsAt = idx.getPowerCreepsAt(roomName, x, y);
  for (let i = 0; i < pcsAt.length; i++) {
    const occ = pcsAt[i];
    if (world.powerCreeps[occ.id] && !movingIds.has(occ.id)) {
      if (!(safeOwner && safeOwner === moverOwnerId && occ.ownerId !== moverOwnerId)) {
        return true;
      }
    }
  }

  if ((room.terrain[y * 50 + x] & 1) !== 0 && !hasRoad) return true;
  return false;
}

function checkMovement(
  world: WorldState,
  idx: SpatialIndex,
  destBuckets: Map<string, MoveCandidate[]>,
  affectedCnt: Map<string, number>,
  pulling: Map<string, string>,
  pulledBy: Map<string, string>,
): { winnersByActor: Map<string, MoveCandidate>; busyDestKeys: Set<string> } {
  const winnersPosByActor = new Map<string, { x: number; y: number }>();
  const winnersByDest = new Map<string, MoveCandidate>();

  for (const [destKey, list] of destBuckets.entries()) {
    let winner: MoveCandidate;
    if (list.length === 1) {
      winner = list[0];
    } else {
      // destBuckets already holds candidates in exact processor.js intents.users -> objects insertion order,
      // so V8's stable sort preserves exact tie-break order without needing a separate fOrd key.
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
        return { cand, rate1, rate2, rate3, rate4 };
      });
      scored.sort((a, b) => b.rate1 - a.rate1 || b.rate2 - a.rate2 || b.rate3 - a.rate3 || b.rate4 - a.rate4);
      winner = scored[0].cand;
    }
    winnersPosByActor.set(winner.actor.id, { x: winner.toX, y: winner.toY });
    winnersByDest.set(destKey, winner);
  }

  // M6: Transitive failure removal (ring/cycle moves stay intact because all remain in winnersByDest)
  const canMoveActor = (cand: MoveCandidate): boolean => {
    if (cand.kind === "pc") return true;
    const c = cand.actor as CreepState;
    if (pulledBy.has(c.id)) return true;
    return c.fatigue <= 0 && calcActiveBodyparts(c, C.MOVE) > 0;
  };

  const removeFromMatrix = (destKey: string) => {
    const cand = winnersByDest.get(destKey);
    if (!cand) return;
    winnersPosByActor.delete(cand.actor.id);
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
      if (puller && (pulling.get(pId) !== cand.actor.id || cand.toX !== puller.pos.x || cand.toY !== puller.pos.y)) {
        pulledBy.delete(cand.actor.id);
        pulling.delete(pId);
      }
    }
    if (
      !canMoveActor(cand) ||
      isTileBlockedForCreep(world, idx, cand.roomName, cand.toX, cand.toY, cand.actor.ownerId, winnersPosByActor)
    ) {
      removeFromMatrix(destKey);
    }
  }

  const winnersByActor = new Map<string, MoveCandidate>();
  for (const cand of winnersByDest.values()) {
    winnersByActor.set(cand.actor.id, cand);
  }
  return { winnersByActor, busyDestKeys: new Set(winnersByDest.keys()) };
}

function resolveCombatIntent(
  world: WorldState,
  idx: SpatialIndex,
  it: IntentRecord,
  pending: { creepDamage: Map<string, number>; creepHeal: Map<string, number> },
  newlyBuiltStructureIds: Set<string> | null = null,
): void {
  const { creepDamage, creepHeal } = pending;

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
    if (!s) return;
    // Match build.js:285-287 & _damage.js:10 — same-tick bulk.insert has no _id on roomObjects entry.
    if (newlyBuiltStructureIds && newlyBuiltStructureIds.has(targetId)) return;
    if (isStructIndestructible(s)) return;
    if (activeTestMutation === "damage_indestructible" && isIndestructibleStructure(s)) {
      s.hits = (s.hits > 0 ? s.hits : 1000) - amt;
      const f = world.factions[attackerFaction];
      if (f) f.ledger.damageDealtStructures += amt;
      if (s.hits <= 0) destroyStructure(world, idx, s);
      return;
    }
    if (s.hits <= 0) return;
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

  // ── C1 & C2: Creep melee attack + automatic hit-back + any-rampart shielding
  if (it.kind === "attack") {
    const attacker = world.creeps[it.actorId];
    if (!attacker || attacker.spawning || attacker.ownerId !== it.factionId) return;
    const safeOwner = getRoomSafeModeOwner(idx, attacker.pos.roomName);
    if (safeOwner && !isFriendly(world, safeOwner, attacker.ownerId)) return;
    const dmg = C.ATTACK_POWER * calcPartBoostMultiplier(attacker, C.ATTACK, "attack");

    const tCreep = world.creeps[it.args.targetId];
    if (tCreep && tCreep.id !== attacker.id && tCreep.hits > 0 && !tCreep.spawning && tCreep.pos.roomName === attacker.pos.roomName && posRange(attacker.pos.x, attacker.pos.y, tCreep.pos.x, tCreep.pos.y) <= 1) {
      // C2: ANY rampart on the tile shields the creep (even an enemy's public rampart!)
      const ramp = idx.getRampartAt(tCreep.pos.roomName, tCreep.pos.x, tCreep.pos.y);
      if (ramp) {
        if (dmg > 0 && !isWallFortified(ramp)) addStructDmg(ramp.id, dmg, attacker.ownerId);
      } else {
        if (dmg > 0) addCreepDmg(tCreep.id, dmg, attacker.ownerId);
        // C1: Automatic melee hit-back from start-of-tick active ATTACK parts (fires even when dmg === 0).
        const atkRamp = idx.getRampartAt(attacker.pos.roomName, attacker.pos.x, attacker.pos.y);
        const attackerInOwnSafeMode = Boolean(safeOwner && safeOwner === attacker.ownerId);
        if (activeTestMutation !== "no_hitback" && !atkRamp && !attackerInOwnSafeMode && !tCreep.spawning) {
          const backDmg = C.ATTACK_POWER * calcPartBoostMultiplier(tCreep, C.ATTACK, "attack");
          if (backDmg > 0) {
            addCreepDmg(attacker.id, backDmg, tCreep.ownerId);
            world.lastBeams.push({ roomName: attacker.pos.roomName, fromId: tCreep.id, fromOwner: tCreep.ownerId, toId: attacker.id, fromX: tCreep.pos.x, fromY: tCreep.pos.y, toX: attacker.pos.x, toY: attacker.pos.y, kind: "attack", amount: backDmg });
            logEvent(world, attacker.pos.roomName, C.EVENT_ATTACK, tCreep.id, { targetId: attacker.id, attackType: C.EVENT_ATTACK_TYPE_HIT_BACK, damage: backDmg });
          }
        }
      }
      if (dmg > 0) {
        world.lastBeams.push({ roomName: attacker.pos.roomName, fromId: attacker.id, fromOwner: attacker.ownerId, toId: ramp ? ramp.id : tCreep.id, fromX: attacker.pos.x, fromY: attacker.pos.y, toX: tCreep.pos.x, toY: tCreep.pos.y, kind: "attack", amount: dmg });
        logEvent(world, attacker.pos.roomName, C.EVENT_ATTACK, attacker.id, { targetId: tCreep.id, attackType: C.EVENT_ATTACK_TYPE_MELEE, damage: dmg });
      }
      return;
    }

    const tPc = world.powerCreeps[it.args.targetId];
    if (dmg > 0 && tPc && tPc.pos && tPc.hits > 0 && tPc.pos.roomName === attacker.pos.roomName && posRange(attacker.pos.x, attacker.pos.y, tPc.pos.x, tPc.pos.y) <= 1) {
      const ramp = idx.getRampartAt(tPc.pos.roomName, tPc.pos.x, tPc.pos.y);
      if (ramp) {
        if (!isWallFortified(ramp)) addStructDmg(ramp.id, dmg, attacker.ownerId);
      } else {
        creepDamage.set(tPc.id, (creepDamage.get(tPc.id) ?? 0) + dmg);
      }
      world.lastBeams.push({ roomName: attacker.pos.roomName, fromId: attacker.id, fromOwner: attacker.ownerId, toId: ramp ? ramp.id : tPc.id, fromX: attacker.pos.x, fromY: attacker.pos.y, toX: tPc.pos.x, toY: tPc.pos.y, kind: "attack", amount: dmg });
      logEvent(world, attacker.pos.roomName, C.EVENT_ATTACK, attacker.id, { targetId: tPc.id, attackType: C.EVENT_ATTACK_TYPE_MELEE, damage: dmg });
      return;
    }

    const tStruct = world.structures[it.args.targetId];
    if (dmg > 0 && tStruct && tStruct.pos.roomName === attacker.pos.roomName && posRange(attacker.pos.x, attacker.pos.y, tStruct.pos.x, tStruct.pos.y) <= 1) {
      if (isStructIndestructible(tStruct)) return;
      const mutatedIndestr = activeTestMutation === "damage_indestructible" && isIndestructibleStructure(tStruct);
      if (!mutatedIndestr && tStruct.hits <= 0) return;
      const ramp = idx.getRampartAt(tStruct.pos.roomName, tStruct.pos.x, tStruct.pos.y);
      const hitTarget = ramp ?? tStruct;
      if (!isStructIndestructible(hitTarget) && !isWallFortified(hitTarget)) {
        addStructDmg(hitTarget.id, dmg, attacker.ownerId);
        const attackerInOwnSafeMode = Boolean(safeOwner && safeOwner === attacker.ownerId);
        if (hitTarget.structureType === "powerBank" && !attackerInOwnSafeMode && activeTestMutation !== "n6_powerbank_no_hitback") {
          const hitBack = dmg * C.POWER_BANK_HIT_BACK;
          addCreepDmg(attacker.id, hitBack, "Source Keeper");
          logEvent(world, attacker.pos.roomName, C.EVENT_ATTACK, hitTarget.id, { targetId: attacker.id, attackType: C.EVENT_ATTACK_TYPE_HIT_BACK, damage: hitBack });
        }
        world.lastBeams.push({ roomName: attacker.pos.roomName, fromId: attacker.id, fromOwner: attacker.ownerId, toId: hitTarget.id, fromX: attacker.pos.x, fromY: attacker.pos.y, toX: hitTarget.pos.x, toY: hitTarget.pos.y, kind: "attack", amount: dmg });
        logEvent(world, attacker.pos.roomName, C.EVENT_ATTACK, attacker.id, { targetId: hitTarget.id, attackType: C.EVENT_ATTACK_TYPE_MELEE, damage: dmg });
      }
    }
  }

  // ── Ranged attack
  else if (it.kind === "ranged_attack") {
    const attacker = world.creeps[it.actorId];
    if (!attacker || attacker.spawning || attacker.ownerId !== it.factionId) return;
    const safeOwner = getRoomSafeModeOwner(idx, attacker.pos.roomName);
    if (safeOwner && !isFriendly(world, safeOwner, attacker.ownerId)) return;
    const dmg = C.RANGED_ATTACK_POWER * calcPartBoostMultiplier(attacker, C.RANGED_ATTACK, "rangedAttack");
    if (dmg <= 0) return;

    const tCreep = world.creeps[it.args.targetId];
    if (tCreep && !tCreep.spawning && tCreep.pos.roomName === attacker.pos.roomName && posRange(attacker.pos.x, attacker.pos.y, tCreep.pos.x, tCreep.pos.y) <= 3) {
      const ramp = idx.getRampartAt(tCreep.pos.roomName, tCreep.pos.x, tCreep.pos.y);
      if (ramp) {
        if (!isWallFortified(ramp)) addStructDmg(ramp.id, dmg, attacker.ownerId);
      } else {
        addCreepDmg(tCreep.id, dmg, attacker.ownerId);
      }
      world.lastBeams.push({ roomName: attacker.pos.roomName, fromId: attacker.id, fromOwner: attacker.ownerId, toId: ramp ? ramp.id : tCreep.id, fromX: attacker.pos.x, fromY: attacker.pos.y, toX: tCreep.pos.x, toY: tCreep.pos.y, kind: "ranged", amount: dmg });
      logEvent(world, attacker.pos.roomName, C.EVENT_ATTACK, attacker.id, { targetId: tCreep.id, attackType: C.EVENT_ATTACK_TYPE_RANGED, damage: dmg });
      return;
    }

    const tPc = world.powerCreeps[it.args.targetId];
    if (tPc && tPc.pos && tPc.hits > 0 && tPc.pos.roomName === attacker.pos.roomName && posRange(attacker.pos.x, attacker.pos.y, tPc.pos.x, tPc.pos.y) <= 3) {
      const ramp = idx.getRampartAt(tPc.pos.roomName, tPc.pos.x, tPc.pos.y);
      if (ramp) {
        if (!isWallFortified(ramp)) addStructDmg(ramp.id, dmg, attacker.ownerId);
      } else {
        creepDamage.set(tPc.id, (creepDamage.get(tPc.id) ?? 0) + dmg);
      }
      world.lastBeams.push({ roomName: attacker.pos.roomName, fromId: attacker.id, fromOwner: attacker.ownerId, toId: ramp ? ramp.id : tPc.id, fromX: attacker.pos.x, fromY: attacker.pos.y, toX: tPc.pos.x, toY: tPc.pos.y, kind: "ranged", amount: dmg });
      logEvent(world, attacker.pos.roomName, C.EVENT_ATTACK, attacker.id, { targetId: tPc.id, attackType: C.EVENT_ATTACK_TYPE_RANGED, damage: dmg });
      return;
    }

    const tStruct = world.structures[it.args.targetId];
    if (tStruct && tStruct.pos.roomName === attacker.pos.roomName && posRange(attacker.pos.x, attacker.pos.y, tStruct.pos.x, tStruct.pos.y) <= 3) {
      if (isStructIndestructible(tStruct)) return;
      const mutatedIndestr = activeTestMutation === "damage_indestructible" && isIndestructibleStructure(tStruct);
      if (!mutatedIndestr && tStruct.hits <= 0) return;
      const ramp = idx.getRampartAt(tStruct.pos.roomName, tStruct.pos.x, tStruct.pos.y);
      const hitTarget = ramp ?? tStruct;
      if (!isStructIndestructible(hitTarget) && !isWallFortified(hitTarget)) {
        addStructDmg(hitTarget.id, dmg, attacker.ownerId);
        const attackerInOwnSafeMode = Boolean(safeOwner && safeOwner === attacker.ownerId);
        if (hitTarget.structureType === "powerBank" && !attackerInOwnSafeMode && activeTestMutation !== "n6_powerbank_no_hitback") {
          const hitBack = dmg * C.POWER_BANK_HIT_BACK;
          addCreepDmg(attacker.id, hitBack, "Source Keeper");
          logEvent(world, attacker.pos.roomName, C.EVENT_ATTACK, hitTarget.id, { targetId: attacker.id, attackType: C.EVENT_ATTACK_TYPE_HIT_BACK, damage: hitBack });
        }
        world.lastBeams.push({ roomName: attacker.pos.roomName, fromId: attacker.id, fromOwner: attacker.ownerId, toId: hitTarget.id, fromX: attacker.pos.x, fromY: attacker.pos.y, toX: hitTarget.pos.x, toY: hitTarget.pos.y, kind: "ranged", amount: dmg });
        logEvent(world, attacker.pos.roomName, C.EVENT_ATTACK, attacker.id, { targetId: hitTarget.id, attackType: C.EVENT_ATTACK_TYPE_RANGED, damage: dmg });
      }
    }
  }

  // ── Ranged mass attack (exact match to @screeps/engine rangedMassAttack.js)
  else if (it.kind === "ranged_mass_attack") {
    const attacker = world.creeps[it.actorId];
    if (!attacker || attacker.spawning || attacker.ownerId !== it.factionId) return;
    const safeOwner = getRoomSafeModeOwner(idx, attacker.pos.roomName);
    if (safeOwner && !isFriendly(world, safeOwner, attacker.ownerId)) return;
    const attackPower = C.RANGED_ATTACK_POWER * calcPartBoostMultiplier(attacker, C.RANGED_ATTACK, "rangedMassAttack");
    if (attackPower <= 0) return;

    const distRate: Record<number, number> = { 0: 1, 1: 1, 2: 0.4, 3: 0.1 };
    const attackerInOwnSafeMode = Boolean(safeOwner && safeOwner === attacker.ownerId);
    const roomStructs = (idx.structuresByRoom.get(attacker.pos.roomName) ?? []).slice();
    for (let j = 0; j < roomStructs.length; j++) {
      const s = roomStructs[j];
      if (!world.structures[s.id] || isStructIndestructible(s)) continue;
      const mutatedIndestr = activeTestMutation === "damage_indestructible" && isIndestructibleStructure(s);
      if (!mutatedIndestr && s.hits <= 0) continue;
      if (s.structureType !== "powerBank" && (!s.ownerId || s.ownerId === attacker.ownerId)) continue;
      const r = posRange(attacker.pos.x, attacker.pos.y, s.pos.x, s.pos.y);
      if (r > 3) continue;
      if (s.structureType !== "rampart" && idx.getRampartAt(s.pos.roomName, s.pos.x, s.pos.y)) continue;
      if (hasInvulnerableEffect(s.effects)) continue;
      const dmg = Math.round(attackPower * distRate[r]);
      addStructDmg(s.id, dmg, attacker.ownerId);
      if (s.structureType === "powerBank" && !attackerInOwnSafeMode && activeTestMutation !== "n6_powerbank_no_hitback") {
        const hitBack = dmg * C.POWER_BANK_HIT_BACK;
        addCreepDmg(attacker.id, hitBack, "Source Keeper");
        logEvent(world, attacker.pos.roomName, C.EVENT_ATTACK, s.id, { targetId: attacker.id, attackType: C.EVENT_ATTACK_TYPE_HIT_BACK, damage: hitBack });
      }
      world.lastBeams.push({ roomName: attacker.pos.roomName, fromId: attacker.id, fromOwner: attacker.ownerId, toId: s.id, fromX: attacker.pos.x, fromY: attacker.pos.y, toX: s.pos.x, toY: s.pos.y, kind: "ranged_mass", amount: dmg });
      logEvent(world, attacker.pos.roomName, C.EVENT_ATTACK, attacker.id, { targetId: s.id, attackType: C.EVENT_ATTACK_TYPE_RANGED_MASS, damage: dmg });
    }
    const roomCreeps = idx.creepsByRoom.get(attacker.pos.roomName) ?? [];
    for (let j = 0; j < roomCreeps.length; j++) {
      const c = roomCreeps[j];
      if (!world.creeps[c.id] || c.ownerId === attacker.ownerId || c.spawning || c.hits <= 0) continue;
      const r = posRange(attacker.pos.x, attacker.pos.y, c.pos.x, c.pos.y);
      if (r > 3) continue;
      if (idx.getRampartAt(c.pos.roomName, c.pos.x, c.pos.y)) continue;
      if (hasInvulnerableEffect(c.effects)) continue;
      const dmg = Math.round(attackPower * distRate[r]);
      addCreepDmg(c.id, dmg, attacker.ownerId);
      world.lastBeams.push({ roomName: attacker.pos.roomName, fromId: attacker.id, fromOwner: attacker.ownerId, toId: c.id, fromX: attacker.pos.x, fromY: attacker.pos.y, toX: c.pos.x, toY: c.pos.y, kind: "ranged_mass", amount: dmg });
      logEvent(world, attacker.pos.roomName, C.EVENT_ATTACK, attacker.id, { targetId: c.id, attackType: C.EVENT_ATTACK_TYPE_RANGED_MASS, damage: dmg });
    }
    for (const pc of Object.values(world.powerCreeps)) {
      if (!pc.pos || pc.pos.roomName !== attacker.pos.roomName || pc.ownerId === attacker.ownerId || pc.hits <= 0) continue;
      const r = posRange(attacker.pos.x, attacker.pos.y, pc.pos.x, pc.pos.y);
      if (r > 3) continue;
      if (idx.getRampartAt(pc.pos.roomName, pc.pos.x, pc.pos.y)) continue;
      if (hasInvulnerableEffect(pc.effects)) continue;
      const dmg = Math.round(attackPower * distRate[r]);
      creepDamage.set(pc.id, (creepDamage.get(pc.id) ?? 0) + dmg);
      world.lastBeams.push({ roomName: attacker.pos.roomName, fromId: attacker.id, fromOwner: attacker.ownerId, toId: pc.id, fromX: attacker.pos.x, fromY: attacker.pos.y, toX: pc.pos.x, toY: pc.pos.y, kind: "ranged_mass", amount: dmg });
      logEvent(world, attacker.pos.roomName, C.EVENT_ATTACK, attacker.id, { targetId: pc.id, attackType: C.EVENT_ATTACK_TYPE_RANGED_MASS, damage: dmg });
    }
  }

  // ── Healing
  else if (it.kind === "heal" || it.kind === "ranged_heal") {
    const healer = world.creeps[it.actorId];
    const target = world.creeps[it.args.targetId];
    const targetPc = !target ? world.powerCreeps[it.args.targetId] : undefined;
    if (!healer || (!target && !targetPc?.pos) || healer.spawning || healer.ownerId !== it.factionId) return;
    const tPos = target ? target.pos : targetPc!.pos!;
    const tId = target ? target.id : targetPc!.id;
    if (healer.pos.roomName !== tPos.roomName) return;
    const safeOwner = getRoomSafeModeOwner(idx, healer.pos.roomName);
    if (safeOwner && !isFriendly(world, safeOwner, healer.ownerId)) return;
    const r = posRange(healer.pos.x, healer.pos.y, tPos.x, tPos.y);
    const maxRange = it.kind === "heal" ? 1 : 3;
    if (r > maxRange) return;
    const base = it.kind === "heal" ? C.HEAL_POWER : C.RANGED_HEAL_POWER;
    const amt = base * calcPartBoostMultiplier(healer, C.HEAL, it.kind === "heal" ? "heal" : "rangedHeal");
    if (amt <= 0) return;
    addCreepHeal(tId, amt, healer.ownerId);
    world.lastBeams.push({ roomName: healer.pos.roomName, fromId: healer.id, fromOwner: healer.ownerId, toId: tId, fromX: healer.pos.x, fromY: healer.pos.y, toX: tPos.x, toY: tPos.y, kind: it.kind === "heal" ? "heal" : "ranged_heal", amount: amt });
    logEvent(world, healer.pos.roomName, C.EVENT_HEAL, healer.id, { targetId: tId, healType: it.kind === "heal" ? C.EVENT_HEAL_TYPE_MELEE : C.EVENT_HEAL_TYPE_RANGED, amount: amt });
  }

  // ── Towers (C2: ANY rampart shields creep; towers use Math.floor per towers/*.js)
  else if (it.kind === "tower_attack" || it.kind === "tower_heal" || it.kind === "tower_repair") {
    const tower = world.structures[it.actorId];
    if (!tower || tower.structureType !== "tower" || tower.ownerId !== it.factionId) return;
    if ((tower.store.energy ?? 0) < C.TOWER_ENERGY_COST) return;
    const skipTowerPow = activeTestMutation === "pc_tower_power_noop";
    const opLvl = skipTowerPow ? 0 : getEffectLevel(tower.effects, C.PWR_OPERATE_TOWER);
    const disLvl = skipTowerPow ? 0 : getEffectLevel(tower.effects, C.PWR_DISRUPT_TOWER);
    const opEffect = opLvl > 0 ? C.POWER_INFO[C.PWR_OPERATE_TOWER].effect?.[opLvl - 1] ?? 1 : 1;
    const disEffect = disLvl > 0 ? C.POWER_INFO[C.PWR_DISRUPT_TOWER].effect?.[disLvl - 1] ?? 1 : 1;

    if (it.kind === "tower_attack") {
      const targetCreep = world.creeps[it.args.targetId];
      const targetPc = !targetCreep ? world.powerCreeps[it.args.targetId] : undefined;
      const targetStruct = !targetCreep && !targetPc ? world.structures[it.args.targetId] : undefined;
      if (targetCreep) {
        if (targetCreep.spawning || targetCreep.hits <= 0 || targetCreep.pos.roomName !== tower.pos.roomName) return;
        const ramp = idx.getRampartAt(targetCreep.pos.roomName, targetCreep.pos.x, targetCreep.pos.y);
        const tPos = ramp ? ramp.pos : targetCreep.pos;
        const dist = posRange(tower.pos.x, tower.pos.y, tPos.x, tPos.y);
        const dmg = calcTowerEffect(C.TOWER_POWER_ATTACK, dist, opEffect, disEffect);
        if (dmg <= 0) return;
        removeStore(tower.store, "energy", C.TOWER_ENERGY_COST);
        world.factions[it.factionId].ledger.towerEnergySpent += C.TOWER_ENERGY_COST;
        world.factions[it.factionId].ledger.towerAttackEnergy += C.TOWER_ENERGY_COST;
        if (ramp) {
          if (!isWallFortified(ramp)) addStructDmg(ramp.id, dmg, tower.ownerId);
        } else {
          addCreepDmg(targetCreep.id, dmg, tower.ownerId);
        }
        world.lastBeams.push({ roomName: tower.pos.roomName, fromId: tower.id, fromOwner: tower.ownerId, toId: ramp ? ramp.id : targetCreep.id, fromX: tower.pos.x, fromY: tower.pos.y, toX: tPos.x, toY: tPos.y, kind: "tower_attack", amount: dmg });
        logEvent(world, tower.pos.roomName, C.EVENT_ATTACK, tower.id, { targetId: ramp ? ramp.id : targetCreep.id, attackType: C.EVENT_ATTACK_TYPE_RANGED, damage: dmg });
      } else if (targetPc && targetPc.pos) {
        if (targetPc.hits <= 0 || targetPc.pos.roomName !== tower.pos.roomName) return;
        const ramp = idx.getRampartAt(targetPc.pos.roomName, targetPc.pos.x, targetPc.pos.y);
        const tPos = ramp ? ramp.pos : targetPc.pos;
        const dist = posRange(tower.pos.x, tower.pos.y, tPos.x, tPos.y);
        const dmg = calcTowerEffect(C.TOWER_POWER_ATTACK, dist, opEffect, disEffect);
        if (dmg <= 0) return;
        removeStore(tower.store, "energy", C.TOWER_ENERGY_COST);
        world.factions[it.factionId].ledger.towerEnergySpent += C.TOWER_ENERGY_COST;
        world.factions[it.factionId].ledger.towerAttackEnergy += C.TOWER_ENERGY_COST;
        if (ramp) {
          if (!isWallFortified(ramp)) addStructDmg(ramp.id, dmg, tower.ownerId);
        } else {
          creepDamage.set(targetPc.id, (creepDamage.get(targetPc.id) ?? 0) + dmg);
        }
        world.lastBeams.push({ roomName: tower.pos.roomName, fromId: tower.id, fromOwner: tower.ownerId, toId: ramp ? ramp.id : targetPc.id, fromX: tower.pos.x, fromY: tower.pos.y, toX: tPos.x, toY: tPos.y, kind: "tower_attack", amount: dmg });
        logEvent(world, tower.pos.roomName, C.EVENT_ATTACK, tower.id, { targetId: ramp ? ramp.id : targetPc.id, attackType: C.EVENT_ATTACK_TYPE_RANGED, damage: dmg });
      } else if (targetStruct && targetStruct.id !== tower.id) {
        if (isStructIndestructible(targetStruct)) return;
        const mutatedIndestr = activeTestMutation === "damage_indestructible" && isIndestructibleStructure(targetStruct);
        if ((!mutatedIndestr && targetStruct.hits <= 0) || targetStruct.pos.roomName !== tower.pos.roomName) return;
        const ramp = idx.getRampartAt(targetStruct.pos.roomName, targetStruct.pos.x, targetStruct.pos.y);
        const hitTarget = ramp ?? targetStruct;
        const dist = posRange(tower.pos.x, tower.pos.y, hitTarget.pos.x, hitTarget.pos.y);
        const dmg = calcTowerEffect(C.TOWER_POWER_ATTACK, dist, opEffect, disEffect);
        if (dmg <= 0) return;
        removeStore(tower.store, "energy", C.TOWER_ENERGY_COST);
        world.factions[it.factionId].ledger.towerEnergySpent += C.TOWER_ENERGY_COST;
        world.factions[it.factionId].ledger.towerAttackEnergy += C.TOWER_ENERGY_COST;
        if (!isStructIndestructible(hitTarget) && !isWallFortified(hitTarget)) addStructDmg(hitTarget.id, dmg, tower.ownerId);
        world.lastBeams.push({ roomName: tower.pos.roomName, fromId: tower.id, fromOwner: tower.ownerId, toId: hitTarget.id, fromX: tower.pos.x, fromY: tower.pos.y, toX: hitTarget.pos.x, toY: hitTarget.pos.y, kind: "tower_attack", amount: dmg });
        logEvent(world, tower.pos.roomName, C.EVENT_ATTACK, tower.id, { targetId: hitTarget.id, attackType: C.EVENT_ATTACK_TYPE_RANGED, damage: dmg });
      }
    } else if (it.kind === "tower_heal") {
      const targetCreep = world.creeps[it.args.targetId];
      const targetPc = !targetCreep ? world.powerCreeps[it.args.targetId] : undefined;
      if (targetCreep) {
        if (targetCreep.spawning || targetCreep.pos.roomName !== tower.pos.roomName) return;
        const dist = posRange(tower.pos.x, tower.pos.y, targetCreep.pos.x, targetCreep.pos.y);
        const amt = calcTowerEffect(C.TOWER_POWER_HEAL, dist, opEffect, disEffect);
        if (amt <= 0) return;
        removeStore(tower.store, "energy", C.TOWER_ENERGY_COST);
        world.factions[it.factionId].ledger.towerEnergySpent += C.TOWER_ENERGY_COST;
        world.factions[it.factionId].ledger.towerHealEnergy += C.TOWER_ENERGY_COST;
        addCreepHeal(targetCreep.id, amt, tower.ownerId);
        world.lastBeams.push({ roomName: tower.pos.roomName, fromId: tower.id, fromOwner: tower.ownerId, toId: targetCreep.id, fromX: tower.pos.x, fromY: tower.pos.y, toX: targetCreep.pos.x, toY: targetCreep.pos.y, kind: "tower_heal", amount: amt });
      } else if (targetPc && targetPc.pos && targetPc.pos.roomName === tower.pos.roomName) {
        const dist = posRange(tower.pos.x, tower.pos.y, targetPc.pos.x, targetPc.pos.y);
        const amt = calcTowerEffect(C.TOWER_POWER_HEAL, dist, opEffect, disEffect);
        if (amt <= 0) return;
        removeStore(tower.store, "energy", C.TOWER_ENERGY_COST);
        world.factions[it.factionId].ledger.towerEnergySpent += C.TOWER_ENERGY_COST;
        world.factions[it.factionId].ledger.towerHealEnergy += C.TOWER_ENERGY_COST;
        addCreepHeal(targetPc.id, amt, tower.ownerId);
        world.lastBeams.push({ roomName: tower.pos.roomName, fromId: tower.id, fromOwner: tower.ownerId, toId: targetPc.id, fromX: tower.pos.x, fromY: tower.pos.y, toX: targetPc.pos.x, toY: targetPc.pos.y, kind: "tower_heal", amount: amt });
      }
    } else if (it.kind === "tower_repair") {
      const target = world.structures[it.args.targetId];
      if (!target || !C.CONSTRUCTION_COST[target.structureType] || isIndestructibleStructure(target) || target.pos.roomName !== tower.pos.roomName || target.hits >= target.hitsMax) return;
      const dist = posRange(tower.pos.x, tower.pos.y, target.pos.x, target.pos.y);
      const amt = calcTowerEffect(C.TOWER_POWER_REPAIR, dist, opEffect, disEffect);
      if (amt <= 0) return;
      removeStore(tower.store, "energy", C.TOWER_ENERGY_COST);
      world.factions[it.factionId].ledger.towerEnergySpent += C.TOWER_ENERGY_COST;
      world.factions[it.factionId].ledger.towerRepairEnergy += C.TOWER_ENERGY_COST;
      world.factions[it.factionId].ledger.repairEnergySpent += C.TOWER_ENERGY_COST;
      const trEcon = getRoomSeatEcon(world, tower.pos.roomName, it.factionId);
      if (trEcon) trEcon.repairEnergySpent += C.TOWER_ENERGY_COST;
      target.hits = Math.min(target.hitsMax, target.hits + amt);
      world.lastBeams.push({ roomName: tower.pos.roomName, fromId: tower.id, fromOwner: tower.ownerId, toId: target.id, fromX: tower.pos.x, fromY: tower.pos.y, toX: target.pos.x, toY: target.pos.y, kind: "tower_repair", amount: amt });
    }
  }
}

// S7: Exact port of @screeps/engine creeps/_die.js:6-95 (body energy & boost refund into container or tombstone).
function killCreep(
  world: WorldState,
  idx: SpatialIndex,
  c: CreepState,
  dropRate: number = C.CREEP_CORPSE_RATE,
  startTtl?: number,
  reason: CreepDeathCause = "killed",
): void {
  const ttl = startTtl ?? c.ticksToLive;
  const tombStore: Record<string, number> = {};
  const container = idx.getContainerAt(c.pos.roomName, c.pos.x, c.pos.y);
  const deposit = (res: string, rawAmount: number) => {
    let amt = rawAmount;
    if (amt <= 0) return;
    if (container && world.structures[container.id] && container.hits > 0) {
      const free = Math.max(0, container.storeCapacity - sumStore(container.store));
      const toContainer = Math.min(amt, free);
      if (toContainer > 0) {
        addStore(container.store, res, toContainer);
        amt -= toContainer;
      }
    }
    if (amt > 0) addStore(tombStore, res, amt);
  };

  if (dropRate > 0 && !c.strongholdId) {
    const lifeTime = c.body.some((p) => p.type === C.CLAIM) ? C.CREEP_CLAIM_LIFE_TIME : C.CREEP_LIFE_TIME;
    const lifeRate = (dropRate * ttl) / lifeTime;
    const bodyResources: Record<string, number> = { energy: 0 };
    for (let i = 0; i < c.body.length; i++) {
      const part = c.body[i];
      if (part.boost) {
        bodyResources[part.boost] = (bodyResources[part.boost] ?? 0) + C.LAB_BOOST_MINERAL * lifeRate;
        bodyResources.energy += C.LAB_BOOST_ENERGY * lifeRate;
      }
      bodyResources.energy += Math.min(C.CREEP_PART_MAX_ENERGY, (C.BODYPART_COST[part.type] ?? 0) * lifeRate);
    }
    for (const [res, rawAmt] of Object.entries(bodyResources)) {
      const amt = Math.floor(rawAmt);
      if (amt > 0) deposit(res, amt);
    }
    for (const [res, amt] of Object.entries(c.store)) {
      if (amt > 0) deposit(res, amt);
    }
  }

  const tombId = world.ids.nextId();
  world.tombstones[tombId] = {
    id: tombId,
    pos: { ...c.pos },
    creepName: c.name,
    creepId: c.id,
    ownerId: c.ownerId,
    deathTime: world.time,
    // decayTime = gameTime + body.length * 5; relative post-tick ticksToDecay = body.length * 5 - 1
    ticksToDecay: Math.max(
      0,
      c.body.length * C.TOMBSTONE_DECAY_PER_PART - (activeTestMutation === "tombstone_decay_plus1" ? 0 : 1),
    ),
    store: tombStore,
  };
  const f = world.factions[c.ownerId];
  if (f) {
    f.ledger.creepsLost++;
    if (reason === "expired") f.ledger.creepsExpired++;
    else if (reason === "recycled" || reason === "suicide") f.ledger.creepsRecycled++;
    else f.ledger.creepsKilled++;
  }
  world.lastDeaths.push({
    tick: world.time,
    id: c.id,
    name: c.name,
    owner: c.ownerId,
    room: c.pos.roomName,
    x: c.pos.x,
    y: c.pos.y,
    cause: reason,
  });
  logEvent(world, c.pos.roomName, C.EVENT_OBJECT_DESTROYED, c.id, { type: "creep" });
  idx.removeCreep(c);
  delete world.creeps[c.id];
}

function destroyStructure(world: WorldState, idx: SpatialIndex, s: StructureState): void {
  if (s.structureType === "spawn" && s.spawning) {
    const spawningCreep = (idx.creepsByRoom.get(s.pos.roomName) ?? []).find(
      (cr) => cr.ownerId === s.ownerId && cr.name === s.spawning!.name && cr.spawning,
    );
    if (spawningCreep) {
      idx.removeCreep(spawningCreep);
      delete world.creeps[spawningCreep.id];
    }
  }
  let loot: Record<string, number> =
    s.structureType === "powerBank"
      ? { power: s.store.power ?? s.power ?? C.POWER_BANK_CAPACITY_MIN }
      : { ...s.store };
  if (s.structureType === "invaderCore") {
    clearControllerOnInvaderCoreDestroy(idx, s.pos.roomName);
    // N5: invader-core/destroy.js:25-35 — compute stronghold core loot into ruin store
    const tpl = s.templateName ? STRONGHOLDS.templates[s.templateName] : undefined;
    const rawRewards = s.depositType ? STRONGHOLDS.coreRewards[s.depositType] : undefined;
    if (tpl && rawRewards && rawRewards.length > 0) {
      const rewardLevel = tpl.rewardLevel;
      const densities: Record<string, number> = {};
      for (let i = 0; i < Math.min(1 + rewardLevel, rawRewards.length, STRONGHOLDS.coreDensities.length); i++) {
        const entry = rawRewards[i];
        const res = Array.isArray(entry) ? entry[Math.floor(world.rng() * entry.length)] : entry;
        densities[res] = STRONGHOLDS.coreDensities[i];
      }
      loot = calcStrongholdReward(densities, STRONGHOLDS.coreAmounts[rewardLevel] ?? 0, undefined, world.rng);
    }
  }
  const ruId = world.ids.nextId();
  let decayBase = C.RUIN_DECAY_STRUCTURES[s.structureType] ?? C.RUIN_DECAY;
  const collapseEff = s.effects?.find((e) => e.effect === C.EFFECT_COLLAPSE_TIMER);
  if (collapseEff) {
    decayBase = Math.max(decayBase, collapseEff.ticksRemaining);
  }
  world.ruins[ruId] = {
    id: ruId,
    pos: { ...s.pos },
    structureType: s.structureType,
    structureId: s.id,
    ownerId: s.ownerId,
    destroyTime: world.time,
    ticksToDecay: Math.max(0, decayBase - 1),
    store: loot,
  };
  if (s.ownerId && world.factions[s.ownerId]) world.factions[s.ownerId].ledger.structuresLost++;
  logEvent(world, s.pos.roomName, C.EVENT_OBJECT_DESTROYED, s.id, { type: s.structureType });
  idx.removeStructure(s);
  delete world.structures[s.id];
}

function resolveWorkIntent(
  world: WorldState,
  idx: SpatialIndex,
  it: IntentRecord,
  upgradedPerController: Map<string, number>,
  upgradedControllerIds: Set<string>,
  pendingUpgradeBlocked: Map<string, number>,
  onContainerBuilt?: (id: string) => void,
  onRoadBuilt?: (id: string) => void,
  onStructureBuilt?: (id: string) => void,
  onExtractorHarvest?: (extId: string) => void,
  onDepositHarvest?: (depId: string, cooldown: number) => void,
  newlyBuiltStructureIds: Set<string> | null = null,
): void {
  const c = world.creeps[it.actorId];
  if (!c || c.spawning || c.ownerId !== it.factionId) return;

  if (it.kind === "harvest") {
    const workPower = calcPartBoostMultiplier(c, C.WORK, "harvest");
    if (workPower <= 0) return;

    const src = world.sources[it.args.targetId];
    if (src && src.pos.roomName === c.pos.roomName && posRange(c.pos.x, c.pos.y, src.pos.x, src.pos.y) <= 1 && src.energy > 0) {
      const ctrl = idx.controllersByRoom.get(c.pos.roomName);
      if (ctrl && ((ctrl.ownerId && ctrl.ownerId !== c.ownerId) || (ctrl.reservation && ctrl.reservation.ownerId !== c.ownerId))) {
        return;
      }
      // Match @screeps/engine creeps/harvest.js:25-65 (PWR_DISRUPT_SOURCE pauses regen, does NOT block harvest)
      const amt = Math.min(src.energy, Math.round(C.HARVEST_POWER * workPower));
      src.energy -= amt;
      const free = Math.max(0, c.storeCapacity - sumStore(c.store));
      const stored = Math.min(free, amt);
      addStore(c.store, "energy", stored);
      if (amt > stored) dropResource(world, idx, c.pos, "energy", amt - stored);
      const f = world.factions[c.ownerId];
      if (f) {
        f.ledger.energyHarvested += amt;
        if (ctrl?.ownerId === c.ownerId) f.ledger.ownEnergyHarvested += amt;
        else f.ledger.remoteEnergyHarvested += amt;
      }
      const room = world.rooms[c.pos.roomName];
      if (room) room.harvestedEnergyTotal += amt;
      const hEcon = getRoomSeatEcon(world, c.pos.roomName, c.ownerId);
      if (hEcon) hEcon.energyHarvested += amt;
      logEvent(world, c.pos.roomName, C.EVENT_HARVEST, c.id, { targetId: src.id, amount: amt });
      return;
    }

    const min = world.minerals[it.args.targetId];
    if (min && min.pos.roomName === c.pos.roomName && posRange(c.pos.x, c.pos.y, min.pos.x, min.pos.y) <= 1 && min.mineralAmount > 0) {
      const ext = idx.getStructuresAt(min.pos.roomName, min.pos.x, min.pos.y).find((s) => s.structureType === "extractor");
      if (!ext || (ext.ownerId && ext.ownerId !== c.ownerId) || (ext.cooldown ?? 0) > 0) return;
      if (activeTestMutation !== "s5_downgrade_active" && !isStructureActive(world, ext, idx.controllersByRoom.get(min.pos.roomName))) return;
      const amt = Math.min(min.mineralAmount, Math.round(C.HARVEST_MINERAL_POWER * workPower));
      min.mineralAmount -= amt;
      // Match creeps/harvest.js:108 + extractors/tick.js:21-25 (defer setting cooldown to Stage 3)
      if (onExtractorHarvest) onExtractorHarvest(ext.id);
      else ext.cooldown = C.EXTRACTOR_COOLDOWN;
      const free = Math.max(0, c.storeCapacity - sumStore(c.store));
      const stored = Math.min(free, amt);
      addStore(c.store, min.mineralType, stored);
      if (amt > stored) dropResource(world, idx, c.pos, min.mineralType, amt - stored);
      world.factions[c.ownerId].ledger.mineralsHarvested += amt;
      logEvent(world, c.pos.roomName, C.EVENT_HARVEST, c.id, { targetId: min.id, amount: Math.round(C.HARVEST_MINERAL_POWER * workPower) });
      return;
    }

    const dep = world.deposits[it.args.targetId];
    if (dep && dep.pos.roomName === c.pos.roomName && posRange(c.pos.x, c.pos.y, dep.pos.x, dep.pos.y) <= 1 && dep.cooldown === 0) {
      const amt = Math.round(C.HARVEST_DEPOSIT_POWER * workPower);
      dep.harvested += amt;
      const cd = Math.ceil(C.DEPOSIT_EXHAUST_MULTIPLY * Math.pow(dep.harvested, C.DEPOSIT_EXHAUST_POW));
      dep.lastCooldown = cd;
      if (cd > 1) {
        if (onDepositHarvest) onDepositHarvest(dep.id, cd);
        else dep.cooldown = cd;
      }
      if (activeTestMutation !== "n6_deposit_no_decay_reset") {
        dep.ticksToDecay = C.DEPOSIT_DECAY_TIME;
      }
      const free = Math.max(0, c.storeCapacity - sumStore(c.store));
      const stored = Math.min(free, amt);
      addStore(c.store, dep.depositType, stored);
      if (amt > stored) dropResource(world, idx, c.pos, dep.depositType, amt - stored);
      world.factions[c.ownerId].ledger.mineralsHarvested += amt;
    }
  } else if (it.kind === "build") {
    const site = world.constructionSites[it.args.targetId];
    if (!site || site.pos.roomName !== c.pos.roomName || posRange(c.pos.x, c.pos.y, site.pos.x, site.pos.y) > 3) return;
    if (idx.getStructuresAt(site.pos.roomName, site.pos.x, site.pos.y).some((s) => world.structures[s.id] && s.structureType === site.structureType)) return;
    if (OBSTACLE_SET.has(site.structureType)) {
      if (idx.hasNaturalObstacleAt(site.pos.roomName, site.pos.x, site.pos.y)) return;
      if (idx.getStructuresAt(site.pos.roomName, site.pos.x, site.pos.y).some((s) => world.structures[s.id] && OBSTACLE_SET.has(s.structureType))) return;
      const safeOwner = getRoomSafeModeOwner(idx, site.pos.roomName);
      const creepsAt = idx.getCreepsAt(site.pos.roomName, site.pos.x, site.pos.y);
      for (let i = 0; i < creepsAt.length; i++) {
        const occ = creepsAt[i];
        if (world.creeps[occ.id] && !(safeOwner && safeOwner === c.ownerId && occ.ownerId !== c.ownerId)) return;
      }
      const pcsAt = idx.getPowerCreepsAt(site.pos.roomName, site.pos.x, site.pos.y);
      for (let i = 0; i < pcsAt.length; i++) {
        const occ = pcsAt[i];
        if (world.powerCreeps[occ.id] && !(safeOwner && safeOwner === c.ownerId && occ.ownerId !== c.ownerId)) return;
      }
    }
    if (site.structureType !== "extractor" && site.structureType !== "road") {
      const room = world.rooms[site.pos.roomName];
      if (room && (room.terrain[site.pos.y * 50 + site.pos.x] & 1) !== 0) return;
    }
    const buildPower = calcActiveBodyparts(c, C.WORK) * C.BUILD_POWER;
    const buildRemaining = site.progressTotal - site.progress;
    const buildEffect = Math.min(buildPower, buildRemaining, c.store.energy ?? 0);
    if (buildEffect <= 0) return;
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
    const bEcon = getRoomSeatEcon(world, c.pos.roomName, c.ownerId);
    if (bEcon) bEcon.buildEnergySpent += buildEffect;
    site.progress += boostedEffect;
    world.lastBeams.push({ roomName: c.pos.roomName, fromId: c.id, fromOwner: c.ownerId, toId: site.id, fromX: c.pos.x, fromY: c.pos.y, toX: site.pos.x, toY: site.pos.y, kind: "build", amount: boostedEffect });
    logEvent(world, c.pos.roomName, C.EVENT_BUILD, c.id, { targetId: site.id, amount: boostedEffect, energySpent: buildEffect });
    if (site.progress >= site.progressTotal) {
      const ctrl = idx.controllersByRoom.get(site.pos.roomName);
      const rcl = ctrl?.level ?? 1;
      const id = world.ids.nextId();
      const isOwned = site.structureType !== "road" && site.structureType !== "container" && site.structureType !== "constructedWall";
      let hitsMax = getStructureMaxHits(site.structureType, rcl);
      let hits = site.structureType === "rampart" ? C.RAMPART_HITS : site.structureType === "constructedWall" ? C.WALL_HITS : hitsMax;
      if (site.structureType === "road") {
        // S3: Match @screeps/engine creeps/build.js:171-187 swamp/wall road hits scaling
        hits = C.ROAD_HITS;
        const room = world.rooms[site.pos.roomName];
        if (room) {
          const tile = room.terrain[site.pos.y * 50 + site.pos.x];
          if ((tile & 2) !== 0) hits *= C.CONSTRUCTION_COST_ROAD_SWAMP_RATIO;
          if ((tile & 1) !== 0) hits *= C.CONSTRUCTION_COST_ROAD_WALL_RATIO;
        }
        hitsMax = hits;
      } else if (site.structureType === "rampart") {
        hitsMax = ctrl && ctrl.ownerId === c.ownerId ? (C.RAMPART_HITS_MAX[ctrl.level ?? 0] ?? 0) : 0;
      }
      const newStruct: StructureState = {
        id,
        structureType: site.structureType,
        ownerId: isOwned ? site.ownerId : undefined,
        pos: { ...site.pos },
        hits,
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
                ? C.CONTAINER_DECAY_TIME // build.js:261 starts containers at 100
                : undefined,
      };
      world.structures[id] = newStruct;
      idx.addStructure(newStruct);
      if (site.structureType === "container" && onContainerBuilt) onContainerBuilt(id);
      if (site.structureType === "road" && onRoadBuilt) onRoadBuilt(id);
      if (onStructureBuilt) onStructureBuilt(id);
      world.factions[c.ownerId].ledger.structuresBuilt++;
      delete world.constructionSites[site.id];
    }
  } else if (it.kind === "repair") {
    const s = world.structures[it.args.targetId];
    if (!s || !C.CONSTRUCTION_COST[s.structureType] || isIndestructibleStructure(s) || s.pos.roomName !== c.pos.roomName || posRange(c.pos.x, c.pos.y, s.pos.x, s.pos.y) > 3) return;
    if (s.hits >= s.hitsMax) return;
    const repairPower = calcActiveBodyparts(c, C.WORK) * C.REPAIR_POWER;
    const repairEnergyRemaining = (c.store.energy ?? 0) / C.REPAIR_COST;
    const repairHitsMax = s.hitsMax - s.hits;
    const repairEffect = Math.min(repairPower, repairEnergyRemaining, repairHitsMax);
    const repairCost = Math.min(c.store.energy ?? 0, Math.ceil(repairEffect * C.REPAIR_COST));
    if (repairCost <= 0 && repairEffect <= 0) return;
    const boostedBonuses = c.body.map((p) =>
      p.type === C.WORK && p.boost && C.BOOSTS.work?.[p.boost]?.repair > 0
        ? (C.BOOSTS.work[p.boost].repair - 1) * C.REPAIR_POWER
        : 0,
    );
    boostedBonuses.sort((a, b) => b - a);
    let bonusSum = 0;
    for (let bi = 0; bi < Math.min(repairEffect, boostedBonuses.length); bi++) bonusSum += boostedBonuses[bi];
    const boostedEffect = Math.min(Math.floor(repairEffect + bonusSum), repairHitsMax);
    if (!boostedEffect) return;
    removeStore(c.store, "energy", repairCost);
    world.factions[c.ownerId].ledger.repairEnergySpent += repairCost;
    const rEcon = getRoomSeatEcon(world, c.pos.roomName, c.ownerId);
    if (rEcon) rEcon.repairEnergySpent += repairCost;
    s.hits = Math.min(s.hitsMax, s.hits + boostedEffect);
    world.lastBeams.push({ roomName: c.pos.roomName, fromId: c.id, fromOwner: c.ownerId, toId: s.id, fromX: c.pos.x, fromY: c.pos.y, toX: s.pos.x, toY: s.pos.y, kind: "repair", amount: boostedEffect });
    logEvent(world, c.pos.roomName, C.EVENT_REPAIR, c.id, { targetId: s.id, amount: boostedEffect, energySpent: repairCost });
  } else if (it.kind === "dismantle") {
    let s = world.structures[it.args.targetId];
    if (!s || s.pos.roomName !== c.pos.roomName || posRange(c.pos.x, c.pos.y, s.pos.x, s.pos.y) > 1) return;
    if (!C.CONSTRUCTION_COST[s.structureType] || isIndestructibleStructure(s)) return;
    const safeOwner = getRoomSafeModeOwner(idx, s.pos.roomName);
    if (safeOwner && !isFriendly(world, safeOwner, c.ownerId)) return;
    const ramp = idx.getRampartAt(s.pos.roomName, s.pos.x, s.pos.y);
    if (ramp) s = ramp;
    const dmg = Math.round(C.DISMANTLE_POWER * calcPartBoostMultiplier(c, C.WORK, "dismantle"));
    const actual = Math.min(s.hits, dmg);
    const noGain =
      getEffectLevel(s.effects, C.PWR_FORTIFY, true) > 0 ||
      getEffectLevel(s.effects, C.PWR_SHIELD, true) > 0 ||
      getEffectLevel(s.effects, C.EFFECT_INVULNERABILITY, true) > 0;
    const gain = noGain ? 0 : Math.floor(actual * C.DISMANTLE_COST);
    if (actual > 0) {
      if (gain > 0) {
        const free = Math.max(0, c.storeCapacity - sumStore(c.store));
        const stored = Math.min(free, gain);
        if (stored > 0) addStore(c.store, "energy", stored);
        if (gain > stored) dropResource(world, idx, c.pos, "energy", gain - stored);
      }
      if (!isWallFortified(s) && !(newlyBuiltStructureIds && newlyBuiltStructureIds.has(s.id))) {
        s.hits -= actual;
        world.factions[c.ownerId].ledger.damageDealtStructures += actual;
        world.lastBeams.push({ roomName: c.pos.roomName, fromId: c.id, fromOwner: c.ownerId, toId: s.id, fromX: c.pos.x, fromY: c.pos.y, toX: s.pos.x, toY: s.pos.y, kind: "dismantle", amount: actual });
        logEvent(world, c.pos.roomName, C.EVENT_ATTACK, c.id, { targetId: s.id, attackType: C.EVENT_ATTACK_TYPE_DISMANTLE, damage: actual });
        if (s.hits <= 0) destroyStructure(world, idx, s);
      }
    }
  } else if (it.kind === "upgrade_controller") {
    const ctrl = world.structures[it.args.targetId];
    if (!ctrl || ctrl.structureType !== "controller" || (ctrl.level ?? 0) === 0 || ctrl.ownerId !== c.ownerId) return;
    if (ctrl.pos.roomName !== c.pos.roomName || posRange(c.pos.x, c.pos.y, ctrl.pos.x, ctrl.pos.y) > 3) return;
    if (ctrl.upgradeBlocked && ctrl.upgradeBlocked > 0) return;
    const workParts = calcActiveBodyparts(c, C.WORK);
    let energySpend = Math.min(c.store.energy ?? 0, workParts * C.UPGRADE_CONTROLLER_POWER);
    if ((ctrl.level ?? 0) >= 8) {
      const opLvl = getEffectLevel(ctrl.effects, C.PWR_OPERATE_CONTROLLER, true);
      const bonus = opLvl > 0 ? C.POWER_INFO[C.PWR_OPERATE_CONTROLLER].effect?.[opLvl - 1] ?? 0 : 0;
      const already = activeTestMutation === "per_creep_l3" ? 0 : (upgradedPerController.get(ctrl.id) ?? 0);
      const remaining = Math.max(0, C.CONTROLLER_MAX_UPGRADE_PER_TICK + bonus - already);
      energySpend = Math.min(energySpend, remaining);
    }
    if (energySpend <= 0) return;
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
    upgradedControllerIds.add(ctrl.id);
    removeStore(c.store, "energy", energySpend);
    const lvl = ctrl.level ?? 1;
    if (lvl < 8) {
      const nextLevelProgress = C.CONTROLLER_LEVELS[lvl] ?? Infinity;
      const currentProgress = (ctrl.progress ?? 0) + progressGain;
      const canLevelUp =
        currentProgress >= nextLevelProgress &&
        (ctrl.ticksToDowngrade ?? 0) + C.CONTROLLER_DOWNGRADE_RESTORE >= (C.CONTROLLER_DOWNGRADE[lvl] ?? 0);
      if (canLevelUp) {
        ctrl.progress = currentProgress - nextLevelProgress;
        ctrl.level = lvl + 1;
        ctrl.progressTotal = C.CONTROLLER_LEVELS[ctrl.level] ?? 0;
        if (ctrl.level === 8) ctrl.progress = 0;
        const fullDowngrade = C.CONTROLLER_DOWNGRADE[ctrl.level] ?? 20000;
        ctrl.ticksToDowngrade = activeTestMutation === "l4_levelup_downgrade" ? fullDowngrade : Math.floor(fullDowngrade / 2);
        ctrl.safeModeAvailable = (ctrl.safeModeAvailable ?? 0) + 1;
      } else {
        ctrl.progress = currentProgress;
      }
    }
    const faction = world.factions[c.ownerId];
    faction.ledger.upgradeEnergySpent += energySpend;
    const uEcon = getRoomSeatEcon(world, c.pos.roomName, c.ownerId);
    if (uEcon) uEcon.upgradeEnergySpent += energySpend;
    faction.gcl.progress += progressGain;
    while (faction.gcl.progress >= faction.gcl.progressTotal) {
      faction.gcl.level += 1;
      faction.gcl.progressTotal = Math.round(C.GCL_MULTIPLY * Math.pow(faction.gcl.level, C.GCL_POW));
    }
    logEvent(world, c.pos.roomName, C.EVENT_UPGRADE_CONTROLLER, c.id, { amount: progressGain, energySpent: energySpend });
  } else if (it.kind === "claim_controller") {
    // L5: Exact port of @screeps/engine creeps/claimController.js:6-55
    const ctrl = world.structures[it.args.targetId];
    if (!ctrl || ctrl.structureType !== "controller") return;
    if (ctrl.pos.roomName !== c.pos.roomName || posRange(c.pos.x, c.pos.y, ctrl.pos.x, ctrl.pos.y) > 1) return;
    if ((ctrl.level ?? 0) > 0) return;
    if (calcActiveBodyparts(c, C.CLAIM) === 0) return;
    if (ctrl.reservation && ctrl.reservation.ownerId !== c.ownerId) return;
    const faction = world.factions[c.ownerId];
    let ownedCount = 0;
    for (const id in world.structures) {
      const s = world.structures[id];
      if (s.structureType === "controller" && s.ownerId === c.ownerId) ownedCount++;
    }
    const userGclTotal =
      C.GCL_MULTIPLY * Math.pow(Math.max(0, faction.gcl.level - 1), C.GCL_POW) + faction.gcl.progress;
    const neededGcl = C.GCL_MULTIPLY * Math.pow(ownedCount, C.GCL_POW);
    if (activeTestMutation !== "l5_gcl_claim" && userGclTotal < neededGcl) return;
    ctrl.ownerId = c.ownerId;
    ctrl.level = 1;
    ctrl.progress = 0;
    ctrl.progressTotal = C.CONTROLLER_LEVELS[1];
    ctrl.ticksToDowngrade = undefined; // controllers/tick.js:33 initializes to CONTROLLER_DOWNGRADE[1]
    ctrl.reservation = null;
  } else if (it.kind === "reserve_controller") {
    // L5: Exact port of @screeps/engine creeps/reserveController.js:6-53 (early return without clamp at 5000)
    const ctrl = world.structures[it.args.targetId];
    if (!ctrl || ctrl.structureType !== "controller") return;
    if (ctrl.pos.roomName !== c.pos.roomName || posRange(c.pos.x, c.pos.y, ctrl.pos.x, ctrl.pos.y) > 1) return;
    if (ctrl.ownerId || (ctrl.reservation && ctrl.reservation.ownerId !== c.ownerId)) return;
    const power = calcActiveBodyparts(c, C.CLAIM) * C.CONTROLLER_RESERVE;
    if (!power) return;
    const baseTicks = ctrl.reservation ? ctrl.reservation.ticksToEnd : 1;
    if (baseTicks + power > C.CONTROLLER_RESERVE_MAX) {
      if (activeTestMutation === "l5_reserve_cap") {
        ctrl.reservation = {
          username: world.factions[c.ownerId].username,
          ownerId: c.ownerId,
          ticksToEnd: C.CONTROLLER_RESERVE_MAX,
        };
      }
      return;
    }
    ctrl.reservation = {
      username: world.factions[c.ownerId].username,
      ownerId: c.ownerId,
      ticksToEnd: baseTicks + power,
    };
    logEvent(world, c.pos.roomName, C.EVENT_RESERVE_CONTROLLER, c.id, { amount: power });
  } else if (it.kind === "attack_controller") {
    // L4: Exact port of @screeps/engine creeps/attackController.js:6-53
    const ctrl = world.structures[it.args.targetId];
    if (!ctrl || ctrl.structureType !== "controller") return;
    if (ctrl.pos.roomName !== c.pos.roomName || posRange(c.pos.x, c.pos.y, ctrl.pos.x, ctrl.pos.y) > 1) return;
    if (!ctrl.ownerId && !ctrl.reservation) return;
    if ((ctrl.ownerId && ctrl.ownerId !== c.ownerId && (ctrl.safeMode ?? 0) > 0) || (ctrl.upgradeBlocked ?? 0) > 0) {
      return;
    }
    if (getEffectLevel(ctrl.effects, C.EFFECT_INVULNERABILITY) > 0) return;
    const claimParts = calcActiveBodyparts(c, C.CLAIM);
    if (!claimParts) return;
    if (ctrl.reservation) {
      const resDmg = Math.floor(claimParts * C.CONTROLLER_RESERVE);
      if (!resDmg) return;
      ctrl.reservation.ticksToEnd -= resDmg;
    }
    if (ctrl.ownerId) {
      const dmg =
        activeTestMutation === "l4_attack_controller"
          ? 0
          : Math.floor(claimParts * C.CONTROLLER_CLAIM_DOWNGRADE);
      if (!dmg && activeTestMutation !== "l4_attack_controller") return;
      ctrl.ticksToDowngrade = (ctrl.ticksToDowngrade ?? 0) - dmg;
      pendingUpgradeBlocked.set(ctrl.id, C.CONTROLLER_ATTACK_BLOCKED_UPGRADE - 1);
    }
    logEvent(world, c.pos.roomName, C.EVENT_ATTACK_CONTROLLER, c.id, {});
  } else if (it.kind === "generate_safe_mode") {
    const ctrl = world.structures[it.args.targetId];
    if (!ctrl || ctrl.structureType !== "controller" || ctrl.ownerId !== c.ownerId) return;
    if ((c.store.G ?? 0) >= 1000) {
      removeStore(c.store, "G", 1000);
      ctrl.safeModeAvailable = (ctrl.safeModeAvailable ?? 0) + 1;
    }
  } else if (it.kind === "sign_controller") {
    const ctrl = world.structures[it.args.targetId];
    if (!ctrl || ctrl.structureType !== "controller") return;
    ctrl.sign = {
      username: world.factions[c.ownerId].username,
      text: it.args.text,
      time: world.time,
      datetime: simTickToDate(world.time),
    };
  }
}

function resolveLogisticsIntent(world: WorldState, idx: SpatialIndex, it: IntentRecord): void {
  const findStoreTarget = (id: string) => {
    const c = world.creeps[id];
    if (c) return { kind: "creep" as const, ownerId: c.ownerId, spawning: c.spawning, pos: c.pos, store: c.store, cap: c.storeCapacity as number | null };
    const pc = world.powerCreeps[id];
    if (pc && pc.pos) return { kind: "pc" as const, ownerId: pc.ownerId, spawning: false, pos: pc.pos, store: pc.store, cap: pc.storeCapacity as number | null };
    const s = world.structures[id];
    if (s) return { kind: s.structureType, ownerId: s.ownerId, spawning: false, pos: s.pos, store: s.store, cap: s.storeCapacity as number | null };
    const t = world.tombstones[id];
    if (t) return { kind: "tombstone" as const, ownerId: t.ownerId, spawning: false, pos: t.pos, store: t.store, cap: null };
    const ru = world.ruins[id];
    if (ru) return { kind: "ruin" as const, ownerId: ru.ownerId, spawning: false, pos: ru.pos, store: ru.store, cap: null };
    return null;
  };

  if (it.kind === "transfer" || it.kind === "pc_transfer") {
    const src = findStoreTarget(it.actorId);
    const dst = findStoreTarget(it.args.targetId);
    if (!src || !dst || src.spawning || dst.spawning || src.ownerId !== it.factionId) return;
    if (src.pos.roomName !== dst.pos.roomName || posRange(src.pos.x, src.pos.y, dst.pos.x, dst.pos.y) > 1) return;
    const res = it.args.resourceType;
    const avail = src.store[res] ?? 0;
    const reqAmt = it.args.amount ?? avail;
    if (reqAmt < 0 || avail < reqAmt) return;
    const free = dst.cap === null ? avail : Math.max(0, dst.cap - sumStore(dst.store));
    const amt = Math.min(avail, free, reqAmt);
    if (amt <= 0) return;
    removeStore(src.store, res, amt);
    addStore(dst.store, res, amt);
    if (res === "energy" && ENERGY_DELIVERY_STRUCTURES.has(dst.kind as EnergyDeliveryTarget) && dst.ownerId === it.factionId) {
      const dEcon = getRoomSeatEcon(world, dst.pos.roomName, it.factionId);
      if (dEcon) {
        dEcon.energyDelivered += amt;
        const targetKind = dst.kind as EnergyDeliveryTarget;
        dEcon.deliveredTo[targetKind] = (dEcon.deliveredTo[targetKind] ?? 0) + amt;
      }
    }
    logEvent(world, src.pos.roomName, C.EVENT_TRANSFER, it.actorId, { targetId: it.args.targetId, resourceType: res, amount: amt });
  } else if (it.kind === "withdraw" || it.kind === "pc_withdraw") {
    const dst = findStoreTarget(it.actorId);
    const src = findStoreTarget(it.args.targetId);
    if (!src || !dst || dst.spawning || dst.ownerId !== it.factionId) return;
    if (src.pos.roomName !== dst.pos.roomName || posRange(src.pos.x, src.pos.y, dst.pos.x, dst.pos.y) > 1) return;
    // Match @screeps/engine withdraw.js:18, 25, 32
    const safeOwner = getRoomSafeModeOwner(idx, dst.pos.roomName);
    if (safeOwner && safeOwner !== it.factionId) return;
    if (src.kind === "nuker" || src.kind === "powerBank") return;
    if (src.ownerId !== it.factionId) {
      const ramp = idx.getRampartAt(src.pos.roomName, src.pos.x, src.pos.y);
      if (ramp && ramp.ownerId !== it.factionId && !ramp.isPublic) return;
    }
    const res = it.args.resourceType;
    const avail = src.store[res] ?? 0;
    const free = dst.cap === null ? avail : Math.max(0, dst.cap - sumStore(dst.store));
    const amt = Math.min(avail, free, it.args.amount ?? avail);
    if (amt <= 0) return;
    removeStore(src.store, res, amt);
    addStore(dst.store, res, amt);
    logEvent(world, dst.pos.roomName, C.EVENT_TRANSFER, it.args.targetId, { targetId: it.actorId, resourceType: res, amount: amt });
  } else if (it.kind === "pickup" || it.kind === "pc_pickup") {
    const dst = findStoreTarget(it.actorId);
    const r = world.resources[it.args.targetId];
    if (!dst || dst.spawning || dst.ownerId !== it.factionId || !r) return;
    if (dst.pos.roomName !== r.pos.roomName || posRange(dst.pos.x, dst.pos.y, r.pos.x, r.pos.y) > 1) return;
    const free = dst.cap === null ? r.amount : Math.max(0, dst.cap - sumStore(dst.store));
    const amt = Math.min(r.amount, free);
    if (amt <= 0) return;
    r.amount -= amt;
    addStore(dst.store, r.resourceType, amt);
    if (r.resourceType === "energy") {
      const pEcon = getRoomSeatEcon(world, r.pos.roomName, it.factionId);
      if (pEcon) pEcon.energyPickedUp += amt;
    }
    if (r.amount <= 0) {
      idx.removeResource(r);
      delete world.resources[r.id];
    }
  } else if (it.kind === "drop" || it.kind === "pc_drop") {
    const src = findStoreTarget(it.actorId);
    if (!src || src.spawning || src.ownerId !== it.factionId) return;
    const res = it.args.resourceType;
    const have = src.store[res] ?? 0;
    const reqAmt = it.args.amount ?? have;
    // Match @screeps/engine creeps/drop.js:13
    if (reqAmt <= 0 || have < reqAmt) return;
    const taken = removeStore(src.store, res, reqAmt);
    if (taken > 0) dropResource(world, idx, src.pos, res, taken);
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
    if (busyDestKeys && busyDestKeys.has(`${spawn.pos.roomName}:${x}:${y}`)) continue;
    if (idx.hasNaturalObstacleAt(spawn.pos.roomName, x, y)) continue;
    const structs = idx.getStructuresAt(spawn.pos.roomName, x, y);
    let hasRoad = false;
    let blocked = false;
    for (let i = 0; i < structs.length; i++) {
      const s = structs[i];
      if (!world.structures[s.id]) continue;
      if (s.structureType === "road") hasRoad = true;
      else if (OBSTACLE_SET.has(s.structureType)) { blocked = true; break; }
    }
    if (blocked) continue;
    const sites = idx.getSitesAt(spawn.pos.roomName, x, y);
    if (sites.some((cs) => world.constructionSites[cs.id] && OBSTACLE_SET.has(cs.structureType))) continue;
    const creepsAt = idx.getCreepsAt(spawn.pos.roomName, x, y);
    let occBlocked = false;
    for (let i = 0; i < creepsAt.length; i++) {
      const occ = creepsAt[i];
      if (world.creeps[occ.id] && !(safeModeOwner && occ.ownerId !== spawn.ownerId)) {
        occBlocked = true;
        break;
      }
    }
    if (!occBlocked) {
      const pcsAt = idx.getPowerCreepsAt(spawn.pos.roomName, x, y);
      for (let i = 0; i < pcsAt.length; i++) {
        const occ = pcsAt[i];
        if (world.powerCreeps[occ.id] && !(safeModeOwner && occ.ownerId !== spawn.ownerId)) {
          occBlocked = true;
          break;
        }
      }
    }
    if (occBlocked) continue;
    if ((room.terrain[y * 50 + x] & 1) !== 0 && !hasRoad) continue;
    return { x, y };
  }
  return null;
}

// L1: Exact port of @screeps/engine processor/intents/spawns/_charge-energy.js
function chargeSpawnEnergy(
  world: WorldState,
  idx: SpatialIndex,
  spawn: StructureState,
  cost: number,
  energyStructuresIds: string[] | undefined,
  preStage1OffIds: Set<string> | null,
  skipS5: boolean,
): boolean {
  const isEligible = (s: StructureState | undefined): s is StructureState =>
    Boolean(
      s &&
        world.structures[s.id] &&
        s.pos.roomName === spawn.pos.roomName &&
        s.ownerId === spawn.ownerId &&
        (s.structureType === "spawn" || s.structureType === "extension") &&
        (skipS5 || !preStage1OffIds || !preStage1OffIds.has(s.id)),
    );

  if (energyStructuresIds !== undefined && activeTestMutation !== "l1_energy_structures_ignore") {
    const seen = new Set<string>();
    const pool: StructureState[] = [];
    let avail = 0;
    for (let i = 0; i < energyStructuresIds.length; i++) {
      const sid = energyStructuresIds[i];
      if (seen.has(sid)) continue;
      seen.add(sid);
      const s = world.structures[sid];
      if (!isEligible(s)) continue;
      pool.push(s);
      avail += s.store.energy ?? 0;
    }
    if (avail < cost) return false;
    let rem = cost;
    for (let i = 0; i < pool.length && rem > 0; i++) {
      rem -= removeStore(pool[i].store, "energy", rem);
    }
    return true;
  }

  const roomStructs = idx.structuresByRoom.get(spawn.pos.roomName) ?? [];
  const spawns: StructureState[] = [];
  const extensions: StructureState[] = [];
  let avail = 0;
  for (let i = 0; i < roomStructs.length; i++) {
    const s = roomStructs[i];
    if (!isEligible(s)) continue;
    avail += s.store.energy ?? 0;
    if (s.structureType === "spawn") spawns.push(s);
    else extensions.push(s);
  }
  if (avail < cost) return false;
  const distToSpawn = (a: StructureState, b: StructureState) =>
    posRange(a.pos.x, a.pos.y, spawn.pos.x, spawn.pos.y) -
    posRange(b.pos.x, b.pos.y, spawn.pos.x, spawn.pos.y);
  spawns.sort(distToSpawn);
  let rem = cost;
  for (let i = 0; i < spawns.length && rem > 0; i++) {
    rem -= removeStore(spawns[i].store, "energy", rem);
  }
  if (rem <= 0) return true;
  extensions.sort(distToSpawn);
  for (let i = 0; i < extensions.length && rem > 0; i++) {
    rem -= removeStore(extensions[i].store, "energy", rem);
  }
  return true;
}

function resolveStructureOrPowerIntent(
  world: WorldState,
  idx: SpatialIndex,
  it: IntentRecord,
  newlySpawnedBySpawnIds: Set<string>,
  startTtlByCreep: Map<string, number>,
  pendingSafeModeActivated: Set<string>,
  preStage1OffIds: Set<string> | null,
  newlyCreatedSiteIds: Set<string> | null,
  newlyLaunchedNukeIds: Set<string> | null,
  pendingTerminalSends: Array<{ factionId: string; termId: string; resourceType: string; amount: number; destination: string; description?: string; preCooldown: number; preOperateTerminalLevel: number }>,
  pendingUpgradeBlocked?: Map<string, number>,
): void {
  if (it.kind === "rampart_set_public") {
    if (activeTestMutation === "s2_setpublic_early") return;
    const s = world.structures[it.actorId];
    if (s && s.ownerId === it.factionId && s.structureType === "rampart") {
      s.isPublic = Boolean(it.args.isPublic);
    }
    return;
  }
  if (it.kind === "create_site") {
    const room = world.rooms[it.actorId];
    if (!room) return;
    const { x, y, structureType, name } = it.args;
    const check = validateConstructionSitePlacement(
      world,
      room.name,
      x,
      y,
      structureType,
      it.factionId,
      activeTestMutation === "s4_site_limit",
    );
    if (!check.ok) return;
    const id = world.ids.nextId();
    const cs = {
      id,
      ownerId: it.factionId,
      pos: { x, y, roomName: room.name },
      structureType,
      progress: 0,
      progressTotal: check.progressTotal,
      name: structureType === "spawn" ? name : undefined,
    };
    world.constructionSites[id] = cs;
    idx.addSite(cs);
    if (newlyCreatedSiteIds) newlyCreatedSiteIds.add(id);
    return;
  }
  if (it.kind === "remove_site") {
    const cs = world.constructionSites[it.actorId];
    if (!cs) return;
    const ctrl = idx.controllersByRoom.get(cs.pos.roomName);
    if (cs.ownerId !== it.factionId && !(ctrl && ctrl.ownerId === it.factionId)) return;
    if (cs.progress > 1) {
      dropResource(world, idx, cs.pos, "energy", Math.floor(cs.progress / 2));
    }
    delete world.constructionSites[it.actorId];
    return;
  }
  if (it.kind === "spawn_creep") {
    const sp = world.structures[it.actorId];
    if (!sp || sp.structureType !== "spawn" || sp.ownerId !== it.factionId || sp.spawning) return;
    const ctrl = idx.controllersByRoom.get(sp.pos.roomName);
    const skipS5 = activeTestMutation === "s5_downgrade_active";
    if (!skipS5 && !isStructureActive(world, sp, ctrl)) return;
    let directions: number[] | undefined = it.args.directions;
    if (directions !== undefined) {
      if (!Array.isArray(directions)) return;
      const seen = new Set<number>();
      const cleaned: number[] = [];
      for (const raw of directions) {
        const d = +raw;
        if (!Number.isInteger(d) || d < 1 || d > 8) return;
        if (!seen.has(d)) { seen.add(d); cleaned.push(d); }
      }
      directions = cleaned;
    }
    const rawBody: string[] = Array.isArray(it.args.body) ? it.args.body.slice(0, C.MAX_CREEP_SIZE) : [];
    const cost = calcBodyCost(rawBody);
    const esIds: string[] | undefined = Array.isArray(it.args.energyStructures) ? it.args.energyStructures : undefined;
    if (!chargeSpawnEnergy(world, idx, sp, cost, esIds, preStage1OffIds, skipS5)) return;
    const body = rawBody.filter((p) => C.BODYPARTS_ALL.includes(p));
    const opLvl = getEffectLevel(sp.effects, C.PWR_OPERATE_SPAWN);
    const speedMult = opLvl > 0 ? C.POWER_INFO[C.PWR_OPERATE_SPAWN].effect?.[opLvl - 1] ?? 1 : 1;
    // Match @screeps/engine spawns/create-creep.js:53 (Math.ceil, not Math.round)
    const rawNeedTime = rawBody.length * C.CREEP_SPAWN_TIME * speedMult;
    const needTime = Math.max(1, activeTestMutation === "pc_operate_spawn_round" ? Math.round(rawNeedTime) : Math.ceil(rawNeedTime));
    sp.spawning = { name: it.args.name, needTime, remainingTime: needTime, directions, body, ownerId: it.factionId, cost };
    const f = world.factions[it.factionId];
    if (f) { f.ledger.bodyEnergyCost += cost; f.ledger.creepsSpawned++; }
    const spEcon = getRoomSeatEcon(world, sp.pos.roomName, it.factionId);
    if (spEcon) spEcon.spawnEnergySpent += cost;
    const newborn = spawnCreepRecord(world, { name: it.args.name, ownerId: it.factionId, pos: { ...sp.pos }, body, spawning: true });
    newlySpawnedBySpawnIds.add(newborn.id);
  } else if (it.kind === "spawn_cancel") {
    const sp = world.structures[it.actorId];
    if (sp?.spawning && sp.ownerId === it.factionId) {
      const name = sp.spawning.name;
      const c = (idx.creepsByRoom.get(sp.pos.roomName) ?? []).find((cr) => cr.name === name && cr.ownerId === it.factionId && cr.spawning);
      if (c) { idx.removeCreep(c); delete world.creeps[c.id]; }
      sp.spawning = null;
    }
  } else if (it.kind === "spawn_set_directions") {
    const sp = world.structures[it.actorId];
    if (sp?.spawning && sp.ownerId === it.factionId) sp.spawning.directions = it.args.directions;
  } else if (it.kind === "renew_creep") {
    // L1 & L2: Exact port of @screeps/engine spawns/renew-creep.js:6-55
    const sp = world.structures[it.actorId];
    const c = world.creeps[it.args.targetId];
    if (!sp || sp.structureType !== "spawn" || sp.spawning || sp.ownerId !== it.factionId) return;
    if (!c || c.ownerId !== sp.ownerId || c.spawning) return;
    if (sp.pos.roomName !== c.pos.roomName || posRange(sp.pos.x, sp.pos.y, c.pos.x, c.pos.y) > 1) return;
    if (activeTestMutation !== "l2_renew_allow_claim" && c.body.some((p) => p.type === C.CLAIM)) return;
    const effect = Math.floor((C.SPAWN_RENEW_RATIO * C.CREEP_LIFE_TIME) / C.CREEP_SPAWN_TIME / c.body.length);
    const startTtl = startTtlByCreep.get(c.id) ?? c.ticksToLive;
    if (startTtl + effect > C.CREEP_LIFE_TIME) return;
    const cost = Math.ceil((C.SPAWN_RENEW_RATIO * calcBodyCost(c.body.map((p) => p.type))) / C.CREEP_SPAWN_TIME / c.body.length);
    const skipS5 = activeTestMutation === "s5_downgrade_active";
    if (!chargeSpawnEnergy(world, idx, sp, cost, undefined, preStage1OffIds, skipS5)) return;
    const rnEcon = getRoomSeatEcon(world, sp.pos.roomName, it.factionId);
    if (rnEcon) rnEcon.spawnEnergySpent += cost;
    const nextTtl = startTtl + effect;
    startTtlByCreep.set(c.id, nextTtl);
    c.ticksToLive = nextTtl;
    if (activeTestMutation !== "l1_renew_keep_boosts" && c.body.some((p) => Boolean(p.boost))) {
      for (const p of c.body) delete p.boost;
      c.storeCapacity = calcCreepCarryCapacity(c.body);
      let excess = sumStore(c.store) - c.storeCapacity;
      if (excess > 0) {
        for (let ri = 0; ri < C.RESOURCES_ALL.length && excess > 0; ri++) {
          const res = C.RESOURCES_ALL[ri];
          const have = c.store[res] ?? 0;
          if (have <= 0) continue;
          const dropAmt = Math.min(have, excess);
          removeStore(c.store, res, dropAmt);
          dropResource(world, idx, c.pos, res, dropAmt);
          excess -= dropAmt;
        }
      }
    }
  } else if (it.kind === "recycle_creep") {
    // Match @screeps/engine spawns/recycle-creep.js:6-23
    const sp = world.structures[it.actorId];
    const c = world.creeps[it.args.targetId];
    if (!sp || sp.structureType !== "spawn" || sp.ownerId !== it.factionId) return;
    if (!c || c.ownerId !== sp.ownerId || c.spawning) return;
    if (sp.pos.roomName !== c.pos.roomName || posRange(sp.pos.x, sp.pos.y, c.pos.x, c.pos.y) > 1) return;
    killCreep(world, idx, c, 1.0, startTtlByCreep.get(c.id), "recycled");
  } else if (it.kind === "activate_safe_mode") {
    const ctrl = world.structures[it.actorId];
    if (!ctrl || ctrl.structureType !== "controller" || ctrl.ownerId !== it.factionId) return;
    const lvl = ctrl.level ?? 0;
    if (lvl <= 0 || (ctrl.safeModeAvailable ?? 0) <= 0) return;
    if ((ctrl.safeMode ?? 0) > 0 || (ctrl.safeModeCooldown ?? 0) > 0 || (ctrl.upgradeBlocked ?? 0) > 0) return;
    const threshold =
      activeTestMutation === "l4_safemode_threshold"
        ? (C.CONTROLLER_DOWNGRADE[lvl] ?? 0) / 2 + C.CONTROLLER_DOWNGRADE_SAFEMODE_THRESHOLD
        : (C.CONTROLLER_DOWNGRADE[lvl] ?? 0) / 2 - C.CONTROLLER_DOWNGRADE_SAFEMODE_THRESHOLD;
    if (ctrl.ticksToDowngrade !== undefined && ctrl.ticksToDowngrade < threshold) return;
    const factionHasActiveSafeMode = Object.values(world.structures).some(
      (s) =>
        s.structureType === "controller" &&
        s.ownerId === it.factionId &&
        ((s.safeMode ?? 0) > 0 || pendingSafeModeActivated.has(s.id)),
    );
    if (factionHasActiveSafeMode) return;
    pendingSafeModeActivated.add(ctrl.id);
  } else if (it.kind === "unclaim_controller") {
    const ctrl = world.structures[it.actorId];
    if (ctrl && ctrl.structureType === "controller" && ctrl.ownerId === it.factionId) {
      ctrl.ownerId = undefined;
      ctrl.level = 0;
      ctrl.progress = 0;
      ctrl.progressTotal = 0;
      ctrl.ticksToDowngrade = undefined;
      ctrl.safeMode = undefined;
      ctrl.safeModeAvailable = 0;
      ctrl.safeModeCooldown = C.SAFE_MODE_COOLDOWN - 1;
      ctrl.isPowerEnabled = false;
    }
  } else if (it.kind === "link_transfer") {
    // Match @screeps/engine processor/intents/links/transfer.js:8-53
    const src = world.structures[it.actorId];
    const dst = world.structures[it.args.targetId];
    if (!src || !dst || src.structureType !== "link" || dst.structureType !== "link" || src.ownerId !== it.factionId) return;
    if (src.pos.roomName !== dst.pos.roomName) return;
    if (activeTestMutation !== "s5_downgrade_active" && !isStructureActive(world, src, idx.controllersByRoom.get(src.pos.roomName))) return;
    if ((src.cooldown ?? 0) > 0) return;
    const reqAmt = it.args.amount;
    if (typeof reqAmt !== "number" || !(reqAmt >= 0) || !((src.store.energy ?? 0) >= reqAmt)) return;
    const dstEnergy = dst.store.energy ?? 0;
    if (dstEnergy >= C.LINK_CAPACITY) return;
    const sendAmt = Math.min(reqAmt, C.LINK_CAPACITY - dstEnergy);
    const loss = activeTestMutation === "link_loss_zero" ? 0 : Math.ceil(sendAmt * C.LINK_LOSS_RATIO);
    removeStore(src.store, "energy", sendAmt);
    addStore(dst.store, "energy", sendAmt - loss);
    const dist = posRange(src.pos.x, src.pos.y, dst.pos.x, dst.pos.y);
    src.cooldown = (src.cooldown ?? 0) + (activeTestMutation === "link_cooldown_fixed" ? 5 : C.LINK_COOLDOWN * dist);
    logEvent(world, src.pos.roomName, C.EVENT_TRANSFER, src.id, { targetId: dst.id, resourceType: "energy", amount: sendAmt });
  } else if (it.kind === "lab_reaction") {
    const outLab = world.structures[it.actorId];
    const lab1 = world.structures[it.args.lab1Id];
    const lab2 = world.structures[it.args.lab2Id];
    if (!outLab || !lab1 || !lab2 || outLab.ownerId !== it.factionId || (outLab.cooldown ?? 0) > 0) return;
    const m1 = Object.keys(lab1.store).find((k) => k !== "energy" && lab1.store[k] > 0);
    const m2 = Object.keys(lab2.store).find((k) => k !== "energy" && lab2.store[k] > 0);
    if (!m1 || !m2) return;
    const prod = C.REACTIONS[m1]?.[m2];
    if (!prod) return;
    const amt = Math.min(5, lab1.store[m1], lab2.store[m2], C.LAB_MINERAL_CAPACITY - (outLab.store[prod] ?? 0));
    if (amt <= 0) return;
    removeStore(lab1.store, m1, amt); removeStore(lab2.store, m2, amt);
    addStore(outLab.store, prod, amt);
    outLab.mineralType = prod;
    outLab.cooldown = C.REACTION_TIME[prod] ?? 5;
  } else if (it.kind === "lab_boost") {
    // Match @screeps/engine processor/intents/labs/boost-creep.js:7-62
    const lab = world.structures[it.actorId];
    const creep = world.creeps[it.args.creepId];
    if (!lab || lab.structureType !== "lab" || lab.ownerId !== it.factionId) return;
    const comp = Object.keys(lab.store).find((k) => k !== "energy" && (lab.store[k] ?? 0) > 0);
    if (!comp) return;
    const mineralCost = activeTestMutation === "lab_boost_cost" ? 25 : C.LAB_BOOST_MINERAL;
    const energyCost = C.LAB_BOOST_ENERGY;
    if ((lab.store[comp] ?? 0) < mineralCost || (lab.store.energy ?? 0) < energyCost) return;
    if (!creep || creep.spawning || creep.pos.roomName !== lab.pos.roomName || posRange(lab.pos.x, lab.pos.y, creep.pos.x, creep.pos.y) > 1) return;
    let nonBoostedParts = creep.body.filter((p) => !p.boost && Boolean(C.BOOSTS[p.type]?.[comp]));
    if (nonBoostedParts.length === 0) return;
    if (activeTestMutation !== "lab_boost_order" && nonBoostedParts[0].type !== C.TOUGH) {
      nonBoostedParts.reverse();
    }
    if (it.args.bodyPartsCount) {
      nonBoostedParts = nonBoostedParts.slice(0, it.args.bodyPartsCount);
    }
    const f = world.factions[it.factionId];
    for (let i = 0; i < nonBoostedParts.length; i++) {
      if ((lab.store[comp] ?? 0) < mineralCost || (lab.store.energy ?? 0) < energyCost) break;
      nonBoostedParts[i].boost = comp;
      removeStore(lab.store, comp, mineralCost);
      removeStore(lab.store, "energy", energyCost);
      if (f) { f.ledger.boostMineralCost += mineralCost; f.ledger.boostEnergyCost += energyCost; }
    }
    if ((lab.store[comp] ?? 0) <= 0) {
      delete lab.store[comp];
      lab.mineralType = null;
    }
    creep.storeCapacity = calcCreepCarryCapacity(creep.body);
  } else if (it.kind === "lab_unboost") {
    // Match @screeps/engine processor/intents/labs/unboost-creep.js:6-53
    const lab = world.structures[it.actorId];
    const creep = world.creeps[it.args.creepId];
    if (!lab || lab.structureType !== "lab" || lab.ownerId !== it.factionId) return;
    if ((lab.cooldown ?? 0) > 0) return;
    if (!creep || creep.ownerId !== lab.ownerId) return;
    if (activeTestMutation !== "s5_downgrade_active" && !isStructureActive(world, lab, idx.controllersByRoom.get(lab.pos.roomName))) return;
    if (creep.pos.roomName !== lab.pos.roomName || posRange(lab.pos.x, lab.pos.y, creep.pos.x, creep.pos.y) > 1) return;
    const boostedParts: Record<string, number> = {};
    let hasBoost = false;
    for (const p of creep.body) {
      if (p.boost) {
        boostedParts[p.boost] = (boostedParts[p.boost] ?? 0) + 1;
        hasBoost = true;
      }
    }
    if (!hasBoost) return;
    for (const p of creep.body) delete p.boost;
    creep.storeCapacity = calcCreepCarryCapacity(creep.body);
    let cooldown = 0;
    const mineralPerPart = activeTestMutation === "lab_unboost_return" ? 10 : C.LAB_UNBOOST_MINERAL;
    for (const r of C.RESOURCES_ALL) {
      const cnt = boostedParts[r];
      if (!cnt) continue;
      const energyReturn = cnt * C.LAB_UNBOOST_ENERGY;
      if (energyReturn > 0) dropResource(world, idx, creep.pos, "energy", energyReturn);
      const mineralReturn = cnt * mineralPerPart;
      if (mineralReturn > 0) dropResource(world, idx, creep.pos, r, mineralReturn);
      cooldown += (cnt * calcTotalReactionsTime(r) * C.LAB_UNBOOST_MINERAL) / C.LAB_REACTION_AMOUNT;
    }
    if (cooldown > 0) {
      lab.cooldown = activeTestMutation === "lab_unboost_cooldown" ? Math.max(1, Math.floor(cooldown / 2)) : cooldown;
    }
  } else if (it.kind === "factory_produce") {
    // S8: Exact port of @screeps/engine processor/intents/factories/produce.js:6-44
    const fac = world.structures[it.actorId];
    if (!fac || fac.structureType !== "factory" || fac.ownerId !== it.factionId || (fac.cooldown ?? 0) > 0) return;
    if (activeTestMutation !== "s5_downgrade_active" && !isStructureActive(world, fac, idx.controllersByRoom.get(fac.pos.roomName))) return;
    const recipe = C.COMMODITIES[it.args.resourceType];
    if (!recipe) return;
    if (recipe.level && recipe.level > 0) {
      if (fac.level !== recipe.level) return;
      if (activeTestMutation !== "s8_factory_no_operate_check" && (fac.level ?? 0) > 0) {
        const hasOp = fac.effects.some(
          (e) => e.effect === C.PWR_OPERATE_FACTORY && e.level === recipe.level && e.ticksRemaining >= 0,
        );
        if (!hasOp) return;
      }
    }
    let componentsTotal = 0;
    for (const [comp, amt] of Object.entries(recipe.components)) {
      const need = amt as number;
      if ((fac.store[comp] ?? 0) < need) return;
      componentsTotal += need;
    }
    const producedAmt = recipe.amount || 1;
    if (sumStore(fac.store) - componentsTotal + producedAmt > fac.storeCapacity) return;
    for (const [comp, amt] of Object.entries(recipe.components)) removeStore(fac.store, comp, amt as number);
    addStore(fac.store, it.args.resourceType, producedAmt);
    fac.cooldown = recipe.cooldown;
  } else if (it.kind === "terminal_send") {
    // Match @screeps/engine processor/intents/terminal/send.js:8-33 (deferred to Stage 3.7 global market tick)
    const term = world.structures[it.actorId];
    if (!term || term.structureType !== "terminal" || term.ownerId !== it.factionId) return;
    const dst = it.args.destination;
    const rt = it.args.resourceType;
    const amt = it.args.amount;
    if (typeof dst !== "string" || !/^(W|E)\d+(N|S)\d+$/.test(dst)) return;
    if (!C.RESOURCES_ALL.includes(rt)) return;
    if (typeof amt !== "number" || !(amt > 0) || !((term.store[rt] ?? 0) >= amt)) return;
    const dist = getRoomLinearDistance(term.pos.roomName, dst);
    const denom = activeTestMutation === "terminal_cost_wrong" ? 20 : 30;
    let fee = Math.ceil(amt * (1 - Math.exp(-dist / denom)));
    const stage1OpLvl = getEffectLevel(term.effects, C.PWR_OPERATE_TERMINAL, true);
    if (stage1OpLvl > 0) {
      fee = Math.ceil(fee * (C.POWER_INFO[C.PWR_OPERATE_TERMINAL].effect?.[stage1OpLvl - 1] ?? 1));
    }
    const needEnergy = rt === "energy" ? amt + fee : fee;
    if ((term.store.energy ?? 0) < needEnergy) return;
    pendingTerminalSends.push({
      factionId: it.factionId,
      termId: term.id,
      resourceType: rt,
      amount: amt,
      destination: dst,
      description: it.args.description,
      preCooldown: term.cooldown ?? 0,
      preOperateTerminalLevel: getEffectLevel(term.effects, C.PWR_OPERATE_TERMINAL),
    });
  } else if (it.kind === "observe_room") {
    // S8: Match processor.js:296-300 & game/structures.js:555-576
    const obs = world.structures[it.actorId];
    if (!obs || obs.structureType !== "observer" || obs.ownerId !== it.factionId) return;
    const roomName = it.args.roomName;
    if (typeof roomName !== "string" || !/^(W|E)\d+(N|S)\d+$/.test(roomName)) return;
    obs.observeRoom = roomName;
    const hasOp = getEffectLevel(obs.effects, C.PWR_OPERATE_OBSERVER) > 0;
    const inRange = hasOp || getRoomLinearDistance(obs.pos.roomName, roomName) <= C.OBSERVER_RANGE;
    const f = world.factions[it.factionId];
    if (
      f &&
      inRange &&
      world.rooms[roomName] &&
      (activeTestMutation === "s5_downgrade_active" || isStructureActive(world, obs, idx.controllersByRoom.get(obs.pos.roomName)))
    ) {
      f.observedRoomsNextTick.add(roomName);
    }
  } else if (it.kind === "process_power") {
    // S8: Exact port of @screeps/engine processor/intents/power-spawns/process-power.js:7-39
    const ps = world.structures[it.actorId];
    if (!ps || ps.structureType !== "powerSpawn" || ps.ownerId !== it.factionId) return;
    if (activeTestMutation !== "s5_downgrade_active" && !isStructureActive(world, ps, idx.controllersByRoom.get(ps.pos.roomName))) return;
    let amount = 1;
    const opLvl = activeTestMutation === "s8_process_power_no_boost" ? 0 : getEffectLevel(ps.effects, C.PWR_OPERATE_POWER, true);
    if (opLvl > 0) {
      amount = Math.min(ps.store.power ?? 0, amount + (C.POWER_INFO[C.PWR_OPERATE_POWER].effect?.[opLvl - 1] ?? 0));
    }
    if ((ps.store.power ?? 0) >= amount && (ps.store.energy ?? 0) >= amount * C.POWER_SPAWN_ENERGY_RATIO) {
      removeStore(ps.store, "power", amount);
      removeStore(ps.store, "energy", amount * C.POWER_SPAWN_ENERGY_RATIO);
      const f = world.factions[it.factionId];
      if (f) {
        f.ledger.powerProcessed += amount;
        updateFactionGpl(f, amount);
      }
    }
  } else if (it.kind === "pc_renew") {
    // S8: Exact port of @screeps/engine processor/intents/power-creeps/renew.js:6-23
    const pc = world.powerCreeps[it.actorId];
    const target = world.structures[it.args.targetId];
    if (!pc || !pc.pos || pc.ownerId !== it.factionId) return;
    if (!target || (target.structureType !== "powerBank" && target.structureType !== "powerSpawn")) return;
    if (target.pos.roomName !== pc.pos.roomName || posRange(pc.pos.x, pc.pos.y, target.pos.x, target.pos.y) > 1) return;
    if (
      target.structureType === "powerSpawn" &&
      activeTestMutation !== "s5_downgrade_active" &&
      !isStructureActive(world, target, idx.controllersByRoom.get(target.pos.roomName))
    ) {
      return;
    }
    pc.ticksToLive = C.POWER_CREEP_LIFE_TIME;
  } else if (it.kind === "pc_enable_room") {
    // Match @screeps/engine processor/intents/power-creeps/enableRoom.js:6-22
    const pc = world.powerCreeps[it.actorId];
    const ctrl = world.structures[it.args.targetId];
    if (!pc || !pc.pos || pc.ownerId !== it.factionId) return;
    if (!ctrl || ctrl.structureType !== "controller" || ctrl.pos.roomName !== pc.pos.roomName) return;
    if (ctrl.ownerId !== pc.ownerId && (ctrl.safeMode ?? 0) > 0) return;
    if (posRange(pc.pos.x, pc.pos.y, ctrl.pos.x, ctrl.pos.y) > 1) return;
    ctrl.isPowerEnabled = true;
  } else if (it.kind === "pc_use_power") {
    // Match @screeps/engine processor/intents/power-creeps/usePower.js:6-310
    const pc = world.powerCreeps[it.actorId];
    if (!pc || !pc.pos || pc.ownerId !== it.factionId) return;
    const ctrl = idx.controllersByRoom.get(pc.pos.roomName);
    if (ctrl) {
      if (!ctrl.isPowerEnabled && activeTestMutation !== "pc_ignore_power_enabled") return;
      if (ctrl.ownerId !== pc.ownerId && (ctrl.safeMode ?? 0) > 0) return;
    }
    const power: number = it.args.power;
    const info = C.POWER_INFO[power];
    if (!info) return;
    const pState = pc.powers[power];
    if (!pState || pState.level === 0 || pState.cooldown > 0) return;
    const opsNeed = Array.isArray(info.ops) ? (info.ops[pState.level - 1] ?? 0) : (info.ops ?? 0);
    if ((pc.store.ops ?? 0) < opsNeed) return;
    let targetStruct: StructureState | undefined;
    let targetObj: { pos: { x: number; y: number; roomName: string }; effects: Array<{ effect: number; level?: number; ticksRemaining: number }> } | undefined;
    if (info.range) {
      const tid = it.args.targetId;
      targetStruct = tid ? world.structures[tid] : undefined;
      const targetSrc = !targetStruct && tid ? world.sources[tid] : undefined;
      const targetMin = !targetStruct && !targetSrc && tid ? world.minerals[tid] : undefined;
      targetObj = targetStruct ?? targetSrc ?? targetMin;
      if (!targetObj || targetObj.pos.roomName !== pc.pos.roomName) return;
      if (posRange(pc.pos.x, pc.pos.y, targetObj.pos.x, targetObj.pos.y) > info.range) return;
      const curEff = targetObj.effects.find((e) => e.effect === power);
      if (curEff && (curEff.level ?? 1) > pState.level && curEff.ticksRemaining > 0) return;
    }
    let applyEffectOnTarget = false;
    switch (power) {
      case C.PWR_GENERATE_OPS: {
        const gain = info.effect?.[pState.level - 1] ?? 0;
        addStore(pc.store, "ops", gain);
        const overflow = sumStore(pc.store) - pc.storeCapacity;
        if (overflow > 0) {
          const dropAmt = Math.min(pc.store.ops ?? 0, overflow);
          if (dropAmt > 0) {
            removeStore(pc.store, "ops", dropAmt);
            dropResource(world, idx, pc.pos, "ops", dropAmt);
          }
        }
        break;
      }
      case C.PWR_OPERATE_SPAWN:
      case C.PWR_DISRUPT_SPAWN:
        if (!targetStruct || targetStruct.structureType !== "spawn") return;
        applyEffectOnTarget = true;
        break;
      case C.PWR_OPERATE_TOWER:
      case C.PWR_DISRUPT_TOWER:
        if (!targetStruct || targetStruct.structureType !== "tower") return;
        applyEffectOnTarget = true;
        break;
      case C.PWR_OPERATE_STORAGE:
        if (!targetStruct || targetStruct.structureType !== "storage") return;
        applyEffectOnTarget = true;
        break;
      case C.PWR_OPERATE_LAB:
        if (!targetStruct || targetStruct.structureType !== "lab") return;
        applyEffectOnTarget = true;
        break;
      case C.PWR_OPERATE_EXTENSION: {
        if (
          !targetStruct ||
          (targetStruct.structureType !== "storage" &&
            targetStruct.structureType !== "terminal" &&
            targetStruct.structureType !== "factory" &&
            targetStruct.structureType !== "container")
        ) {
          return;
        }
        if (targetStruct.ownerId && targetStruct.ownerId !== ctrl?.ownerId) return;
        if (getEffectLevel(targetStruct.effects, C.PWR_DISRUPT_TERMINAL) > 0) return;
        const skipS5 = activeTestMutation === "s5_downgrade_active";
        const roomStructs = idx.structuresByRoom.get(pc.pos.roomName) ?? [];
        const exts = roomStructs.filter(
          (s) =>
            s.structureType === "extension" &&
            s.ownerId === ctrl?.ownerId &&
            world.structures[s.id] &&
            (skipS5 || !preStage1OffIds || !preStage1OffIds.has(s.id)),
        );
        const extCapTotal = exts.reduce((sum, e) => sum + (e.storeCapacity || (C.EXTENSION_ENERGY_CAPACITY[ctrl?.level ?? 1] ?? 50)), 0);
        const energyLimit = Math.min(
          targetStruct.store.energy ?? 0,
          (info.effect?.[pState.level - 1] ?? 0) * extCapTotal,
        );
        exts.sort(
          (a, b) =>
            posRange(a.pos.x, a.pos.y, targetStruct!.pos.x, targetStruct!.pos.y) -
            posRange(b.pos.x, b.pos.y, targetStruct!.pos.x, targetStruct!.pos.y),
        );
        let energySent = 0;
        for (let i = 0; i < exts.length && energySent < energyLimit; i++) {
          const ext = exts[i];
          const cap = ext.storeCapacity || (C.EXTENSION_ENERGY_CAPACITY[ctrl?.level ?? 1] ?? 50);
          const give = Math.min(energyLimit - energySent, Math.max(0, cap - (ext.store.energy ?? 0)));
          if (give > 0) {
            addStore(ext.store, "energy", give);
            energySent += give;
          }
        }
        if (energySent === 0) return;
        removeStore(targetStruct.store, "energy", energySent);
        break;
      }
      case C.PWR_OPERATE_OBSERVER:
        if (!targetStruct || targetStruct.structureType !== "observer") return;
        applyEffectOnTarget = true;
        break;
      case C.PWR_OPERATE_TERMINAL:
      case C.PWR_DISRUPT_TERMINAL:
        if (!targetStruct || targetStruct.structureType !== "terminal") return;
        applyEffectOnTarget = true;
        break;
      case C.PWR_OPERATE_CONTROLLER:
        if (!targetStruct || targetStruct.structureType !== "controller") return;
        applyEffectOnTarget = true;
        break;
      case C.PWR_OPERATE_POWER:
        if (!targetStruct || targetStruct.structureType !== "powerSpawn") return;
        applyEffectOnTarget = true;
        break;
      case C.PWR_OPERATE_FACTORY: {
        if (!targetStruct || targetStruct.structureType !== "factory") return;
        if (!targetStruct.level) {
          targetStruct.level = pState.level;
        } else if (targetStruct.level !== pState.level) {
          return;
        }
        applyEffectOnTarget = true;
        break;
      }
      case C.PWR_DISRUPT_SOURCE:
      case C.PWR_REGEN_SOURCE: {
        const src = it.args.targetId ? world.sources[it.args.targetId] : undefined;
        if (!src || targetStruct) return;
        applyEffectOnTarget = true;
        break;
      }
      case C.PWR_REGEN_MINERAL: {
        const min = it.args.targetId ? world.minerals[it.args.targetId] : undefined;
        if (!min || targetStruct) return;
        if (min.mineralAmount <= 0 || min.regenActive) return;
        applyEffectOnTarget = true;
        break;
      }
      case C.PWR_FORTIFY:
        if (!targetStruct || (targetStruct.structureType !== "rampart" && targetStruct.structureType !== "constructedWall")) return;
        applyEffectOnTarget = true;
        break;
      case C.PWR_SHIELD: {
        const room = world.rooms[pc.pos.roomName];
        if (!room) return;
        const { x, y } = pc.pos;
        const site = idx.getSitesAt(pc.pos.roomName, x, y)[0];
        if (site && world.constructionSites[site.id]) {
          delete world.constructionSites[site.id];
        }
        if (x <= 0 || y <= 0 || x >= 49 || y >= 49) return;
        if ((room.terrain[y * 50 + x] & 1) !== 0) return;
        let borderTiles: Array<[number, number]> | null = null;
        if (x === 1) borderTiles = [[0, y - 1], [0, y], [0, y + 1]];
        else if (x === 48) borderTiles = [[49, y - 1], [49, y], [49, y + 1]];
        else if (y === 1) borderTiles = [[x - 1, 0], [x, 0], [x + 1, 0]];
        else if (y === 48) borderTiles = [[x - 1, 49], [x, 49], [x + 1, 49]];
        if (borderTiles) {
          for (const [bx, by] of borderTiles) {
            if ((room.terrain[by * 50 + bx] & 1) === 0) return;
          }
        }
        if (idx.getRampartAt(pc.pos.roomName, x, y)) return;
        const dur = Array.isArray(info.duration) ? info.duration[pState.level - 1] : (info.duration ?? 50);
        const hits = activeTestMutation === "pc_shield_hits" ? 1000 : (info.effect?.[pState.level - 1] ?? 5000);
        const id = world.ids.nextId();
        const ramp: StructureState = {
          id,
          structureType: "rampart",
          ownerId: pc.ownerId,
          pos: { x, y, roomName: pc.pos.roomName },
          hits,
          hitsMax: 0,
          store: {},
          storeCapacity: 0,
          isPublic: false,
          ticksToDecay: dur,
          effects: [{ effect: C.PWR_SHIELD, level: pState.level, ticksRemaining: dur }],
          notifyWhenAttacked: true,
        };
        world.structures[id] = ramp;
        idx.addStructure(ramp);
        break;
      }
      default:
        return;
    }
    if (applyEffectOnTarget && targetObj) {
      for (let ei = targetObj.effects.length - 1; ei >= 0; ei--) {
        if (targetObj.effects[ei].effect === power) targetObj.effects.splice(ei, 1);
      }
      const dur = Array.isArray(info.duration) ? info.duration[pState.level - 1] : (info.duration ?? 1000);
      targetObj.effects.push({
        effect: power,
        level: pState.level,
        ticksRemaining: dur,
      });
    }
    if (activeTestMutation !== "pc_no_ops_cost" && opsNeed > 0) {
      removeStore(pc.store, "ops", opsNeed);
    }
    pState.cooldown = info.cooldown ?? 0;
    logEvent(world, pc.pos.roomName, C.EVENT_POWER, pc.id, { power, targetId: it.args.targetId });
  } else if (it.kind === "invader_core_reserve") {
    const core = world.structures[it.actorId];
    const ctrl = world.structures[it.args.targetId];
    if (!core || core.structureType !== "invaderCore" || !ctrl || ctrl.structureType !== "controller") return;
    if (ctrl.ownerId || (ctrl.reservation && ctrl.reservation.ownerId !== "Invader")) return;
    const effect = C.INVADER_CORE_CONTROLLER_POWER * C.CONTROLLER_RESERVE;
    const baseEnd = ctrl.reservation ? ctrl.reservation.ticksToEnd : 1;
    if (baseEnd + effect > C.CONTROLLER_RESERVE_MAX + 1) return;
    ctrl.reservation = {
      ownerId: "Invader",
      username: "Invader",
      ticksToEnd: baseEnd + effect,
    };
    logEvent(world, ctrl.pos.roomName, C.EVENT_RESERVE_CONTROLLER, core.id, { amount: effect });
  } else if (it.kind === "invader_core_attack_controller") {
    // Match @screeps/engine invader-core/attackController.js:6-42
    const core = world.structures[it.actorId];
    const ctrl = world.structures[it.args.targetId];
    if (!core || core.structureType !== "invaderCore" || core.spawning || !ctrl || ctrl.structureType !== "controller") return;
    if (!ctrl.ownerId && !ctrl.reservation) return;
    if ((ctrl.ownerId !== core.ownerId && (ctrl.safeMode ?? 0) > 0) || (ctrl.upgradeBlocked ?? 0) > 0) return;
    if (ctrl.reservation) {
      const effect = Math.floor(C.INVADER_CORE_CONTROLLER_POWER * C.CONTROLLER_RESERVE);
      ctrl.reservation.ticksToEnd -= effect;
      if (ctrl.reservation.ticksToEnd <= 0) ctrl.reservation = null;
    }
    if (ctrl.ownerId && ctrl.ticksToDowngrade !== undefined) {
      const effect = Math.floor(C.INVADER_CORE_CONTROLLER_POWER * C.CONTROLLER_CLAIM_DOWNGRADE);
      ctrl.ticksToDowngrade = Math.max(0, ctrl.ticksToDowngrade - effect);
      if (pendingUpgradeBlocked) {
        pendingUpgradeBlocked.set(ctrl.id, C.CONTROLLER_ATTACK_BLOCKED_UPGRADE - 1);
      } else {
        ctrl.upgradeBlocked = C.CONTROLLER_ATTACK_BLOCKED_UPGRADE - 1;
      }
    }
    logEvent(world, ctrl.pos.roomName, C.EVENT_ATTACK_CONTROLLER, core.id, {});
  } else if (it.kind === "invader_core_upgrade_controller") {
    // Match @screeps/engine invader-core/upgradeController.js:8-55
    const core = world.structures[it.actorId];
    const ctrl = world.structures[it.args.targetId];
    if (!core || core.structureType !== "invaderCore" || !ctrl || ctrl.structureType !== "controller") return;
    if ((ctrl.level ?? 0) === 0 || ctrl.ownerId !== core.ownerId || (ctrl.upgradeBlocked ?? 0) > 0) return;
    const invuln = ctrl.effects.find((e) => e.effect === C.EFFECT_INVULNERABILITY);
    if (invuln) {
      invuln.ticksRemaining = C.INVADER_CORE_CONTROLLER_DOWNGRADE;
    } else {
      ctrl.effects.push({ effect: C.EFFECT_INVULNERABILITY, ticksRemaining: C.INVADER_CORE_CONTROLLER_DOWNGRADE });
    }
    ctrl.ticksToDowngrade = C.INVADER_CORE_CONTROLLER_DOWNGRADE;
    logEvent(world, ctrl.pos.roomName, C.EVENT_UPGRADE_CONTROLLER, core.id, { amount: 1, energySpent: 0 });
  } else if (it.kind === "invader_core_transfer") {
    // Match @screeps/engine invader-core/transfer.js:6-38
    const core = world.structures[it.actorId];
    if (!core || core.structureType !== "invaderCore") return;
    const targetStruct = world.structures[it.args.targetId];
    const targetCreep = !targetStruct ? world.creeps[it.args.targetId] : undefined;
    if (targetStruct && targetStruct.structureType === "tower") {
      const free = Math.max(0, targetStruct.storeCapacity - (targetStruct.store.energy ?? 0));
      const amt = Math.min(it.args.amount ?? free, free);
      if (amt <= 0) return;
      addStore(targetStruct.store, "energy", amt);
      logEvent(world, core.pos.roomName, C.EVENT_TRANSFER, core.id, { targetId: targetStruct.id, resourceType: "energy", amount: amt });
    } else if (targetCreep) {
      const free = Math.max(0, targetCreep.storeCapacity - sumStore(targetCreep.store));
      const amt = Math.min(it.args.amount ?? free, free);
      if (amt <= 0) return;
      addStore(targetCreep.store, "energy", amt);
      logEvent(world, core.pos.roomName, C.EVENT_TRANSFER, core.id, { targetId: targetCreep.id, resourceType: "energy", amount: amt });
    }
  } else if (it.kind === "invader_core_create_creep") {
    // Match @screeps/engine invader-core/create-creep.js:7-66
    const core = world.structures[it.actorId];
    if (!core || core.structureType !== "invaderCore" || core.spawning) return;
    const lvl = core.level ?? 0;
    const spawnTimePerPart = C.INVADER_CORE_CREEP_SPAWN_TIME[lvl];
    if (!lvl || !spawnTimePerPart) return;
    const rawBody: string[] = Array.isArray(it.args.body) ? it.args.body.slice(0, C.MAX_CREEP_SIZE) : [];
    const rawBoosts: Array<string | undefined> | undefined = Array.isArray(it.args.boosts) ? it.args.boosts : undefined;
    const body: string[] = [];
    const boosts: Array<string | undefined> = [];
    for (let i = 0; i < rawBody.length; i++) {
      const p = rawBody[i];
      if (!C.BODYPARTS_ALL.includes(p)) continue;
      body.push(p);
      const b = rawBoosts && rawBoosts[i];
      boosts.push(b && C.BOOSTS[p]?.[b] ? b : undefined);
    }
    const needTime = spawnTimePerPart * body.length;
    core.spawning = {
      name: it.args.name,
      needTime,
      remainingTime: needTime,
      body,
      ownerId: core.ownerId ?? "Invader",
      cost: 0,
    };
    const newborn = spawnCreepRecord(world, {
      name: it.args.name,
      ownerId: core.ownerId ?? "Invader",
      pos: { ...core.pos },
      body,
      boosts,
      spawning: true,
      strongholdId: core.strongholdId,
      ticksToLive: core.ticksToDecay ?? C.CREEP_LIFE_TIME,
    });
    newlySpawnedBySpawnIds.add(newborn.id);
  } else if (it.kind === "launch_nuke") {
    const nuker = world.structures[it.actorId];
    if (!nuker || nuker.structureType !== "nuker" || nuker.ownerId !== it.factionId || (nuker.cooldown ?? 0) > 0) return;
    if (activeTestMutation !== "s5_downgrade_active" && !isStructureActive(world, nuker, idx.controllersByRoom.get(nuker.pos.roomName))) return;
    if ((nuker.store.energy ?? 0) < C.NUKER_ENERGY_CAPACITY || (nuker.store.G ?? 0) < C.NUKER_GHODIUM_CAPACITY) return;
    const pos = it.args.pos;
    if (!pos || !Number.isInteger(pos.x) || !Number.isInteger(pos.y) || pos.x < 0 || pos.x > 49 || pos.y < 0 || pos.y > 49) return;
    if (typeof pos.roomName !== "string" || !/^(W|E)\d+(S|N)\d+$/.test(pos.roomName)) return;
    if (getRoomLinearDistance(nuker.pos.roomName, pos.roomName) > C.NUKE_RANGE) return;
    removeStore(nuker.store, "energy", C.NUKER_ENERGY_CAPACITY);
    removeStore(nuker.store, "G", C.NUKER_GHODIUM_CAPACITY);
    nuker.cooldown = C.NUKER_COOLDOWN;
    const id = world.ids.nextId();
    world.nukes[id] = {
      id,
      pos: { x: pos.x, y: pos.y, roomName: pos.roomName },
      launchRoomName: nuker.pos.roomName,
      ownerId: it.factionId,
      timeToLand: Math.max(0, (world.config.nukeLandTime ?? C.NUKE_LAND_TIME) - 1),
    };
    if (newlyLaunchedNukeIds) newlyLaunchedNukeIds.add(id);
  }
}

function resolveNukeImpact(
  world: WorldState,
  idx: SpatialIndex,
  pos: { x: number; y: number; roomName: string },
  ctrlSnap?: { hadSafeMode: boolean; hadUpgradeBlocked: boolean; wasInvuln: boolean },
  preInterRoomByCreep?: Map<string, string> | null,
  newlyCreatedSiteIds?: Set<string> | null,
  preTombstones?: Set<string> | null,
  preRuins?: Set<string> | null,
  killedByNukePcIds?: Set<string> | null,
  newlyBuiltStructureIds?: Set<string> | null,
): void {
  const rn = pos.roomName;

  // 1. Wipe pre-existing construction sites, tombstones, and ruins (nukes/tick.js:28-31;
  //    same-tick bulk.insert objects have no _id in roomObjects yet so bulk.remove(undefined) is a no-op).
  //    All resources in rn are wiped because _create-energy.js assigns _id and puts them in roomObjects.
  for (const id in world.constructionSites) {
    if (world.constructionSites[id].pos.roomName === rn && (!newlyCreatedSiteIds || !newlyCreatedSiteIds.has(id))) {
      delete world.constructionSites[id];
    }
  }
  for (const id in world.resources) {
    if (world.resources[id].pos.roomName === rn) {
      delete world.resources[id];
    }
  }
  for (const id in world.tombstones) {
    if (world.tombstones[id].pos.roomName === rn && preTombstones && preTombstones.has(id)) {
      delete world.tombstones[id];
    }
  }
  for (const id in world.ruins) {
    if (world.ruins[id].pos.roomName === rn && preRuins && preRuins.has(id)) {
      delete world.ruins[id];
    }
  }

  // 2. Kill all creeps in the room with NO tombstone / NO drop (creeps/_die.js:20)
  for (const id in world.creeps) {
    const c = world.creeps[id];
    const effectiveRoom = preInterRoomByCreep?.get(id) ?? c.pos.roomName;
    if (effectiveRoom !== rn) continue;
    if (activeTestMutation === "c8_nuke_leaves_tombstone") {
      killCreep(world, idx, c, C.CREEP_CORPSE_RATE, undefined, "nuke");
    } else {
      const f = world.factions[c.ownerId];
      if (f && c.ownerId !== "Invader" && c.ownerId !== "Source Keeper") {
        f.ledger.creepsLost++;
        f.ledger.creepsKilled++;
      }
      world.lastDeaths.push({
        tick: world.time,
        id: c.id,
        name: c.name,
        owner: c.ownerId,
        room: rn,
        x: c.pos.x,
        y: c.pos.y,
        cause: "nuke",
      });
      logEvent(world, rn, C.EVENT_OBJECT_DESTROYED, c.id, { type: "creep" });
      delete world.creeps[id];
    }
  }

  // 3. PowerCreeps in room -> hits = 0, killedByNuke (nukes/tick.js:25-27)
  for (const id in world.powerCreeps) {
    const pc = world.powerCreeps[id];
    if (pc.pos && pc.pos.roomName === rn) {
      pc.hits = 0;
      killedByNukePcIds?.add(id);
    }
  }

  // 4. Cancel spawn.spawning for all spawns in room (nukes/tick.js:32-36)
  for (const id in world.structures) {
    if (newlyBuiltStructureIds && newlyBuiltStructureIds.has(id)) continue;
    const s = world.structures[id];
    if (s.pos.roomName === rn && s.structureType === "spawn" && s.spawning != null) {
      s.spawning = null;
    }
  }

  // 5. 5x5 splash (10M center / 5M range 1-2), rampart overflow, bypasses PWR_FORTIFY/EFFECT_INVULNERABILITY, NO ruin
  const roomStructs: StructureState[] = [];
  let ctrl: StructureState | undefined;
  for (const id in world.structures) {
    if (newlyBuiltStructureIds && newlyBuiltStructureIds.has(id)) continue;
    const s = world.structures[id];
    if (s.pos.roomName !== rn) continue;
    if (s.structureType === "controller") {
      ctrl = s;
      if (
        activeTestMutation === "damage_indestructible" &&
        Math.abs(s.pos.x - pos.x) <= 2 &&
        Math.abs(s.pos.y - pos.y) <= 2
      ) {
        roomStructs.push(s);
      }
      continue;
    }
    if (isStructIndestructible(s)) continue;
    if (Math.abs(s.pos.x - pos.x) <= 2 && Math.abs(s.pos.y - pos.y) <= 2) roomStructs.push(s);
  }
  const destroyByNuke = (s: StructureState) => {
    if (s.structureType === "invaderCore") clearControllerOnInvaderCoreDestroy(idx, rn);
    if (s.ownerId && world.factions[s.ownerId]) world.factions[s.ownerId].ledger.structuresLost++;
    logEvent(world, rn, C.EVENT_OBJECT_DESTROYED, s.id, { type: s.structureType });
    idx.removeStructure(s);
    delete world.structures[s.id];
  };
  for (let dx = -2; dx <= 2; dx++) {
    const nx = pos.x + dx;
    if (nx < 0 || nx > 49) continue;
    for (let dy = -2; dy <= 2; dy++) {
      const ny = pos.y + dy;
      if (ny < 0 || ny > 49) continue;
      let dmg = dx === 0 && dy === 0 ? C.NUKE_DAMAGE[0] : C.NUKE_DAMAGE[2];
      let rampart: StructureState | undefined;
      for (let i = 0; i < roomStructs.length; i++) {
        const s = roomStructs[i];
        if (s.structureType === "rampart" && s.pos.x === nx && s.pos.y === ny && world.structures[s.id]) {
          rampart = s;
          break;
        }
      }
      if (rampart) {
        const rHits = rampart.hits;
        rampart.hits -= dmg;
        if (rampart.hits <= 0) destroyByNuke(rampart);
        dmg = activeTestMutation === "c8_nuke_no_overflow" ? 0 : dmg - rHits;
      }
      if (dmg > 0) {
        for (let i = 0; i < roomStructs.length; i++) {
          const s = roomStructs[i];
          if (s === rampart || s.pos.x !== nx || s.pos.y !== ny || !world.structures[s.id]) continue;
          if (isStructIndestructible(s)) continue;
          const mutatedIndestr = activeTestMutation === "damage_indestructible" && isIndestructibleStructure(s);
          if (!mutatedIndestr && s.hitsMax <= 0) continue;
          s.hits = (mutatedIndestr && s.hits <= 0 ? 1000 : s.hits) - dmg;
          if (s.hits <= 0) destroyByNuke(s);
        }
      }
    }
  }

  // 6. Controller anywhere in room: cancel active safeMode + cooldown; set upgradeBlocked (nukes/tick.js:62-77)
  if (ctrl) {
    if (ctrlSnap?.hadSafeMode && activeTestMutation !== "c8_nuke_keeps_safemode") {
      ctrl.safeMode = undefined;
      ctrl.safeModeCooldown = undefined;
    }
    if (ctrl.ownerId && !ctrlSnap?.wasInvuln && !ctrlSnap?.hadUpgradeBlocked) {
      ctrl.upgradeBlocked = C.CONTROLLER_NUKE_BLOCKED_UPGRADE - 1;
    }
  }
}
