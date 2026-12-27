// sim/bots/attackers/dual-squad/main.js — Two simultaneous squads on opposite sides of the target room.
"use strict";

var cachedPlan = null;
var retreatBySquad = { A: false, B: false };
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

function oppositeSide(side) {
  if (side === "left") return "right";
  if (side === "right") return "left";
  if (side === "top") return "bottom";
  return "top";
}

function isOnBorder(pos) {
  return pos.x === 0 || pos.x === 49 || pos.y === 0 || pos.y === 49;
}

function pickLocalTarget(room, refPos) {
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
  // Prefer closest rampart/wall on this squad's side (so A and B pressure opposite faces).
  if (core.length > 0) {
    core.sort(function (a, b) { return refPos.getRangeTo(a) - refPos.getRangeTo(b) || (a.id < b.id ? -1 : 1); });
    if (refPos.getRangeTo(core[0]) <= 1) return core[0];
  }
  if (walls.length > 0) {
    walls.sort(function (a, b) {
      return refPos.getRangeTo(a) - refPos.getRangeTo(b) || a.hits - b.hits || (a.id < b.id ? -1 : 1);
    });
    return walls[0];
  }
  return core[0] || null;
}

function runSquad(tag, squad, targetRoom, targetRoomName, side, threshold) {
  if (squad.length === 0) {
    retreatBySquad[tag] = false;
    return;
  }
  var outDir = exitDirForSide(side);
  var inDir = oppositeDir(outDir);
  if (Game.time <= 1) safeModeUntilTick = 0;
  if (targetRoom && targetRoom.controller && targetRoom.controller.safeMode > 0) {
    safeModeUntilTick = Game.time + targetRoom.controller.safeMode;
  }
  var safeMode = Boolean(targetRoom && targetRoom.controller && targetRoom.controller.safeMode > 0) || Game.time < safeModeUntilTick;
  var anyHurt = false;
  var anyLow = false;
  var fighters = [];
  var healers = [];
  for (var i = 0; i < squad.length; i++) {
    var c = squad[i];
    if (c.hits < c.hitsMax) anyHurt = true;
    if (c.hits < c.hitsMax * threshold) anyLow = true;
    if (c.getActiveBodyparts(ATTACK) > 0 || c.getActiveBodyparts(WORK) > 0 || c.getActiveBodyparts(RANGED_ATTACK) > 0) fighters.push(c);
    else healers.push(c);
  }
  if (anyLow || safeMode) retreatBySquad[tag] = true;
  else if (!anyHurt && !safeMode) retreatBySquad[tag] = false;

  var wounded = squad.filter(function (c) { return c.hits < c.hitsMax; });
  wounded.sort(function (a, b) { return a.hits / a.hitsMax - b.hits / b.hitsMax || (a.id < b.id ? -1 : 1); });
  var preHeal = wounded[0] || squad[0];
  for (var hi = 0; hi < squad.length; hi++) {
    var hc = squad[hi];
    if (hc.getActiveBodyparts(HEAL) === 0) continue;
    if (hc.pos.isNearTo(preHeal)) hc.heal(preHeal);
    else if (hc.pos.inRangeTo(preHeal, 3)) hc.rangedHeal(preHeal);
    else hc.heal(hc);
  }

  if (retreatBySquad[tag]) {
    for (var ri = 0; ri < squad.length; ri++) {
      if (squad[ri].room.name === targetRoomName || isOnBorder(squad[ri].pos)) squad[ri].move(outDir);
    }
    return;
  }

  var lead = fighters[0] || squad[0];
  var tgt = targetRoom ? pickLocalTarget(targetRoom, lead.pos) : null;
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
}

module.exports.loop = function () {
  var names = Object.keys(Game.creeps);
  if (names.length === 0) return;
  var plan = getPlan();
  var targetRoomName = plan.targetRoom;
  var sideA = plan.entrySide || "left";
  var sideB = plan.secondaryEntrySide || oppositeSide(sideA);
  var threshold = typeof plan.retreatThreshold === "number" ? plan.retreatThreshold : 0.65;
  var targetRoom = Game.rooms[targetRoomName];

  var squadA = [];
  var squadB = [];
  for (var i = 0; i < names.length; i++) {
    var c = Game.creeps[names[i]];
    if (c.spawning) continue;
    if (c.name.indexOf("_B_") >= 0) squadB.push(c);
    else if (c.name.indexOf("_A_") >= 0) squadA.push(c);
    else if (i % 2 === 0) squadA.push(c);
    else squadB.push(c);
  }
  runSquad("A", squadA, targetRoom, targetRoomName, sideA, threshold);
  runSquad("B", squadB, targetRoom, targetRoomName, sideB, threshold);
};
