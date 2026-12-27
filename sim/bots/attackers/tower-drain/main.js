// sim/bots/attackers/tower-drain/main.js — Standalone border tower-drain bot.
// Steps just inside targetRoom to absorb a tower volley, then crosses back to stagingRoom to heal to full.
"use strict";

var cachedPlan = null;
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
  if (names.length === 0) return;
  var plan = getPlan();
  var targetRoomName = plan.targetRoom;
  var side = plan.entrySide || "left";
  var threshold = typeof plan.retreatThreshold === "number" ? plan.retreatThreshold : 0.9;
  var outDir = exitDirForSide(side);
  var inDir = oppositeDir(outDir);
  var targetRoom = Game.rooms[targetRoomName];
  if (Game.time <= 1) safeModeUntilTick = 0;
  if (targetRoom && targetRoom.controller && targetRoom.controller.safeMode > 0) {
    safeModeUntilTick = Game.time + targetRoom.controller.safeMode;
  }
  var safeMode = Boolean(targetRoom && targetRoom.controller && targetRoom.controller.safeMode > 0) || Game.time < safeModeUntilTick;

  var creeps = [];
  for (var i = 0; i < names.length; i++) {
    var c = Game.creeps[names[i]];
    if (!c.spawning) creeps.push(c);
  }
  if (creeps.length === 0) return;

  // Heal self or most-injured nearby ally every tick.
  for (var j = 0; j < creeps.length; j++) {
    var cr = creeps[j];
    var bestHeal = cr;
    for (var k = 0; k < creeps.length; k++) {
      var ally = creeps[k];
      if (ally.hits < ally.hitsMax && cr.pos.isNearTo(ally) && ally.hits / ally.hitsMax < bestHeal.hits / bestHeal.hitsMax) {
        bestHeal = ally;
      }
    }
    if (cr.getActiveBodyparts(HEAL) > 0) cr.heal(bestHeal);

    var inTarget = cr.room.name === targetRoomName;
    if (inTarget) {
      // Absorb one volley (if healthy and no safe mode) then step onto border to cross out.
      if (cr.hits < cr.hitsMax * threshold || safeMode) {
        cr.move(outDir);
      } else if (isOnBorder(cr.pos)) {
        // Just crossed in: step 1 tile inside so we stay to draw a volley without bouncing immediately.
        cr.move(inDir);
      } else {
        // Already 1 tile inside at full HP -> step out next tick after drawing fire if damaged, else stay/oscillate.
        cr.move(outDir);
      }
    } else {
      // In stagingRoom: step off border while healing, re-enter when at full HP and no safe mode.
      if (cr.hits < cr.hitsMax || safeMode) {
        if (isOnBorder(cr.pos)) cr.move(outDir);
      } else {
        cr.move(inDir);
      }
    }
  }
};
