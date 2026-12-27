// sim/bots/attackers/nuke-squad/main.js — Holds outside the 5x5 nuke blast radius until landing tick, then breaches.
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

function pickPostNukeTarget(room, refPos, nukePos) {
  if (cachedTargetId && Game.time - cachedScanTick < 10) {
    var existing = Game.getObjectById(cachedTargetId);
    if (existing && existing.hits > 0 && existing.room && existing.room.name === room.name) return existing;
  }
  cachedScanTick = Game.time;
  var structs = room.find(FIND_STRUCTURES);
  var core = [];
  var walls = [];
  for (var i = 0; i < structs.length; i++) {
    var s = structs[i];
    if (s.hits <= 0) continue;
    var t = s.structureType;
    if (s.owner && !s.my && (t === STRUCTURE_SPAWN || t === STRUCTURE_TOWER || t === STRUCTURE_STORAGE || t === STRUCTURE_TERMINAL)) {
      core.push(s);
    } else if (t === STRUCTURE_RAMPART || t === STRUCTURE_WALL) {
      if (t === STRUCTURE_RAMPART && s.my) continue;
      walls.push(s);
    }
  }
  if (core.length > 0) {
    core.sort(function (a, b) {
      return refPos.getRangeTo(a) - refPos.getRangeTo(b) || (a.id < b.id ? -1 : 1);
    });
    cachedTargetId = core[0].id;
    return core[0];
  }
  if (walls.length > 0) {
    walls.sort(function (a, b) {
      var da = nukePos ? Math.max(Math.abs(a.pos.x - nukePos.x), Math.abs(a.pos.y - nukePos.y)) : refPos.getRangeTo(a);
      var db = nukePos ? Math.max(Math.abs(b.pos.x - nukePos.x), Math.abs(b.pos.y - nukePos.y)) : refPos.getRangeTo(b);
      return a.hits - b.hits || da - db || (a.id < b.id ? -1 : 1);
    });
    cachedTargetId = walls[0].id;
    return walls[0];
  }
  cachedTargetId = null;
  return null;
}

module.exports.loop = function () {
  var names = Object.keys(Game.creeps);
  if (names.length === 0) {
    retreatUntilFull = false;
    return;
  }
  var plan = getPlan();
  var targetRoomName = plan.targetRoom;
  var side = plan.entrySide || "left";
  var threshold = typeof plan.retreatThreshold === "number" ? plan.retreatThreshold : 0.65;
  var outDir = exitDirForSide(side);
  var inDir = oppositeDir(outDir);
  var nukePos = plan.nukePos || null;
  var nukeLandTick = typeof plan.nukeLandTick === "number" ? plan.nukeLandTick : 0;

  var all = [];
  var fighters = [];
  var healers = [];
  var anyHurt = false;
  var anyLow = false;
  for (var i = 0; i < names.length; i++) {
    var c = Game.creeps[names[i]];
    if (c.spawning) continue;
    all.push(c);
    if (c.hits < c.hitsMax) anyHurt = true;
    if (c.hits < c.hitsMax * threshold) anyLow = true;
    if (c.getActiveBodyparts(ATTACK) > 0 || c.getActiveBodyparts(WORK) > 0 || c.getActiveBodyparts(RANGED_ATTACK) > 0) fighters.push(c);
    else healers.push(c);
  }
  if (all.length === 0) return;

  var targetRoom = Game.rooms[targetRoomName];
  if (Game.time <= 1) safeModeUntilTick = 0;
  if (targetRoom && targetRoom.controller && targetRoom.controller.safeMode > 0) {
    safeModeUntilTick = Game.time + targetRoom.controller.safeMode;
  }
  var safeMode = Boolean(targetRoom && targetRoom.controller && targetRoom.controller.safeMode > 0) || Game.time < safeModeUntilTick;
  if (anyLow || safeMode) retreatUntilFull = true;
  else if (!anyHurt && !safeMode) retreatUntilFull = false;

  var wounded = all.filter(function (c) { return c.hits < c.hitsMax; });
  wounded.sort(function (a, b) { return a.hits / a.hitsMax - b.hits / b.hitsMax || (a.id < b.id ? -1 : 1); });
  var preHeal = wounded[0] || all[0];

  for (var hi = 0; hi < all.length; hi++) {
    var hc = all[hi];
    if (hc.getActiveBodyparts(HEAL) === 0) continue;
    if (hc.pos.isNearTo(preHeal)) hc.heal(preHeal);
    else if (hc.pos.inRangeTo(preHeal, 3)) hc.rangedHeal(preHeal);
    else hc.heal(hc);
  }

  if (retreatUntilFull) {
    for (var ri = 0; ri < all.length; ri++) {
      if (all[ri].room.name === targetRoomName || isOnBorder(all[ri].pos)) all[ri].move(outDir);
    }
    return;
  }

  // Hold safely in stagingRoom until nuke lands (nukes kill ALL creeps in the target room).
  if (Game.time <= nukeLandTick) {
    for (var wi = 0; wi < all.length; wi++) {
      var wc = all[wi];
      if (wc.room.name === targetRoomName) {
        wc.move(outDir);
      } else {
        var nearEdge =
          (side === "left" && wc.pos.x >= 47) ||
          (side === "right" && wc.pos.x <= 2) ||
          (side === "top" && wc.pos.y >= 47) ||
          (side === "bottom" && wc.pos.y <= 2);
        if (nearEdge) {
          wc.move(isOnBorder(wc.pos) && wi % 2 === 1 ? ((outDir % 8) + 1) : outDir);
        }
      }
    }
    return;
  }

  var lead = fighters[0] || all[0];
  var tgt = targetRoom ? pickPostNukeTarget(targetRoom, lead.pos, nukePos) : null;
  for (var fi = 0; fi < fighters.length; fi++) {
    var f = fighters[fi];
    if (f.room.name !== targetRoomName || isOnBorder(f.pos)) {
      f.move(inDir);
      continue;
    }
    if (tgt) {
      if (f.getActiveBodyparts(ATTACK) > 0 && f.attack(tgt) === ERR_NOT_IN_RANGE) f.moveTo(tgt, { range: 1, reusePath: 8, maxRooms: 1 });
      else if (f.getActiveBodyparts(WORK) > 0 && f.dismantle(tgt) === ERR_NOT_IN_RANGE) f.moveTo(tgt, { range: 1, reusePath: 8, maxRooms: 1 });
      else if (f.getActiveBodyparts(RANGED_ATTACK) > 0) {
        if (f.pos.inRangeTo(tgt, 3)) f.rangedMassAttack();
        if (!f.pos.isNearTo(tgt)) f.moveTo(tgt, { range: 1, reusePath: 8, maxRooms: 1 });
      }
    } else if (nukePos && (f.pos.x !== nukePos.x || f.pos.y !== nukePos.y)) {
      f.moveTo(nukePos.x, nukePos.y, { range: 0, reusePath: 8, maxRooms: 1 });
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
