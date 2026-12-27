// sim/bots/attackers/operator-squad/main.js — Operator PowerCreep + breach squad.
// Enables power in target room if needed, disrupts active towers/spawns, and breaches in formation.
"use strict";

var cachedPlan = null;
var cachedTargetId = null;
var cachedScanTick = -100;
var retreatUntilFull = false;
var safeModeUntilTick = 0;

function getPlan() {
  if (!cachedPlan || Game.time <= 1) cachedPlan = Memory.plan || {};
  return cachedPlan;
}

function exitDirForSide(side) {
  if (side === "right") return RIGHT;
  if (side === "top") return TOP;
  if (side === "bottom") return BOTTOM;
  return LEFT;
}

function oppositeDir(dir) {
  return ((dir + 3) % 8) + 1;
}

function isOnBorder(pos) {
  return pos.x === 0 || pos.x === 49 || pos.y === 0 || pos.y === 49;
}

function hasEffect(obj, eff) {
  if (!obj.effects) return false;
  for (var i = 0; i < obj.effects.length; i++) {
    if (obj.effects[i].effect === eff && obj.effects[i].ticksRemaining > 0) return true;
  }
  return false;
}

function pickBreachTarget(room, refPos) {
  if (cachedTargetId && Game.time - cachedScanTick < 10) {
    var existing = Game.getObjectById(cachedTargetId);
    if (existing && existing.hits > 0 && existing.room && existing.room.name === room.name) return existing;
  }
  cachedScanTick = Game.time;
  var structs = room.find(FIND_STRUCTURES);
  var walls = [];
  var core = [];
  for (var i = 0; i < structs.length; i++) {
    var s = structs[i];
    if (s.hits <= 0) continue;
    var t = s.structureType;
    if (t === STRUCTURE_RAMPART || t === STRUCTURE_WALL) {
      if (t === STRUCTURE_RAMPART && s.my) continue;
      walls.push(s);
    } else if (s.owner && !s.my && (t === STRUCTURE_SPAWN || t === STRUCTURE_TOWER || t === STRUCTURE_STORAGE || t === STRUCTURE_TERMINAL)) {
      core.push(s);
    }
  }
  if (core.length > 0 && refPos.getRangeTo(core[0]) <= 1) {
    cachedTargetId = core[0].id;
    return core[0];
  }
  if (walls.length > 0) {
    walls.sort(function (a, b) { return a.hits - b.hits || refPos.getRangeTo(a) - refPos.getRangeTo(b) || (a.id < b.id ? -1 : 1); });
    cachedTargetId = walls[0].id;
    return walls[0];
  }
  if (core.length > 0) {
    core.sort(function (a, b) { return refPos.getRangeTo(a) - refPos.getRangeTo(b) || (a.id < b.id ? -1 : 1); });
    cachedTargetId = core[0].id;
    return core[0];
  }
  cachedTargetId = null;
  return null;
}

module.exports.loop = function () {
  var plan = getPlan();
  var targetRoomName = plan.targetRoom;
  var side = plan.entrySide || "left";
  var threshold = typeof plan.retreatThreshold === "number" ? plan.retreatThreshold : 0.65;
  var outDir = exitDirForSide(side);
  var inDir = oppositeDir(outDir);
  var targetRoom = Game.rooms[targetRoomName];
  if (Game.time <= 1) safeModeUntilTick = 0;
  if (targetRoom && targetRoom.controller && targetRoom.controller.safeMode > 0) {
    safeModeUntilTick = Game.time + targetRoom.controller.safeMode;
  }
  var safeMode = Boolean(targetRoom && targetRoom.controller && targetRoom.controller.safeMode > 0) || Game.time < safeModeUntilTick;

  var creepNames = Object.keys(Game.creeps);
  var pcNames = Object.keys(Game.powerCreeps || {});
  if (creepNames.length === 0 && pcNames.length === 0) {
    retreatUntilFull = false;
    return;
  }

  var allCreeps = [];
  var fighters = [];
  var healers = [];
  var anyHurt = false;
  var anyLow = false;
  for (var i = 0; i < creepNames.length; i++) {
    var c = Game.creeps[creepNames[i]];
    if (c.spawning) continue;
    allCreeps.push(c);
    if (c.hits < c.hitsMax) anyHurt = true;
    if (c.hits < c.hitsMax * threshold) anyLow = true;
    if (c.getActiveBodyparts(ATTACK) > 0 || c.getActiveBodyparts(WORK) > 0 || c.getActiveBodyparts(RANGED_ATTACK) > 0) fighters.push(c);
    else healers.push(c);
  }

  if (anyLow || safeMode) retreatUntilFull = true;
  else if (!anyHurt && !safeMode) retreatUntilFull = false;

  // PowerCreep logic: enable room if needed, disrupt towers first, then spawns.
  for (var pi = 0; pi < pcNames.length; pi++) {
    var pc = Game.powerCreeps[pcNames[pi]];
    if (!pc.ticksToLive) continue;
    if (retreatUntilFull || pc.hits < pc.hitsMax * 0.5) {
      if (pc.room && (pc.room.name === targetRoomName || isOnBorder(pc.pos))) pc.move(outDir);
      continue;
    }
    if (!pc.room || pc.room.name !== targetRoomName || isOnBorder(pc.pos)) {
      pc.move(inDir);
      continue;
    }
    var ctrl = pc.room.controller;
    if (ctrl && !ctrl.isPowerEnabled) {
      if (pc.pos.isNearTo(ctrl)) pc.enableRoom(ctrl);
      else pc.moveTo(ctrl, { range: 1, reusePath: 10, maxRooms: 1 });
      continue;
    }
    var towers = pc.room.find(FIND_HOSTILE_STRUCTURES, {
      filter: function (s) { return s.structureType === STRUCTURE_TOWER && s.store.energy >= 10 && !hasEffect(s, PWR_DISRUPT_TOWER); },
    });
    towers.sort(function (a, b) { return pc.pos.getRangeTo(a) - pc.pos.getRangeTo(b) || (a.id < b.id ? -1 : 1); });
    var didPower = false;
    if (towers.length > 0 && pc.powers[PWR_DISRUPT_TOWER] && pc.powers[PWR_DISRUPT_TOWER].cooldown === 0 && (pc.store.ops || 0) >= 10) {
      if (pc.pos.inRangeTo(towers[0], 50)) {
        pc.usePower(PWR_DISRUPT_TOWER, towers[0]);
        didPower = true;
      }
    }
    if (!didPower && pc.powers[PWR_DISRUPT_SPAWN] && pc.powers[PWR_DISRUPT_SPAWN].cooldown === 0 && (pc.store.ops || 0) >= 10) {
      var spawns = pc.room.find(FIND_HOSTILE_STRUCTURES, {
        filter: function (s) { return s.structureType === STRUCTURE_SPAWN && s.spawning && !hasEffect(s, PWR_DISRUPT_SPAWN); },
      });
      if (spawns.length > 0) {
        if (pc.pos.inRangeTo(spawns[0], 20)) pc.usePower(PWR_DISRUPT_SPAWN, spawns[0]);
        else pc.moveTo(spawns[0], { range: 20, reusePath: 10, maxRooms: 1 });
      }
    }
  }

  if (allCreeps.length === 0) return;
  var wounded = allCreeps.filter(function (c) { return c.hits < c.hitsMax; });
  wounded.sort(function (a, b) { return a.hits / a.hitsMax - b.hits / b.hitsMax || (a.id < b.id ? -1 : 1); });
  var preHeal = wounded[0] || allCreeps[0];
  for (var hi = 0; hi < allCreeps.length; hi++) {
    var hc = allCreeps[hi];
    if (hc.getActiveBodyparts(HEAL) === 0) continue;
    if (hc.pos.isNearTo(preHeal)) hc.heal(preHeal);
    else if (hc.pos.inRangeTo(preHeal, 3)) hc.rangedHeal(preHeal);
    else hc.heal(hc);
  }

  if (retreatUntilFull) {
    for (var ri = 0; ri < allCreeps.length; ri++) {
      if (allCreeps[ri].room.name === targetRoomName || isOnBorder(allCreeps[ri].pos)) allCreeps[ri].move(outDir);
    }
    return;
  }

  var lead = fighters[0] || allCreeps[0];
  var tgt = targetRoom ? pickBreachTarget(targetRoom, lead.pos) : null;
  for (var fi = 0; fi < fighters.length; fi++) {
    var f = fighters[fi];
    if (f.room.name !== targetRoomName || isOnBorder(f.pos)) {
      f.move(inDir);
      continue;
    }
    if (tgt) {
      if (f.getActiveBodyparts(ATTACK) > 0 && f.attack(tgt) === ERR_NOT_IN_RANGE) f.moveTo(tgt, { range: 1, reusePath: 10, maxRooms: 1 });
      else if (f.getActiveBodyparts(WORK) > 0 && f.dismantle(tgt) === ERR_NOT_IN_RANGE) f.moveTo(tgt, { range: 1, reusePath: 10, maxRooms: 1 });
    }
  }
  for (var hmi = 0; hmi < healers.length; hmi++) {
    var mh = healers[hmi];
    if (mh.room.name !== targetRoomName || isOnBorder(mh.pos)) {
      mh.move(inDir);
      continue;
    }
    if (lead && !mh.pos.isNearTo(lead)) mh.moveTo(lead, { range: 1, reusePath: 8, maxRooms: 1 });
  }
};
