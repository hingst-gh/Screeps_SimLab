// sim/bots/attackers/tower-drain/main.js — Standalone border tower-drain bot.
// Steps just inside targetRoom to absorb a tower volley, then crosses back to stagingRoom to heal to full.
// Supports size > 1 with lateral staging spread and BFS exit retreat.
"use strict";

var cachedPlan = null;
var safeModeUntilTick = 0;

function getPlan() {
  if (!cachedPlan || Game.time <= 1) {
    cachedPlan = Memory.plan || {};
    safeModeUntilTick = 0;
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
  if (depth >= 3 && !isOnBorder(creep.pos)) return;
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
  if (names.length === 0) return;
  var plan = getPlan();
  var targetRoomName = plan.targetRoom;
  var side = plan.entrySide || "left";
  var threshold = typeof plan.retreatThreshold === "number" ? plan.retreatThreshold : 0.9;
  var outDir = exitDirForSide(side);
  var inDir = oppositeDir(outDir);
  var targetRoom = Game.rooms[targetRoomName];
  if (targetRoom && targetRoom.controller) {
    if (targetRoom.controller.safeMode > 0) safeModeUntilTick = Game.time + targetRoom.controller.safeMode;
    else safeModeUntilTick = 0;
  }
  var safeMode = Game.time < safeModeUntilTick;

  var creeps = [];
  for (var i = 0; i < names.length; i++) {
    var c = Game.creeps[names[i]];
    if (!c.spawning) creeps.push(c);
  }
  if (creeps.length === 0) return;
  creeps.sort(function (a, b) { return a.name < b.name ? -1 : 1; });

  for (var j = 0; j < creeps.length; j++) {
    var cr = creeps[j];
    var bestHeal = cr;
    for (var k = 0; k < creeps.length; k++) {
      var ally = creeps[k];
      if (ally.room.name === cr.room.name && ally.hits < ally.hitsMax && cr.pos.isNearTo(ally) && ally.hits / ally.hitsMax < bestHeal.hits / bestHeal.hitsMax) {
        bestHeal = ally;
      }
    }
    if (cr.getActiveBodyparts(HEAL) > 0) cr.heal(bestHeal);

    if (cr.room.name === targetRoomName) {
      if (cr.hits < cr.hitsMax * threshold || safeMode) {
        cr.move(outDir);
      } else if (isOnBorder(cr.pos)) {
        cr.move(inDir);
      } else {
        cr.move(outDir);
      }
    } else {
      if (cr.hits < cr.hitsMax || safeMode) {
        stepStagingClear(cr, side, j);
      } else {
        cr.move(inDir);
      }
    }
  }
};
