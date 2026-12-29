// sim/maps/mapGenerator.ts — Deterministic room generators & reusable base blueprints.

import { createPrng } from "../engine/prng.ts";
import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import { classifyRoomType, getAdjacentRoomName } from "../engine/coords.ts";
import {
  ensureRoom,
  getStructureMaxHits,
  getStructureStoreCapacity,
  isIndestructibleStructure,
  type RoomStatusInfo,
  type WorldState,
} from "../engine/worldState.ts";
import { invalidateRoomActivity } from "../engine/roomActivity.ts";

export interface BlueprintStructure {
  id?: string;
  structureType: string;
  x: number;
  y: number;
  ownerId?: string;
  hits?: number;
  hitsMax?: number;
  store?: Record<string, number>;
  level?: number;
  progress?: number;
  name?: string;
  isPublic?: boolean;
  power?: number;
  ticksToSpawn?: number;
  destination?: { x: number; y: number; roomName: string };
  safeModeAvailable?: number;
  reservation?: { ownerId: string; ticksToEnd: number; username?: string };
}

export interface BlueprintConstructionSite {
  id?: string;
  structureType: string;
  x: number;
  y: number;
  ownerId?: string;
  progress?: number;
  progressTotal?: number;
  name?: string;
}

export interface BlueprintResource {
  id?: string;
  x: number;
  y: number;
  resourceType: string;
  amount: number;
}

export interface BlueprintTombstone {
  id?: string;
  x: number;
  y: number;
  creepName: string;
  creepId: string;
  ownerId?: string;
  deathTime?: number;
  ticksToDecay: number;
  store: Record<string, number>;
}

export interface BlueprintRuin {
  id?: string;
  x: number;
  y: number;
  structureType: string;
  structureId: string;
  ownerId?: string;
  destroyTime?: number;
  ticksToDecay: number;
  store: Record<string, number>;
}

export interface BlueprintFlag {
  id?: string;
  name: string;
  x: number;
  y: number;
  ownerId?: string;
  color: number;
  secondaryColor: number;
}

export interface RoomBlueprint {
  roomName: string;
  roomType: "normal" | "highway" | "sk" | "center";
  status?: RoomStatusInfo;
  terrainEncoded: string; // 2500 chars of '0' (plain), '1' (wall), '2' (swamp), '3' (wall+swamp)
  sources: Array<{ id?: string; x: number; y: number; energy?: number; energyCapacity: number; ticksToRegeneration?: number }>;
  minerals: Array<{ id?: string; x: number; y: number; mineralType: string; mineralAmount: number; density: number; ticksToRegeneration?: number }>;
  deposits?: Array<{ id?: string; x: number; y: number; depositType: string; harvested?: number; lastCooldown?: number; ticksToDecay?: number }>;
  structures: BlueprintStructure[];
  constructionSites?: BlueprintConstructionSite[];
  resources?: BlueprintResource[];
  tombstones?: BlueprintTombstone[];
  ruins?: BlueprintRuin[];
  flags?: BlueprintFlag[];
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

export interface TerrainStitchReport {
  roomA: string;
  dirA: "top" | "right" | "bottom" | "left";
  roomB: string;
  dirB: "top" | "right" | "bottom" | "left";
  closedInA: number;
  closedInB: number;
  openRemaining: number;
  message: string;
}

export function clearRoomObjects(world: WorldState, roomName: string): void {
  for (const id in world.structures) {
    if (world.structures[id].pos.roomName === roomName) delete world.structures[id];
  }
  for (const id in world.sources) {
    if (world.sources[id].pos.roomName === roomName) delete world.sources[id];
  }
  for (const id in world.minerals) {
    if (world.minerals[id].pos.roomName === roomName) delete world.minerals[id];
  }
  for (const id in world.deposits) {
    if (world.deposits[id].pos.roomName === roomName) delete world.deposits[id];
  }
  for (const id in world.creeps) {
    if (world.creeps[id].pos.roomName === roomName) delete world.creeps[id];
  }
  for (const id in world.powerCreeps) {
    if (world.powerCreeps[id].pos?.roomName === roomName) delete world.powerCreeps[id];
  }
  for (const id in world.resources) {
    if (world.resources[id].pos.roomName === roomName) delete world.resources[id];
  }
  for (const id in world.tombstones) {
    if (world.tombstones[id].pos.roomName === roomName) delete world.tombstones[id];
  }
  for (const id in world.ruins) {
    if (world.ruins[id].pos.roomName === roomName) delete world.ruins[id];
  }
  for (const id in world.constructionSites) {
    if (world.constructionSites[id].pos.roomName === roomName) delete world.constructionSites[id];
  }
  for (const id in world.flags) {
    if (world.flags[id].pos.roomName === roomName) delete world.flags[id];
  }
  for (const id in world.nukes) {
    if (world.nukes[id].pos.roomName === roomName) delete world.nukes[id];
  }
  const room = world.rooms[roomName];
  if (room) {
    room.eventLog = [];
    room.visuals = {};
    room.harvestedEnergyTotal = 0;
    room.econBySeat = {};
  }
  invalidateRoomActivity(world);
}

export function loadRoomBlueprint(
  world: WorldState,
  bp: RoomBlueprint,
  opts?: { clearExisting?: boolean },
): void {
  if ((opts?.clearExisting ?? true) && world.rooms[bp.roomName]) {
    clearRoomObjects(world, bp.roomName);
  }
  const terrain = decodeTerrain(bp.terrainEncoded);
  const room = ensureRoom(world, bp.roomName, terrain);
  room.roomType = bp.roomType ?? classifyRoomType(bp.roomName);
  if (bp.status) {
    room.status = { status: bp.status.status, timestamp: bp.status.timestamp ?? null };
  }

  for (const s of bp.sources) {
    const id = s.id && !world.sources[s.id] ? s.id : world.ids.nextId();
    world.sources[id] = {
      id,
      pos: { x: s.x, y: s.y, roomName: bp.roomName },
      energy: s.energy ?? s.energyCapacity,
      energyCapacity: s.energyCapacity,
      ticksToRegeneration: s.ticksToRegeneration ?? C.ENERGY_REGEN_TIME,
      effects: [],
    };
  }
  for (const m of bp.minerals) {
    const id = m.id && !world.minerals[m.id] ? m.id : world.ids.nextId();
    world.minerals[id] = {
      id,
      pos: { x: m.x, y: m.y, roomName: bp.roomName },
      mineralType: m.mineralType,
      mineralAmount: m.mineralAmount,
      density: m.density,
      ticksToRegeneration: m.ticksToRegeneration ?? C.MINERAL_REGEN_TIME,
      effects: [],
    };
  }
  for (const d of bp.deposits ?? []) {
    const id = d.id && !world.deposits[d.id] ? d.id : world.ids.nextId();
    world.deposits[id] = {
      id,
      pos: { x: d.x, y: d.y, roomName: bp.roomName },
      depositType: d.depositType,
      harvested: d.harvested ?? 0,
      cooldown: 0,
      lastCooldown: d.lastCooldown ?? 0,
      ticksToDecay: d.ticksToDecay ?? C.DEPOSIT_DECAY_TIME,
    };
  }

  const ctrl = bp.structures.find((s) => s.structureType === "controller");
  const rcl = ctrl?.level ?? 1;
  for (const s of bp.structures) {
    const id = s.id && !world.structures[s.id] ? s.id : world.ids.nextId();
    const indestr = isIndestructibleStructure(s);
    const hitsMax = indestr ? 0 : (s.hitsMax ?? getStructureMaxHits(s.structureType, rcl));
    const hits = indestr ? 0 : (s.hits ?? hitsMax);
    const store: Record<string, number> = { energy: 0, ...(s.store ?? {}) };
    const isController = s.structureType === "controller";
    const isOwnedController = isController && Boolean(s.ownerId) && (s.level ?? 0) > 0;
    world.structures[id] = {
      id,
      structureType: s.structureType,
      ownerId: s.ownerId,
      pos: { x: s.x, y: s.y, roomName: bp.roomName },
      hits,
      hitsMax: indestr ? 0 : Math.max(hitsMax, hits),
      store,
      storeCapacity: getStructureStoreCapacity(s.structureType, rcl),
      effects: [],
      notifyWhenAttacked: true,
      name: s.name,
      level: s.level,
      progress: isController ? (s.progress ?? 0) : undefined,
      progressTotal: isOwnedController ? (C.CONTROLLER_LEVELS[s.level!] ?? 0) : (isController ? 0 : undefined),
      ticksToDowngrade: isOwnedController ? (C.CONTROLLER_DOWNGRADE[s.level!] ?? 20000) : undefined,
      safeModeAvailable:
        s.safeModeAvailable !== undefined
          ? Math.max(0, Math.floor(s.safeModeAvailable))
          : (isOwnedController ? 1 : (isController ? 0 : undefined)),
      ...(isController && s.reservation
        ? {
            reservation: {
              ownerId: s.reservation.ownerId,
              username: s.reservation.username ?? world.factions[s.reservation.ownerId]?.username ?? s.reservation.ownerId,
              ticksToEnd: s.reservation.ticksToEnd,
            },
          }
        : {}),
      isPublic: s.isPublic,
      power: s.power,
      ticksToSpawn: s.ticksToSpawn,
      destination: s.destination,
      ...(s.structureType === "lab"
        ? {
            mineralType: Object.keys(store).find((k) => k !== "energy" && store[k] > 0) ?? null,
          }
        : {}),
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
  for (const cs of bp.constructionSites ?? []) {
    const id = cs.id && !world.constructionSites[cs.id] ? cs.id : world.ids.nextId();
    world.constructionSites[id] = {
      id,
      ownerId: cs.ownerId ?? "self",
      pos: { x: cs.x, y: cs.y, roomName: bp.roomName },
      structureType: cs.structureType,
      progress: cs.progress ?? 0,
      progressTotal: cs.progressTotal ?? (C.CONSTRUCTION_COST[cs.structureType] ?? 100),
      ...(cs.name ? { name: cs.name } : {}),
    };
  }
  for (const r of bp.resources ?? []) {
    const id = r.id && !world.resources[r.id] ? r.id : world.ids.nextId();
    world.resources[id] = {
      id,
      pos: { x: r.x, y: r.y, roomName: bp.roomName },
      resourceType: r.resourceType,
      amount: r.amount,
    };
  }
  for (const t of bp.tombstones ?? []) {
    const id = t.id && !world.tombstones[t.id] ? t.id : world.ids.nextId();
    world.tombstones[id] = {
      id,
      pos: { x: t.x, y: t.y, roomName: bp.roomName },
      creepName: t.creepName,
      creepId: t.creepId,
      ownerId: t.ownerId ?? "self",
      deathTime: t.deathTime ?? world.time,
      ticksToDecay: Math.max(1, Math.floor(t.ticksToDecay)),
      store: { ...(t.store ?? {}) },
    };
  }
  for (const ru of bp.ruins ?? []) {
    const id = ru.id && !world.ruins[ru.id] ? ru.id : world.ids.nextId();
    world.ruins[id] = {
      id,
      pos: { x: ru.x, y: ru.y, roomName: bp.roomName },
      structureType: ru.structureType,
      structureId: ru.structureId,
      ...(ru.ownerId ? { ownerId: ru.ownerId } : {}),
      destroyTime: ru.destroyTime ?? world.time,
      ticksToDecay: Math.max(1, Math.floor(ru.ticksToDecay)),
      store: { ...(ru.store ?? {}) },
    };
  }
  for (const fl of bp.flags ?? []) {
    const ownerId = fl.ownerId ?? "self";
    const key = `${ownerId}:${fl.name}`;
    const id = fl.id && !Object.values(world.flags).some((existing) => existing.id === fl.id) ? fl.id : world.ids.nextId();
    world.flags[key] = {
      id,
      name: fl.name,
      ownerId,
      pos: { x: fl.x, y: fl.y, roomName: bp.roomName },
      color: fl.color,
      secondaryColor: fl.secondaryColor,
    };
  }
  invalidateRoomActivity(world);

  let ctrlCount = 0;
  for (const id in world.structures) {
    const s = world.structures[id];
    if (s.pos.roomName === bp.roomName && s.structureType === "controller") ctrlCount++;
  }
  if (ctrlCount > 1) {
    throw new Error(`Room '${bp.roomName}' has ${ctrlCount} controllers (expected at most 1)`);
  }
}

export function exportRoomBlueprint(world: WorldState, roomName: string): RoomBlueprint {
  const room = world.rooms[roomName];
  if (!room) throw new Error(`Room ${roomName} not found in world state`);
  const constructionSites = Object.values(world.constructionSites)
    .filter((cs) => cs.pos.roomName === roomName)
    .map((cs) => ({
      id: cs.id,
      structureType: cs.structureType,
      x: cs.pos.x,
      y: cs.pos.y,
      ownerId: cs.ownerId,
      progress: cs.progress,
      progressTotal: cs.progressTotal,
      ...(cs.name ? { name: cs.name } : {}),
    }));
  const resources = Object.values(world.resources)
    .filter((r) => r.pos.roomName === roomName)
    .map((r) => ({ id: r.id, x: r.pos.x, y: r.pos.y, resourceType: r.resourceType, amount: r.amount }));
  const tombstones = Object.values(world.tombstones)
    .filter((t) => t.pos.roomName === roomName)
    .map((t) => ({
      id: t.id,
      x: t.pos.x,
      y: t.pos.y,
      creepName: t.creepName,
      creepId: t.creepId,
      ownerId: t.ownerId,
      deathTime: t.deathTime,
      ticksToDecay: t.ticksToDecay,
      store: { ...t.store },
    }));
  const ruins = Object.values(world.ruins)
    .filter((ru) => ru.pos.roomName === roomName)
    .map((ru) => ({
      id: ru.id,
      x: ru.pos.x,
      y: ru.pos.y,
      structureType: ru.structureType,
      structureId: ru.structureId,
      ...(ru.ownerId ? { ownerId: ru.ownerId } : {}),
      destroyTime: ru.destroyTime,
      ticksToDecay: ru.ticksToDecay,
      store: { ...ru.store },
    }));
  const flags = Object.values(world.flags)
    .filter((fl) => fl.pos.roomName === roomName)
    .map((fl) => ({
      id: fl.id,
      name: fl.name,
      x: fl.pos.x,
      y: fl.pos.y,
      ownerId: fl.ownerId,
      color: fl.color,
      secondaryColor: fl.secondaryColor,
    }));
  return {
    roomName,
    roomType: room.roomType,
    ...(room.status ? { status: { ...room.status } } : {}),
    terrainEncoded: encodeTerrain(room.terrain),
    sources: Object.values(world.sources)
      .filter((s) => s.pos.roomName === roomName)
      .map((s) => ({
        id: s.id,
        x: s.pos.x,
        y: s.pos.y,
        energy: s.energy,
        energyCapacity: s.energyCapacity,
        ticksToRegeneration: s.ticksToRegeneration,
      })),
    minerals: Object.values(world.minerals)
      .filter((m) => m.pos.roomName === roomName)
      .map((m) => ({
        id: m.id,
        x: m.pos.x,
        y: m.pos.y,
        mineralType: m.mineralType,
        mineralAmount: m.mineralAmount,
        density: m.density,
        ticksToRegeneration: m.ticksToRegeneration,
      })),
    deposits: Object.values(world.deposits)
      .filter((d) => d.pos.roomName === roomName)
      .map((d) => ({
        id: d.id,
        x: d.pos.x,
        y: d.pos.y,
        depositType: d.depositType,
        harvested: d.harvested,
        lastCooldown: d.lastCooldown,
        ticksToDecay: d.ticksToDecay,
      })),
    structures: Object.values(world.structures)
      .filter((s) => s.pos.roomName === roomName)
      .map((s) => ({
        id: s.id,
        structureType: s.structureType,
        x: s.pos.x,
        y: s.pos.y,
        ownerId: s.ownerId,
        hits: s.hits,
        hitsMax: s.hitsMax,
        store: { ...s.store },
        level: s.level,
        ...(s.structureType === "controller" && s.progress !== undefined ? { progress: s.progress } : {}),
        name: s.name,
        isPublic: s.isPublic,
        power: s.power,
        ticksToSpawn: s.ticksToSpawn,
        destination: s.destination,
        ...(s.safeModeAvailable !== undefined ? { safeModeAvailable: s.safeModeAvailable } : {}),
      })),
    ...(constructionSites.length > 0 ? { constructionSites } : {}),
    ...(resources.length > 0 ? { resources } : {}),
    ...(tombstones.length > 0 ? { tombstones } : {}),
    ...(ruins.length > 0 ? { ruins } : {}),
    ...(flags.length > 0 ? { flags } : {}),
  };
}

export const ROOM_SHAPE_TAGS = [
  "open_ground",
  "narrow_corridors",
  "one_exit",
  "two_exits",
  "three_exits",
  "four_exits",
  "heavy_swamp",
  "sources_inside_walls",
  "sources_far_out",
  "controller_near_exit",
  "little_building_room",
] as const;

export type RoomShapeTag = (typeof ROOM_SHAPE_TAGS)[number];

function carveCorridor(t: Uint8Array, x1: number, y1: number, x2: number, y2: number, width = 2): void {
  let x = x1;
  let y = y1;
  while (x !== x2 || y !== y2) {
    for (let dy = 0; dy < width; dy++) {
      for (let dx = 0; dx < width; dx++) {
        const nx = Math.min(48, Math.max(1, x + dx));
        const ny = Math.min(48, Math.max(1, y + dy));
        if ((t[ny * 50 + nx] & 1) !== 0) t[ny * 50 + nx] = 0;
      }
    }
    if (x < x2) x++;
    else if (x > x2) x--;
    if (y < y2) y++;
    else if (y > y2) y--;
  }
}

function makeRoomBorderMask(openExits: { top: boolean; right: boolean; bottom: boolean; left: boolean }, t: Uint8Array): void {
  for (let i = 0; i < 50; i++) {
    const isCornerEdge = i < 12 || i > 37;
    t[0 * 50 + i] = isCornerEdge || !openExits.top ? 1 : 0;
    t[49 * 50 + i] = isCornerEdge || !openExits.bottom ? 1 : 0;
    t[i * 50 + 0] = isCornerEdge || !openExits.left ? 1 : 0;
    t[i * 50 + 49] = isCornerEdge || !openExits.right ? 1 : 0;
  }
}

export function generateShapedRoom(
  roomName: string,
  seed: number,
  tags: readonly RoomShapeTag[],
): RoomBlueprint {
  const rng = createPrng(seed);
  const tagSet = new Set<RoomShapeTag>(tags);

  let exitCount = 4;
  if (tagSet.has("one_exit")) exitCount = 1;
  else if (tagSet.has("two_exits")) exitCount = 2;
  else if (tagSet.has("three_exits")) exitCount = 3;
  else if (tagSet.has("four_exits")) exitCount = 4;

  const sideOrder: Array<"top" | "right" | "bottom" | "left"> = ["top", "right", "bottom", "left"];
  for (let i = sideOrder.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [sideOrder[i], sideOrder[j]] = [sideOrder[j], sideOrder[i]];
  }
  const openExits = { top: false, right: false, bottom: false, left: false };
  for (let i = 0; i < exitCount; i++) openExits[sideOrder[i]] = true;

  const t = new Uint8Array(2500);
  if (tagSet.has("little_building_room") || tagSet.has("narrow_corridors")) {
    t.fill(1);
    for (let y = 17; y <= 32; y++) {
      for (let x = 17; x <= 32; x++) {
        t[y * 50 + x] = 0;
      }
    }
    if (tagSet.has("little_building_room")) {
      // Shrink buildable center even more and add rocky pillars
      for (let y = 1; y <= 48; y++) {
        for (let x = 1; x <= 48; x++) {
          const distCenter = Math.max(Math.abs(x - 25), Math.abs(y - 25));
          if (distCenter > 10) t[y * 50 + x] = 1;
        }
      }
    }
  } else {
    const blobs = tagSet.has("open_ground") ? 3 : 12 + Math.floor(rng() * 8);
    const swampProb = tagSet.has("heavy_swamp") ? 0.85 : 0.35;
    for (let b = 0; b < blobs; b++) {
      const cx = 5 + Math.floor(rng() * 40);
      const cy = 5 + Math.floor(rng() * 40);
      const isSwamp = rng() < swampProb;
      const rx = tagSet.has("heavy_swamp") && isSwamp ? 4 + Math.floor(rng() * 5) : 2 + Math.floor(rng() * 4);
      const ry = tagSet.has("heavy_swamp") && isSwamp ? 4 + Math.floor(rng() * 5) : 2 + Math.floor(rng() * 4);
      for (let y = Math.max(2, cy - ry); y <= Math.min(47, cy + ry); y++) {
        for (let x = Math.max(2, cx - rx); x <= Math.min(47, cx + rx); x++) {
          if (tagSet.has("open_ground") && x >= 12 && x <= 37 && y >= 12 && y <= 37) continue;
          if (!tagSet.has("heavy_swamp") && x >= 17 && x <= 33 && y >= 17 && y <= 33) continue;
          const d = ((x - cx) * (x - cx)) / (rx * rx) + ((y - cy) * (y - cy)) / (ry * ry);
          if (d <= 0.9 + rng() * 0.25) {
            if (isSwamp) {
              if ((t[y * 50 + x] & 1) === 0) t[y * 50 + x] = 2;
            } else {
              t[y * 50 + x] = 1;
            }
          }
        }
      }
    }
    if (tagSet.has("heavy_swamp")) {
      for (let y = 2; y <= 47; y++) {
        for (let x = 2; x <= 47; x++) {
          if (t[y * 50 + x] === 0 && rng() < 0.45) t[y * 50 + x] = 2;
        }
      }
    }
  }

  makeRoomBorderMask(openExits, t);
  const corridorWidth = tagSet.has("narrow_corridors") ? 1 : 2;
  if (openExits.top) carveCorridor(t, 25, 25, 25, 1, corridorWidth);
  if (openExits.bottom) carveCorridor(t, 25, 25, 25, 48, corridorWidth);
  if (openExits.left) carveCorridor(t, 25, 25, 1, 25, corridorWidth);
  if (openExits.right) carveCorridor(t, 25, 25, 48, 25, corridorWidth);
  // Keep inner exit apron walkable so border crossings always work
  for (let i = 12; i <= 37; i++) {
    if (openExits.top) t[1 * 50 + i] = t[1 * 50 + i] & 1 ? 0 : t[1 * 50 + i];
    if (openExits.bottom) t[48 * 50 + i] = t[48 * 50 + i] & 1 ? 0 : t[48 * 50 + i];
    if (openExits.left) t[i * 50 + 1] = t[i * 50 + 1] & 1 ? 0 : t[i * 50 + 1];
    if (openExits.right) t[i * 50 + 48] = t[i * 50 + 48] & 1 ? 0 : t[i * 50 + 48];
  }

  let s1Pos = { x: 18, y: 18 };
  let s2Pos = { x: 32, y: 32 };
  if (tagSet.has("sources_inside_walls")) {
    s1Pos = { x: 14, y: 14 };
    s2Pos = { x: 36, y: 14 };
    for (const sp of [s1Pos, s2Pos]) {
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          t[(sp.y + dy) * 50 + (sp.x + dx)] = Math.abs(dx) === 2 || Math.abs(dy) === 2 ? 1 : 0;
        }
      }
      t[(sp.y + 2) * 50 + sp.x] = 0; // single entrance doorway
      carveCorridor(t, sp.x, sp.y + 2, 25, 25, 1);
    }
  } else if (tagSet.has("sources_far_out")) {
    s1Pos = findWalkableNear(t, 6, 6);
    s2Pos = findWalkableNear(t, 43, 43);
    carveCorridor(t, s1Pos.x, s1Pos.y, 25, 25, 1);
    carveCorridor(t, s2Pos.x, s2Pos.y, 25, 25, 1);
  } else {
    s1Pos = findWalkableNear(t, 16, 16);
    s2Pos = findWalkableNear(t, 34, 34);
  }

  let ctrlPos = findWalkableNear(t, 25, 22);
  if (tagSet.has("controller_near_exit")) {
    const firstOpen = sideOrder.find((s) => openExits[s]) ?? "top";
    const target =
      firstOpen === "top" ? { x: 25, y: 4 } :
      firstOpen === "bottom" ? { x: 25, y: 45 } :
      firstOpen === "left" ? { x: 4, y: 25 } :
      { x: 45, y: 25 };
    ctrlPos = findWalkableNear(t, target.x, target.y);
    carveCorridor(t, ctrlPos.x, ctrlPos.y, 25, 25, 1);
  }

  const minPos = findWalkableNear(t, 40, 12);
  return {
    roomName,
    roomType: classifyRoomType(roomName),
    terrainEncoded: encodeTerrain(t),
    sources: [
      { x: s1Pos.x, y: s1Pos.y, energyCapacity: C.SOURCE_ENERGY_CAPACITY },
      { x: s2Pos.x, y: s2Pos.y, energyCapacity: C.SOURCE_ENERGY_CAPACITY },
    ],
    minerals: [
      {
        x: minPos.x,
        y: minPos.y,
        mineralType: MINERALS[Math.floor(rng() * MINERALS.length)],
        mineralAmount: C.MINERAL_DENSITY[C.DENSITY_MODERATE] ?? 35000,
        density: C.DENSITY_MODERATE,
      },
    ],
    structures: [
      {
        structureType: "controller",
        x: ctrlPos.x,
        y: ctrlPos.y,
        level: 0,
      },
    ],
  };
}

export function createMatchedNeighborBlueprint(
  roomName: string,
  seed: number,
  adjTerrains: {
    top?: Uint8Array;
    right?: Uint8Array;
    bottom?: Uint8Array;
    left?: Uint8Array;
  } = {},
): RoomBlueprint {
  const rng = createPrng(seed >>> 0);
  const t = new Uint8Array(2500);

  for (let k = 0; k < 50; k++) {
    const isEdge = k < 12 || k > 37 ? 1 : 0;
    t[0 * 50 + k] = adjTerrains.top ? (adjTerrains.top[49 * 50 + k] & 1) : isEdge;
    t[49 * 50 + k] = adjTerrains.bottom ? (adjTerrains.bottom[0 * 50 + k] & 1) : isEdge;
    t[k * 50 + 0] = adjTerrains.left ? (adjTerrains.left[k * 50 + 49] & 1) : isEdge;
    t[k * 50 + 49] = adjTerrains.right ? (adjTerrains.right[k * 50 + 0] & 1) : isEdge;
  }

  // Keep staging aprons open and add light natural swamp cover away from center
  for (let y = 2; y <= 47; y++) {
    for (let x = 2; x <= 47; x++) {
      if (x >= 15 && x <= 34 && y >= 15 && y <= 34) continue;
      if (x <= 3 || x >= 46 || y <= 3 || y >= 46) continue;
      if (rng() < 0.04) t[y * 50 + x] = 2;
    }
  }

  const s1 = findWalkableNear(t, 16, 16);
  const s2 = findWalkableNear(t, 34, 34);
  const ctrl = findWalkableNear(t, 25, 25);
  const min = findWalkableNear(t, 40, 10);
  return {
    roomName,
    roomType: classifyRoomType(roomName),
    terrainEncoded: encodeTerrain(t),
    sources: [
      { x: s1.x, y: s1.y, energyCapacity: C.SOURCE_ENERGY_CAPACITY },
      { x: s2.x, y: s2.y, energyCapacity: C.SOURCE_ENERGY_CAPACITY },
    ],
    minerals: [
      {
        x: min.x,
        y: min.y,
        mineralType: MINERALS[Math.floor(rng() * MINERALS.length)],
        mineralAmount: C.MINERAL_DENSITY[C.DENSITY_MODERATE] ?? 35000,
        density: C.DENSITY_MODERATE,
      },
    ],
    structures: [{ structureType: "controller", x: ctrl.x, y: ctrl.y, level: 0 }],
  };
}

export function generate3x3FromCenterBlueprint(
  centerBp: RoomBlueprint,
  seed: number,
): RoomBlueprint[] {
  const ct = decodeTerrain(centerBp.terrainEncoded);
  const dirs: Array<{ dx: number; dy: number }> = [
    { dx: 0, dy: -1 },
    { dx: 1, dy: 0 },
    { dx: 0, dy: 1 },
    { dx: -1, dy: 0 },
    { dx: 1, dy: -1 },
    { dx: 1, dy: 1 },
    { dx: -1, dy: 1 },
    { dx: -1, dy: -1 },
  ];

  // Build lookup of neighbor room names via directional steps from centerBp.roomName
  const nName = getAdjacentRoomName(centerBp.roomName, 1)!;
  const eName = getAdjacentRoomName(centerBp.roomName, 3)!;
  const sName = getAdjacentRoomName(centerBp.roomName, 5)!;
  const wName = getAdjacentRoomName(centerBp.roomName, 7)!;
  const nameGrid = new Map<string, string>([
    ["0,0", centerBp.roomName],
    ["0,-1", nName],
    ["1,0", eName],
    ["0,1", sName],
    ["-1,0", wName],
    ["1,-1", getAdjacentRoomName(nName, 3)!],
    ["1,1", getAdjacentRoomName(sName, 3)!],
    ["-1,1", getAdjacentRoomName(sName, 7)!],
    ["-1,-1", getAdjacentRoomName(nName, 7)!],
  ]);

  const terrains = new Map<string, Uint8Array>();
  terrains.set("0,0", ct);
  const result: RoomBlueprint[] = [centerBp];

  for (let i = 0; i < dirs.length; i++) {
    const { dx, dy } = dirs[i];
    const rn = nameGrid.get(`${dx},${dy}`)!;
    const bp = createMatchedNeighborBlueprint(rn, (seed + (i + 1) * 7919) >>> 0, {
      top: terrains.get(`${dx},${dy - 1}`),
      right: terrains.get(`${dx + 1},${dy}`),
      bottom: terrains.get(`${dx},${dy + 1}`),
      left: terrains.get(`${dx - 1},${dy}`),
    });
    terrains.set(`${dx},${dy}`, decodeTerrain(bp.terrainEncoded));
    result.push(bp);
  }
  return result;
}

export function stitchAdjacentPinnedRooms(
  world: WorldState,
  pinnedRooms: Iterable<string>,
  stampedRooms?: ReadonlySet<string>,
): TerrainStitchReport[] {
  const sorted = Array.from(new Set(pinnedRooms)).sort();
  const pinnedSet = new Set(sorted);
  const reports: TerrainStitchReport[] = [];

  for (const roomA of sorted) {
    const tA = world.rooms[roomA]?.terrain;
    if (!tA) continue;
    for (const dir of [3, 5] as const) {
      const roomB = getAdjacentRoomName(roomA, dir);
      if (!roomB || !pinnedSet.has(roomB)) continue;
      if (stampedRooms && !stampedRooms.has(roomA) && !stampedRooms.has(roomB)) continue;
      const tB = world.rooms[roomB]?.terrain;
      if (!tB) continue;

      let closedInA = 0;
      let closedInB = 0;
      let openRemaining = 0;
      for (let k = 1; k <= 48; k++) {
        const idxA = dir === 3 ? k * 50 + 49 : 49 * 50 + k;
        const idxB = dir === 3 ? k * 50 + 0 : 0 * 50 + k;
        const walkA = (tA[idxA] & 1) === 0;
        const walkB = (tB[idxB] & 1) === 0;
        if (walkA && walkB) {
          openRemaining++;
        } else if (walkA !== walkB) {
          tA[idxA] = 1;
          tB[idxB] = 1;
          if (walkA) closedInA++;
          else closedInB++;
        }
      }
      if (closedInA > 0 || closedInB > 0) {
        const dirA = dir === 3 ? "right" : "bottom";
        const dirB = dir === 3 ? "left" : "top";
        reports.push({
          roomA,
          dirA,
          roomB,
          dirB,
          closedInA,
          closedInB,
          openRemaining,
          message: `Stitched shared edge ${roomA} (${dirA}) <-> ${roomB} (${dirB}): closed ${closedInA} tile(s) in ${roomA}, closed ${closedInB} tile(s) in ${roomB} (${openRemaining} open exit tile(s) remaining)`,
        });
      }
    }
  }
  return reports;
}

export function validateWorldIntegrity(world: WorldState): void {
  const ctrlCounts = new Map<string, number>();
  for (const id in world.structures) {
    const s = world.structures[id];
    if (s.structureType !== "controller") continue;
    const rn = s.pos.roomName;
    const next = (ctrlCounts.get(rn) ?? 0) + 1;
    ctrlCounts.set(rn, next);
    if (next > 1) {
      throw new Error(`World integrity error: room '${rn}' has ${next} controllers (expected at most 1)`);
    }
  }

  const roomNames = Object.keys(world.rooms).sort();
  for (const roomA of roomNames) {
    const tA = world.rooms[roomA].terrain;
    for (const dir of [3, 5] as const) {
      const roomB = getAdjacentRoomName(roomA, dir);
      if (!roomB || !world.rooms[roomB]) continue;
      const tB = world.rooms[roomB].terrain;
      let mismatches = 0;
      let firstDetail = "";
      for (let k = 1; k <= 48; k++) {
        const idxA = dir === 3 ? k * 50 + 49 : 49 * 50 + k;
        const idxB = dir === 3 ? k * 50 + 0 : 0 * 50 + k;
        const wallA = (tA[idxA] & 1) !== 0;
        const wallB = (tB[idxB] & 1) !== 0;
        if (wallA !== wallB) {
          mismatches++;
          if (!firstDetail) {
            const coord = dir === 3 ? `(49,${k}) vs (0,${k})` : `(${k},49) vs (${k},0)`;
            firstDetail = `${coord} (${wallA ? "wall" : "open"} vs ${wallB ? "wall" : "open"})`;
          }
        }
      }
      if (mismatches > 0) {
        const dirA = dir === 3 ? "right" : "bottom";
        const dirB = dir === 3 ? "left" : "top";
        throw new Error(
          `World integrity error: exit mismatch between ${roomA} (${dirA}) and ${roomB} (${dirB}) — ${mismatches} tile(s) disagree, first at ${firstDetail}`,
        );
      }
    }
  }
}

export function mirrorRoomBlueprint(
  bp: RoomBlueprint,
  axis: "x" | "y" | "both" = "x",
): RoomBlueprint {
  const mx = (x: number) => (axis === "x" || axis === "both" ? 49 - x : x);
  const my = (y: number) => (axis === "y" || axis === "both" ? 49 - y : y);
  const srcTerrain = decodeTerrain(bp.terrainEncoded);
  const dstTerrain = new Uint8Array(2500);
  for (let y = 0; y < 50; y++) {
    for (let x = 0; x < 50; x++) {
      dstTerrain[my(y) * 50 + mx(x)] = srcTerrain[y * 50 + x];
    }
  }
  return {
    ...bp,
    terrainEncoded: encodeTerrain(dstTerrain),
    sources: bp.sources.map((s) => ({ ...s, x: mx(s.x), y: my(s.y) })),
    minerals: bp.minerals.map((m) => ({ ...m, x: mx(m.x), y: my(m.y) })),
    ...(bp.deposits ? { deposits: bp.deposits.map((d) => ({ ...d, x: mx(d.x), y: my(d.y) })) } : {}),
    structures: bp.structures.map((s) => ({
      ...s,
      x: mx(s.x),
      y: my(s.y),
      ...(s.store ? { store: { ...s.store } } : {}),
      ...(s.destination
        ? { destination: { ...s.destination, x: mx(s.destination.x), y: my(s.destination.y) } }
        : {}),
    })),
    ...(bp.constructionSites
      ? { constructionSites: bp.constructionSites.map((cs) => ({ ...cs, x: mx(cs.x), y: my(cs.y) })) }
      : {}),
    ...(bp.resources
      ? { resources: bp.resources.map((r) => ({ ...r, x: mx(r.x), y: my(r.y) })) }
      : {}),
    ...(bp.tombstones
      ? { tombstones: bp.tombstones.map((t) => ({ ...t, x: mx(t.x), y: my(t.y), store: { ...t.store } })) }
      : {}),
    ...(bp.ruins
      ? { ruins: bp.ruins.map((ru) => ({ ...ru, x: mx(ru.x), y: my(ru.y), store: { ...ru.store } })) }
      : {}),
    ...(bp.flags
      ? { flags: bp.flags.map((fl) => ({ ...fl, x: mx(fl.x), y: my(fl.y) })) }
      : {}),
  };
}

/**
 * Closes room border edges (sets them to wall=1) for every cardinal neighbor
 * that is NOT present in the provided blueprints array.
 */
export function closeEdgesToMissingNeighbors(blueprints: RoomBlueprint[]): RoomBlueprint[] {
  const loaded = new Set<string>(blueprints.map((b) => b.roomName));
  return blueprints.map((bp) => {
    const topRn = getAdjacentRoomName(bp.roomName, 1);
    const rightRn = getAdjacentRoomName(bp.roomName, 3);
    const bottomRn = getAdjacentRoomName(bp.roomName, 5);
    const leftRn = getAdjacentRoomName(bp.roomName, 7);
    const closeTop = !topRn || !loaded.has(topRn);
    const closeRight = !rightRn || !loaded.has(rightRn);
    const closeBottom = !bottomRn || !loaded.has(bottomRn);
    const closeLeft = !leftRn || !loaded.has(leftRn);
    if (!closeTop && !closeRight && !closeBottom && !closeLeft) {
      return { ...bp };
    }
    const t = decodeTerrain(bp.terrainEncoded);
    for (let i = 0; i < 50; i++) {
      if (closeTop) t[i] = 1;
      if (closeBottom) t[49 * 50 + i] = 1;
      if (closeLeft) t[i * 50] = 1;
      if (closeRight) t[i * 50 + 49] = 1;
    }
    return {
      ...bp,
      terrainEncoded: encodeTerrain(t),
    };
  });
}
