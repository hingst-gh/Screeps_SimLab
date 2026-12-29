// sim/engine/roomActivity.ts — Conservative active-room detection for idleRoomFastPath.
// Guarantees zero rule diffs by marking any room active if anything dynamic can happen in it.

import { getAdjacentRoomName } from "./coords.ts";
import type { WorldState } from "./worldState.ts";

interface RoomActivityCache {
  hasStaticWatchers: Set<string>;
}

const activityCache = new WeakMap<WorldState, RoomActivityCache>();

export function invalidateRoomActivity(world: WorldState): void {
  activityCache.delete(world);
}

function getStaticWatchers(world: WorldState): Set<string> {
  let cached = activityCache.get(world);
  if (cached) return cached.hasStaticWatchers;
  const set = new Set<string>();
  if (world.config.enableKeepers) {
    for (const id in world.structures) {
      const s = world.structures[id];
      if (s.structureType === "keeperLair") set.add(s.pos.roomName);
    }
  }
  if (world.config.enableInvaders) {
    for (const id in world.structures) {
      const s = world.structures[id];
      if (s.structureType === "invaderCore") set.add(s.pos.roomName);
    }
  }
  cached = { hasStaticWatchers: set };
  activityCache.set(world, cached);
  return set;
}

export function computeActiveRooms(world: WorldState): Set<string> {
  const active = new Set<string>();
  const staticWatchers = getStaticWatchers(world);
  for (const rn of staticWatchers) {
    if (world.rooms[rn]) active.add(rn);
  }

  for (const rn in world.rooms) {
    const r = world.rooms[rn];
    if (world.config.enableInvaders && r.harvestedEnergyTotal > 0) {
      active.add(rn);
    }
  }

  for (const id in world.creeps) {
    const c = world.creeps[id];
    const rn = c.pos.roomName;
    active.add(rn);
    if (c.pos.x === 0) {
      const adj = getAdjacentRoomName(rn, 7);
      if (adj && world.rooms[adj]) active.add(adj);
    } else if (c.pos.x === 49) {
      const adj = getAdjacentRoomName(rn, 3);
      if (adj && world.rooms[adj]) active.add(adj);
    }
    if (c.pos.y === 0) {
      const adj = getAdjacentRoomName(rn, 1);
      if (adj && world.rooms[adj]) active.add(adj);
    } else if (c.pos.y === 49) {
      const adj = getAdjacentRoomName(rn, 5);
      if (adj && world.rooms[adj]) active.add(adj);
    }
  }

  for (const id in world.powerCreeps) {
    const pc = world.powerCreeps[id];
    if (!pc.pos) continue;
    const rn = pc.pos.roomName;
    active.add(rn);
    if (pc.pos.x === 0 || pc.pos.x === 49 || pc.pos.y === 0 || pc.pos.y === 49) {
      for (const dir of [1, 3, 5, 7]) {
        const adj = getAdjacentRoomName(rn, dir);
        if (adj && world.rooms[adj]) active.add(adj);
      }
    }
  }

  for (const id in world.flags) active.add(world.flags[id].pos.roomName);
  for (const id in world.constructionSites) active.add(world.constructionSites[id].pos.roomName);
  for (const id in world.resources) active.add(world.resources[id].pos.roomName);
  for (const id in world.tombstones) active.add(world.tombstones[id].pos.roomName);
  for (const id in world.ruins) active.add(world.ruins[id].pos.roomName);
  for (const id in world.nukes) {
    const n = world.nukes[id];
    active.add(n.pos.roomName);
    if (n.launchRoomName && world.rooms[n.launchRoomName]) active.add(n.launchRoomName);
  }

  for (let i = 0; i < world.intents.length; i++) {
    const it = world.intents[i];
    if (it.actorId) {
      const s = world.structures[it.actorId];
      if (s) active.add(s.pos.roomName);
      const c = world.creeps[it.actorId];
      if (c) active.add(c.pos.roomName);
      const pc = world.powerCreeps[it.actorId];
      if (pc?.pos) active.add(pc.pos.roomName);
    }
    const args = it.args;
    if (args) {
      if (it.kind === "terminal_send" && typeof args.destination === "string" && world.rooms[args.destination]) {
        active.add(args.destination);
      } else if (it.kind === "launch_nuke" && typeof args.roomName === "string" && world.rooms[args.roomName]) {
        active.add(args.roomName);
      } else if (it.kind === "observe_room" && typeof args.roomName === "string" && world.rooms[args.roomName]) {
        active.add(args.roomName);
      } else if (typeof args.roomName === "string" && world.rooms[args.roomName]) {
        active.add(args.roomName);
      }
    }
  }

  const decayOn = world.config.enableDecay;
  const keepersOn = world.config.enableKeepers;
  const invadersOn = world.config.enableInvaders;
  for (const id in world.structures) {
    const s = world.structures[id];
    const rn = s.pos.roomName;
    if (active.has(rn)) continue;
    if (
      s.ownerId ||
      s.spawning ||
      (s.cooldown ?? 0) > 0 ||
      (s.effects && s.effects.length > 0) ||
      (s.structureType === "controller" &&
        (s.ownerId ||
          s.reservation ||
          (s.safeMode ?? 0) > 0 ||
          (s.safeModeCooldown ?? 0) > 0 ||
          (s.upgradeBlocked ?? 0) > 0)) ||
      (keepersOn && s.structureType === "keeperLair") ||
      (invadersOn && s.structureType === "invaderCore") ||
      s.ticksToDeploy !== undefined ||
      (decayOn &&
        (s.structureType === "road" ||
          s.structureType === "container" ||
          s.structureType === "rampart" ||
          s.structureType === "powerBank" ||
          s.structureType === "portal"))
    ) {
      active.add(rn);
    }
  }

  for (const id in world.sources) {
    const s = world.sources[id];
    const rn = s.pos.roomName;
    if (active.has(rn)) continue;
    if (s.energy < s.energyCapacity || s.regenActive || (s.effects && s.effects.length > 0)) {
      active.add(rn);
    }
  }
  for (const id in world.minerals) {
    const m = world.minerals[id];
    const rn = m.pos.roomName;
    if (active.has(rn)) continue;
    if (m.mineralAmount <= 0 || m.regenActive || (m.effects && m.effects.length > 0)) {
      active.add(rn);
    }
  }
  for (const id in world.deposits) {
    const d = world.deposits[id];
    const rn = d.pos.roomName;
    if (active.has(rn)) continue;
    if (d.harvested > 0 || d.cooldown > 0 || (d.ticksToDecay ?? 0) > 0) {
      active.add(rn);
    }
  }

  return active;
}
