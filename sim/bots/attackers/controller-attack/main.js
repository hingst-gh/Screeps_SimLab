// sim/bots/attackers/controller-attack/main.js — CLAIM controller attacker + optional breacher escort.
// Uses outside-reachable flood-fill: if controller is open, rushes it directly; if walled,
// breachers open the outer barrier stretch while claimers wait safely in stagingRoom (depth>=7).
"use strict";

var cachedPlan = null;
var retreatUntilFull = false;
var safeModeUntilTick = 0;
var lastPosByCreep = Object.create(null);
var geomCache = null;

function getPlan() {
  if (!cachedPlan || Game.time <= 1) {
    cachedPlan = Memory.plan || {};
    safeModeUntilTick = 0;
    retreatUntilFull = false;
    lastPosByCreep = Object.create(null);
    geomCache = null;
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
    x: plan.targetPos ? plan.targetPos.x : null,
    y: plan.targetPos ? plan.targetPos.y : null,
    side: plan.entrySide || "left",
  };
}

function isWalkableStruct(s) {
  var t = s.structureType;
  if (t === STRUCTURE_ROAD || t === STRUCTURE_CONTAINER) return true;
  if (t === STRUCTURE_RAMPART && (s.my || s.isPublic)) return true;
  return false;
}

function buildGeom(room, side) {
  var structs = room.find(FIND_STRUCTURES);
  if (geomCache && geomCache.roomName === room.name && geomCache.side === side &&
      geomCache.structCount === structs.length && Game.time - geomCache.tick < 20) {
    return geomCache;
  }
  var terrain = room.getTerrain();
  var blocked = new Uint8Array(2500);
  var standable = new Uint8Array(2500);
  for (var y = 0; y < 50; y++) {
    for (var x = 0; x < 50; x++) {
      var idx = y * 50 + x;
      if (terrain.get(x, y) === TERRAIN_MASK_WALL) blocked[idx] = 1;
      else standable[idx] = 1;
    }
  }
  var sources = room.find(FIND_SOURCES);
  for (var si = 0; si < sources.length; si++) standable[sources[si].pos.y * 50 + sources[si].pos.x] = 0;
  var minerals = room.find(FIND_MINERALS);
  for (var mni = 0; mni < minerals.length; mni++) standable[minerals[mni].pos.y * 50 + minerals[mni].pos.x] = 0;

  var barriers = [];
  for (var i = 0; i < structs.length; i++) {
    var s = structs[i];
    if (s.hits !== undefined && s.hits <= 0) continue;
    var t = s.structureType;
    var idx2 = s.pos.y * 50 + s.pos.x;
    if (t === STRUCTURE_WALL || (t === STRUCTURE_RAMPART && !s.my && !s.isPublic)) {
      blocked[idx2] = 1;
      standable[idx2] = 0;
      barriers.push(s);
    } else if (!isWalkableStruct(s)) {
      standable[idx2] = 0;
    }
  }

  var outside = new Uint8Array(2500);
  var q = new Int32Array(2500);
  var head = 0, tail = 0;
  for (var k = 0; k < 50; k++) {
    var pts = [[k, 0], [k, 49], [0, k], [49, k]];
    for (var pi = 0; pi < 4; pi++) {
      var bIdx = pts[pi][1] * 50 + pts[pi][0];
      if (!blocked[bIdx] && !outside[bIdx]) { outside[bIdx] = 1; q[tail++] = bIdx; }
    }
  }
  while (head < tail) {
    var cur = q[head++], cx = cur % 50, cy = (cur - cx) / 50;
    for (var dy = -1; dy <= 1; dy++) {
      var ny = cy + dy; if (ny < 0 || ny > 49) continue;
      for (var dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        var nx = cx + dx; if (nx < 0 || nx > 49) continue;
        var nIdx = ny * 50 + nx;
        if (!blocked[nIdx] && !outside[nIdx]) { outside[nIdx] = 1; q[tail++] = nIdx; }
      }
    }
  }

  var hasStand = function (sx, sy) {
    for (var ady = -1; ady <= 1; ady++) {
      var any = sy + ady; if (any < 1 || any > 48) continue;
      for (var adx = -1; adx <= 1; adx++) {
        if (adx === 0 && ady === 0) continue;
        var anx = sx + adx; if (anx < 1 || anx > 48) continue;
        if (standable[any * 50 + anx] && outside[any * 50 + anx]) return true;
      }
    }
    return false;
  };
  var reachableBarriers = [];
  for (var bi = 0; bi < barriers.length; bi++) {
    if (hasStand(barriers[bi].pos.x, barriers[bi].pos.y)) reachableBarriers.push(barriers[bi]);
  }
  geomCache = { roomName: room.name, side: side, structCount: structs.length, tick: Game.time, standable: standable, outside: outside, reachableBarriers: reachableBarriers, hasStand: hasStand };
  return geomCache;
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

function stepEnterTarget(creep, targetRoomName, side, geom, occupied, idx) {
  var inDir = oppositeDir(exitDirForSide(side));
  var terrain = creep.room.getTerrain();
  var dx = inDir === LEFT ? -1 : inDir === RIGHT ? 1 : 0;
  var dy = inDir === TOP ? -1 : inDir === BOTTOM ? 1 : 0;
  var cands = dx !== 0 ? [[dx, 0], [dx, -1], [dx, 1]] : [[0, dy], [-1, dy], [1, dy]];
  if (creep.room.name === targetRoomName && geom) {
    for (var i = 0; i < cands.length; i++) {
      var nx = creep.pos.x + cands[i][0];
      var ny = creep.pos.y + cands[i][1];
      if (nx < 1 || nx > 48 || ny < 1 || ny > 48) continue;
      var nIdx = ny * 50 + nx;
      if (geom.standable[nIdx] && geom.outside[nIdx] && !occupied[nIdx]) {
        creep.move(dirFromDelta(cands[i][0], cands[i][1]));
        return;
      }
    }
    creep.move(inDir);
    return;
  }
  var curKey = creep.pos.roomName + ":" + creep.pos.x + "," + creep.pos.y;
  var stalled = lastPosByCreep[creep.name] === curKey && creep.fatigue === 0;
  if (stalled) {
    var lat = (idx % 2 === 0 ? 1 : -1);
    var lx = dx !== 0 ? 0 : lat;
    var ly = dy !== 0 ? 0 : lat;
    var tx = creep.pos.x + lx, ty = creep.pos.y + ly;
    if (tx >= 1 && tx <= 48 && ty >= 1 && ty <= 48 && terrain.get(tx, ty) !== TERRAIN_MASK_WALL) {
      creep.move(dirFromDelta(lx, ly));
      return;
    }
  }
  creep.move(inDir);
}

module.exports.loop = function () {
  var names = Object.keys(Game.creeps);
  if (names.length === 0) {
    retreatUntilFull = false;
    return;
  }
  var plan = getPlan();
  var targetRoomName = plan.targetRoom;
  var defaultSide = plan.entrySide || "left";
  var threshold = typeof plan.retreatThreshold === "number" ? plan.retreatThreshold : 0.6;

  var all = [];
  var claimers = [];
  var breachers = [];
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
    else if (c.getActiveBodyparts(WORK) > 0 || c.getActiveBodyparts(ATTACK) > 0) breachers.push(c);
    else healers.push(c);
  }
  if (all.length === 0) return;
  all.sort(function (a, b) { return a.name < b.name ? -1 : 1; });
  claimers.sort(function (a, b) { return a.name < b.name ? -1 : 1; });
  breachers.sort(function (a, b) { return a.name < b.name ? -1 : 1; });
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

  var occupied = new Uint8Array(2500);
  if (targetRoom) {
    var rc = targetRoom.find(FIND_CREEPS);
    for (var oc = 0; oc < rc.length; oc++) occupied[rc[oc].pos.y * 50 + rc[oc].pos.x] = 1;
  }
  var geom = targetRoom ? buildGeom(targetRoom, defaultSide) : null;
  var ctrlReachable = Boolean(ctrl && (!geom || geom.hasStand(ctrl.pos.x, ctrl.pos.y)));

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
      var rc2 = all[ri];
      var rInfo = getTargetInfo(rc2.name, plan);
      var rSide = rInfo.side || defaultSide;
      var outDir = exitDirForSide(rSide);
      if (rc2.room.name === targetRoomName) {
        var exitTiles = targetRoom ? targetRoom.find(outDir) : [];
        if (exitTiles.length > 0 && !isOnBorder(rc2.pos)) rc2.moveTo(exitTiles[0], { reusePath: 8, maxRooms: 1 });
        else rc2.move(outDir);
      } else {
        stepStagingClear(rc2, rSide, ri);
      }
      lastPosByCreep[rc2.name] = rc2.pos.roomName + ":" + rc2.pos.x + "," + rc2.pos.y;
    }
    return;
  }

  // Drive breachers toward barriers blocking controller when walled.
  var leadBreacher = breachers[0] || null;
  if (breachers.length > 0) {
    var barrierTarget = null;
    if (geom && geom.reachableBarriers.length > 0) {
      var ref = plan.targetPos || (ctrl ? ctrl.pos : { x: 25, y: 25 });
      var sortedB = geom.reachableBarriers.slice().sort(function (a, b) {
        var da = Math.max(Math.abs(a.pos.x - ref.x), Math.abs(a.pos.y - ref.y));
        var db = Math.max(Math.abs(b.pos.x - ref.x), Math.abs(b.pos.y - ref.y));
        return da - db || a.hits - b.hits;
      });
      barrierTarget = sortedB[0];
    }
    for (var bi2 = 0; bi2 < breachers.length; bi2++) {
      var br = breachers[bi2];
      var bInfo = getTargetInfo(br.name, plan);
      var bSide = bInfo.side || defaultSide;
      if (br.room.name !== targetRoomName || isOnBorder(br.pos)) {
        stepEnterTarget(br, targetRoomName, bSide, geom, occupied, bi2);
      } else if (!ctrlReachable && barrierTarget) {
        if (br.pos.isNearTo(barrierTarget)) br.dismantle(barrierTarget);
        else {
          var nearB = br.pos.findInRange(FIND_STRUCTURES, 1, { filter: function (s) { return !s.my && s.hits > 0 && s.structureType !== STRUCTURE_CONTROLLER; } });
          if (nearB.length > 0) br.dismantle(nearB[0]);
          br.moveTo(barrierTarget, { range: 1, reusePath: 4, maxRooms: 1 });
        }
      } else if (ctrl) {
        var nearS = br.pos.findInRange(FIND_HOSTILE_STRUCTURES, 1, { filter: function (s) { return s.structureType !== STRUCTURE_CONTROLLER && s.hits > 0; } });
        if (nearS.length > 0) br.dismantle(nearS[0]);
      }
      lastPosByCreep[br.name] = br.pos.roomName + ":" + br.pos.x + "," + br.pos.y;
    }
  }

  // Claimers rush controller when reachable; hold in stagingRoom (depth>=7) while walled off.
  var leadClaimer = claimers[0] || all[0];
  for (var ci = 0; ci < claimers.length; ci++) {
    var cl = claimers[ci];
    var cInfo = getTargetInfo(cl.name, plan);
    var cSide = cInfo.side || defaultSide;
    if (!ctrlReachable && breachers.length > 0 && targetRoom) {
      if (cl.room.name === targetRoomName) cl.move(exitDirForSide(cSide));
      else stepStagingClear(cl, cSide, ci);
    } else if (cl.room.name !== targetRoomName || isOnBorder(cl.pos)) {
      stepEnterTarget(cl, targetRoomName, cSide, geom, occupied, ci);
    } else if (ctrl) {
      if (cl.pos.isNearTo(ctrl)) {
        if (!ctrl.upgradeBlocked) cl.attackController(ctrl);
      } else {
        cl.moveTo(ctrl, { range: 1, reusePath: 5, maxRooms: 1 });
      }
    }
    lastPosByCreep[cl.name] = cl.pos.roomName + ":" + cl.pos.x + "," + cl.pos.y;
  }

  for (var mi = 0; mi < healers.length; mi++) {
    var mh = healers[mi];
    var mInfo = getTargetInfo(mh.name, plan);
    var mSide = mInfo.side || defaultSide;
    var follow = (!ctrlReachable && leadBreacher) ? leadBreacher : (mh.name.indexOf("_bh") >= 0 && leadBreacher ? leadBreacher : leadClaimer);
    if (mh.room.name !== targetRoomName || isOnBorder(mh.pos)) {
      if (!ctrlReachable && breachers.length > 0 && follow === leadClaimer && targetRoom) {
        if (mh.room.name === targetRoomName) mh.move(exitDirForSide(mSide));
        else stepStagingClear(mh, mSide, mi);
      } else {
        stepEnterTarget(mh, targetRoomName, mSide, geom, occupied, mi);
      }
    } else if (follow && !mh.pos.isNearTo(follow)) {
      mh.moveTo(follow, { range: 1, reusePath: 5, maxRooms: 1 });
    }
    lastPosByCreep[mh.name] = mh.pos.roomName + ":" + mh.pos.x + "," + mh.pos.y;
  }
};
