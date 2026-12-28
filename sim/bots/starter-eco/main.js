// sim/bots/starter-eco/main.js — Minimal deterministic starter bot for scenario examples and tests.
// Spawns up to 2 [WORK, CARRY, MOVE] workers, harvests energy, refills spawns/towers, and upgrades.
"use strict";

module.exports.loop = function () {
  var roomNames = Object.keys(Game.rooms).sort();
  for (var ri = 0; ri < roomNames.length; ri++) {
    var room = Game.rooms[roomNames[ri]];
    if (!room.controller || !room.controller.my) continue;

    var spawns = room.find(FIND_MY_SPAWNS).sort(function (a, b) { return a.name < b.name ? -1 : 1; });
    var myCreeps = room.find(FIND_MY_CREEPS);
    if (spawns.length > 0 && myCreeps.length < 2 && !spawns[0].spawning && room.energyAvailable >= 200) {
      spawns[0].spawnCreep([WORK, CARRY, MOVE], "w_" + room.name + "_" + Game.time);
    }

    var towers = room.find(FIND_MY_STRUCTURES, {
      filter: function (s) { return s.structureType === STRUCTURE_TOWER; },
    });
    var hostiles = room.find(FIND_HOSTILE_CREEPS);
    for (var ti = 0; ti < towers.length; ti++) {
      if (hostiles.length > 0) {
        towers[ti].attack(hostiles[0]);
      }
    }

    var sources = room.find(FIND_SOURCES).sort(function (a, b) { return a.id < b.id ? -1 : 1; });
    for (var ci = 0; ci < myCreeps.length; ci++) {
      var c = myCreeps[ci];
      if (c.spawning) continue;
      if (c.store.getFreeCapacity(RESOURCE_ENERGY) > 0 && !c.memory.working) {
        if (sources.length > 0) {
          var src = sources[ci % sources.length];
          if (c.harvest(src) === ERR_NOT_IN_RANGE) c.moveTo(src, { reusePath: 5 });
        }
      } else {
        c.memory.working = c.store.getUsedCapacity(RESOURCE_ENERGY) > 0;
        if (!c.memory.working) continue;
        var spawnNeed = spawns.find(function (s) { return s.store.getFreeCapacity(RESOURCE_ENERGY) > 0; });
        var towerNeed = towers.find(function (t) { return t.store.getFreeCapacity(RESOURCE_ENERGY) > 0; });
        var target = spawnNeed || towerNeed || room.controller;
        if (target === room.controller) {
          if (c.upgradeController(room.controller) === ERR_NOT_IN_RANGE) {
            c.moveTo(room.controller, { reusePath: 5 });
          }
        } else if (c.transfer(target, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) {
          c.moveTo(target, { reusePath: 5 });
        }
      }
    }
  }
  Memory.lastTick = Game.time;
};
