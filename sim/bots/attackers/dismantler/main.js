// sim/bots/attackers/dismantler/main.js — Standalone WORK dismantler + healer squad.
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

function stepDir(from, to) {
  var dx = Math.sign(to.x - from.x);
  var dy = Math.sign(to.y - from.y);
  if (dx === 0 && dy === -1) return TOP;
  if (dx === 1 && dy === -1) return TOP_RIGHT;
  if (dx === 1 && dy === 0) return RIGHT;
  if (dx === 1 && dy === 1) return BOTTOM_RIGHT;
  if (dx === 0 && dy === 1) return BOTTOM;
  if (dx === -1 && dy === 1) return BOTTOM_LEFT;
  if (dx === -1 && dy === 0) return LEFT;
  if (dx === -1 && dy === -1) return TOP_LEFT;
  return 0;
}

function isOnBorder(pos) {
  return pos.x === 0 || pos.x === 49 || pos.y === 0 || pos.y === 49;
}

function pickTowerFocus(creeps) {
  var best = creeps[0];
  for (var i = 1; i < creeps.length; i++) {
    var c = creeps[i];
    var ch = c.getActiveBodyparts(HEAL);
    var bh = best.getActiveBodyparts(HEAL);
    if (ch > bh || (ch === bh && (c.hits < best.hits || (c.hits === best.hits && c.id < best.id)))) {
      best = c;
    }
  }
  return best;
}

function pickDismantleTarget(room, refPos) {
  if (cachedTargetId && Game.time - cachedScanTick < 10) {
    var existing = Game.getObjectById(cachedTargetId);
    if (existing && existing.hits > 0 && existing.room && existing.room.name === room.name) return existing;
  }
  cachedScanTick = Game.time;
  var structs = room.find(FIND_STRUCTURES);
  var walls = [];
  var core = [];
  var other = [];
  for (var i = 0; i < structs.length; i++) {
    var s = structs[i];
    if (s.hits <= 0) continue;
    var t = s.structureType;
    if (t === STRUCTURE_RAMPART || t === STRUCTURE_WALL) {
      if (t === STRUCTURE_RAMPART && s.my) continue;
      walls.push(s);
    } else if (
      s.owner && !s.my &&
      (t === STRUCTURE_SPAWN || t === STRUCTURE_TOWER || t === STRUCTURE_STORAGE || t === STRUCTURE_TERMINAL)
    ) {
      core.push(s);
    } else if (s.owner && !s.my && t !== STRUCTURE_CONTROLLER) {
      other.push(s);
    }
  }
  if (core.length > 0) {
    for (var ci = 0; ci < core.length; ci++) {
      if (refPos.getRangeTo(core[ci]) <= 1) {
        cachedTargetId = core[ci].id;
        return core[ci];
      }
    }
  }
  if (walls.length > 0) {
    walls.sort(function (a, b) {
      return a.hits - b.hits || refPos.getRangeTo(a) - refPos.getRangeTo(b) || (a.id < b.id ? -1 : 1);
    });
    cachedTargetId = walls[0].id;
    return walls[0];
  }
  if (core.length > 0) {
    core.sort(function (a, b) { return refPos.getRangeTo(a) - refPos.getRangeTo(b) || (a.id < b.id ? -1 : 1); });
    cachedTargetId = core[0].id;
    return core[0];
  }
  if (other.length > 0) {
    other.sort(function (a, b) { return refPos.getRangeTo(a) - refPos.getRangeTo(b) || (a.id < b.id ? -1 : 1); });
    cachedTargetId = other[0].id;
    return other[0];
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

  var all = [];
  var workers = [];
  var healers = [];
  var anyHurt = false;
  var anyLow = false;
  var anyInTarget = false;
  for (var i = 0; i < names.length; i++) {
    var c = Game.creeps[names[i]];
    if (c.spawning) continue;
    all.push(c);
    if (c.hits < c.hitsMax) anyHurt = true;
    if (c.hits < c.hitsMax * threshold) anyLow = true;
    if (c.room.name === targetRoomName) anyInTarget = true;
    if (c.getActiveBodyparts(WORK) > 0) workers.push(c);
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
  wounded.sort(function (a, b) {
    return a.hits / a.hitsMax - b.hits / b.hitsMax || (a.id < b.id ? -1 : 1);
  });
  var preHealTarget = wounded[0] || pickTowerFocus(all);

  if (retreatUntilFull) {
    for (var ri = 0; ri < all.length; ri++) {
      var rc = all[ri];
      if (rc.getActiveBodyparts(HEAL) > 0) {
        if (rc.pos.isNearTo(preHealTarget)) rc.heal(preHealTarget);
        else if (rc.pos.inRangeTo(preHealTarget, 3)) rc.rangedHeal(preHealTarget);
        else rc.heal(rc);
      }
      if (rc.room.name === targetRoomName || isOnBorder(rc.pos)) rc.move(outDir);
    }
    return;
  }

  if (!anyInTarget) {
    for (var ei = 0; ei < all.length; ei++) {
      if (all[ei].getActiveBodyparts(HEAL) > 0 && all[ei].pos.isNearTo(preHealTarget)) all[ei].heal(preHealTarget);
      all[ei].move(inDir);
    }
    return;
  }

  var allReady = all.every(function (c) { return c.fatigue === 0; });
  var lead = workers[0] || all[0];
  var prevLeadPos = lead.pos;
  var tgt = targetRoom ? pickDismantleTarget(targetRoom, lead.pos) : null;

  for (var wi = 0; wi < workers.length; wi++) {
    var w = workers[wi];
    if (w.room.name !== targetRoomName || isOnBorder(w.pos)) {
      w.move(inDir);
      continue;
    }
    if (tgt && w.dismantle(tgt) === ERR_NOT_IN_RANGE && allReady) {
      var close = healers.length === 0 || healers.every(function (h) {
        return h.room.name === targetRoomName && h.pos.inRangeTo(w.pos, 2);
      });
      if (close) w.moveTo(tgt, { range: 1, reusePath: 10, maxRooms: 1 });
    }
  }

  for (var hi = 0; hi < healers.length; hi++) {
    var h = healers[hi];
    if (h.pos.isNearTo(preHealTarget)) h.heal(preHealTarget);
    else if (h.pos.inRangeTo(preHealTarget, 3)) h.rangedHeal(preHealTarget);
    else h.heal(h);

    if (h.room.name !== targetRoomName || isOnBorder(h.pos)) {
      h.move(inDir);
      continue;
    }
    if (allReady && lead && lead !== h) {
      var rng = h.pos.getRangeTo(lead);
      if (rng > 1 || (hi === 0 && tgt && lead.pos.getRangeTo(tgt) > 1)) {
        var fd = stepDir(h.pos, prevLeadPos);
        if (fd) h.move(fd);
        else h.moveTo(lead, { range: 1, reusePath: 8, maxRooms: 1 });
      }
    }
  }
};
