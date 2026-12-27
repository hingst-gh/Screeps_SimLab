// sim/bots/attackers/controller-attack/main.js — Standalone CLAIM controller attacker + healer escort.
"use strict";

var cachedPlan = null;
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

  var targetRoom = Game.rooms[targetRoomName];
  var ctrl = targetRoom ? targetRoom.controller : null;
  if (Game.time <= 1) safeModeUntilTick = 0;
  if (ctrl && ctrl.safeMode > 0) {
    safeModeUntilTick = Game.time + ctrl.safeMode;
  }
  var safeMode = Boolean(ctrl && ctrl.safeMode > 0) || Game.time < safeModeUntilTick;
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
    if (h.pos.isNearTo(healTarget)) h.heal(healTarget);
    else if (h.pos.inRangeTo(healTarget, 3)) h.rangedHeal(healTarget);
    else h.heal(h);
  }

  if (retreatUntilFull) {
    for (var ri = 0; ri < all.length; ri++) {
      if (all[ri].room.name === targetRoomName || isOnBorder(all[ri].pos)) all[ri].move(outDir);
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
        cl.moveTo(ctrl, { range: 1, reusePath: 10, maxRooms: 1 });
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
      mh.moveTo(lead, { range: 1, reusePath: 8, maxRooms: 1 });
    }
  }
};
