// sim/bots/raider-bot/main.js — Self-contained CommonJS opponent bot for `bot-arena`
// and VM isolation tests. Patches Creep.prototype._raiderTag intentionally to verify
// that VmSandboxDriver isolates bot prototype mutations completely.

Creep.prototype._raiderTag = "RAIDER_BOT_V1";

let bootCount = 0;

module.exports.loop = function () {
  bootCount++;
  if (!Memory.stats) Memory.stats = { ticks: 0, spawned: 0 };
  Memory.stats.ticks = bootCount;

  // Spawn simple attacker or harvester from every idle spawn
  for (const name in Game.spawns) {
    const sp = Game.spawns[name];
    if (sp.spawning) continue;
    const count = Object.keys(Game.creeps).length;
    if (count < 2 && sp.room.energyAvailable >= 200) {
      const res = sp.spawnCreep([WORK, CARRY, MOVE], `rwork_${Game.time}`, {
        memory: { role: "worker" },
      });
      if (res === OK) Memory.stats.spawned++;
    } else if (sp.room.energyAvailable >= 260) {
      const res = sp.spawnCreep([TOUGH, ATTACK, ATTACK, MOVE, MOVE], `ratk_${Game.time}`, {
        memory: { role: "raider" },
      });
      if (res === OK) Memory.stats.spawned++;
    }
  }

  for (const name in Game.creeps) {
    const creep = Game.creeps[name];
    if (creep.spawning) continue;
    const role = creep.memory.role || "raider";

    if (role === "worker") {
      if (creep.store.getFreeCapacity() > 0) {
        const src = creep.pos.findClosestByRange(FIND_SOURCES_ACTIVE);
        if (src && creep.harvest(src) === ERR_NOT_IN_RANGE) creep.moveTo(src);
      } else {
        const sp = creep.room.find(FIND_MY_SPAWNS)[0];
        if (sp && creep.transfer(sp, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) creep.moveTo(sp);
      }
      continue;
    }

    // Raider logic: attack nearest hostile creep or spawn/tower
    const hostile = creep.pos.findClosestByRange(FIND_HOSTILE_CREEPS);
    if (hostile) {
      if (creep.attack(hostile) === ERR_NOT_IN_RANGE) creep.moveTo(hostile);
      continue;
    }
    const targetStruct = creep.pos.findClosestByRange(FIND_HOSTILE_STRUCTURES, {
      filter: (s) => s.structureType !== STRUCTURE_CONTROLLER,
    });
    if (targetStruct) {
      if (creep.attack(targetStruct) === ERR_NOT_IN_RANGE) creep.moveTo(targetStruct);
    }
  }
};
