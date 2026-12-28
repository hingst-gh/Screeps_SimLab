// sim/bots/attackers/melee-breach/main.js — Standalone melee breach + healer squad.
// Supports arbitrary size/waves via (wave, idx) pairing, per-attacker slot reservation,
// cached outside-reachable geometry, cross-pair healing, and BFS safe-mode retreat.
"use strict";

var cachedPlan = null;
var safeModeUntilTick = 0;
var retreatByPair = Object.create(null);
var lastPosByCreep = Object.create(null);
var stallByCreep = Object.create(null);
var geomCache = null;
var distCache = Object.create(null);

function getPlan() {
  if (!cachedPlan || Game.time <= 1) {
    cachedPlan = Memory.plan || {};
    safeModeUntilTick = 0;
    retreatByPair = Object.create(null);
    lastPosByCreep = Object.create(null);
    stallByCreep = Object.create(null);
    geomCache = null;
    distCache = Object.create(null);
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

function parsePairKey(name) {
  var m = name.match(/_(w\d+(?:p\d+)?)_(?:[a-zA-Z]+)(\d+)$/);
  if (m) return m[1] + "_" + m[2];
  return null;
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
  var structs = room.find(FIND_STRUCTURES);
  if (geomCache && geomCache.roomName === room.name && geomCache.side === side &&
      geomCache.orderKey === orderKey &&
      geomCache.structCount === structs.length && Game.time - geomCache.tick < 25) {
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
  for (var si = 0; si < sources.length; si++) {
    standable[sources[si].pos.y * 50 + sources[si].pos.x] = 0;
  }
  var minerals = room.find(FIND_MINERALS);
  for (var mni = 0; mni < minerals.length; mni++) {
    standable[minerals[mni].pos.y * 50 + minerals[mni].pos.x] = 0;
  }

  var barriers = [];
  var cores = [];
  var others = [];
  var barrierByTile = new Uint8Array(2500);
  for (var i = 0; i < structs.length; i++) {
    var s = structs[i];
    if (s.hits !== undefined && s.hits <= 0) continue;
    var t = s.structureType;
    var idx2 = s.pos.y * 50 + s.pos.x;
    if (t === STRUCTURE_WALL || (t === STRUCTURE_RAMPART && !s.my && !s.isPublic)) {
      blocked[idx2] = 1;
      standable[idx2] = 0;
      barrierByTile[idx2] = 1;
      barriers.push(s);
    } else if (!isWalkableStruct(s)) {
      standable[idx2] = 0;
    }
    if (s.owner && !s.my) {
      if (t === STRUCTURE_SPAWN || t === STRUCTURE_TOWER || t === STRUCTURE_STORAGE || t === STRUCTURE_TERMINAL) {
        cores.push(s);
      } else if (t !== STRUCTURE_CONTROLLER && t !== STRUCTURE_RAMPART && t !== STRUCTURE_WALL && s.hits > 0) {
        others.push(s);
      }
    }
  }

  // Outside reachable BFS from ALL open room borders.
  var outside = new Uint8Array(2500);
  var distToExit = new Int16Array(2500);
  for (var di = 0; di < 2500; di++) distToExit[di] = -1;
  var q = new Int32Array(2500);
  var head = 0;
  var tail = 0;
  for (var k = 1; k < 49; k++) {
    var pts = [[k, 0], [k, 49], [0, k], [49, k]];
    for (var pi = 0; pi < 4; pi++) {
      var bx = pts[pi][0];
      var by = pts[pi][1];
      var bIdx = by * 50 + bx;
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

  // Distance to exit strictly on `side` for safe-mode / HP retreats.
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
  for (var ci = 0; ci < cores.length; ci++) {
    var cs = cores[ci];
    if (barrierByTile[cs.pos.y * 50 + cs.pos.x]) continue;
    if (hasReachableStand(cs.pos.x, cs.pos.y)) reachableCores.push({ obj: cs, prio: corePrio(cs.structureType) });
  }
  var reachableOthers = [];
  for (var oi = 0; oi < others.length; oi++) {
    var os = others[oi];
    if (barrierByTile[os.pos.y * 50 + os.pos.x]) continue;
    if (hasReachableStand(os.pos.x, os.pos.y)) reachableOthers.push({ obj: os, prio: 5 });
  }
  var reachableBarriers = [];
  for (var bi = 0; bi < barriers.length; bi++) {
    var bs = barriers[bi];
    if (hasReachableStand(bs.pos.x, bs.pos.y)) reachableBarriers.push(bs);
  }

  distCache = Object.create(null);
  geomCache = {
    roomName: room.name,
    side: side,
    orderKey: orderKey,
    corePrio: corePrio,
    structCount: structs.length,
    tick: Game.time,
    standable: standable,
    blocked: blocked,
    outside: outside,
    distToExit: distToExit,
    reachableCores: reachableCores,
    reachableOthers: reachableOthers,
    reachableBarriers: reachableBarriers,
  };
  return geomCache;
}

function getDistField(geom, gx, gy) {
  var key = gx + "," + gy;
  var cached = distCache[key];
  if (cached) return cached;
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
  distCache[key] = dist;
  return dist;
}

function stepByDistField(creep, geom, dist, occupied) {
  var x = creep.pos.x;
  var y = creep.pos.y;
  var curD = dist[y * 50 + x];
  var bestD = curD >= 0 ? curD : 9999;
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
  if ((stallByCreep[creep.name] || 0) >= 1) {
    var lat = idx % 2 === 0 ? 1 : -1;
    var lx = dx !== 0 ? 0 : lat;
    var ly = dy !== 0 ? 0 : lat;
    var tx = creep.pos.x + lx;
    var ty = creep.pos.y + ly;
    if (tx >= 1 && tx <= 48 && ty >= 1 && ty <= 48 && terrain.get(tx, ty) !== TERRAIN_MASK_WALL) {
      creep.move(dirFromDelta(lx, ly));
      return;
    }
  }
  creep.move(inDir);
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

module.exports.loop = function () {
  var names = Object.keys(Game.creeps);
  if (names.length === 0) {
    retreatByPair = Object.create(null);
    return;
  }
  var plan = getPlan();
  var targetRoomName = plan.targetRoom;
  var side = plan.entrySide || "left";
  var threshold = typeof plan.retreatThreshold === "number" ? plan.retreatThreshold : 0.65;
  var outDir = exitDirForSide(side);
  var inDir = oppositeDir(outDir);

  var all = [];
  var attackers = [];
  var healers = [];
  for (var i = 0; i < names.length; i++) {
    var c = Game.creeps[names[i]];
    if (c.spawning) continue;
    all.push(c);
    var prev = lastPosByCreep[c.name];
    var curKey = c.pos.roomName + ":" + c.pos.x + "," + c.pos.y;
    if (prev === curKey && c.fatigue === 0) stallByCreep[c.name] = (stallByCreep[c.name] || 0) + 1;
    else stallByCreep[c.name] = 0;
    lastPosByCreep[c.name] = curKey;

    if (c.getActiveBodyparts(ATTACK) > 0 || c.getActiveBodyparts(WORK) > 0) attackers.push(c);
    else healers.push(c);
  }
  if (all.length === 0) return;
  attackers.sort(function (a, b) { return a.name < b.name ? -1 : 1; });
  healers.sort(function (a, b) { return a.name < b.name ? -1 : 1; });

  var targetRoom = Game.rooms[targetRoomName];
  if (targetRoom && targetRoom.controller) {
    if (targetRoom.controller.safeMode > 0) safeModeUntilTick = Game.time + targetRoom.controller.safeMode;
    else safeModeUntilTick = 0;
  }
  var safeMode = Game.time < safeModeUntilTick;

  // Pair attackers and healers by (wave, idx); unassigned healers attach sequentially.
  var healerByPair = Object.create(null);
  var usedHealer = Object.create(null);
  var pairs = [];
  for (var hi = 0; hi < healers.length; hi++) {
    var pk = parsePairKey(healers[hi].name);
    if (pk && !healerByPair[pk]) healerByPair[pk] = healers[hi];
  }
  for (var ai = 0; ai < attackers.length; ai++) {
    var atk = attackers[ai];
    var apk = parsePairKey(atk.name);
    var h = (apk && healerByPair[apk]) || null;
    if (h) usedHealer[h.name] = 1;
    pairs.push({ key: apk || atk.name, attacker: atk, healer: h });
  }
  var pairIdx = 0;
  for (var uh = 0; uh < healers.length; uh++) {
    if (usedHealer[healers[uh].name]) continue;
    if (pairs.length > 0 && !pairs[pairIdx % pairs.length].healer) {
      pairs[pairIdx % pairs.length].healer = healers[uh];
      pairIdx++;
    } else {
      pairs.push({ key: healers[uh].name, attacker: null, healer: healers[uh] });
    }
  }

  // Update per-pair retreat flags.
  for (var p = 0; p < pairs.length; p++) {
    var pr = pairs[p];
    var members = [];
    if (pr.attacker) members.push(pr.attacker);
    if (pr.healer) members.push(pr.healer);
    var anyHurt = false;
    var anyLow = false;
    for (var mi = 0; mi < members.length; mi++) {
      if (members[mi].hits < members[mi].hitsMax) anyHurt = true;
      if (members[mi].hits < members[mi].hitsMax * threshold) anyLow = true;
    }
    if (anyLow || safeMode) retreatByPair[pr.key] = true;
    else if (!anyHurt && !safeMode) retreatByPair[pr.key] = false;
  }

  // Cross-pair healing: prioritize lowest-HP-ratio creep within range 1, else range 3, else pre-heal partner.
  var preHealDefault = pickTowerFocus(all);
  for (var ch = 0; ch < healers.length; ch++) {
    var hc = healers[ch];
    if (hc.getActiveBodyparts(HEAL) === 0) continue;
    var bestNear = null;
    var bestNearRatio = 1;
    var bestRanged = null;
    var bestRangedRatio = 1;
    for (var ti = 0; ti < all.length; ti++) {
      var cand = all[ti];
      if (cand.room.name !== hc.room.name || cand.hits >= cand.hitsMax) continue;
      var ratio = cand.hits / cand.hitsMax;
      var r = hc.pos.getRangeTo(cand);
      if (r <= 1 && (ratio < bestNearRatio || (ratio === bestNearRatio && (!bestNear || cand.id < bestNear.id)))) {
        bestNear = cand;
        bestNearRatio = ratio;
      } else if (r <= 3 && (ratio < bestRangedRatio || (ratio === bestRangedRatio && (!bestRanged || cand.id < bestRanged.id)))) {
        bestRanged = cand;
        bestRangedRatio = ratio;
      }
    }
    if (bestNear) hc.heal(bestNear);
    else if (bestRanged) hc.rangedHeal(bestRanged);
    else {
      var fallbackTgt = preHealDefault;
      for (var fp = 0; fp < pairs.length; fp++) {
        if (pairs[fp].healer === hc && pairs[fp].attacker && pairs[fp].attacker.room.name === hc.room.name) {
          fallbackTgt = pairs[fp].attacker;
          break;
        }
      }
      if (fallbackTgt && hc.pos.isNearTo(fallbackTgt)) hc.heal(fallbackTgt);
      else if (fallbackTgt && hc.pos.inRangeTo(fallbackTgt, 3)) hc.rangedHeal(fallbackTgt);
      else hc.heal(hc);
    }
  }

  var leadCreep = attackers[0] || all[0];
  var bestWaveNum = -1;
  var wavePool = attackers.length > 0 ? attackers : all;
  for (var wli = 0; wli < wavePool.length; wli++) {
    var wm = wavePool[wli].name.match(/_w(\d+)/);
    var wn = wm ? Number(wm[1]) : 0;
    if (wn >= bestWaveNum) {
      bestWaveNum = wn;
      leadCreep = wavePool[wli];
    }
  }
  var leadInfo = getTargetInfo(leadCreep.name, plan);
  var leadSide = leadInfo.side || side;
  var geom = targetRoom ? buildGeom(targetRoom, leadSide, plan.targetOrder) : null;
  var occupied = new Uint8Array(2500);
  if (targetRoom) {
    var allRoomCreeps = targetRoom.find(FIND_CREEPS);
    for (var oc = 0; oc < allRoomCreeps.length; oc++) {
      occupied[allRoomCreeps[oc].pos.y * 50 + allRoomCreeps[oc].pos.x] = 1;
    }
  }

  // Build ordered target list for active attackers using the newest wave's assigned target.
  var targetOrder = [];
  if (geom) {
    var tp = (leadInfo.x !== null && leadInfo.y !== null) ? leadInfo : (plan.targetPos || null);
    var refPos = (leadCreep && leadCreep.room.name === targetRoomName) ? leadCreep.pos : (tp || { x: 25, y: 25 });
    if (geom.reachableCores.length > 0) {
      geom.reachableCores.sort(function (a, b) {
        return a.prio - b.prio ||
          Math.max(Math.abs(a.obj.pos.x - refPos.x), Math.abs(a.obj.pos.y - refPos.y)) -
          Math.max(Math.abs(b.obj.pos.x - refPos.x), Math.abs(b.obj.pos.y - refPos.y)) ||
          (a.obj.id < b.obj.id ? -1 : 1);
      });
      for (var rci = 0; rci < geom.reachableCores.length; rci++) targetOrder.push(geom.reachableCores[rci].obj);
      for (var roi = 0; roi < geom.reachableOthers.length; roi++) targetOrder.push(geom.reachableOthers[roi].obj);
    } else if (geom.reachableBarriers.length > 0) {
      var primary = geom.reachableBarriers[0];
      if (tp) {
        var bestDist = 999;
        for (var pbi = 0; pbi < geom.reachableBarriers.length; pbi++) {
          var b = geom.reachableBarriers[pbi];
          var d = Math.max(Math.abs(b.pos.x - tp.x), Math.abs(b.pos.y - tp.y));
          if (d < bestDist || (d === bestDist && b.hits < primary.hits)) {
            bestDist = d;
            primary = b;
          }
        }
      } else {
        for (var pbi2 = 0; pbi2 < geom.reachableBarriers.length; pbi2++) {
          var b2 = geom.reachableBarriers[pbi2];
          if (b2.hits < primary.hits || (b2.hits === primary.hits &&
              Math.max(Math.abs(b2.pos.x - refPos.x), Math.abs(b2.pos.y - refPos.y)) <
              Math.max(Math.abs(primary.pos.x - refPos.x), Math.abs(primary.pos.y - refPos.y)))) {
            primary = b2;
          }
        }
      }
      targetOrder = geom.reachableBarriers.slice().sort(function (a, b) {
        var da = Math.max(Math.abs(a.pos.x - primary.pos.x), Math.abs(a.pos.y - primary.pos.y));
        var db = Math.max(Math.abs(b.pos.x - primary.pos.x), Math.abs(b.pos.y - primary.pos.y));
        return da - db || a.hits - b.hits || (a.id < b.id ? -1 : 1);
      });
    }
  }

  // Reserve a unique reachable adjacent stand slot per attacking creep.
  var reservedSlots = Object.create(null);
  var assignment = Object.create(null);
  if (geom && targetOrder.length > 0) {
    for (var ra = 0; ra < attackers.length; ra++) {
      var ac = attackers[ra];
      var chosen = null;
      for (var ti2 = 0; ti2 < targetOrder.length && !chosen; ti2++) {
        var tg = targetOrder[ti2];
        var bestSlot = null;
        var bestScore = 99999;
        for (var dy = -1; dy <= 1; dy++) {
          var sy = tg.pos.y + dy;
          if (sy < 1 || sy > 48) continue;
          for (var dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            var sx = tg.pos.x + dx;
            if (sx < 1 || sx > 48) continue;
            var sIdx = sy * 50 + sx;
            if (!geom.standable[sIdx] || !geom.outside[sIdx] || reservedSlots[sIdx]) continue;
            var sc = ac.room.name === targetRoomName
              ? Math.max(Math.abs(sx - ac.pos.x), Math.abs(sy - ac.pos.y))
              : (geom.distToExit[sIdx] >= 0 ? geom.distToExit[sIdx] : 100);
            if (sc < bestScore) {
              bestScore = sc;
              bestSlot = { x: sx, y: sy, idx: sIdx };
            }
          }
        }
        if (bestSlot) {
          chosen = { target: tg, slot: bestSlot };
          reservedSlots[bestSlot.idx] = ac.name;
        }
      }
      if (!chosen) {
        chosen = { target: targetOrder[0], slot: null };
      }
      assignment[ac.name] = chosen;
    }
  }

  // Opportunistic target lookup for an attacker blocked from its assigned slot.
  var findAdjacentAttackTarget = function (ac) {
    if (ac.getActiveBodyparts(ATTACK) > 0) {
      var nearHostiles = ac.pos.findInRange(FIND_HOSTILE_CREEPS, 1);
      if (nearHostiles.length > 0) return nearHostiles[0];
    }
    var nearStructs = ac.pos.findInRange(FIND_STRUCTURES, 1);
    var bestCore = null;
    var bestCorePr = 99;
    var bestB = null;
    for (var si = 0; si < nearStructs.length; si++) {
      var st = nearStructs[si];
      if (st.hits <= 0 || st.structureType === STRUCTURE_CONTROLLER) continue;
      if (st.my) continue;
      if (st.structureType === STRUCTURE_SPAWN || st.structureType === STRUCTURE_TOWER ||
          st.structureType === STRUCTURE_STORAGE || st.structureType === STRUCTURE_TERMINAL) {
        var pr = geom ? geom.corePrio(st.structureType) : 4;
        if (!bestCore || pr < bestCorePr || (pr === bestCorePr && st.hits < bestCore.hits)) {
          bestCore = st;
          bestCorePr = pr;
        }
        continue;
      }
      if (st.structureType === STRUCTURE_RAMPART || st.structureType === STRUCTURE_WALL || (st.owner && !st.my)) {
        if (!bestB || st.hits < bestB.hits) bestB = st;
      }
    }
    return bestCore || bestB;
  };

  var moveTowardExit = function (cr, exitSide) {
    var pOut = exitDirForSide(exitSide || leadSide);
    if (geom && exitSide === geom.side && stepByDistField(cr, geom, geom.distToExit, occupied)) return;
    cr.move(pOut);
  };

  // Drive attackers and healers pair-by-pair.
  for (var pi = 0; pi < pairs.length; pi++) {
    var pair = pairs[pi];
    var isRetreating = Boolean(retreatByPair[pair.key]);
    var a = pair.attacker;
    var h2 = pair.healer;
    var pRef = a || h2;
    var pSide = pRef ? (getTargetInfo(pRef.name, plan).side || side) : side;

    if (a) {
      if (isRetreating) {
        if (a.room.name === targetRoomName) moveTowardExit(a, pSide);
        else stepRetreatStaging(a, pSide, pi * 2);
      } else if (a.room.name !== targetRoomName || isOnBorder(a.pos)) {
        stepEnterTarget(a, targetRoomName, pSide, geom, occupied, pi * 2);
      } else {
        var asgn = assignment[a.name];
        var hasAtk = a.getActiveBodyparts(ATTACK) > 0;
        var hasWork = a.getActiveBodyparts(WORK) > 0;
        var didAttack = false;
        if (asgn && asgn.target) {
          if (a.pos.isNearTo(asgn.target)) {
            if (!hasAtk && hasWork) a.dismantle(asgn.target);
            else a.attack(asgn.target);
            didAttack = true;
          }
        }
        if (!didAttack) {
          var opp = findAdjacentAttackTarget(a);
          if (opp) {
            if (!hasAtk && hasWork) a.dismantle(opp);
            else a.attack(opp);
          }
        }
        if (asgn && asgn.slot && (a.pos.x !== asgn.slot.x || a.pos.y !== asgn.slot.y) && a.fatigue === 0) {
          var waitForHealer = h2 && h2.room.name === targetRoomName && !a.pos.inRangeTo(h2, 2) && (stallByCreep[a.name] || 0) < 2;
          if (!waitForHealer && geom) {
            var df = getDistField(geom, asgn.slot.x, asgn.slot.y);
            if (!stepByDistField(a, geom, df, occupied) || (stallByCreep[a.name] || 0) >= 1) {
              a.moveTo(asgn.slot.x, asgn.slot.y, { range: 0, reusePath: 0, maxRooms: 1, ignoreCreeps: false });
            }
          }
        }
      }
    }

    if (h2) {
      if (isRetreating) {
        if (h2.room.name === targetRoomName) moveTowardExit(h2, pSide);
        else stepRetreatStaging(h2, pSide, pi * 2 + 1);
      } else if (h2.room.name !== targetRoomName || isOnBorder(h2.pos)) {
        stepEnterTarget(h2, targetRoomName, pSide, geom, occupied, pi * 2 + 1);
      } else if (a && a.room.name === targetRoomName && geom && h2.fatigue === 0) {
        var hCurIdx = h2.pos.y * 50 + h2.pos.x;
        var standingOnReserved = Boolean(reservedSlots[hCurIdx]);
        var targetRef = assignment[a.name] && assignment[a.name].target;
        var distToA = h2.pos.getRangeTo(a);
        if (distToA > 1 || standingOnReserved) {
          var bestTile = null;
          var bestTileScore = -9999;
          for (var hdy = -1; hdy <= 1; hdy++) {
            var hny = a.pos.y + hdy;
            if (hny < 1 || hny > 48) continue;
            for (var hdx = -1; hdx <= 1; hdx++) {
              if (hdx === 0 && hdy === 0) continue;
              var hnx = a.pos.x + hdx;
              if (hnx < 1 || hnx > 48) continue;
              var hnIdx = hny * 50 + hnx;
              if (!geom.standable[hnIdx] || !geom.outside[hnIdx] || reservedSlots[hnIdx]) continue;
              if (occupied[hnIdx] && (hnx !== h2.pos.x || hny !== h2.pos.y)) continue;
              var scH = targetRef ? Math.max(Math.abs(hnx - targetRef.pos.x), Math.abs(hny - targetRef.pos.y)) * 2 : 0;
              scH -= Math.max(Math.abs(hnx - h2.pos.x), Math.abs(hny - h2.pos.y));
              if (scH > bestTileScore) {
                bestTileScore = scH;
                bestTile = { x: hnx, y: hny };
              }
            }
          }
          if (bestTile) {
            if (h2.pos.x !== bestTile.x || h2.pos.y !== bestTile.y) {
              var hdf = getDistField(geom, bestTile.x, bestTile.y);
              if (!stepByDistField(h2, geom, hdf, occupied) || (stallByCreep[h2.name] || 0) >= 1) {
                h2.moveTo(bestTile.x, bestTile.y, { range: 0, reusePath: 0, maxRooms: 1, ignoreCreeps: false });
              }
            }
          } else {
            h2.moveTo(a, { range: 1, reusePath: 0, maxRooms: 1, ignoreCreeps: false });
          }
        }
      }
    }
  }
};
