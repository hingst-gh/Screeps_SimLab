// sim/bots/attackers/ranged-quad/main.js — Fast standalone 2x2 rangedMassAttack quad.
// Keeps plan, wall target, and tile scan cached in module-level JS heap for >= 300 t/s over 20k ticks.
"use strict";

var cachedPlan = null;
var cachedTargetId = null;
var cachedTargetX = 0;
var cachedTargetY = 0;
var lastScanTick = -100;
var retreatUntilFull = false;
var safeModeUntilTick = 0;
var cachedSide = "left";
var cachedTargetRoom = "";
var cachedInDir = RIGHT;
var cachedOutDir = LEFT;
var cachedThreshold = 0.65;

// 2x2 offsets: [0]=TL, [1]=TR, [2]=BL, [3]=BR
var QUAD_DX = [0, 1, 0, 1];
var QUAD_DY = [0, 0, 1, 1];

function loadPlan() {
  if (!cachedPlan || Game.time <= 1) {
    cachedPlan = Memory.plan || {};
    cachedTargetRoom = cachedPlan.targetRoom || "";
    cachedSide = cachedPlan.entrySide || "left";
    cachedOutDir =
      cachedSide === "right" ? RIGHT :
      cachedSide === "top" ? TOP :
      cachedSide === "bottom" ? BOTTOM : LEFT;
    cachedInDir = ((cachedOutDir + 3) % 8) + 1;
    cachedThreshold = typeof cachedPlan.retreatThreshold === "number" ? cachedPlan.retreatThreshold : 0.65;
  }
}

function dirFromDelta(dx, dy) {
  if (dx === 0 && dy < 0) return TOP;
  if (dx > 0 && dy < 0) return TOP_RIGHT;
  if (dx > 0 && dy === 0) return RIGHT;
  if (dx > 0 && dy > 0) return BOTTOM_RIGHT;
  if (dx === 0 && dy > 0) return BOTTOM;
  if (dx < 0 && dy > 0) return BOTTOM_LEFT;
  if (dx < 0 && dy === 0) return LEFT;
  if (dx < 0 && dy < 0) return TOP_LEFT;
  return 0;
}

function scanTarget(room, anchorX, anchorY) {
  if (cachedTargetId && Game.time - lastScanTick < 15) {
    var existing = Game.getObjectById(cachedTargetId);
    if (existing && existing.hits > 0 && existing.room && existing.room.name === room.name) {
      return existing;
    }
  }
  lastScanTick = Game.time;
  var structs = room.find(FIND_STRUCTURES);
  var bestWall = null;
  var bestCore = null;
  var bestWallDist = 999;
  var bestCoreDist = 999;
  for (var i = 0; i < structs.length; i++) {
    var s = structs[i];
    if (s.hits <= 0) continue;
    var t = s.structureType;
    var d = Math.max(Math.abs(s.pos.x - anchorX), Math.abs(s.pos.y - anchorY));
    if (t === STRUCTURE_RAMPART || t === STRUCTURE_WALL) {
      if (t === STRUCTURE_RAMPART && s.my) continue;
      if (!bestWall || s.hits < bestWall.hits || (s.hits === bestWall.hits && d < bestWallDist)) {
        bestWall = s;
        bestWallDist = d;
      }
    } else if (
      s.owner && !s.my &&
      (t === STRUCTURE_SPAWN || t === STRUCTURE_TOWER || t === STRUCTURE_STORAGE || t === STRUCTURE_TERMINAL)
    ) {
      if (d < bestCoreDist) {
        bestCore = s;
        bestCoreDist = d;
      }
    }
  }
  var chosen = (bestCore && bestCoreDist <= 3) ? bestCore : (bestWall || bestCore);
  if (chosen) {
    cachedTargetId = chosen.id;
    cachedTargetX = chosen.pos.x;
    cachedTargetY = chosen.pos.y;
    return chosen;
  }
  cachedTargetId = null;
  return null;
}

function canStepQuad(terrain, room, tlx, tly, dx, dy) {
  var nx = tlx + dx;
  var ny = tly + dy;
  if (nx < 0 || nx > 48 || ny < 0 || ny > 48) return false;
  for (var i = 0; i < 4; i++) {
    var cx = nx + QUAD_DX[i];
    var cy = ny + QUAD_DY[i];
    if (terrain.get(cx, cy) === TERRAIN_MASK_WALL) return false;
    var structs = room.lookForAt(LOOK_STRUCTURES, cx, cy);
    for (var j = 0; j < structs.length; j++) {
      var st = structs[j].structureType;
      if (st !== STRUCTURE_ROAD && st !== STRUCTURE_CONTAINER && !(st === STRUCTURE_RAMPART && (structs[j].my || structs[j].isPublic))) {
        return false;
      }
    }
  }
  return true;
}

module.exports.loop = function () {
  var creeps = Game.creeps;
  var list = [];
  for (var name in creeps) {
    var c = creeps[name];
    if (!c.spawning) list.push(c);
  }
  if (list.length === 0) {
    retreatUntilFull = false;
    cachedTargetId = null;
    return;
  }
  loadPlan();
  // Sort deterministically by name so slots 0..3 stay pinned to TL, TR, BL, BR.
  list.sort(function (a, b) { return a.name < b.name ? -1 : 1; });

  var targetRoom = Game.rooms[cachedTargetRoom];
  if (Game.time <= 1) safeModeUntilTick = 0;
  if (targetRoom && targetRoom.controller && targetRoom.controller.safeMode > 0) {
    safeModeUntilTick = Game.time + targetRoom.controller.safeMode;
  }
  var safeMode = Boolean(targetRoom && targetRoom.controller && targetRoom.controller.safeMode > 0) || Game.time < safeModeUntilTick;
  var anyHurt = false;
  var anyLow = false;
  var anyInTarget = false;
  var allReady = true;
  var minHurt = list[0];
  var minRatio = 2;

  for (var i = 0; i < list.length; i++) {
    var cr = list[i];
    var ratio = cr.hits / cr.hitsMax;
    if (cr.hits < cr.hitsMax) anyHurt = true;
    if (ratio < cachedThreshold) anyLow = true;
    if (ratio < minRatio || (ratio === minRatio && cr.id < minHurt.id)) {
      minRatio = ratio;
      minHurt = cr;
    }
    if (cr.room.name === cachedTargetRoom) anyInTarget = true;
    if (cr.fatigue > 0) allReady = false;
  }

  if (anyLow || safeMode) retreatUntilFull = true;
  else if (!anyHurt && !safeMode) retreatUntilFull = false;

  // Cross-heal: every creep with HEAL heals the most-injured (or lowest-id focus target) within range 1, else rangedHeal.
  for (var hi = 0; hi < list.length; hi++) {
    var hc = list[hi];
    if (hc.getActiveBodyparts(HEAL) === 0) continue;
    if (hc.pos.isNearTo(minHurt)) hc.heal(minHurt);
    else if (hc.pos.inRangeTo(minHurt, 3)) hc.rangedHeal(minHurt);
    else hc.heal(hc);
  }

  if (retreatUntilFull) {
    if (allReady) {
      for (var ri = 0; ri < list.length; ri++) {
        var rc = list[ri];
        if (rc.room.name === cachedTargetRoom) rc.move(cachedOutDir);
        else if (rc.pos.x === 0 || rc.pos.x === 49 || rc.pos.y === 0 || rc.pos.y === 49) rc.move(cachedOutDir);
      }
    }
    return;
  }

  // Re-enter target room if staged outside.
  if (!anyInTarget) {
    if (allReady) {
      for (var ei = 0; ei < list.length; ei++) list[ei].move(cachedInDir);
    }
    return;
  }

  // Fire rangedMassAttack (preferred along wall line when within range 3) or rangedAttack.
  var lead = list[0];
  var tgt = targetRoom ? scanTarget(targetRoom, lead.pos.x, lead.pos.y) : null;
  if (tgt) {
    for (var ai = 0; ai < list.length; ai++) {
      var ac = list[ai];
      if (ac.room.name !== cachedTargetRoom || ac.getActiveBodyparts(RANGED_ATTACK) === 0) continue;
      var range = Math.max(Math.abs(ac.pos.x - cachedTargetX), Math.abs(ac.pos.y - cachedTargetY));
      if (range <= 3) {
        ac.rangedMassAttack();
      }
    }
  }

  if (!allReady) return;

  // Step off border tiles immediately so creeps never bounce back.
  var onBorder = false;
  for (var bi = 0; bi < list.length; bi++) {
    var bp = list[bi].pos;
    if (list[bi].room.name === cachedTargetRoom && (bp.x === 0 || bp.x === 49 || bp.y === 0 || bp.y === 49)) {
      onBorder = true;
      break;
    }
  }
  if (onBorder) {
    for (var mi = 0; mi < list.length; mi++) {
      if (list[mi].room.name !== cachedTargetRoom || list[mi].pos.x === 0 || list[mi].pos.x === 49 || list[mi].pos.y === 0 || list[mi].pos.y === 49) {
        list[mi].move(cachedInDir);
      } else {
        list[mi].move(cachedInDir);
      }
    }
    return;
  }

  // Move whole 2x2 quad in lockstep toward cached target until any member is at range 1 (for max RMA damage).
  if (!targetRoom || !tgt) return;
  if (list.length >= 4 && list[0].room.name === cachedTargetRoom) {
    // Compute top-left anchor of the 2x2 block
    var tlx = Math.min(list[0].pos.x, list[1].pos.x, list[2].pos.x, list[3].pos.x);
    var tly = Math.min(list[0].pos.y, list[1].pos.y, list[2].pos.y, list[3].pos.y);
    var minDist = 99;
    for (var qi = 0; qi < 4; qi++) {
      var qd = Math.max(Math.abs(list[qi].pos.x - cachedTargetX), Math.abs(list[qi].pos.y - cachedTargetY));
      if (qd < minDist) minDist = qd;
    }
    if (minDist > 1) {
      var dx = Math.sign(cachedTargetX - tlx);
      var dy = Math.sign(cachedTargetY - tly);
      var terrain = targetRoom.getTerrain();
      var candidates = [
        [dx, dy],
        [dx, 0],
        [0, dy],
        [dx, -dy || 1],
        [-dx || 1, dy],
      ];
      var chosenDx = 0;
      var chosenDy = 0;
      for (var ci = 0; ci < candidates.length; ci++) {
        var cdx = candidates[ci][0];
        var cdy = candidates[ci][1];
        if (cdx === 0 && cdy === 0) continue;
        if (canStepQuad(terrain, targetRoom, tlx, tly, cdx, cdy)) {
          chosenDx = cdx;
          chosenDy = cdy;
          break;
        }
      }
      var qDir = dirFromDelta(chosenDx, chosenDy);
      if (qDir) {
        for (var qm = 0; qm < 4; qm++) list[qm].move(qDir);
      }
    }
    // Any extra waves beyond the first 4 follow the anchor.
    for (var ex = 4; ex < list.length; ex++) {
      var ec = list[ex];
      if (ec.room.name !== cachedTargetRoom) ec.move(cachedInDir);
      else if (ec.pos.getRangeTo(cachedTargetX, cachedTargetY) > 2) {
        var ed = dirFromDelta(Math.sign(cachedTargetX - ec.pos.x), Math.sign(cachedTargetY - ec.pos.y));
        if (ed) ec.move(ed);
      }
    }
  } else {
    for (var si = 0; si < list.length; si++) {
      var sc = list[si];
      if (sc.room.name !== cachedTargetRoom) sc.move(cachedInDir);
      else if (sc.pos.getRangeTo(cachedTargetX, cachedTargetY) > 1) {
        var sd = dirFromDelta(Math.sign(cachedTargetX - sc.pos.x), Math.sign(cachedTargetY - sc.pos.y));
        if (sd) sc.move(sd);
      }
    }
  }
};
