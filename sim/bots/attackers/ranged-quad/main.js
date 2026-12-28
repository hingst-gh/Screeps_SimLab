// sim/bots/attackers/ranged-quad/main.js — Fast standalone 2x2 ranged quad(s).
// Supports arbitrary size/waves via (wave, quadIdx) grouping, non-overlapping 2x2 goals,
// cached outside-reachable grids, optimal RMA vs RA firing, cross-heal, and BFS retreat.
"use strict";

var cachedPlan = null;
var safeModeUntilTick = 0;
var retreatByQuad = Object.create(null);
var lastAnchorByQuad = Object.create(null);
var stallByQuad = Object.create(null);
var geomCache = null;
var dist1x1Cache = Object.create(null);
var dist2x2Cache = Object.create(null);

var QUAD_DX = [0, 1, 0, 1];
var QUAD_DY = [0, 0, 1, 1];

function getPlan() {
  if (!cachedPlan || Game.time <= 1) {
    cachedPlan = Memory.plan || {};
    safeModeUntilTick = 0;
    retreatByQuad = Object.create(null);
    lastAnchorByQuad = Object.create(null);
    stallByQuad = Object.create(null);
    geomCache = null;
    dist1x1Cache = Object.create(null);
    dist2x2Cache = Object.create(null);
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

function parseQuadKey(name) {
  var m = name.match(/_(w\d+(?:p\d+)?)_q(\d+)$/);
  if (m) return m[1] + "_g" + Math.floor(Number(m[2]) / 4);
  return "default_g0";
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

function buildGeom(room, side, targetOrder) {
  var orderKey = Array.isArray(targetOrder) && targetOrder.length >= 4 ? targetOrder.join(",") : "default";
  if (geomCache && geomCache.roomName === room.name && geomCache.side === side &&
      geomCache.orderKey === orderKey && Game.time - geomCache.tick < 15) {
    var intact = true;
    for (var vi = 0; vi < geomCache.watchIds.length; vi++) {
      if (!Game.getObjectById(geomCache.watchIds[vi])) {
        intact = false;
        break;
      }
    }
    if (intact) return geomCache;
  }

  var structs = room.find(FIND_STRUCTURES);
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
  var cores = [];
  var others = [];
  var rampartAt = new Uint8Array(2500);
  var barrierByTile = new Uint8Array(2500);
  var watchIds = [];
  for (var i = 0; i < structs.length; i++) {
    var s = structs[i];
    if (s.hits !== undefined && s.hits <= 0) continue;
    var t = s.structureType;
    var idx2 = s.pos.y * 50 + s.pos.x;
    if (t === STRUCTURE_WALL || (t === STRUCTURE_RAMPART && !s.my && !s.isPublic)) {
      blocked[idx2] = 1;
      standable[idx2] = 0;
      barrierByTile[idx2] = 1;
      if (t === STRUCTURE_RAMPART) rampartAt[idx2] = 1;
      barriers.push(s);
      if (watchIds.length < 16) watchIds.push(s.id);
    } else if (!isWalkableStruct(s)) {
      standable[idx2] = 0;
    }
    if (s.owner && !s.my) {
      if (t === STRUCTURE_SPAWN || t === STRUCTURE_TOWER || t === STRUCTURE_STORAGE || t === STRUCTURE_TERMINAL) {
        cores.push(s);
        watchIds.push(s.id);
      } else if (t !== STRUCTURE_CONTROLLER && t !== STRUCTURE_RAMPART && t !== STRUCTURE_WALL && s.hits > 0) {
        others.push(s);
      }
    }
  }

  var outside = new Uint8Array(2500);
  var distToExit = new Int16Array(2500);
  for (var di = 0; di < 2500; di++) distToExit[di] = -1;
  var q = new Int32Array(2500);
  var head = 0;
  var tail = 0;
  for (var k = 1; k < 49; k++) {
    var pts = [[k, 0], [k, 49], [0, k], [49, k]];
    for (var pi = 0; pi < 4; pi++) {
      var bIdx = pts[pi][1] * 50 + pts[pi][0];
      if (!blocked[bIdx] && !outside[bIdx]) {
        outside[bIdx] = 1;
        q[tail++] = bIdx;
      }
    }
  }
  while (head < tail) {
    var cur = q[head++];
    var cx = cur % 50;
    var cy = (cur - cx) / 50;
    for (var dy = -1; dy <= 1; dy++) {
      var ny = cy + dy;
      if (ny < 0 || ny > 49) continue;
      for (var dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        var nx = cx + dx;
        if (nx < 0 || nx > 49) continue;
        var nIdx = ny * 50 + nx;
        if (!blocked[nIdx] && !outside[nIdx]) {
          outside[nIdx] = 1;
          q[tail++] = nIdx;
        }
      }
    }
  }

  var walkable2x2 = new Uint8Array(2500);
  for (var qy = 1; qy <= 47; qy++) {
    for (var qx = 1; qx <= 47; qx++) {
      var ok = 1;
      for (var m = 0; m < 4; m++) {
        var ci = (qy + QUAD_DY[m]) * 50 + (qx + QUAD_DX[m]);
        if (!standable[ci] || !outside[ci]) {
          ok = 0;
          break;
        }
      }
      if (ok) walkable2x2[qy * 50 + qx] = 1;
    }
  }

  head = 0;
  tail = 0;
  for (var ek = 1; ek < 49; ek++) {
    var ex = side === "left" ? 0 : side === "right" ? 49 : ek;
    var ey = side === "top" ? 0 : side === "bottom" ? 49 : ek;
    var eIdx = ey * 50 + ex;
    if (!blocked[eIdx] && distToExit[eIdx] === -1) {
      distToExit[eIdx] = 0;
      q[tail++] = eIdx;
    }
  }
  while (head < tail) {
    var eCur = q[head++];
    var ex2 = eCur % 50;
    var ey2 = (eCur - ex2) / 50;
    var nd = distToExit[eCur] + 1;
    for (var edy = -1; edy <= 1; edy++) {
      var eny = ey2 + edy;
      if (eny < 0 || eny > 49) continue;
      for (var edx = -1; edx <= 1; edx++) {
        if (edx === 0 && edy === 0) continue;
        var enx = ex2 + edx;
        if (enx < 0 || enx > 49) continue;
        var enIdx = eny * 50 + enx;
        if (!blocked[enIdx] && distToExit[enIdx] === -1) {
          distToExit[enIdx] = nd;
          q[tail++] = enIdx;
        }
      }
    }
  }

  var hasReachableStand = function (sx, sy) {
    for (var ady = -1; ady <= 1; ady++) {
      var any = sy + ady;
      if (any < 1 || any > 48) continue;
      for (var adx = -1; adx <= 1; adx++) {
        if (adx === 0 && ady === 0) continue;
        var anx = sx + adx;
        if (anx < 1 || anx > 48) continue;
        var aIdx = any * 50 + anx;
        if (standable[aIdx] && outside[aIdx]) return true;
      }
    }
    return false;
  };

  var coreOrder = Array.isArray(targetOrder) && targetOrder.length >= 4
    ? targetOrder
    : [STRUCTURE_SPAWN, STRUCTURE_TOWER, STRUCTURE_STORAGE, STRUCTURE_TERMINAL];
  var corePrio = function (st) {
    var idx = coreOrder.indexOf(st);
    return idx >= 0 ? idx : 4;
  };

  var reachableCores = [];
  for (var ci2 = 0; ci2 < cores.length; ci2++) {
    var cs = cores[ci2];
    if (barrierByTile[cs.pos.y * 50 + cs.pos.x]) continue;
    if (hasReachableStand(cs.pos.x, cs.pos.y)) reachableCores.push({ obj: cs, prio: corePrio(cs.structureType) });
  }
  var reachableBarriers = [];
  for (var bi = 0; bi < barriers.length; bi++) {
    var bs = barriers[bi];
    if (hasReachableStand(bs.pos.x, bs.pos.y)) reachableBarriers.push(bs);
  }
  var rmaTargets = [];
  var fireTargets = [];
  for (var fi = 0; fi < structs.length; fi++) {
    var fs = structs[fi];
    if (fs.hits === undefined || fs.hits <= 0 || fs.my || fs.structureType === STRUCTURE_CONTROLLER) continue;
    var fIdx = fs.pos.y * 50 + fs.pos.x;
    if (fs.structureType !== STRUCTURE_RAMPART && rampartAt[fIdx]) continue;
    if (fs.owner && !fs.my) {
      rmaTargets.push({ id: fs.id, x: fs.pos.x, y: fs.pos.y, prio: corePrio(fs.structureType) });
      fireTargets.push({ id: fs.id, x: fs.pos.x, y: fs.pos.y, prio: corePrio(fs.structureType) });
    } else if (fs.structureType === STRUCTURE_WALL) {
      fireTargets.push({ id: fs.id, x: fs.pos.x, y: fs.pos.y, prio: 4 });
    }
  }

  dist1x1Cache = Object.create(null);
  dist2x2Cache = Object.create(null);
  geomCache = {
    roomName: room.name,
    side: side,
    orderKey: orderKey,
    corePrio: corePrio,
    tick: Game.time,
    watchIds: watchIds,
    standable: standable,
    outside: outside,
    walkable2x2: walkable2x2,
    distToExit: distToExit,
    reachableCores: reachableCores,
    reachableBarriers: reachableBarriers,
    rmaTargets: rmaTargets,
    fireTargets: fireTargets,
  };
  return geomCache;
}

function getDist1x1(geom, gx, gy) {
  var key = gx + "," + gy;
  if (dist1x1Cache[key]) return dist1x1Cache[key];
  var dist = new Int16Array(2500);
  for (var i = 0; i < 2500; i++) dist[i] = -1;
  var q = new Int32Array(2500);
  var head = 0;
  var tail = 0;
  var gIdx = gy * 50 + gx;
  if (geom.standable[gIdx]) {
    dist[gIdx] = 0;
    q[tail++] = gIdx;
  }
  while (head < tail) {
    var cur = q[head++];
    var cx = cur % 50;
    var cy = (cur - cx) / 50;
    var nd = dist[cur] + 1;
    for (var dy = -1; dy <= 1; dy++) {
      var ny = cy + dy;
      if (ny < 0 || ny > 49) continue;
      for (var dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        var nx = cx + dx;
        if (nx < 0 || nx > 49) continue;
        var nIdx = ny * 50 + nx;
        if (geom.standable[nIdx] && dist[nIdx] === -1) {
          dist[nIdx] = nd;
          q[tail++] = nIdx;
        }
      }
    }
  }
  dist1x1Cache[key] = dist;
  return dist;
}

function getDist2x2(geom, gx, gy) {
  var key = gx + "," + gy;
  if (dist2x2Cache[key]) return dist2x2Cache[key];
  var dist = new Int16Array(2500);
  for (var i = 0; i < 2500; i++) dist[i] = -1;
  var q = new Int32Array(2500);
  var head = 0;
  var tail = 0;
  var gIdx = gy * 50 + gx;
  if (geom.walkable2x2[gIdx]) {
    dist[gIdx] = 0;
    q[tail++] = gIdx;
  }
  while (head < tail) {
    var cur = q[head++];
    var cx = cur % 50;
    var cy = (cur - cx) / 50;
    var nd = dist[cur] + 1;
    for (var dy = -1; dy <= 1; dy++) {
      var ny = cy + dy;
      if (ny < 1 || ny > 47) continue;
      for (var dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        var nx = cx + dx;
        if (nx < 1 || nx > 47) continue;
        var nIdx = ny * 50 + nx;
        if (geom.walkable2x2[nIdx] && dist[nIdx] === -1) {
          dist[nIdx] = nd;
          q[tail++] = nIdx;
        }
      }
    }
  }
  dist2x2Cache[key] = dist;
  return dist;
}

function step1x1(creep, geom, dist, occupied) {
  var x = creep.pos.x;
  var y = creep.pos.y;
  var bestD = dist[y * 50 + x] >= 0 ? dist[y * 50 + x] : 9999;
  var bestDx = 0;
  var bestDy = 0;
  for (var dy = -1; dy <= 1; dy++) {
    var ny = y + dy;
    if (ny < 0 || ny > 49) continue;
    for (var dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dy === 0) continue;
      var nx = x + dx;
      if (nx < 0 || nx > 49) continue;
      var nIdx = ny * 50 + nx;
      if (!geom.standable[nIdx] || occupied[nIdx]) continue;
      var d = dist[nIdx];
      if (d >= 0 && d < bestD) {
        bestD = d;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }
  if (bestDx !== 0 || bestDy !== 0) {
    creep.move(dirFromDelta(bestDx, bestDy));
    return true;
  }
  return false;
}

function stepRetreatStaging(creep, side, idx) {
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
  var lat = idx % 2 === 0 ? 1 : -1;
  var lx = dx !== 0 ? 0 : lat;
  var ly = dy !== 0 ? 0 : lat;
  if (terrain.get(creep.pos.x + dx, creep.pos.y + dy) === TERRAIN_MASK_WALL) {
    var tx = creep.pos.x + lx;
    var ty = creep.pos.y + ly;
    if (tx >= 1 && tx <= 48 && ty >= 1 && ty <= 48 && terrain.get(tx, ty) !== TERRAIN_MASK_WALL) {
      creep.move(dirFromDelta(lx, ly));
      return;
    }
  }
  creep.move(inDir);
}

function isTightQuad(members) {
  if (members.length !== 4) return false;
  var r = members[0].room.name;
  var minX = 99, maxX = -1, minY = 99, maxY = -1;
  for (var i = 0; i < 4; i++) {
    if (members[i].room.name !== r) return false;
    var p = members[i].pos;
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return maxX - minX === 1 && maxY - minY === 1;
}

module.exports.loop = function () {
  var names = Object.keys(Game.creeps);
  if (names.length === 0) {
    retreatByQuad = Object.create(null);
    return;
  }
  var plan = getPlan();
  var targetRoomName = plan.targetRoom;
  var side = plan.entrySide || "left";
  var outDir = exitDirForSide(side);
  var inDir = oppositeDir(outDir);
  var threshold = typeof plan.retreatThreshold === "number" ? plan.retreatThreshold : 0.65;

  var groups = Object.create(null);
  var groupKeys = [];
  var all = [];
  for (var i = 0; i < names.length; i++) {
    var c = Game.creeps[names[i]];
    if (c.spawning) continue;
    all.push(c);
    var gk = parseQuadKey(c.name);
    if (!groups[gk]) {
      groups[gk] = [];
      groupKeys.push(gk);
    }
    groups[gk].push(c);
  }
  if (all.length === 0) return;
  groupKeys.sort();

  var targetRoom = Game.rooms[targetRoomName];
  if (targetRoom && targetRoom.controller) {
    if (targetRoom.controller.safeMode > 0) safeModeUntilTick = Game.time + targetRoom.controller.safeMode;
    else safeModeUntilTick = 0;
  }
  var safeMode = Game.time < safeModeUntilTick;

  var leadName = all[0].name;
  var bestWaveNum = -1;
  for (var wli = 0; wli < all.length; wli++) {
    var wm = all[wli].name.match(/_w(\d+)/);
    var wn = wm ? Number(wm[1]) : 0;
    if (wn >= bestWaveNum) {
      bestWaveNum = wn;
      leadName = all[wli].name;
    }
  }
  var leadInfo = getTargetInfo(leadName, plan);
  var leadSide = leadInfo.side || side;
  var geom = targetRoom ? buildGeom(targetRoom, leadSide, plan.targetOrder) : null;
  var occupied = new Uint8Array(2500);
  var hostileCreeps = [];
  if (targetRoom) {
    var roomCreeps = targetRoom.find(FIND_CREEPS);
    for (var oc = 0; oc < roomCreeps.length; oc++) {
      var rc = roomCreeps[oc];
      occupied[rc.pos.y * 50 + rc.pos.x] = 1;
      if (!rc.my) hostileCreeps.push(rc);
    }
  }

  // Pick attack target order once per tick using the newest wave's assigned target.
  var targetList = [];
  if (geom) {
    var tp = (leadInfo.x !== null && leadInfo.y !== null) ? leadInfo : (plan.targetPos || null);
    if (geom.reachableCores.length > 0) {
      geom.reachableCores.sort(function (a, b) {
        return a.prio - b.prio || (a.obj.id < b.obj.id ? -1 : 1);
      });
      for (var rci = 0; rci < geom.reachableCores.length; rci++) targetList.push(geom.reachableCores[rci].obj);
    } else if (geom.reachableBarriers.length > 0) {
      var primary = geom.reachableBarriers[0];
      if (tp) {
        var bestD = 999;
        for (var bi = 0; bi < geom.reachableBarriers.length; bi++) {
          var b = geom.reachableBarriers[bi];
          var d = Math.max(Math.abs(b.pos.x - tp.x), Math.abs(b.pos.y - tp.y));
          if (d < bestD || (d === bestD && b.hits < primary.hits)) {
            bestD = d;
            primary = b;
          }
        }
      } else {
        for (var bi2 = 0; bi2 < geom.reachableBarriers.length; bi2++) {
          if (geom.reachableBarriers[bi2].hits < primary.hits) primary = geom.reachableBarriers[bi2];
        }
      }
      targetList = geom.reachableBarriers.slice().sort(function (a, b) {
        var da = Math.max(Math.abs(a.pos.x - primary.pos.x), Math.abs(a.pos.y - primary.pos.y));
        var db = Math.max(Math.abs(b.pos.x - primary.pos.x), Math.abs(b.pos.y - primary.pos.y));
        return da - db || a.hits - b.hits || (a.id < b.id ? -1 : 1);
      });
    }
  }

  // Reserve non-overlapping 2x2 anchors (or 1x1 fallback slots) for each quad.
  var reservedTiles = new Uint8Array(2500);
  var quadGoals = Object.create(null);
  if (geom && targetList.length > 0) {
    for (var qi = 0; qi < groupKeys.length; qi++) {
      var gKey = groupKeys[qi];
      var foundGoal = null;
      // Pass 1: 2x2 anchor touching range 1 of stretch; Pass 2: range 2; Pass 3: 1x1 standable slot.
      for (var pass = 1; pass <= 2 && !foundGoal; pass++) {
        for (var ti = 0; ti < targetList.length && !foundGoal; ti++) {
          var tg = targetList[ti];
          var bestA = null;
          var bestScore = 9999;
          for (var ay = Math.max(1, tg.pos.y - pass - 1); ay <= Math.min(47, tg.pos.y + pass); ay++) {
            for (var ax = Math.max(1, tg.pos.x - pass - 1); ax <= Math.min(47, tg.pos.x + pass); ax++) {
              if (!geom.walkable2x2[ay * 50 + ax]) continue;
              var overlap = false;
              var minR = 99;
              for (var om = 0; om < 4; om++) {
                var ox = ax + QUAD_DX[om];
                var oy = ay + QUAD_DY[om];
                if (reservedTiles[oy * 50 + ox]) overlap = true;
                var rr = Math.max(Math.abs(ox - tg.pos.x), Math.abs(oy - tg.pos.y));
                if (rr < minR) minR = rr;
              }
              if (overlap || minR > pass) continue;
              var sc = minR * 10 + (geom.distToExit[ay * 50 + ax] >= 0 ? geom.distToExit[ay * 50 + ax] * 0.1 : 50);
              if (sc < bestScore) {
                bestScore = sc;
                bestA = { x: ax, y: ay, is2x2: true, target: tg };
              }
            }
          }
          if (bestA) {
            foundGoal = bestA;
            for (var rm = 0; rm < 4; rm++) {
              reservedTiles[(bestA.y + QUAD_DY[rm]) * 50 + (bestA.x + QUAD_DX[rm])] = 1;
            }
          }
        }
      }
      if (!foundGoal) {
        var ft = targetList[Math.min(qi, targetList.length - 1)];
        var sX = ft.pos.x, sY = ft.pos.y;
        outer: for (var sr = 1; sr <= 3; sr++) {
          for (var sdy = -sr; sdy <= sr; sdy++) {
            for (var sdx = -sr; sdx <= sr; sdx++) {
              var nx = ft.pos.x + sdx, ny = ft.pos.y + sdy;
              if (nx < 1 || nx > 48 || ny < 1 || ny > 48) continue;
              var sIdx = ny * 50 + nx;
              if (geom.standable[sIdx] && geom.outside[sIdx] && !reservedTiles[sIdx]) {
                sX = nx; sY = ny;
                reservedTiles[sIdx] = 1;
                break outer;
              }
            }
          }
        }
        foundGoal = { x: sX, y: sY, is2x2: false, target: ft };
      }
      quadGoals[gKey] = foundGoal;
    }
  }

  for (var gi = 0; gi < groupKeys.length; gi++) {
    var key = groupKeys[gi];
    var list = groups[key];
    list.sort(function (a, b) { return a.name < b.name ? -1 : 1; });
    var qSide = getTargetInfo(list[0].name, plan).side || side;
    var qOutDir = exitDirForSide(qSide);

    var anyHurt = false;
    var anyLow = false;
    var allReady = true;
    var minHurt = list[0];
    var minRatio = 2;
    for (var mi = 0; mi < list.length; mi++) {
      var cr = list[mi];
      var ratio = cr.hits / cr.hitsMax;
      if (cr.hits < cr.hitsMax) anyHurt = true;
      if (ratio < threshold) anyLow = true;
      if (ratio < minRatio || (ratio === minRatio && cr.id < minHurt.id)) {
        minRatio = ratio;
        minHurt = cr;
      }
      if (cr.fatigue > 0) allReady = false;
    }
    if (anyLow || safeMode) retreatByQuad[key] = true;
    else if (!anyHurt && !safeMode) retreatByQuad[key] = false;

    // Cross-heal (prefer injured member inside quad, else nearby injured ally).
    for (var hi = 0; hi < list.length; hi++) {
      var hc = list[hi];
      if (hc.getActiveBodyparts(HEAL) === 0) continue;
      var ht = minHurt;
      if (ht.hits >= ht.hitsMax) {
        for (var ai = 0; ai < all.length; ai++) {
          if (all[ai].room.name === hc.room.name && all[ai].hits < all[ai].hitsMax && hc.pos.inRangeTo(all[ai], 3)) {
            if (ht.hits >= ht.hitsMax || all[ai].hits / all[ai].hitsMax < ht.hits / ht.hitsMax) ht = all[ai];
          }
        }
      }
      if (ht && ht.room.name === hc.room.name && hc.pos.isNearTo(ht)) hc.heal(ht);
      else if (ht && ht.room.name === hc.room.name && hc.pos.inRangeTo(ht, 3)) hc.rangedHeal(ht);
      else hc.heal(hc);
    }

    // Optimal firing: RMA if sum over owned hostile structs & hostile creeps exceeds single-target 10/part; else RA!
    if (geom) {
      for (var fi2 = 0; fi2 < list.length; fi2++) {
        var ac = list[fi2];
        if (ac.room.name !== targetRoomName || ac.getActiveBodyparts(RANGED_ATTACK) === 0) continue;
        var rmaTotal = 0;
        for (var rti = 0; rti < geom.rmaTargets.length; rti++) {
          var rt = geom.rmaTargets[rti];
          var dRt = Math.max(Math.abs(ac.pos.x - rt.x), Math.abs(ac.pos.y - rt.y));
          if (dRt <= 1) rmaTotal += 10;
          else if (dRt === 2) rmaTotal += 4;
          else if (dRt === 3) rmaTotal += 1;
        }
        for (var hci = 0; hci < hostileCreeps.length; hci++) {
          var hcr = hostileCreeps[hci];
          var dHc = Math.max(Math.abs(ac.pos.x - hcr.pos.x), Math.abs(ac.pos.y - hcr.pos.y));
          if (dHc <= 1) rmaTotal += 10;
          else if (dHc === 2) rmaTotal += 4;
          else if (dHc === 3) rmaTotal += 1;
        }
        if (rmaTotal > 10) {
          ac.rangedMassAttack();
        } else {
          var bestFire = null;
          var bestPrio = 99;
          var bestFD = 99;
          for (var fti = 0; fti < geom.fireTargets.length; fti++) {
            var ft2 = geom.fireTargets[fti];
            var dFt = Math.max(Math.abs(ac.pos.x - ft2.x), Math.abs(ac.pos.y - ft2.y));
            if (dFt <= 3 && (ft2.prio < bestPrio || (ft2.prio === bestPrio && dFt < bestFD))) {
              var obj = Game.getObjectById(ft2.id);
              if (obj) {
                bestFire = obj;
                bestPrio = ft2.prio;
                bestFD = dFt;
              }
            }
          }
          if (!bestFire) {
            for (var hci2 = 0; hci2 < hostileCreeps.length; hci2++) {
              if (ac.pos.inRangeTo(hostileCreeps[hci2], 3)) {
                bestFire = hostileCreeps[hci2];
                break;
              }
            }
          }
          if (bestFire) ac.rangedAttack(bestFire);
        }
      }
    }

    if (retreatByQuad[key]) {
      for (var ri = 0; ri < list.length; ri++) {
        var rcr = list[ri];
        if (rcr.room.name === targetRoomName) {
          if (geom && qSide === geom.side && step1x1(rcr, geom, geom.distToExit, occupied)) continue;
          rcr.move(qOutDir);
        } else {
          stepRetreatStaging(rcr, qSide, gi * 4 + ri);
        }
      }
      continue;
    }

    if (!allReady) continue;

    // Move any member outside targetRoom or on border inward immediately.
    var anyOutsideOrBorder = false;
    for (var bi3 = 0; bi3 < list.length; bi3++) {
      var bp = list[bi3].pos;
      if (list[bi3].room.name !== targetRoomName || isOnBorder(bp)) {
        anyOutsideOrBorder = true;
        break;
      }
    }
    if (anyOutsideOrBorder) {
      for (var em = 0; em < list.length; em++) {
        var ec = list[em];
        stepEnterTarget(ec, targetRoomName, qSide, geom, occupied, gi * 4 + em);
      }
      continue;
    }

    var goal = quadGoals[key];
    if (!geom || !goal) continue;

    var tight = isTightQuad(list);
    if (tight && goal.is2x2) {
      var tlx = Math.min(list[0].pos.x, list[1].pos.x, list[2].pos.x, list[3].pos.x);
      var tly = Math.min(list[0].pos.y, list[1].pos.y, list[2].pos.y, list[3].pos.y);
      var aKey = tlx + "," + tly;
      if (lastAnchorByQuad[key] === aKey && (tlx !== goal.x || tly !== goal.y)) {
        stallByQuad[key] = (stallByQuad[key] || 0) + 1;
      } else {
        stallByQuad[key] = 0;
      }
      lastAnchorByQuad[key] = aKey;

      if (tlx === goal.x && tly === goal.y) continue;

      if ((stallByQuad[key] || 0) <= 3) {
        var ownSet = Object.create(null);
        for (var om2 = 0; om2 < 4; om2++) ownSet[list[om2].pos.y * 50 + list[om2].pos.x] = 1;
        var df2 = getDist2x2(geom, goal.x, goal.y);
        var curD = df2[tly * 50 + tlx] >= 0 ? df2[tly * 50 + tlx] : 9999;
        var bestD2 = curD;
        var bdx = 0, bdy = 0;
        for (var dy2 = -1; dy2 <= 1; dy2++) {
          var ny2 = tly + dy2;
          if (ny2 < 1 || ny2 > 47) continue;
          for (var dx2 = -1; dx2 <= 1; dx2++) {
            if (dx2 === 0 && dy2 === 0) continue;
            var nx2 = tlx + dx2;
            if (nx2 < 1 || nx2 > 47) continue;
            var nIdx2 = ny2 * 50 + nx2;
            if (!geom.walkable2x2[nIdx2]) continue;
            var blockedByOther = false;
            for (var cm = 0; cm < 4; cm++) {
              var cIdx = (ny2 + QUAD_DY[cm]) * 50 + (nx2 + QUAD_DX[cm]);
              if (occupied[cIdx] && !ownSet[cIdx]) {
                blockedByOther = true;
                break;
              }
            }
            if (blockedByOther) continue;
            var nd2 = df2[nIdx2];
            if (nd2 >= 0 && nd2 < bestD2) {
              bestD2 = nd2;
              bdx = dx2;
              bdy = dy2;
            }
          }
        }
        if (bdx !== 0 || bdy !== 0) {
          var qDir = dirFromDelta(bdx, bdy);
          for (var qm = 0; qm < 4; qm++) list[qm].move(qDir);
          continue;
        }
      }
    }

    // Individual 1x1 fallback (split quad, 1-tile choke, or stalled > 3 ticks).
    for (var si2 = 0; si2 < list.length; si2++) {
      var sc = list[si2];
      var gx = goal.is2x2 ? goal.x + QUAD_DX[si2 % 4] : goal.x;
      var gy = goal.is2x2 ? goal.y + QUAD_DY[si2 % 4] : goal.y;
      if (sc.pos.x === gx && sc.pos.y === gy) continue;
      if (!goal.is2x2 && sc.pos.inRangeTo(goal.target, 3)) continue;
      var df1 = getDist1x1(geom, gx, gy);
      if (!step1x1(sc, geom, df1, occupied)) {
        sc.moveTo(gx, gy, { range: goal.is2x2 ? 0 : 1, reusePath: 0, maxRooms: 1, ignoreCreeps: false });
      }
    }
  }
};
