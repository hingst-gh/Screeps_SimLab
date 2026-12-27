// sim/bots/attackers/melee-breach/main.js — Standalone melee breach + healer squad.
// Reads Memory.plan once into module heap to avoid per-tick Memory serialization overhead.
"use strict";

var cachedPlan = null;
var cachedTargetId = null;
var cachedTargetScanTick = -100;
var retreatUntilFull = false;
var safeModeUntilTick = 0;

function getPlan() {
  if (!cachedPlan || Game.time <= 1) {
    cachedPlan = Memory.plan || {};
  }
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

function moveTowardBorder(creep, side) {
  var dir = exitDirForSide(side);
  return creep.move(dir);
}

function pickTowerFocus(creeps) {
  var best = null;
  for (var i = 0; i < creeps.length; i++) {
    var c = creeps[i];
    if (!best) {
      best = c;
      continue;
    }
    var ch = c.getActiveBodyparts(HEAL);
    var bh = best.getActiveBodyparts(HEAL);
    if (ch !== bh) {
      if (ch > bh) best = c;
      continue;
    }
    if (c.hits !== best.hits) {
      if (c.hits < best.hits) best = c;
      continue;
    }
    if (c.id < best.id) best = c;
  }
  return best;
}

function pickBreachTarget(room, refPos) {
  if (cachedTargetId && Game.time - cachedTargetScanTick < 10) {
    var existing = Game.getObjectById(cachedTargetId);
    if (existing && existing.room && existing.room.name === room.name && existing.hits > 0) {
      return existing;
    }
  }
  cachedTargetScanTick = Game.time;
  var hostiles = room.find(FIND_HOSTILE_CREEPS);
  if (hostiles.length > 0) {
    var adjHostile = null;
    var bestD = 99;
    for (var hi = 0; hi < hostiles.length; hi++) {
      var d = refPos.getRangeTo(hostiles[hi]);
      if (d < bestD && d <= 2) {
        bestD = d;
        adjHostile = hostiles[hi];
      }
    }
    if (adjHostile) {
      cachedTargetId = adjHostile.id;
      return adjHostile;
    }
  }
  var structs = room.find(FIND_STRUCTURES);
  var walls = [];
  var core = [];
  var other = [];
  for (var i = 0; i < structs.length; i++) {
    var s = structs[i];
    if (s.structureType === STRUCTURE_RAMPART || s.structureType === STRUCTURE_WALL) {
      if (s.structureType === STRUCTURE_RAMPART && s.my) continue;
      if (s.hits > 0) walls.push(s);
    } else if (
      s.owner && !s.my &&
      (s.structureType === STRUCTURE_SPAWN ||
        s.structureType === STRUCTURE_TOWER ||
        s.structureType === STRUCTURE_STORAGE ||
        s.structureType === STRUCTURE_TERMINAL)
    ) {
      core.push(s);
    } else if (s.owner && !s.my && s.structureType !== STRUCTURE_CONTROLLER && s.hits > 0) {
      other.push(s);
    }
  }
  // Prefer weakest rampart/wall first; if already adjacent to core, hit core immediately.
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
      if (a.hits !== b.hits) return a.hits - b.hits;
      return refPos.getRangeTo(a) - refPos.getRangeTo(b) || (a.id < b.id ? -1 : 1);
    });
    cachedTargetId = walls[0].id;
    return walls[0];
  }
  if (core.length > 0) {
    core.sort(function (a, b) {
      return refPos.getRangeTo(a) - refPos.getRangeTo(b) || (a.id < b.id ? -1 : 1);
    });
    cachedTargetId = core[0].id;
    return core[0];
  }
  if (other.length > 0) {
    other.sort(function (a, b) {
      return refPos.getRangeTo(a) - refPos.getRangeTo(b) || (a.id < b.id ? -1 : 1);
    });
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
  var inDir = oppositeDir(exitDirForSide(side));

  var allCreeps = [];
  var vanguards = [];
  var healers = [];
  var injuredAny = false;
  var lowHp = false;
  var anyInTarget = false;
  for (var i = 0; i < names.length; i++) {
    var c = Game.creeps[names[i]];
    if (c.spawning) continue;
    allCreeps.push(c);
    if (c.hits < c.hitsMax) injuredAny = true;
    if (c.hits < c.hitsMax * threshold) lowHp = true;
    if (c.room.name === targetRoomName) anyInTarget = true;
    if (c.getActiveBodyparts(ATTACK) > 0) vanguards.push(c);
    else healers.push(c);
  }
  if (allCreeps.length === 0) return;

  var targetRoom = Game.rooms[targetRoomName];
  if (Game.time <= 1) safeModeUntilTick = 0;
  if (targetRoom && targetRoom.controller && targetRoom.controller.safeMode > 0) {
    safeModeUntilTick = Game.time + targetRoom.controller.safeMode;
  }
  var safeMode = Boolean(targetRoom && targetRoom.controller && targetRoom.controller.safeMode > 0) || Game.time < safeModeUntilTick;
  if (lowHp || safeMode) retreatUntilFull = true;
  else if (!injuredAny && !safeMode) retreatUntilFull = false;

  // Deterministic pre-heal target: lowest-HP injured creep, else predicted tower focus.
  var wounded = allCreeps.filter(function (c) { return c.hits < c.hitsMax; });
  wounded.sort(function (a, b) {
    var ra = a.hits / a.hitsMax;
    var rb = b.hits / b.hitsMax;
    if (ra !== rb) return ra - rb;
    return a.id < b.id ? -1 : 1;
  });
  var preHealTarget = wounded[0] || pickTowerFocus(allCreeps);

  // Move healers together and heal before anything else.
  var lead = vanguards[0] || allCreeps[0];
  var allFatigueFree = allCreeps.every(function (c) { return c.fatigue === 0; });

  if (retreatUntilFull) {
    var outDir = exitDirForSide(side);
    for (var ri = 0; ri < allCreeps.length; ri++) {
      var rc = allCreeps[ri];
      if (rc.getActiveBodyparts(HEAL) > 0) {
        var rt = preHealTarget;
        if (rt && rc.pos.isNearTo(rt)) rc.heal(rt);
        else if (rt && rc.pos.inRangeTo(rt, 3)) rc.rangedHeal(rt);
        else rc.heal(rc);
      }
      if (rc.room.name === targetRoomName) {
        moveTowardBorder(rc, side);
      } else {
        var nearEdge =
          (side === "left" && rc.pos.x >= 47) ||
          (side === "right" && rc.pos.x <= 2) ||
          (side === "top" && rc.pos.y >= 47) ||
          (side === "bottom" && rc.pos.y <= 2);
        if (nearEdge) {
          rc.move(isOnBorder(rc.pos) && ri % 2 === 1 ? ((outDir % 8) + 1) : outDir);
        }
      }
    }
    return;
  }

  // Re-enter target room if sitting in staging room.
  if (!anyInTarget) {
    for (var ei = 0; ei < allCreeps.length; ei++) {
      var ec = allCreeps[ei];
      if (ec.getActiveBodyparts(HEAL) > 0 && preHealTarget && ec.pos.isNearTo(preHealTarget)) ec.heal(preHealTarget);
      ec.move(inDir);
    }
    return;
  }

  // If a creep just entered onto the border tile, step inward immediately so it doesn't bounce back.
  var onBorderMove = false;
  for (var bi = 0; bi < allCreeps.length; bi++) {
    if (allCreeps[bi].room.name === targetRoomName && isOnBorder(allCreeps[bi].pos)) {
      onBorderMove = true;
    }
  }

  var tgt = targetRoom ? pickBreachTarget(targetRoom, lead.pos) : null;
  var prevLeadPos = lead.pos;

  for (var vi = 0; vi < vanguards.length; vi++) {
    var v = vanguards[vi];
    if (v.room.name !== targetRoomName || isOnBorder(v.pos)) {
      v.move(inDir);
      continue;
    }
    if (v.getActiveBodyparts(HEAL) > 0 && preHealTarget) {
      if (v.pos.isNearTo(preHealTarget)) v.heal(preHealTarget);
      else if (v.pos.inRangeTo(preHealTarget, 3)) v.rangedHeal(preHealTarget);
    }
    if (tgt) {
      var atkRes = v.attack(tgt);
      if (atkRes === ERR_NOT_IN_RANGE && allFatigueFree) {
        // Keep tight with healers: only step if healers are within range 2
        var healersClose = healers.length === 0 || healers.every(function (h) {
          return h.room.name === targetRoomName && h.pos.inRangeTo(v.pos, 2);
        });
        if (healersClose || onBorderMove) {
          v.moveTo(tgt, { range: 1, reusePath: 10, maxRooms: 1 });
        }
      }
    }
  }

  for (var hi = 0; hi < healers.length; hi++) {
    var h = healers[hi];
    var hTgt = preHealTarget;
    if (hTgt && h.pos.isNearTo(hTgt)) h.heal(hTgt);
    else if (hTgt && h.pos.inRangeTo(hTgt, 3)) h.rangedHeal(hTgt);
    else h.heal(h);

    if (h.room.name !== targetRoomName || isOnBorder(h.pos)) {
      h.move(inDir);
      continue;
    }
    if (allFatigueFree && lead && lead !== h) {
      var rng = h.pos.getRangeTo(lead);
      if (rng > 1) {
        var dir = stepDir(h.pos, prevLeadPos);
        if (dir) h.move(dir);
        else h.moveTo(lead, { range: 1, reusePath: 8, maxRooms: 1 });
      } else if (tgt && lead.pos.getRangeTo(tgt) > 1 && hi === 0) {
        // Step into vanguard's tile synchronously so formation never splits.
        var followDir = stepDir(h.pos, prevLeadPos);
        if (followDir) h.move(followDir);
      }
    }
  }
};
