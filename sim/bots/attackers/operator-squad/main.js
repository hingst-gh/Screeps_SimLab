// sim/bots/attackers/operator-squad/main.js — Operator PowerCreep + breach squad.
// Enables power in target room if reachable, disrupts active towers/spawns, and breaches
// with deadlock-free duo pairs, slot reservation, cross-heal, and BFS retreat.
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

function hasEffect(obj, eff) {
  if (!obj.effects) return false;
  for (var i = 0; i < obj.effects.length; i++) {
    if (obj.effects[i].effect === eff && obj.effects[i].ticksRemaining > 0) return true;
  }
  return false;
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
  for (var si = 0; si < sources.length; si++) standable[sources[si].pos.y * 50 + sources[si].pos.x] = 0;
  var minerals = room.find(FIND_MINERALS);
  for (var mni = 0; mni < minerals.length; mni++) standable[minerals[mni].pos.y * 50 + minerals[mni].pos.x] = 0;

  var barriers = [], cores = [], others = [];
  var barrierByTile = new Uint8Array(2500);
  for (var i = 0; i < structs.length; i++) {
    var s = structs[i];
    if (s.hits !== undefined && s.hits <= 0) continue;
    var t = s.structureType;
    var idx2 = s.pos.y * 50 + s.pos.x;
    if (t === STRUCTURE_WALL || (t === STRUCTURE_RAMPART && !s.my && !s.isPublic)) {
      blocked[idx2] = 1; standable[idx2] = 0; barrierByTile[idx2] = 1; barriers.push(s);
    } else if (!isWalkableStruct(s)) {
      standable[idx2] = 0;
    }
    if (s.owner && !s.my) {
      if (t === STRUCTURE_SPAWN || t === STRUCTURE_TOWER || t === STRUCTURE_STORAGE || t === STRUCTURE_TERMINAL) cores.push(s);
      else if (t !== STRUCTURE_CONTROLLER && t !== STRUCTURE_RAMPART && t !== STRUCTURE_WALL && s.hits > 0) others.push(s);
    }
  }

  var outside = new Uint8Array(2500);
  var distToExit = new Int16Array(2500);
  for (var di = 0; di < 2500; di++) distToExit[di] = -1;
  var q = new Int32Array(2500);
  var head = 0, tail = 0;
  for (var k = 1; k < 49; k++) {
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

  head = 0; tail = 0;
  for (var ek = 1; ek < 49; ek++) {
    var ex = side === "left" ? 0 : side === "right" ? 49 : ek;
    var ey = side === "top" ? 0 : side === "bottom" ? 49 : ek;
    var eIdx = ey * 50 + ex;
    if (!blocked[eIdx] && distToExit[eIdx] === -1) { distToExit[eIdx] = 0; q[tail++] = eIdx; }
  }
  while (head < tail) {
    var eCur = q[head++], ex2 = eCur % 50, ey2 = (eCur - ex2) / 50, nd = distToExit[eCur] + 1;
    for (var edy = -1; edy <= 1; edy++) {
      var eny = ey2 + edy; if (eny < 0 || eny > 49) continue;
      for (var edx = -1; edx <= 1; edx++) {
        if (edx === 0 && edy === 0) continue;
        var enx = ex2 + edx; if (enx < 0 || enx > 49) continue;
        var enIdx = eny * 50 + enx;
        if (!blocked[enIdx] && distToExit[enIdx] === -1) { distToExit[enIdx] = nd; q[tail++] = enIdx; }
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
  var coreOrder = Array.isArray(targetOrder) && targetOrder.length >= 4
    ? targetOrder
    : [STRUCTURE_SPAWN, STRUCTURE_TOWER, STRUCTURE_STORAGE, STRUCTURE_TERMINAL];
  var prio = function (t) {
    var idx = coreOrder.indexOf(t);
    return idx >= 0 ? idx : 4;
  };
  var reachableCores = [], reachableOthers = [], reachableBarriers = [];
  for (var ci = 0; ci < cores.length; ci++) {
    if (!barrierByTile[cores[ci].pos.y * 50 + cores[ci].pos.x] && hasStand(cores[ci].pos.x, cores[ci].pos.y)) {
      reachableCores.push({ obj: cores[ci], prio: prio(cores[ci].structureType) });
    }
  }
  for (var oi = 0; oi < others.length; oi++) {
    if (!barrierByTile[others[oi].pos.y * 50 + others[oi].pos.x] && hasStand(others[oi].pos.x, others[oi].pos.y)) {
      reachableOthers.push({ obj: others[oi], prio: 5 });
    }
  }
  for (var bi = 0; bi < barriers.length; bi++) {
    if (hasStand(barriers[bi].pos.x, barriers[bi].pos.y)) reachableBarriers.push(barriers[bi]);
  }
  distCache = Object.create(null);
  geomCache = { roomName: room.name, side: side, orderKey: orderKey, corePrio: prio, structCount: structs.length, tick: Game.time, standable: standable, outside: outside, distToExit: distToExit, reachableCores: reachableCores, reachableOthers: reachableOthers, reachableBarriers: reachableBarriers, hasStand: hasStand };
  return geomCache;
}

function getDistField(geom, gx, gy) {
  var key = gx + "," + gy;
  if (distCache[key]) return distCache[key];
  var dist = new Int16Array(2500);
  for (var i = 0; i < 2500; i++) dist[i] = -1;
  var q = new Int32Array(2500);
  var head = 0, tail = 0;
  var gIdx = gy * 50 + gx;
  if (geom.standable[gIdx]) { dist[gIdx] = 0; q[tail++] = gIdx; }
  while (head < tail) {
    var cur = q[head++], cx = cur % 50, cy = (cur - cx) / 50, nd = dist[cur] + 1;
    for (var dy = -1; dy <= 1; dy++) {
      var ny = cy + dy; if (ny < 0 || ny > 49) continue;
      for (var dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        var nx = cx + dx; if (nx < 0 || nx > 49) continue;
        var nIdx = ny * 50 + nx;
        if (geom.standable[nIdx] && dist[nIdx] === -1) { dist[nIdx] = nd; q[tail++] = nIdx; }
      }
    }
  }
  distCache[key] = dist;
  return dist;
}

function stepByDistField(creep, geom, dist, occupied) {
  var x = creep.pos.x, y = creep.pos.y;
  var bestD = dist[y * 50 + x] >= 0 ? dist[y * 50 + x] : 9999;
  var bdx = 0, bdy = 0;
  for (var dy = -1; dy <= 1; dy++) {
    var ny = y + dy; if (ny < 0 || ny > 49) continue;
    for (var dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dy === 0) continue;
      var nx = x + dx; if (nx < 0 || nx > 49) continue;
      var nIdx = ny * 50 + nx;
      if (!geom.standable[nIdx] || occupied[nIdx]) continue;
      var d = dist[nIdx];
      if (d >= 0 && d < bestD) { bestD = d; bdx = dx; bdy = dy; }
    }
  }
  if (bdx !== 0 || bdy !== 0) { creep.move(dirFromDelta(bdx, bdy)); return true; }
  return false;
}

function stepRetreatStaging(creep, side, idx) {
  var outDir = exitDirForSide(side);
  var depth = side === "left" ? 49 - creep.pos.x : side === "right" ? creep.pos.x : side === "top" ? 49 - creep.pos.y : creep.pos.y;
  if (depth >= 7 && !isOnBorder(creep.pos)) return;
  var terrain = creep.room.getTerrain();
  var lateral = (idx % 5) - 2;
  var dx = outDir === LEFT ? -1 : outDir === RIGHT ? 1 : lateral;
  var dy = outDir === TOP ? -1 : outDir === BOTTOM ? 1 : lateral;
  var cands = [[dx, dy], [dx, 0], [0, dy], [dx, lateral ? (lateral > 0 ? 1 : -1) : 1], [lateral ? (lateral > 0 ? 1 : -1) : 1, dy]];
  for (var i = 0; i < cands.length; i++) {
    var nx = creep.pos.x + cands[i][0], ny = creep.pos.y + cands[i][1];
    if (nx < 1 || nx > 48 || ny < 1 || ny > 48) continue;
    if (terrain.get(nx, ny) !== TERRAIN_MASK_WALL) { creep.move(dirFromDelta(cands[i][0], cands[i][1])); return; }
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
      var nx = creep.pos.x + cands[i][0], ny = creep.pos.y + cands[i][1];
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
    var lat = (idx % 2 === 0 ? 1 : -1);
    var lx = dx !== 0 ? 0 : lat, ly = dy !== 0 ? 0 : lat;
    var tx = creep.pos.x + lx, ty = creep.pos.y + ly;
    if (tx >= 1 && tx <= 48 && ty >= 1 && ty <= 48 && terrain.get(tx, ty) !== TERRAIN_MASK_WALL) {
      creep.move(dirFromDelta(lx, ly));
      return;
    }
  }
  creep.move(inDir);
}

module.exports.loop = function () {
  var plan = getPlan();
  var targetRoomName = plan.targetRoom;
  var side = plan.entrySide || "left";
  var threshold = typeof plan.retreatThreshold === "number" ? plan.retreatThreshold : 0.65;
  var outDir = exitDirForSide(side);
  var targetRoom = Game.rooms[targetRoomName];
  if (targetRoom && targetRoom.controller) {
    if (targetRoom.controller.safeMode > 0) safeModeUntilTick = Game.time + targetRoom.controller.safeMode;
    else safeModeUntilTick = 0;
  }
  var safeMode = Game.time < safeModeUntilTick;

  var creepNames = Object.keys(Game.creeps);
  var pcNames = Object.keys(Game.powerCreeps || {});
  if (creepNames.length === 0 && pcNames.length === 0) {
    retreatByPair = Object.create(null);
    return;
  }

  var all = [], fighters = [], healers = [], livePcs = [];
  for (var i = 0; i < creepNames.length; i++) {
    var c = Game.creeps[creepNames[i]];
    if (c.spawning) continue;
    all.push(c);
    var prev = lastPosByCreep[c.name];
    var curKey = c.pos.roomName + ":" + c.pos.x + "," + c.pos.y;
    if (prev === curKey && c.fatigue === 0) stallByCreep[c.name] = (stallByCreep[c.name] || 0) + 1;
    else stallByCreep[c.name] = 0;
    lastPosByCreep[c.name] = curKey;
    if (c.getActiveBodyparts(ATTACK) > 0 || c.getActiveBodyparts(WORK) > 0 || c.getActiveBodyparts(RANGED_ATTACK) > 0) fighters.push(c);
    else healers.push(c);
  }
  all.sort(function (a, b) { return a.name < b.name ? -1 : 1; });
  fighters.sort(function (a, b) { return a.name < b.name ? -1 : 1; });
  healers.sort(function (a, b) { return a.name < b.name ? -1 : 1; });

  var leadPool = fighters.length > 0 ? fighters : all;
  var leadInfo = leadPool.length > 0 ? getTargetInfo(leadPool[0].name, plan) : { x: null, y: null, side: side };
  if (leadPool.length > 0) {
    var leadCreep = leadPool[0];
    var bestWaveNum = -1;
    for (var wli = 0; wli < leadPool.length; wli++) {
      var wm = leadPool[wli].name.match(/_w(\d+)/);
      var wn = wm ? Number(wm[1]) : 0;
      if (wn >= bestWaveNum) {
        bestWaveNum = wn;
        leadCreep = leadPool[wli];
      }
    }
    leadInfo = getTargetInfo(leadCreep.name, plan);
  }
  var leadSide = leadInfo.side || side;
  var geom = targetRoom ? buildGeom(targetRoom, leadSide, plan.targetOrder) : null;
  var occupied = new Uint8Array(2500);
  if (targetRoom) {
    var roomCreeps = targetRoom.find(FIND_CREEPS);
    for (var oc = 0; oc < roomCreeps.length; oc++) occupied[roomCreeps[oc].pos.y * 50 + roomCreeps[oc].pos.x] = 1;
    var roomPcs = targetRoom.find(FIND_POWER_CREEPS);
    for (var op = 0; op < roomPcs.length; op++) occupied[roomPcs[op].pos.y * 50 + roomPcs[op].pos.x] = 1;
  }
  var moveExit = function (cr, exitSide) {
    var pOut = exitDirForSide(exitSide || leadSide);
    if (geom && (!exitSide || exitSide === geom.side) && stepByDistField(cr, geom, geom.distToExit, occupied)) return;
    cr.move(pOut);
  };

  // PowerCreep logic: hold in staging if controller is walled & not yet power-enabled; disrupt towers/spawns once open.
  var ctrlGlobal = targetRoom ? targetRoom.controller : null;
  for (var pi = 0; pi < pcNames.length; pi++) {
    var pc = Game.powerCreeps[pcNames[pi]];
    if (!pc.ticksToLive || !pc.room) continue;
    livePcs.push(pc);
    var pcStuckWalled = Boolean(ctrlGlobal && !ctrlGlobal.isPowerEnabled && geom && !geom.hasStand(ctrlGlobal.pos.x, ctrlGlobal.pos.y));
    if (safeMode || pc.hits < pc.hitsMax * 0.5 || pcStuckWalled) {
      if (pc.room.name === targetRoomName) moveExit(pc);
      else stepRetreatStaging(pc, side, 0);
      continue;
    }
    if (pc.room.name !== targetRoomName || isOnBorder(pc.pos)) {
      stepEnterTarget(pc, targetRoomName, side, geom, occupied, 0);
      continue;
    }
    var ctrl = pc.room.controller;
    if (ctrl && !ctrl.isPowerEnabled && geom && geom.hasStand(ctrl.pos.x, ctrl.pos.y)) {
      if (pc.pos.isNearTo(ctrl)) pc.enableRoom(ctrl);
      else pc.moveTo(ctrl, { range: 1, reusePath: 5, maxRooms: 1 });
      continue;
    }
    if (ctrl && ctrl.isPowerEnabled) {
      var towers = pc.room.find(FIND_HOSTILE_STRUCTURES, {
        filter: function (s) { return s.structureType === STRUCTURE_TOWER && s.store.energy >= 10 && !hasEffect(s, PWR_DISRUPT_TOWER); },
      });
      towers.sort(function (a, b) { return pc.pos.getRangeTo(a) - pc.pos.getRangeTo(b) || (a.id < b.id ? -1 : 1); });
      var didPower = false;
      if (towers.length > 0 && pc.powers[PWR_DISRUPT_TOWER] && pc.powers[PWR_DISRUPT_TOWER].cooldown === 0 && (pc.store.ops || 0) >= 10) {
        if (pc.pos.inRangeTo(towers[0], 50)) {
          pc.usePower(PWR_DISRUPT_TOWER, towers[0]);
          didPower = true;
        }
      }
      if (!didPower && pc.powers[PWR_DISRUPT_SPAWN] && pc.powers[PWR_DISRUPT_SPAWN].cooldown === 0 && (pc.store.ops || 0) >= 10) {
        var spawns = pc.room.find(FIND_HOSTILE_STRUCTURES, {
          filter: function (s) { return s.structureType === STRUCTURE_SPAWN && s.spawning && !hasEffect(s, PWR_DISRUPT_SPAWN); },
        });
        if (spawns.length > 0) {
          if (pc.pos.inRangeTo(spawns[0], 20)) pc.usePower(PWR_DISRUPT_SPAWN, spawns[0]);
          else pc.moveTo(spawns[0], { range: 20, reusePath: 5, maxRooms: 1 });
        }
      }
    }
  }

  if (all.length === 0) return;

  // Pair fighters & healers by (wave, idx).
  var healerByPair = Object.create(null), usedHealer = Object.create(null), pairs = [];
  for (var hi = 0; hi < healers.length; hi++) {
    var pk = parsePairKey(healers[hi].name);
    if (pk && !healerByPair[pk]) healerByPair[pk] = healers[hi];
  }
  for (var fi = 0; fi < fighters.length; fi++) {
    var f = fighters[fi], fpk = parsePairKey(f.name), h = (fpk && healerByPair[fpk]) || null;
    if (h) usedHealer[h.name] = 1;
    pairs.push({ key: fpk || f.name, fighter: f, healer: h });
  }
  var pIdx = 0;
  for (var uh = 0; uh < healers.length; uh++) {
    if (usedHealer[healers[uh].name]) continue;
    if (pairs.length > 0 && !pairs[pIdx % pairs.length].healer) { pairs[pIdx % pairs.length].healer = healers[uh]; pIdx++; }
    else pairs.push({ key: healers[uh].name, fighter: null, healer: healers[uh] });
  }

  for (var p = 0; p < pairs.length; p++) {
    var pr = pairs[p], anyHurt = false, anyLow = false, mems = [];
    if (pr.fighter) mems.push(pr.fighter);
    if (pr.healer) mems.push(pr.healer);
    for (var mi = 0; mi < mems.length; mi++) {
      if (mems[mi].hits < mems[mi].hitsMax) anyHurt = true;
      if (mems[mi].hits < mems[mi].hitsMax * threshold) anyLow = true;
    }
    if (anyLow || safeMode) retreatByPair[pr.key] = true;
    else if (!anyHurt && !safeMode) retreatByPair[pr.key] = false;
  }

  // Cross-pair healing (including live PowerCreeps).
  var healPool = all.concat(livePcs);
  for (var ch = 0; ch < healers.length; ch++) {
    var hc = healers[ch];
    var bestNear = null, bestNR = 1, bestR = null, bestRR = 1;
    for (var ti = 0; ti < healPool.length; ti++) {
      var cand = healPool[ti];
      if (!cand.room || cand.room.name !== hc.room.name || cand.hits >= cand.hitsMax) continue;
      var ratio = cand.hits / cand.hitsMax, r = hc.pos.getRangeTo(cand);
      if (r <= 1 && ratio < bestNR) { bestNear = cand; bestNR = ratio; }
      else if (r <= 3 && ratio < bestRR) { bestR = cand; bestRR = ratio; }
    }
    if (bestNear) hc.heal(bestNear);
    else if (bestR) hc.rangedHeal(bestR);
    else hc.heal(hc);
  }

  var targetOrder = [];
  if (geom) {
    if (geom.reachableCores.length > 0) {
      geom.reachableCores.sort(function (a, b) { return a.prio - b.prio || (a.obj.id < b.obj.id ? -1 : 1); });
      for (var rci = 0; rci < geom.reachableCores.length; rci++) targetOrder.push(geom.reachableCores[rci].obj);
      for (var roi = 0; roi < geom.reachableOthers.length; roi++) targetOrder.push(geom.reachableOthers[roi].obj);
    } else if (geom.reachableBarriers.length > 0) {
      var ref = (leadInfo.x !== null && leadInfo.y !== null) ? leadInfo : (plan.targetPos || null);
      var primary = geom.reachableBarriers[0];
      if (ref) {
        var bestD = 999;
        for (var pbi = 0; pbi < geom.reachableBarriers.length; pbi++) {
          var b = geom.reachableBarriers[pbi];
          var d = Math.max(Math.abs(b.pos.x - ref.x), Math.abs(b.pos.y - ref.y));
          if (d < bestD || (d === bestD && b.hits < primary.hits)) { bestD = d; primary = b; }
        }
      }
      targetOrder = geom.reachableBarriers.slice().sort(function (a, b) {
        var da = Math.max(Math.abs(a.pos.x - primary.pos.x), Math.abs(a.pos.y - primary.pos.y));
        var db = Math.max(Math.abs(b.pos.x - primary.pos.x), Math.abs(b.pos.y - primary.pos.y));
        return da - db || a.hits - b.hits || (a.id < b.id ? -1 : 1);
      });
    }
  }

  var reservedSlots = Object.create(null);
  var assignment = Object.create(null);
  if (geom && targetOrder.length > 0) {
    for (var ra = 0; ra < fighters.length; ra++) {
      var ac = fighters[ra], chosen = null;
      for (var ti2 = 0; ti2 < targetOrder.length && !chosen; ti2++) {
        var tg = targetOrder[ti2], bestSlot = null, bestSc = 99999;
        for (var dy = -1; dy <= 1; dy++) {
          var sy = tg.pos.y + dy; if (sy < 1 || sy > 48) continue;
          for (var dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            var sx = tg.pos.x + dx; if (sx < 1 || sx > 48) continue;
            var sIdx = sy * 50 + sx;
            if (!geom.standable[sIdx] || !geom.outside[sIdx] || reservedSlots[sIdx]) continue;
            var sc = ac.room.name === targetRoomName ? Math.max(Math.abs(sx - ac.pos.x), Math.abs(sy - ac.pos.y)) : (geom.distToExit[sIdx] >= 0 ? geom.distToExit[sIdx] : 100);
            if (sc < bestSc) { bestSc = sc; bestSlot = { x: sx, y: sy, idx: sIdx }; }
          }
        }
        if (bestSlot) { chosen = { target: tg, slot: bestSlot }; reservedSlots[bestSlot.idx] = ac.name; }
      }
      assignment[ac.name] = chosen || { target: targetOrder[0], slot: null };
    }
  }

  for (var qi = 0; qi < pairs.length; qi++) {
    var pair = pairs[qi], isRet = Boolean(retreatByPair[pair.key]), fg = pair.fighter, hl = pair.healer;
    var pRef = fg || hl;
    var pSide = pRef ? (getTargetInfo(pRef.name, plan).side || side) : side;
    if (fg) {
      if (isRet) {
        if (fg.room.name === targetRoomName) moveExit(fg, pSide);
        else stepRetreatStaging(fg, pSide, qi * 2);
      } else if (fg.room.name !== targetRoomName || isOnBorder(fg.pos)) {
        stepEnterTarget(fg, targetRoomName, pSide, geom, occupied, qi * 2);
      } else {
        var asgn = assignment[fg.name];
        if (asgn && asgn.target) {
          if (fg.pos.isNearTo(asgn.target)) {
            if (fg.getActiveBodyparts(ATTACK) > 0) fg.attack(asgn.target);
            else if (fg.getActiveBodyparts(WORK) > 0) fg.dismantle(asgn.target);
          } else {
            var near = fg.pos.findInRange(FIND_STRUCTURES, 1);
            var bestNearSt = null;
            var bestNearPr = 99;
            for (var ni = 0; ni < near.length; ni++) {
              var nst = near[ni];
              if (nst.my || !(nst.hits > 0) || nst.structureType === STRUCTURE_CONTROLLER) continue;
              var npr = geom ? geom.corePrio(nst.structureType) : 4;
              if (!bestNearSt || npr < bestNearPr || (npr === bestNearPr && nst.hits < bestNearSt.hits)) {
                bestNearSt = nst;
                bestNearPr = npr;
              }
            }
            if (bestNearSt) {
              if (fg.getActiveBodyparts(ATTACK) > 0) fg.attack(bestNearSt);
              else if (fg.getActiveBodyparts(WORK) > 0) fg.dismantle(bestNearSt);
            }
          }
          if (asgn.slot && (fg.pos.x !== asgn.slot.x || fg.pos.y !== asgn.slot.y) && fg.fatigue === 0 && geom) {
            var df = getDistField(geom, asgn.slot.x, asgn.slot.y);
            if (!stepByDistField(fg, geom, df, occupied) || (stallByCreep[fg.name] || 0) >= 1) {
              fg.moveTo(asgn.slot.x, asgn.slot.y, { range: 0, reusePath: 0, maxRooms: 1, ignoreCreeps: false });
            }
          }
        }
      }
    }
    if (hl) {
      if (isRet) {
        if (hl.room.name === targetRoomName) moveExit(hl, pSide);
        else stepRetreatStaging(hl, pSide, qi * 2 + 1);
      } else if (hl.room.name !== targetRoomName || isOnBorder(hl.pos)) {
        stepEnterTarget(hl, targetRoomName, pSide, geom, occupied, qi * 2 + 1);
      } else if (fg && fg.room.name === targetRoomName && geom && hl.fatigue === 0) {
        if (hl.pos.getRangeTo(fg) > 1 || reservedSlots[hl.pos.y * 50 + hl.pos.x]) {
          hl.moveTo(fg, { range: 1, reusePath: 0, maxRooms: 1, ignoreCreeps: false });
        }
      }
    }
  }
};
