// sim/maps/reachability.ts — Shared 8-connected border flood-fill for outside vs interior tiles.
// Single source of truth used by scripted spawning (events.ts), interior breach & guard
// tracking (matchRunner.ts), and weak-point scoring (weakPoint.ts).

import { isFriendly, type WorldState } from "../engine/worldState.ts";
import { decodeTerrain, type RoomBlueprint } from "./mapGenerator.ts";

export interface BarrierLike {
  structureType: string;
  x: number;
  y: number;
  ownerId?: string;
  isPublic?: boolean;
  hits?: number;
}

export interface RoomReachability {
  blocked: Uint8Array;
  outside: Uint8Array;
  interior: Uint8Array;
  hasInterior: boolean;
}

export function computeReachabilityFromGrid(
  terrain: Uint8Array,
  structures: Iterable<BarrierLike>,
  isBarrierRampart: (s: BarrierLike) => boolean,
): RoomReachability {
  const blocked = new Uint8Array(2500);
  for (let i = 0; i < 2500; i++) {
    if ((terrain[i] & 1) !== 0) blocked[i] = 1;
  }
  for (const s of structures) {
    if (s.x < 0 || s.x >= 50 || s.y < 0 || s.y >= 50) continue;
    if (s.hits !== undefined && s.hits <= 0) continue;
    if (s.structureType === "constructedWall" || (s.structureType === "rampart" && isBarrierRampart(s))) {
      blocked[s.y * 50 + s.x] = 1;
    }
  }

  const outside = new Uint8Array(2500);
  const queue = new Int32Array(2500);
  let head = 0;
  let tail = 0;
  const push = (x: number, y: number) => {
    const idx = y * 50 + x;
    if (blocked[idx] || outside[idx]) return;
    outside[idx] = 1;
    queue[tail++] = idx;
  };
  for (let i = 0; i < 50; i++) {
    push(i, 0);
    push(i, 49);
    push(0, i);
    push(49, i);
  }
  if (tail === 0) {
    for (let i = 1; i < 49; i++) {
      push(i, 1);
      push(i, 48);
      push(1, i);
      push(48, i);
    }
  }
  while (head < tail) {
    const idx = queue[head++];
    const x = idx % 50;
    const y = (idx - x) / 50;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = y + dy;
      if (ny < 0 || ny >= 50) continue;
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx;
        if (nx < 0 || nx >= 50) continue;
        const nIdx = ny * 50 + nx;
        if (!blocked[nIdx] && !outside[nIdx]) {
          outside[nIdx] = 1;
          queue[tail++] = nIdx;
        }
      }
    }
  }

  const interior = new Uint8Array(2500);
  let hasInterior = false;
  for (let i = 0; i < 2500; i++) {
    if (!blocked[i] && !outside[i]) {
      interior[i] = 1;
      hasInterior = true;
    }
  }
  if (!hasInterior) interior.fill(0);
  return { blocked, outside, interior, hasInterior };
}

function collectWorldRoomBarriers(world: WorldState, roomName: string): BarrierLike[] {
  const out: BarrierLike[] = [];
  for (const id in world.structures) {
    const s = world.structures[id];
    if (s.pos.roomName !== roomName) continue;
    if (s.structureType !== "constructedWall" && s.structureType !== "rampart") continue;
    out.push({
      structureType: s.structureType,
      x: s.pos.x,
      y: s.pos.y,
      ownerId: s.ownerId,
      isPublic: s.isPublic,
      hits: s.hits,
    });
  }
  return out;
}

export function computeOutsideReachableForWorld(
  world: WorldState,
  roomName: string,
  ownerId: string,
): RoomReachability {
  const room = world.rooms[roomName];
  if (!room) {
    return {
      blocked: new Uint8Array(2500).fill(1),
      outside: new Uint8Array(2500),
      interior: new Uint8Array(2500),
      hasInterior: false,
    };
  }
  return computeReachabilityFromGrid(
    room.terrain,
    collectWorldRoomBarriers(world, roomName),
    (s) => !s.isPublic && (!s.ownerId || !isFriendly(world, ownerId, s.ownerId)),
  );
}

export function computeDefenderInteriorMask(
  world: WorldState,
  roomName: string,
  defenderId: string,
): RoomReachability {
  const room = world.rooms[roomName];
  if (!room) {
    return {
      blocked: new Uint8Array(2500).fill(1),
      outside: new Uint8Array(2500),
      interior: new Uint8Array(2500),
      hasInterior: false,
    };
  }
  return computeReachabilityFromGrid(
    room.terrain,
    collectWorldRoomBarriers(world, roomName),
    (s) => s.ownerId === defenderId,
  );
}

export function computeOutsideReachableForBlueprint(
  roomBp: RoomBlueprint,
  defenderId: string,
): RoomReachability {
  const terrain = decodeTerrain(roomBp.terrainEncoded);
  const barriers: BarrierLike[] = [];
  for (const s of roomBp.structures ?? []) {
    if (s.structureType !== "constructedWall" && s.structureType !== "rampart") continue;
    barriers.push({
      structureType: s.structureType,
      x: s.x,
      y: s.y,
      ownerId: s.ownerId,
      isPublic: s.isPublic,
      hits: s.hits,
    });
  }
  return computeReachabilityFromGrid(
    terrain,
    barriers,
    (s) => s.ownerId === defenderId && !s.isPublic,
  );
}
