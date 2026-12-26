// sim/maps/mapGenerator.ts — Deterministic room generators & reusable base blueprints.

import { createPrng } from "../engine/prng.ts";
import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import { classifyRoomType, getAdjacentRoomName } from "../engine/coords.ts";
import {
  ensureRoom,
  getStructureMaxHits,
  getStructureStoreCapacity,
  type WorldState,
} from "../engine/worldState.ts";

export interface BlueprintStructure {
  structureType: string;
  x: number;
  y: number;
  ownerId?: string;
  hits?: number;
  hitsMax?: number;
  store?: Record<string, number>;
  level?: number;
  name?: string;
  isPublic?: boolean;
  power?: number;
  ticksToSpawn?: number;
  destination?: { x: number; y: number; roomName: string };
}

export interface RoomBlueprint {
  roomName: string;
  roomType: "normal" | "highway" | "sk" | "center";
  terrainEncoded: string; // 2500 chars of '0' (plain), '1' (wall), '2' (swamp), '3' (wall+swamp)
  sources: Array<{ x: number; y: number; energyCapacity: number }>;
  minerals: Array<{ x: number; y: number; mineralType: string; mineralAmount: number; density: number }>;
  deposits?: Array<{ x: number; y: number; depositType: string }>;
  structures: BlueprintStructure[];
}

export function encodeTerrain(terrain: Uint8Array): string {
  let out = "";
  for (let i = 0; i < 2500; i++) out += String(terrain[i] & 3);
  return out;
}

export function decodeTerrain(encoded: string): Uint8Array {
  const buf = new Uint8Array(2500);
  for (let i = 0; i < Math.min(2500, encoded.length); i++) {
    const ch = encoded.charCodeAt(i) - 48;
    buf[i] = ch >= 0 && ch <= 3 ? ch : 0;
  }
  return buf;
}

function generateProceduralTerrain(seed: number, openExits = { top: true, right: true, bottom: true, left: true }): Uint8Array {
  const rng = createPrng(seed);
  const t = new Uint8Array(2500);

  // Border walls with clean exit openings matching Screeps room layouts
  for (let i = 0; i < 50; i++) {
    const isEdge = i < 12 || i > 37;
    if (isEdge || !openExits.top) t[0 * 50 + i] = 1;
    if (isEdge || !openExits.bottom) t[49 * 50 + i] = 1;
    if (isEdge || !openExits.left) t[i * 50 + 0] = 1;
    if (isEdge || !openExits.right) t[i * 50 + 49] = 1;
  }

  // Smooth cellular wall & swamp blobs (avoiding borders and center 14..36 arena)
  const blobs = 10 + Math.floor(rng() * 8);
  for (let b = 0; b < blobs; b++) {
    const cx = 6 + Math.floor(rng() * 38);
    const cy = 6 + Math.floor(rng() * 38);
    const isWall = rng() < 0.62;
    const rx = 2 + Math.floor(rng() * 4);
    const ry = 2 + Math.floor(rng() * 4);
    for (let y = Math.max(2, cy - ry); y <= Math.min(47, cy + ry); y++) {
      for (let x = Math.max(2, cx - rx); x <= Math.min(47, cx + rx); x++) {
        // Keep central bunker zone clear
        if (x >= 15 && x <= 34 && y >= 15 && y <= 34) continue;
        const d = ((x - cx) * (x - cx)) / (rx * rx) + ((y - cy) * (y - cy)) / (ry * ry);
        if (d <= 0.9 + rng() * 0.35) {
          if (isWall) t[y * 50 + x] = 1;
          else if ((t[y * 50 + x] & 1) === 0) t[y * 50 + x] = 2;
        }
      }
    }
  }

  // Carve guaranteed walkable corridors from center to all 4 exit midpoints
  const carveLine = (x1: number, y1: number, x2: number, y2: number) => {
    let x = x1;
    let y = y1;
    while (x !== x2 || y !== y2) {
      if (t[y * 50 + x] & 1) t[y * 50 + x] = 0;
      if (x + 1 < 49 && (t[y * 50 + x + 1] & 1)) t[y * 50 + x + 1] = 0;
      if (y + 1 < 49 && (t[(y + 1) * 50 + x] & 1)) t[(y + 1) * 50 + x] = 0;
      if (x < x2) x++;
      else if (x > x2) x--;
      if (y < y2) y++;
      else if (y > y2) y--;
    }
  };
  carveLine(25, 25, 25, 2);
  carveLine(25, 25, 25, 47);
  carveLine(25, 25, 2, 25);
  carveLine(25, 25, 47, 25);

  return t;
}

const MINERALS = ["H", "O", "U", "L", "K", "Z", "X"];

function findWalkableNear(terrain: Uint8Array, tx: number, ty: number): { x: number; y: number } {
  for (let r = 0; r <= 6; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const x = Math.min(46, Math.max(3, tx + dx));
        const y = Math.min(46, Math.max(3, ty + dy));
        if ((terrain[y * 50 + x] & 1) === 0) return { x, y };
      }
    }
  }
  return { x: tx, y: ty };
}

export function generateStandardRoom(roomName: string, seed: number, ownerId?: string, rcl = 1): RoomBlueprint {
  const rng = createPrng(seed);
  const terrain = generateProceduralTerrain(seed);
  const s1 = findWalkableNear(terrain, 12 + Math.floor(rng() * 5), 14 + Math.floor(rng() * 6));
  const s2 = findWalkableNear(terrain, 32 + Math.floor(rng() * 5), 30 + Math.floor(rng() * 6));
  const ctrl = findWalkableNear(terrain, 25, 13);
  const minPos = findWalkableNear(terrain, 38, 13);
  const spPos = findWalkableNear(terrain, 22, 25);
  const mineralType = MINERALS[Math.floor(rng() * MINERALS.length)];

  const structures: BlueprintStructure[] = [
    { structureType: "controller", x: ctrl.x, y: ctrl.y, ownerId, level: ownerId ? rcl : 0 },
  ];
  if (ownerId) {
    structures.push({
      structureType: "spawn",
      x: spPos.x,
      y: spPos.y,
      ownerId,
      name: `Spawn_${roomName}`,
      store: { energy: 300 },
    });
  }

  return {
    roomName,
    roomType: "normal",
    terrainEncoded: encodeTerrain(terrain),
    sources: [
      { x: s1.x, y: s1.y, energyCapacity: ownerId ? 3000 : 1500 },
      { x: s2.x, y: s2.y, energyCapacity: ownerId ? 3000 : 1500 },
    ],
    minerals: [{ x: minPos.x, y: minPos.y, mineralType, mineralAmount: 35000, density: 2 }],
    structures,
  };
}

export function generateRemoteRoom(roomName: string, seed: number): RoomBlueprint {
  return generateStandardRoom(roomName, seed, undefined, 0);
}

export function generateKeeperRoom(roomName: string, seed: number): RoomBlueprint {
  const rng = createPrng(seed);
  const terrain = generateProceduralTerrain(seed);
  const anchorPoints = [
    { x: 14, y: 14 },
    { x: 35, y: 14 },
    { x: 14, y: 35 },
  ];
  const sources = anchorPoints.map((a) => {
    const p = findWalkableNear(terrain, a.x, a.y);
    return { x: p.x, y: p.y, energyCapacity: C.SOURCE_ENERGY_KEEPER_CAPACITY };
  });
  const mp = findWalkableNear(terrain, 35, 35);
  const mineralType = MINERALS[Math.floor(rng() * MINERALS.length)];
  const structures: BlueprintStructure[] = [];

  for (const s of sources) {
    const lp = findWalkableNear(terrain, s.x + 2, s.y + 1);
    structures.push({ structureType: "keeperLair", x: lp.x, y: lp.y, ownerId: "Source Keeper", ticksToSpawn: 1 });
    structures.push({ structureType: "container", x: Math.min(47, s.x + 1), y: s.y, store: { energy: 0 } });
  }
  const ml = findWalkableNear(terrain, mp.x - 2, mp.y - 1);
  structures.push({ structureType: "keeperLair", x: ml.x, y: ml.y, ownerId: "Source Keeper", ticksToSpawn: 1 });
  structures.push({ structureType: "extractor", x: mp.x, y: mp.y });

  return {
    roomName,
    roomType: "sk",
    terrainEncoded: encodeTerrain(terrain),
    sources,
    minerals: [{ x: mp.x, y: mp.y, mineralType, mineralAmount: 50000, density: 3 }],
    structures,
  };
}

export function generateCenterStrongholdRoom(roomName: string, seed: number, level = 2): RoomBlueprint {
  const bp = generateKeeperRoom(roomName, seed);
  bp.roomType = "center";
  bp.structures.push({
    structureType: "invaderCore",
    x: 25,
    y: 25,
    ownerId: "Invader",
    level,
    hits: C.INVADER_CORE_HITS,
    hitsMax: C.INVADER_CORE_HITS,
  });
  const rHits = C.STRONGHOLD_RAMPART_HITS[level] ?? 100000;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      bp.structures.push({
        structureType: "rampart",
        x: 25 + dx,
        y: 25 + dy,
        ownerId: "Invader",
        hits: rHits,
        hitsMax: C.RAMPART_HITS_MAX[8],
      });
    }
  }
  return bp;
}

export function generateHighwayRoom(roomName: string, seed: number, portalDest?: { x: number; y: number; roomName: string }): RoomBlueprint {
  const terrain = generateProceduralTerrain(seed);
  const structures: BlueprintStructure[] = [
    {
      structureType: "powerBank",
      x: 24,
      y: 24,
      hits: C.POWER_BANK_HITS,
      hitsMax: C.POWER_BANK_HITS,
      power: 5000,
    },
  ];
  if (portalDest) {
    structures.push({ structureType: "portal", x: 30, y: 20, destination: portalDest });
  }
  return {
    roomName,
    roomType: "highway",
    terrainEncoded: encodeTerrain(terrain),
    sources: [],
    minerals: [],
    deposits: [{ x: 18, y: 30, depositType: "metal" }],
    structures,
  };
}

export function buildFortifiedBaseBlueprint(opts: {
  roomName: string;
  ownerId?: string;
  rcl: number;
  wallHits: number;
  storageEnergy?: number;
  towerEnergy?: number;
  seed?: number;
}): RoomBlueprint {
  const ownerId = opts.ownerId ?? "blue";
  const seed = opts.seed ?? 101;
  const terrain = generateProceduralTerrain(seed);
  const cx = 20;
  const cy = 20;
  const structures: BlueprintStructure[] = [];

  // Clear central 13x13 bunker footprint
  for (let y = cy - 6; y <= cy + 6; y++) {
    for (let x = cx - 6; x <= cx + 6; x++) {
      terrain[y * 50 + x] = 0;
    }
  }

  structures.push({ structureType: "controller", x: 32, y: 14, ownerId, level: opts.rcl });
  structures.push({ structureType: "rampart", x: 32, y: 14, ownerId, hits: opts.wallHits });

  const spawnCount = opts.rcl >= 8 ? 3 : opts.rcl >= 7 ? 2 : 1;
  const spawnCoords = [
    [cx - 1, cy - 1],
    [cx + 1, cy - 1],
    [cx, cy + 1],
  ];
  for (let i = 0; i < spawnCount; i++) {
    structures.push({
      structureType: "spawn",
      x: spawnCoords[i][0],
      y: spawnCoords[i][1],
      ownerId,
      name: `Spawn${i + 1}`,
      store: { energy: 300 },
    });
  }

  const towerCount = C.CONTROLLER_STRUCTURES.tower[opts.rcl] ?? 1;
  const towerOffsets = [
    [0, -2], [-2, 0], [2, 0], [0, 2], [-2, -2], [2, 2],
  ];
  const towerEnergy = opts.towerEnergy ?? 1000;
  for (let i = 0; i < towerCount; i++) {
    const [dx, dy] = towerOffsets[i];
    structures.push({
      structureType: "tower",
      x: cx + dx,
      y: cy + dy,
      ownerId,
      store: { energy: towerEnergy },
    });
  }

  if (opts.rcl >= 4) {
    structures.push({
      structureType: "storage",
      x: cx,
      y: cy,
      ownerId,
      store: { energy: opts.storageEnergy ?? 250_000 },
    });
  }
  if (opts.rcl >= 6) {
    structures.push({
      structureType: "terminal",
      x: cx + 1,
      y: cy,
      ownerId,
      store: { energy: 50_000, H: 10_000, O: 10_000 },
    });
    structures.push({ structureType: "lab", x: cx + 2, y: cy + 2, ownerId, store: { energy: 2000, H: 1000 } });
    structures.push({ structureType: "lab", x: cx + 3, y: cy + 2, ownerId, store: { energy: 2000, O: 1000 } });
    structures.push({ structureType: "lab", x: cx + 2, y: cy + 3, ownerId, store: { energy: 2000 } });
  }
  if (opts.rcl >= 5) {
    structures.push({ structureType: "link", x: cx - 1, y: cy, ownerId, store: { energy: 800 } });
  }

  const extCount = Math.min(20, C.CONTROLLER_STRUCTURES.extension[opts.rcl] ?? 5);
  const extCap = C.EXTENSION_ENERGY_CAPACITY[opts.rcl] ?? 50;
  let placed = 0;
  for (let dy = -3; dy <= 3 && placed < extCount; dy++) {
    for (let dx = -3; dx <= 3 && placed < extCount; dx++) {
      if (Math.abs(dx) <= 1 && Math.abs(dy) <= 1) continue;
      const x = cx + dx;
      const y = cy + dy;
      if (structures.some((s) => s.x === x && s.y === y)) continue;
      structures.push({ structureType: "extension", x, y, ownerId, store: { energy: extCap } });
      placed++;
    }
  }

  // Rampart + wall perimeter ring at radius 5
  const r = 5;
  for (let i = -r; i <= r; i++) {
    const ringPoints = [
      [cx + i, cy - r],
      [cx + i, cy + r],
      [cx - r, cy + i],
      [cx + r, cy + i],
    ];
    for (const [x, y] of ringPoints) {
      if (structures.some((s) => s.x === x && s.y === y && (s.structureType === "rampart" || s.structureType === "constructedWall"))) continue;
      const isCorner = Math.abs(x - cx) === r && Math.abs(y - cy) === r;
      const useRampart = (Math.abs(x - cx) + Math.abs(y - cy)) % 2 === 0 || !isCorner;
      structures.push({
        structureType: useRampart ? "rampart" : "constructedWall",
        x,
        y,
        ownerId: useRampart ? ownerId : undefined,
        hits: opts.wallHits,
        hitsMax: useRampart ? C.RAMPART_HITS_MAX[Math.max(2, opts.rcl)] : C.WALL_HITS_MAX,
      });
    }
  }

  // Interior roads for fast defender movement
  for (let i = -4; i <= 4; i++) {
    if (!structures.some((s) => s.x === cx + i && s.y === cy + i)) {
      structures.push({ structureType: "road", x: cx + i, y: cy + i });
    }
  }

  return {
    roomName: opts.roomName,
    roomType: "normal",
    terrainEncoded: encodeTerrain(terrain),
    sources: [
      { x: 10, y: 12, energyCapacity: 3000 },
      { x: 12, y: 34, energyCapacity: 3000 },
    ],
    minerals: [{ x: 38, y: 34, mineralType: "U", mineralAmount: 40000, density: 2 }],
    structures,
  };
}

export function generateMultiRoomSector(centerRoom: string, seed: number): RoomBlueprint[] {
  const out: RoomBlueprint[] = [generateStandardRoom(centerRoom, seed, "blue", 3)];
  const right = getAdjacentRoomName(centerRoom, 3);
  if (right) out.push(generateStandardRoom(right, seed + 17, "red", 3));
  const top = getAdjacentRoomName(centerRoom, 1);
  if (top) out.push(generateRemoteRoom(top, seed + 31));
  return out;
}

export function loadRoomBlueprint(world: WorldState, bp: RoomBlueprint): void {
  const terrain = decodeTerrain(bp.terrainEncoded);
  const room = ensureRoom(world, bp.roomName, terrain);
  room.roomType = bp.roomType ?? classifyRoomType(bp.roomName);

  for (const s of bp.sources) {
    const id = world.ids.nextId();
    world.sources[id] = {
      id,
      pos: { x: s.x, y: s.y, roomName: bp.roomName },
      energy: s.energyCapacity,
      energyCapacity: s.energyCapacity,
      ticksToRegeneration: C.ENERGY_REGEN_TIME,
      effects: [],
    };
  }
  for (const m of bp.minerals) {
    const id = world.ids.nextId();
    world.minerals[id] = {
      id,
      pos: { x: m.x, y: m.y, roomName: bp.roomName },
      mineralType: m.mineralType,
      mineralAmount: m.mineralAmount,
      density: m.density,
      ticksToRegeneration: C.MINERAL_REGEN_TIME,
      effects: [],
    };
  }
  for (const d of bp.deposits ?? []) {
    const id = world.ids.nextId();
    world.deposits[id] = {
      id,
      pos: { x: d.x, y: d.y, roomName: bp.roomName },
      depositType: d.depositType,
      harvested: 0,
      cooldown: 0,
      lastCooldown: 0,
      ticksToDecay: C.DEPOSIT_DECAY_TIME,
    };
  }

  const ctrl = bp.structures.find((s) => s.structureType === "controller");
  const rcl = ctrl?.level ?? 1;
  for (const s of bp.structures) {
    const id = world.ids.nextId();
    const hitsMax = s.hitsMax ?? getStructureMaxHits(s.structureType, rcl);
    const hits = s.hits ?? hitsMax;
    const store: Record<string, number> = { energy: 0, ...(s.store ?? {}) };
    world.structures[id] = {
      id,
      structureType: s.structureType,
      ownerId: s.ownerId,
      pos: { x: s.x, y: s.y, roomName: bp.roomName },
      hits,
      hitsMax: Math.max(hitsMax, hits),
      store,
      storeCapacity: getStructureStoreCapacity(s.structureType, rcl),
      effects: [],
      notifyWhenAttacked: true,
      name: s.name,
      level: s.level,
      progress: s.structureType === "controller" ? 0 : undefined,
      progressTotal: s.structureType === "controller" ? C.CONTROLLER_LEVELS[s.level ?? 1] ?? 0 : undefined,
      ticksToDowngrade: s.structureType === "controller" ? C.CONTROLLER_DOWNGRADE[s.level ?? 1] ?? 20000 : undefined,
      safeModeAvailable: s.structureType === "controller" ? 1 : undefined,
      isPublic: s.isPublic,
      power: s.power,
      ticksToSpawn: s.ticksToSpawn,
      destination: s.destination,
      ticksToDecay:
        s.structureType === "rampart"
          ? C.RAMPART_DECAY_TIME
          : s.structureType === "road"
            ? C.ROAD_DECAY_TIME
            : s.structureType === "container"
              ? C.CONTAINER_DECAY_TIME_OWNED
              : s.structureType === "powerBank"
                ? C.POWER_BANK_DECAY
                : undefined,
    };
  }
}

export function exportRoomBlueprint(world: WorldState, roomName: string): RoomBlueprint {
  const room = world.rooms[roomName];
  if (!room) throw new Error(`Room ${roomName} not found in world state`);
  return {
    roomName,
    roomType: room.roomType,
    terrainEncoded: encodeTerrain(room.terrain),
    sources: Object.values(world.sources)
      .filter((s) => s.pos.roomName === roomName)
      .map((s) => ({ x: s.pos.x, y: s.pos.y, energyCapacity: s.energyCapacity })),
    minerals: Object.values(world.minerals)
      .filter((m) => m.pos.roomName === roomName)
      .map((m) => ({
        x: m.pos.x,
        y: m.pos.y,
        mineralType: m.mineralType,
        mineralAmount: m.mineralAmount,
        density: m.density,
      })),
    deposits: Object.values(world.deposits)
      .filter((d) => d.pos.roomName === roomName)
      .map((d) => ({ x: d.pos.x, y: d.pos.y, depositType: d.depositType })),
    structures: Object.values(world.structures)
      .filter((s) => s.pos.roomName === roomName)
      .map((s) => ({
        structureType: s.structureType,
        x: s.pos.x,
        y: s.pos.y,
        ownerId: s.ownerId,
        hits: s.hits,
        hitsMax: s.hitsMax,
        store: { ...s.store },
        level: s.level,
        name: s.name,
        isPublic: s.isPublic,
        power: s.power,
        ticksToSpawn: s.ticksToSpawn,
        destination: s.destination,
      })),
  };
}
