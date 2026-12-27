// sim/bots/attackers/controller-attack/main.js — Standalone CLAIM controller attacker + healer escort.
// Handles size > 1, multi-wave pairing, staging spread, and BFS safe-mode exit retreat.
"use strict";

var cachedPlan = null;
var retreatUntilFull = false;
var safeModeUntilTick = 0;

function getPlan() {
  if (!cachedPlan || Game.time <= 1) {
    cachedPlan = Memory.plan || {};
    safeModeUntilTick = 0;
    retreatUntilFull = false;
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

function isOnBorder(pos) {
  return pos.x === 0 || pos.x === 49 || pos.y === 0 || pos.y === 49;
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

function stepStagingClear(creep, side, idx) {
  var outDir = exitDirForSide(side);
  var depth =
    side === "left" ? 49 - creep.pos.x :
    side === "right" ? creep.pos.x :
    side === "top" ? 49 - creep.pos.y : creep.pos.y;
  if (depth >= 4 && !isOnBorder(creep.pos)) return;
  var terrain = creep.room.getTerrain();
  var lateral = (idx % 3) - 1;
  var dx = outDir === LEFT ? -1 : outDir === RIGHT ? 1 : lateral;
  var dy = outDir === TOP ? -1 : outDir === BOTTOM ? 1 : lateral;
  var cands = [[dx, dy], [dx, 0], [0, dy]];
  for (var i = 0; i < cands.length; i++) {
    var nx = creep.pos.x + cands[i][0];
    var ny = creep.pos.y + cands[i][1];
    if (nx < 1 || nx > 48 || ny < 1 || ny > 48) continue;
    if (terrain.get(nx, ny) !== TERRAIN_MASK_WALL) {
      creep.move(dirFromDelta(cands[i][0], cands[i][1]));
      return;
    }
  }
  creep.move(outDir);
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
  var threshold = typeof plan.retreatThreshold === "number" ? plan.retreatThreshold : 0.6;
  var outDir = exitDirForSide(side);
  var inDir = oppositeDir(outDir);

  var all = [];
  var claimers = [];
  var healers = [];
  var anyHurt = false;
  var anyLow = false;
  for (var i = 0; i < names.length; i++) {
    var c = Game.creeps[names[i]];
    if (c.spawning) continue;
    all.push(c);
    if (c.hits < c.hitsMax) anyHurt = true;
    if (c.hits < c.hitsMax * threshold) anyLow = true;
    if (c.getActiveBodyparts(CLAIM) > 0) claimers.push(c);
    else healers.push(c);
  }
  if (all.length === 0) return;
  all.sort(function (a, b) { return a.name < b.name ? -1 : 1; });
  claimers.sort(function (a, b) { return a.name < b.name ? -1 : 1; });
  healers.sort(function (a, b) { return a.name < b.name ? -1 : 1; });

  var targetRoom = Game.rooms[targetRoomName];
  var ctrl = targetRoom ? targetRoom.controller : null;
  if (ctrl) {
    if (ctrl.safeMode > 0) safeModeUntilTick = Game.time + ctrl.safeMode;
    else safeModeUntilTick = 0;
  }
  var safeMode = Game.time < safeModeUntilTick;
  if (anyLow || safeMode) retreatUntilFull = true;
  else if (!anyHurt && !safeMode) retreatUntilFull = false;

  var healTarget = all[0];
  for (var ti = 0; ti < all.length; ti++) {
    var cc = all[ti];
    if (cc.hits / cc.hitsMax < healTarget.hits / healTarget.hitsMax ||
       (cc.hits / cc.hitsMax === healTarget.hits / healTarget.hitsMax && cc.getActiveBodyparts(CLAIM) > healTarget.getActiveBodyparts(CLAIM))) {
      healTarget = cc;
    }
  }

  for (var hi = 0; hi < healers.length; hi++) {
    var h = healers[hi];
    if (h.room.name === healTarget.room.name && h.pos.isNearTo(healTarget)) h.heal(healTarget);
    else if (h.room.name === healTarget.room.name && h.pos.inRangeTo(healTarget, 3)) h.rangedHeal(healTarget);
    else h.heal(h);
  }

  if (retreatUntilFull) {
    for (var ri = 0; ri < all.length; ri++) {
      var rc = all[ri];
      if (rc.room.name === targetRoomName) {
        var exitTiles = targetRoom ? targetRoom.find(outDir) : [];
        if (exitTiles.length > 0 && !isOnBorder(rc.pos)) rc.moveTo(exitTiles[0], { reusePath: 8, maxRooms: 1 });
        else rc.move(outDir);
      } else {
        stepStagingClear(rc, side, ri);
      }
    }
    return;
  }

  var lead = claimers[0] || all[0];
  for (var ci = 0; ci < claimers.length; ci++) {
    var cl = claimers[ci];
    if (cl.room.name !== targetRoomName || isOnBorder(cl.pos)) {
      cl.move(inDir);
      continue;
    }
    if (ctrl) {
      if (cl.pos.isNearTo(ctrl)) {
        if (!ctrl.upgradeBlocked) cl.attackController(ctrl);
      } else {
        cl.moveTo(ctrl, { range: 1, reusePath: 5, maxRooms: 1 });
      }
    }
  }

  for (var mi = 0; mi < healers.length; mi++) {
    var mh = healers[mi];
    if (mh.room.name !== targetRoomName || isOnBorder(mh.pos)) {
      mh.move(inDir);
      continue;
    }
    if (lead && !mh.pos.isNearTo(lead)) {
      mh.moveTo(lead, { range: 1, reusePath: 5, maxRooms: 1 });
    }
  }
};
