// sim/bots/attackers/tower-drain/main.js — Pressure-bait border tower-drain bot.
// Oscillates across the border to drain active towers, holding back to depth>=6 when injured
// or in safeMode. If a defender holds fire, advances and fires ranged attacks to force a response.
"use strict";

var cachedPlan = null;
var safeModeUntilTick = 0;
var lastHitsByCreep = Object.create(null);
var quietTicksInRoom = Object.create(null);
var lastPosByCreep = Object.create(null);

function getPlan() {
  if (!cachedPlan || Game.time <= 1) {
    cachedPlan = Memory.plan || {};
    safeModeUntilTick = 0;
    lastHitsByCreep = Object.create(null);
    quietTicksInRoom = Object.create(null);
    lastPosByCreep = Object.create(null);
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

function getTargetInfo(name, plan) {
  var m = name.match(/_w\d+p(\d+)_/);
  var idx = m ? Number(m[1]) : 0;
  if (plan.targets && plan.targets[idx]) return plan.targets[idx];
  return {
    x: plan.targetPos ? plan.targetPos.x : 25,
    y: plan.targetPos ? plan.targetPos.y : 25,
    side: plan.entrySide || "left",
  };
}

function stepStagingClear(creep, side, idx) {
  var outDir = exitDirForSide(side);
  var depth =
    side === "left" ? 49 - creep.pos.x :
    side === "right" ? creep.pos.x :
    side === "top" ? 49 - creep.pos.y : creep.pos.y;
  if (depth >= 7 && !isOnBorder(creep.pos)) return;
  var terrain = creep.room.getTerrain();
  var lateral = (idx % 5) - 2;
  var dx = outDir === LEFT ? -1 : outDir === RIGHT ? 1 : lateral;
  var dy = outDir === TOP ? -1 : outDir === BOTTOM ? 1 : lateral;
  var cands = [[dx, dy], [dx, 0], [0, dy], [dx, lateral ? (lateral > 0 ? 1 : -1) : 1], [lateral ? (lateral > 0 ? 1 : -1) : 1, dy]];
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

function stepInward(creep, side, occupied) {
  var inDir = oppositeDir(exitDirForSide(side));
  var terrain = creep.room.getTerrain();
  var dx = inDir === LEFT ? -1 : inDir === RIGHT ? 1 : 0;
  var dy = inDir === TOP ? -1 : inDir === BOTTOM ? 1 : 0;
  var cands = dx !== 0 ? [[dx, 0], [dx, -1], [dx, 1]] : [[0, dy], [-1, dy], [1, dy]];
  for (var i = 0; i < cands.length; i++) {
    var nx = creep.pos.x + cands[i][0];
    var ny = creep.pos.y + cands[i][1];
    if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
    if (terrain.get(nx, ny) !== TERRAIN_MASK_WALL && (!occupied || !occupied[ny * 50 + nx])) {
      creep.move(dirFromDelta(cands[i][0], cands[i][1]));
      return;
    }
  }
  creep.move(inDir);
}

function fireBait(creep, targetRoom) {
  if (creep.getActiveBodyparts(RANGED_ATTACK) === 0 || !targetRoom) return;
  var hostileCreeps = creep.pos.findInRange(FIND_HOSTILE_CREEPS, 3);
  var structs = creep.pos.findInRange(FIND_STRUCTURES, 3, {
    filter: function (s) {
      return !s.my && s.hits > 0 && s.structureType !== STRUCTURE_CONTROLLER && (s.owner || s.structureType === STRUCTURE_WALL);
    },
  });
  var rmaTotal = 0;
  for (var i = 0; i < hostileCreeps.length; i++) {
    var r = creep.pos.getRangeTo(hostileCreeps[i]);
    rmaTotal += r <= 1 ? 10 : r === 2 ? 4 : 1;
  }
  for (var j = 0; j < structs.length; j++) {
    if (!structs[j].owner) continue;
    var r2 = creep.pos.getRangeTo(structs[j]);
    rmaTotal += r2 <= 1 ? 10 : r2 === 2 ? 4 : 1;
  }
  if (rmaTotal > 10) {
    creep.rangedMassAttack();
    return;
  }
  if (hostileCreeps.length > 0) {
    creep.rangedAttack(hostileCreeps[0]);
    return;
  }
  if (structs.length > 0) {
    structs.sort(function (a, b) {
      var pa = a.structureType === STRUCTURE_TOWER ? 0 : a.structureType === STRUCTURE_SPAWN ? 1 : a.structureType === STRUCTURE_RAMPART ? 2 : 3;
      var pb = b.structureType === STRUCTURE_TOWER ? 0 : b.structureType === STRUCTURE_SPAWN ? 1 : b.structureType === STRUCTURE_RAMPART ? 2 : 3;
      return pa - pb || a.hits - b.hits;
    });
    creep.rangedAttack(structs[0]);
  }
}

module.exports.loop = function () {
  var names = Object.keys(Game.creeps);
  if (names.length === 0) return;
  var plan = getPlan();
  var targetRoomName = plan.targetRoom;
  var threshold = typeof plan.retreatThreshold === "number" ? plan.retreatThreshold : 0.9;
  var targetRoom = Game.rooms[targetRoomName];
  if (targetRoom && targetRoom.controller) {
    if (targetRoom.controller.safeMode > 0) safeModeUntilTick = Game.time + targetRoom.controller.safeMode;
    else safeModeUntilTick = 0;
  }
  var safeMode = Game.time < safeModeUntilTick;

  var occupied = new Uint8Array(2500);
  if (targetRoom) {
    var rc = targetRoom.find(FIND_CREEPS);
    for (var oc = 0; oc < rc.length; oc++) occupied[rc[oc].pos.y * 50 + rc[oc].pos.x] = 1;
  }

  var creeps = [];
  for (var i = 0; i < names.length; i++) {
    var c = Game.creeps[names[i]];
    if (!c.spawning) creeps.push(c);
  }
  if (creeps.length === 0) return;
  creeps.sort(function (a, b) { return a.name < b.name ? -1 : 1; });

  for (var j = 0; j < creeps.length; j++) {
    var cr = creeps[j];
    var tInfo = getTargetInfo(cr.name, plan);
    var side = tInfo.side || plan.entrySide || "left";
    var outDir = exitDirForSide(side);
    var prevHits = lastHitsByCreep[cr.name];
    var tookDamage = prevHits !== undefined && cr.hits < prevHits;
    lastHitsByCreep[cr.name] = cr.hits;

    var curKey = cr.pos.roomName + ":" + cr.pos.x + "," + cr.pos.y;
    var stalled = lastPosByCreep[cr.name] === curKey && cr.fatigue === 0;
    lastPosByCreep[cr.name] = curKey;

    if (cr.room.name === targetRoomName) {
      if (tookDamage || cr.hits < cr.hitsMax) quietTicksInRoom[cr.name] = 0;
      else quietTicksInRoom[cr.name] = (quietTicksInRoom[cr.name] || 0) + 1;
    } else if (tookDamage) {
      quietTicksInRoom[cr.name] = 0;
    }

    var bestHeal = cr;
    for (var k = 0; k < creeps.length; k++) {
      var ally = creeps[k];
      if (ally.room.name === cr.room.name && ally.hits < ally.hitsMax && cr.pos.isNearTo(ally) && ally.hits / ally.hitsMax < bestHeal.hits / bestHeal.hitsMax) {
        bestHeal = ally;
      }
    }
    if (cr.getActiveBodyparts(HEAL) > 0) cr.heal(bestHeal);

    if (cr.room.name === targetRoomName) {
      var quiet = quietTicksInRoom[cr.name] || 0;
      if (quiet >= 8) {
        fireBait(cr, targetRoom);
      }
      if (cr.hits < cr.hitsMax * threshold || safeMode) {
        cr.move(outDir);
      } else if (quiet >= 8) {
        // Defender is holding fire: push toward nearest tower/rampart/structure and keep firing!
        var melee = cr.pos.findClosestByRange(FIND_HOSTILE_CREEPS, {
          filter: function (h) { return h.getActiveBodyparts(ATTACK) > 0; },
        });
        if (melee && cr.pos.getRangeTo(melee) <= 2) {
          cr.move(outDir);
          continue;
        }
        var goal = cr.pos.findClosestByRange(FIND_HOSTILE_STRUCTURES, {
          filter: function (s) { return s.structureType === STRUCTURE_TOWER || s.structureType === STRUCTURE_SPAWN || s.structureType === STRUCTURE_RAMPART; },
        });
        if (goal && cr.pos.getRangeTo(goal) > 2) {
          cr.moveTo(goal, { range: 2, reusePath: 4, maxRooms: 1 });
        } else if (isOnBorder(cr.pos)) {
          stepInward(cr, side, occupied);
        }
      } else if (isOnBorder(cr.pos)) {
        stepInward(cr, side, occupied);
      } else {
        cr.move(outDir);
      }
    } else {
      if (cr.hits < cr.hitsMax || safeMode) {
        stepStagingClear(cr, side, j);
      } else if (stalled) {
        var altLat = (j % 2 === 0 ? 1 : -1);
        var perp = (side === "left" || side === "right") ? [0, altLat] : [altLat, 0];
        var nx = cr.pos.x + perp[0], ny = cr.pos.y + perp[1];
        if (nx >= 1 && nx <= 48 && ny >= 1 && ny <= 48 && cr.room.getTerrain().get(nx, ny) !== TERRAIN_MASK_WALL) {
          cr.move(dirFromDelta(perp[0], perp[1]));
        } else {
          stepInward(cr, side, null);
        }
      } else {
        stepInward(cr, side, null);
      }
    }
  }
};
