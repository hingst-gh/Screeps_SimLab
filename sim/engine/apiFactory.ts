// sim/engine/apiFactory.ts — Fresh Screeps API realm factory.
// Creates an isolated set of Screeps constructors, constants, PathFinder, Store,
// RoomVisual, and per-tick Game/RawMemory/InterShardMemory projections for a single faction.

import { SCREEPS_CONSTANTS as C, installConstants } from "./constants.ts";
import { createPathFinder } from "./pathfinder.ts";
import { CPU_MODEL_COSTS, FREE_INTENT_KINDS } from "./cpuModel.ts";
import { SpatialIndex } from "./spatialIndex.ts";
import {
  getAdjacentRoomName,
  getRoomLinearDistance,
  parseRoomName,
  deltaToDirection,
  posRange,
} from "./coords.ts";
import {
  calcBodyCost,
  getRoomEnergyStats,
  isFriendly,
  isIndestructibleStructure,
  isStructureActive,
  sumStore,
  validateConstructionSitePlacement,
  type WorldState,
  type IntentRecord,
  type CreepState,
  type PowerCreepState,
  type StructureState,
} from "./worldState.ts";

export const INTENT_CPU_COST = CPU_MODEL_COSTS.intent;
export const MEMORY_BYTE_LIMIT = 2 * 1024 * 1024;
export type CpuMode = "model" | "wall";

export interface ScreepsRealm {
  globals: Record<string, any>;
  buildTickContext: (opts: {
    memory?: Record<string, any>;
    cachedMemory?: Record<string, any> | null;
    rawMemoryBytes?: number;
    onRawMemoryGet?: () => string;
    visibleRooms: Set<string>;
    tickStartMs: number;
    getNowMs: () => number;
    cpuMode?: CpuMode;
    deterministicClock?: boolean;
    deterministicCpuStep?: number;
  }) => {
    Game: any;
    getMemory: () => Record<string, any>;
    isMemoryAccessed: () => boolean;
    RawMemory: any;
    InterShardMemory: any;
    getTickIntentStats: () => {
      intentCount: number;
      intentCpu: number;
      modelCpu: number;
      tickLimitExceeded: boolean;
    };
  };
}

const STRUCTURE_LIMIT_BY_RCL: Record<string, Record<number, number>> = C.CONTROLLER_STRUCTURES;

function matchFilter(item: any, filter: any): boolean {
  if (!filter) return true;
  if (typeof filter === "function") return Boolean(filter(item));
  if (typeof filter === "string") return item?.[filter] !== undefined;
  if (typeof filter === "object") {
    for (const k of Object.keys(filter)) {
      if (item?.[k] !== filter[k]) return false;
    }
    return true;
  }
  return true;
}

function getRoomTerrainValue(world: WorldState, roomName: string, x: number, y: number): number {
  const room = world.rooms[roomName];
  if (!room || x < 0 || x >= 50 || y < 0 || y >= 50) return 1;
  return room.terrain[y * 50 + x];
}

function terrainMaskToString(mask: number): "plain" | "wall" | "swamp" {
  if (mask & 1) return "wall";
  if (mask & 2) return "swamp";
  return "plain";
}

function getExitTiles(world: WorldState, roomName: string, exitFind: number): Array<{ x: number; y: number }> {
  const room = world.rooms[roomName];
  if (!room) return [];
  const out: Array<{ x: number; y: number }> = [];
  const check = (x: number, y: number) => {
    if ((room.terrain[y * 50 + x] & 1) === 0) out.push({ x, y });
  };
  if (exitFind === C.FIND_EXIT_TOP || exitFind === C.FIND_EXIT) {
    for (let x = 0; x < 50; x++) check(x, 0);
  }
  if (exitFind === C.FIND_EXIT_RIGHT || exitFind === C.FIND_EXIT) {
    for (let y = 0; y < 50; y++) check(49, y);
  }
  if (exitFind === C.FIND_EXIT_BOTTOM || exitFind === C.FIND_EXIT) {
    for (let x = 0; x < 50; x++) check(x, 49);
  }
  if (exitFind === C.FIND_EXIT_LEFT || exitFind === C.FIND_EXIT) {
    for (let y = 0; y < 50; y++) check(0, y);
  }
  return out;
}

function oppositeExitDir(dir: 1 | 3 | 5 | 7): 1 | 3 | 5 | 7 {
  if (dir === 1) return 5;
  if (dir === 5) return 1;
  if (dir === 3) return 7;
  return 3;
}

function hasTerrainExit(terrain: Uint8Array, dir: 1 | 3 | 5 | 7): boolean {
  for (let k = 1; k <= 48; k++) {
    const idx =
      dir === 1 ? k :
      dir === 5 ? 49 * 50 + k :
      dir === 3 ? k * 50 + 49 :
      k * 50;
    if ((terrain[idx] & 1) === 0) return true;
  }
  return false;
}

export interface ApiTrackerLike {
  wrap<T extends object>(obj: T, label: string): T;
  record(target: string, member: string, kind: "missing" | "stub"): void;
}

export function createScreepsRealm(params: {
  factionId: string;
  getWorld: () => WorldState;
  emitIntent: (intent: Omit<IntentRecord, "seq">) => void;
  apiTracker?: ApiTrackerLike;
}): ScreepsRealm {
  const { factionId, getWorld, emitIntent, apiTracker } = params;

  let currentMemory: Record<string, any> | null = null;
  let memoryAccessedThisTick = false;
  let cachedMemoryRef: Record<string, any> | null = null;
  let currentRawMemoryBytes = 0;
  let currentGame: any = null;
  let currentVisibleRooms = new Set<string>();
  let currentTickStartMs = 0;
  let currentGetNowMs = () => performance.now();
  let currentCpuMode: CpuMode = "model";
  let currentTickLimit = 500;
  let modelCpuThisTick = 0;
  let tickLimitExceeded = false;
  const tickIdx = new SpatialIndex();
  const describeExitsCache = new Map<string, { terrain: Uint8Array; roomCount: number; res: Record<string, string> | null }>();
  const exitTilesCache = new Map<string, Array<{ x: number; y: number }>>();

  const describeExitsImpl = (roomName: string): Record<string, string> | null => {
    if (typeof roomName !== "string" || !/^(W|E)\d+(N|S)\d+$/.test(roomName)) {
      return null;
    }
    const world = getWorld();
    const room = world.rooms[roomName];
    if (!room) return null;
    const roomCount = Object.keys(world.rooms).length;
    const cached = describeExitsCache.get(roomName);
    if (cached && cached.terrain === room.terrain && cached.roomCount === roomCount) {
      return cached.res ? { ...cached.res } : null;
    }
    const exits: Record<string, string> = {};
    for (const dir of [1, 3, 5, 7] as const) {
      if (!hasTerrainExit(room.terrain, dir)) continue;
      const adj = getAdjacentRoomName(roomName, dir);
      if (!adj) continue;
      const adjRoom = world.rooms[adj];
      if (!adjRoom) continue;
      if ((adjRoom.status?.status ?? "normal") === "closed") continue;
      if (!hasTerrainExit(adjRoom.terrain, oppositeExitDir(dir))) continue;
      exits[String(dir)] = adj;
    }
    describeExitsCache.set(roomName, { terrain: room.terrain, roomCount, res: exits });
    return { ...exits };
  };

  const findRouteImpl = (
    fromRoom: string | { name: string },
    toRoom: string | { name: string },
    opts?: { routeCallback?: (rn: string, from: string) => number },
  ): Array<{ exit: number; room: string }> | number => {
    const start = typeof fromRoom === "string" ? fromRoom : fromRoom?.name;
    const goal = typeof toRoom === "string" ? toRoom : toRoom?.name;
    const roomRe = /^(W|E)\d+(N|S)\d+$/;
    if (typeof start !== "string" || !roomRe.test(start) || typeof goal !== "string" || !roomRe.test(goal)) {
      return C.ERR_NO_PATH;
    }
    if (start === goal) return [];
    const world = getWorld();
    if (!world.rooms[start] || !world.rooms[goal]) return C.ERR_NO_PATH;
    const dist = new Map<string, number>([[start, 0]]);
    const prev = new Map<string, { room: string; exit: number }>();
    const visited = new Set<string>();
    const queue: Array<{ room: string; cost: number }> = [{ room: start, cost: 0 }];
    while (queue.length > 0) {
      queue.sort((a, b) => a.cost - b.cost);
      const cur = queue.shift()!;
      if (visited.has(cur.room)) continue;
      visited.add(cur.room);
      if (cur.room === goal) {
        const route: Array<{ exit: number; room: string }> = [];
        let r = goal;
        while (r !== start) {
          const p = prev.get(r)!;
          route.push({ exit: p.exit, room: r });
          r = p.room;
        }
        route.reverse();
        return route;
      }
      const exits = describeExitsImpl(cur.room);
      if (!exits) continue;
      for (const [dirStr, next] of Object.entries(exits)) {
        if (!next || visited.has(next)) continue;
        const cb = opts?.routeCallback ? opts.routeCallback(next, cur.room) : 1;
        if (cb === Infinity) continue;
        const raw = Number(cb);
        const stepCost = Number.isFinite(raw) && raw > 0 ? raw : 1;
        const nc = cur.cost + stepCost;
        if (nc < (dist.get(next) ?? Infinity)) {
          dist.set(next, nc);
          prev.set(next, { room: cur.room, exit: Number(dirStr) });
          queue.push({ room: next, cost: nc });
        }
      }
    }
    return C.ERR_NO_PATH;
  };

  const findExitImpl = (
    fromRoom: string | { name: string },
    toRoom: string | { name: string },
    opts?: { routeCallback?: (rn: string, from: string) => number },
  ): number => {
    const route = findRouteImpl(fromRoom, toRoom, opts);
    if (!Array.isArray(route)) return route;
    if (route.length === 0) return C.ERR_INVALID_ARGS;
    return route[0].exit;
  };

  // Dynamic object cache rebuilt each tick so identity matches within a tick.
  let wrappedObjects = new Map<string, any>();
  let wrappedRooms = new Map<string, any>();
  let createdCreepNames = new Set<string>();
  let intentCountThisTick = 0;
  let intentCpuThisTick = 0;

  const ensureMemory = (): Record<string, any> => {
    if (memoryAccessedThisTick && currentMemory !== null) return currentMemory;
    memoryAccessedThisTick = true;
    const bytes = currentRawMemoryBytes;
    if (bytes > 0) {
      chargeModelCpu(bytes * CPU_MODEL_COSTS.memoryParsePerByte);
    }
    if (currentMemory === null) {
      if (cachedMemoryRef !== null) {
        currentMemory = cachedMemoryRef;
      } else {
        const raw = getWorld().factions[factionId]?.rawMemory ?? "";
        if (raw.length > 0) {
          try {
            currentMemory = JSON.parse(raw);
          } catch {
            currentMemory = {};
          }
        } else {
          currentMemory = {};
        }
      }
    }
    if (currentMemory === null) currentMemory = {};
    return currentMemory;
  };

  const markNaturalObstacles = (rn: string, m: any): void => {
    const srcs = tickIdx.sourcesByRoom.get(rn);
    if (srcs) for (let i = 0; i < srcs.length; i++) m.set(srcs[i].pos.x, srcs[i].pos.y, 255);
    const mins = tickIdx.mineralsByRoom.get(rn);
    if (mins) for (let i = 0; i < mins.length; i++) m.set(mins[i].pos.x, mins[i].pos.y, 255);
    const deps = tickIdx.depositsByRoom.get(rn);
    if (deps) for (let i = 0; i < deps.length; i++) m.set(deps[i].pos.x, deps[i].pos.y, 255);
  };

  const chargeModelCpu = (cost: number): void => {
    if (cost <= 0) return;
    modelCpuThisTick += cost;
    if (modelCpuThisTick > currentTickLimit) {
      tickLimitExceeded = true;
      throw new Error(`CPU tick limit exceeded (${modelCpuThisTick.toFixed(2)} > ${currentTickLimit})`);
    }
  };

  const checkCpuGate = (): void => {
    if (tickLimitExceeded) {
      throw new Error(`CPU tick limit exceeded (${modelCpuThisTick.toFixed(2)} > ${currentTickLimit})`);
    }
  };

  const emit = (kind: string, actorId: string, args: Record<string, any> = {}): boolean => {
    if (tickLimitExceeded) {
      throw new Error(`CPU tick limit exceeded (${modelCpuThisTick.toFixed(2)} > ${currentTickLimit})`);
    }
    if (!FREE_INTENT_KINDS.has(kind)) {
      if (modelCpuThisTick + INTENT_CPU_COST > currentTickLimit) {
        modelCpuThisTick += INTENT_CPU_COST;
        tickLimitExceeded = true;
        throw new Error(`CPU tick limit exceeded (${modelCpuThisTick.toFixed(2)} > ${currentTickLimit})`);
      }
      intentCountThisTick += 1;
      intentCpuThisTick += INTENT_CPU_COST;
      modelCpuThisTick += INTENT_CPU_COST;
    }
    emitIntent({ factionId, kind, actorId, args });
    return true;
  };

  // ── Store ────────────────────────────────────────────────────────────────
  class Store {
    [key: string]: any;

    constructor(
      backing: Record<string, number>,
      totalCapacity: number | null,
      perResourceCapacity?: Record<string, number>,
    ) {
      // Enumerable own resource keys (energy always present as a number >= 0).
      this.energy = backing.energy ?? 0;
      for (const k of Object.keys(backing)) {
        if (k === "energy") continue;
        if (backing[k] > 0) this[k] = backing[k];
      }
      Object.defineProperty(this, "_backing", { value: backing, enumerable: false });
      Object.defineProperty(this, "_totalCap", { value: totalCapacity, enumerable: false });
      Object.defineProperty(this, "_perCap", { value: perResourceCapacity, enumerable: false });
    }
  }
  Object.defineProperties(Store.prototype, {
    getCapacity: {
      enumerable: false,
      value(this: any, resource?: string): number | null {
        if (resource && this._perCap && resource in this._perCap) {
          return this._perCap[resource];
        }
        return this._totalCap;
      },
    },
    getUsedCapacity: {
      enumerable: false,
      value(this: any, resource?: string): number {
        if (resource) return this._backing[resource] ?? 0;
        return sumStore(this._backing);
      },
    },
    getFreeCapacity: {
      enumerable: false,
      value(this: any, resource?: string): number | null {
        const cap = this.getCapacity(resource);
        if (cap === null) return null;
        if (resource && this._perCap && resource in this._perCap) {
          return Math.max(0, cap - (this._backing[resource] ?? 0));
        }
        return Math.max(0, cap - sumStore(this._backing));
      },
    },
  });

  // ── RoomTerrain ──────────────────────────────────────────────────────────
  class RoomTerrain {
    roomName: string;
    constructor(roomName: string) {
      this.roomName = roomName;
    }
    get(x: number, y: number): number {
      return getRoomTerrainValue(getWorld(), this.roomName, x, y);
    }
    getRawBuffer(dest?: Uint8Array): Uint8Array {
      const room = getWorld().rooms[this.roomName];
      const src = room ? room.terrain : new Uint8Array(2500);
      if (dest) {
        dest.set(src);
        return dest;
      }
      return new Uint8Array(src);
    }
  }

  // ── RoomVisual ───────────────────────────────────────────────────────────
  class RoomVisual {
    roomName: string;
    constructor(roomName = "") {
      this.roomName = roomName;
    }
    private push(item: any): this {
      const room = getWorld().rooms[this.roomName];
      if (room) {
        if (!room.visuals[factionId]) room.visuals[factionId] = [];
        if (room.visuals[factionId].length < 500) {
          room.visuals[factionId].push(item);
        }
      }
      return this;
    }
    line(x1: any, y1: any, x2?: any, y2?: any, style?: any) {
      return this.push({ t: "l", x1, y1, x2, y2, s: style });
    }
    circle(x: any, y?: any, style?: any) {
      return this.push({ t: "c", x, y, s: style });
    }
    rect(x: any, y: any, w?: any, h?: any, style?: any) {
      return this.push({ t: "r", x, y, w, h, s: style });
    }
    poly(points: any[], style?: any) {
      return this.push({ t: "p", points, s: style });
    }
    text(text: string, x: any, y?: any, style?: any) {
      return this.push({ t: "t", text, x, y, s: style });
    }
    clear() {
      const room = getWorld().rooms[this.roomName];
      if (room) delete room.visuals[factionId];
      return this;
    }
    getSize() {
      const room = getWorld().rooms[this.roomName];
      return room?.visuals[factionId]?.length ?? 0;
    }
    export() {
      const room = getWorld().rooms[this.roomName];
      return JSON.stringify(room?.visuals[factionId] ?? []);
    }
    import(val: string) {
      const room = getWorld().rooms[this.roomName];
      if (room) room.visuals[factionId] = JSON.parse(val);
      return this;
    }
  }

  // ── RoomPosition ─────────────────────────────────────────────────────────
  class RoomPosition {
    x: number;
    y: number;
    roomName: string;

    constructor(x: number, y: number, roomName: string) {
      this.x = Math.floor(x);
      this.y = Math.floor(y);
      this.roomName = roomName;
    }

    private toPos(first: any, second?: any): { x: number; y: number; roomName: string } | null {
      if (first === undefined || first === null) return null;
      if (typeof first === "number" && typeof second === "number") {
        return { x: first, y: second, roomName: this.roomName };
      }
      if (first.pos) return first.pos;
      if (typeof first.x === "number" && typeof first.y === "number") {
        return { x: first.x, y: first.y, roomName: first.roomName ?? this.roomName };
      }
      return null;
    }

    getRangeTo(first: any, second?: any): number {
      const p = this.toPos(first, second);
      if (!p || p.roomName !== this.roomName) return Infinity;
      return posRange(this.x, this.y, p.x, p.y);
    }

    inRangeTo(first: any, second?: any, third?: any): boolean {
      if (typeof first === "number" && typeof second === "number") {
        return this.getRangeTo(first, second) <= (third ?? 0);
      }
      return this.getRangeTo(first) <= (second ?? 0);
    }

    isNearTo(first: any, second?: any): boolean {
      return this.getRangeTo(first, second) <= 1;
    }

    isEqualTo(first: any, second?: any): boolean {
      const p = this.toPos(first, second);
      return Boolean(p && p.roomName === this.roomName && p.x === this.x && p.y === this.y);
    }

    getDirectionTo(first: any, second?: any): number {
      const p = this.toPos(first, second);
      if (!p) return 0;
      if (p.roomName !== this.roomName) {
        const c1 = parseRoomName(this.roomName);
        const c2 = parseRoomName(p.roomName);
        if (c1 && c2) {
          const dx = c2.wx * 50 + p.x - (c1.wx * 50 + this.x);
          const dy = c2.wy * 50 + p.y - (c1.wy * 50 + this.y);
          return deltaToDirection(dx, dy);
        }
        return 0;
      }
      return deltaToDirection(p.x - this.x, p.y - this.y);
    }

    findInRange(typeOrObjects: any, range: number, opts?: { filter?: any }): any[] {
      const list = Array.isArray(typeOrObjects)
        ? typeOrObjects
        : wrappedRooms.get(this.roomName)?.find(typeOrObjects) ?? [];
      return list.filter((o: any) => this.getRangeTo(o) <= range && matchFilter(o, opts?.filter));
    }

    findClosestByRange(typeOrObjects: any, opts?: { filter?: any }): any {
      const list = Array.isArray(typeOrObjects)
        ? typeOrObjects
        : wrappedRooms.get(this.roomName)?.find(typeOrObjects) ?? [];
      let best: any = null;
      let bestRange = Infinity;
      for (const o of list) {
        if (!matchFilter(o, opts?.filter)) continue;
        const r = this.getRangeTo(o);
        if (r < bestRange) {
          bestRange = r;
          best = o;
        }
      }
      return best;
    }

    findClosestByPath(typeOrObjects: any, opts: any = {}): any {
      const list = Array.isArray(typeOrObjects)
        ? typeOrObjects
        : wrappedRooms.get(this.roomName)?.find(typeOrObjects) ?? [];
      const filtered = list.filter((o: any) => matchFilter(o, opts?.filter));
      if (filtered.length === 0) return null;
      const goals = filtered.map((o: any) => ({ pos: o.pos ?? o, range: opts.range ?? 1 }));
      const res = PathFinder.search(this, goals, {
        plainCost: opts.plainCost ?? 1,
        swampCost: opts.swampCost ?? 5,
        maxOps: opts.maxOps ?? 2000,
        maxRooms: 1,
        roomCallback: opts.costCallback
          ? (rn: string) => opts.costCallback(rn, new PathFinder.CostMatrix())
          : undefined,
      });
      if (res.incomplete && res.path.length === 0) return this.findClosestByRange(filtered);
      const endPos = res.path.length > 0 ? (res.path[res.path.length - 1] as RoomPosition) : this;
      return typeof endPos.findClosestByRange === "function"
        ? endPos.findClosestByRange(filtered)
        : this.findClosestByRange(filtered);
    }

    findPathTo(first: any, second?: any, third?: any): any[] {
      const room = wrappedRooms.get(this.roomName);
      if (!room) return [];
      if (typeof first === "number" && typeof second === "number") {
        return room.findPath(this, new RoomPosition(first, second, this.roomName), third);
      }
      return room.findPath(this, first, second);
    }

    look(): any[] {
      return wrappedRooms.get(this.roomName)?.lookAt(this.x, this.y) ?? [];
    }

    lookFor(type: string): any[] {
      return wrappedRooms.get(this.roomName)?.lookForAt(type, this.x, this.y) ?? [];
    }

    createConstructionSite(structureType: string, name?: string): number {
      return wrappedRooms.get(this.roomName)?.createConstructionSite(this.x, this.y, structureType, name) ?? C.ERR_INVALID_TARGET;
    }

    createFlag(name?: string, color?: number, secondaryColor?: number): string | number {
      return wrappedRooms.get(this.roomName)?.createFlag(this.x, this.y, name, color, secondaryColor) ?? C.ERR_INVALID_ARGS;
    }

    toString(): string {
      return `[room ${this.roomName} pos ${this.x},${this.y}]`;
    }
  }

  // ── PathFinder bound to this realm's RoomPosition ────────────────────────
  const PathFinder = createPathFinder(
    (roomName) => getWorld().rooms[roomName]?.terrain,
    (x, y, roomName) => new RoomPosition(x, y, roomName),
    () => Object.keys(getWorld().rooms),
  );
  const rawPfSearch = PathFinder.search.bind(PathFinder);
  PathFinder.search = (origin: any, goal: any, opts?: any) => {
    checkCpuGate();
    const res = rawPfSearch(origin, goal, opts);
    chargeModelCpu(CPU_MODEL_COSTS.pathFinderBase + (res.ops ?? 0) * CPU_MODEL_COSTS.pathFinderPerOp);
    return res;
  };

  // ── RoomObject base ──────────────────────────────────────────────────────
  class RoomObject {
    pos: RoomPosition;
    room: any;
    effects: any[];
    constructor(pos: RoomPosition, room: any, effects: any[] = []) {
      this.pos = pos;
      this.room = room;
      this.effects = effects.filter((e) => e.ticksRemaining > 0).map((e) => ({ ...e }));
    }
  }

  // ── Structure Hierarchy ──────────────────────────────────────────────────
  class Structure extends RoomObject {
    id: string;
    structureType: string;
    hits: number | undefined;
    hitsMax: number | undefined;
    constructor(s: StructureState, room: any) {
      super(new RoomPosition(s.pos.x, s.pos.y, s.pos.roomName), room, s.effects);
      this.id = s.id;
      this.structureType = s.structureType;
      if (isIndestructibleStructure(s)) {
        this.hits = undefined;
        this.hitsMax = undefined;
      } else {
        this.hits = s.hits;
        this.hitsMax = s.hitsMax;
      }
    }
    destroy(): number {
      if (!C.CONSTRUCTION_COST[this.structureType]) return C.ERR_INVALID_TARGET;
      emit("structure_destroy", this.id, {});
      return C.OK;
    }
    isActive(): boolean {
      const world = getWorld();
      const s = world.structures[this.id];
      if (!s) return false;
      return isStructureActive(world, s);
    }
    notifyWhenAttacked(enabled: boolean): number {
      emit("notify_when_attacked", this.id, { enabled: Boolean(enabled) });
      return C.OK;
    }
  }

  class OwnedStructure extends Structure {
    my: boolean;
    owner?: { username: string };
    constructor(s: StructureState, room: any) {
      super(s, room);
      const world = getWorld();
      this.my = s.ownerId === factionId;
      this.owner = s.ownerId ? { username: world.factions[s.ownerId]?.username ?? s.ownerId } : undefined;
    }
  }

  class StructureSpawning {
    directions?: number[];
    name: string;
    needTime: number;
    remainingTime: number;
    spawn: any;
    constructor(sp: NonNullable<StructureState["spawning"]>, spawnObj: any) {
      this.name = sp.name;
      this.needTime = sp.needTime;
      this.remainingTime = sp.remainingTime;
      this.directions = sp.directions;
      this.spawn = spawnObj;
    }
    cancel(): number {
      if (!this.spawn.my) return C.ERR_NOT_OWNER;
      emit("spawn_cancel", this.spawn.id, {});
      return C.OK;
    }
    setDirections(directions: number[]): number {
      if (!this.spawn.my) return C.ERR_NOT_OWNER;
      emit("spawn_set_directions", this.spawn.id, { directions });
      return C.OK;
    }
  }

  class StructureSpawn extends OwnedStructure {
    name: string;
    store: Store;
    spawning: StructureSpawning | null;
    constructor(s: StructureState, room: any) {
      super(s, room);
      this.name = s.name ?? s.id;
      this.store = new Store(s.store, C.SPAWN_ENERGY_CAPACITY, { energy: C.SPAWN_ENERGY_CAPACITY });
      this.spawning = s.spawning ? new StructureSpawning(s.spawning, this) : null;
    }
    get energy() { return this.store.energy; }
    get energyCapacity() { return C.SPAWN_ENERGY_CAPACITY; }
    get memory() {
      const m = ensureMemory();
      if (!m.spawns) m.spawns = {};
      if (!m.spawns[this.name]) m.spawns[this.name] = {};
      return m.spawns[this.name];
    }
    set memory(val: any) {
      const m = ensureMemory();
      if (!m.spawns) m.spawns = {};
      m.spawns[this.name] = val;
    }
    canCreateCreep(body: string[], name?: string): number {
      return this.spawnCreep(body, name ?? `dry_${getWorld().rng()}`, { dryRun: true });
    }
    createCreep(body: string[], name?: string, memory?: any): string | number {
      const n = name ?? `creep_${getWorld().time}_${Math.floor(getWorld().rng() * 10000)}`;
      const res = this.spawnCreep(body, n, { memory });
      return res === C.OK ? n : res;
    }
    spawnCreep(body: string[], name: string, opts: any = {}): number {
      if (!name || typeof opts !== "object" || opts === null) return C.ERR_INVALID_ARGS;
      name = String(name);
      if (name.length > 100) return C.ERR_INVALID_ARGS;
      const world = getWorld();
      if (createdCreepNames.has(name)) return C.ERR_NAME_EXISTS;
      for (const c of Object.values(world.creeps)) {
        if (c.name === name && c.ownerId === factionId) return C.ERR_NAME_EXISTS;
      }
      const energyStructures: string[] | undefined = Array.isArray(opts.energyStructures)
        ? Array.from(
            new Set(
              (opts.energyStructures as any[])
                .map((s) => s?.id)
                .filter((id): id is string => typeof id === "string"),
            ),
          )
        : undefined;
      let directions: number[] | undefined = opts.directions;
      if (directions !== undefined) {
        if (!Array.isArray(directions)) return C.ERR_INVALID_ARGS;
        directions = [...new Set(directions.map((d: any) => Number(d)))];
        if (
          directions.length === 0 ||
          !directions.every((d) => d >= 1 && d <= 8 && d === (d | 0))
        ) {
          return C.ERR_INVALID_ARGS;
        }
      }
      if (!this.my) return C.ERR_NOT_OWNER;
      if (this.spawning) return C.ERR_BUSY;
      if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
      if (!Array.isArray(body) || body.length === 0 || body.length > C.MAX_CREEP_SIZE) return C.ERR_INVALID_ARGS;
      for (let i = 0; i < body.length; i++) {
        if (!C.BODYPARTS_ALL.includes(body[i])) return C.ERR_INVALID_ARGS;
      }
      const cost = calcBodyCost(body);
      let energyAvailable: number;
      if (energyStructures) {
        energyAvailable = 0;
        for (const id of energyStructures) {
          const s = world.structures[id];
          if (!s || s.pos.roomName !== this.pos.roomName || s.ownerId !== factionId) continue;
          if (s.structureType !== "spawn" && s.structureType !== "extension") continue;
          if (!isStructureActive(world, s)) continue;
          energyAvailable += s.store.energy ?? 0;
        }
      } else {
        energyAvailable = getRoomEnergyStats(world, this.pos.roomName, factionId).energyAvailable;
      }
      if (energyAvailable < cost) return C.ERR_NOT_ENOUGH_ENERGY;
      if (opts.dryRun) return C.OK;
      createdCreepNames.add(name);
      if (opts.memory) {
        const m = ensureMemory();
        if (!m.creeps) m.creeps = {};
        m.creeps[name] = JSON.parse(JSON.stringify(opts.memory));
      }
      emit("spawn_creep", this.id, {
        body: [...body],
        name,
        directions,
        energyStructures,
      });
      return C.OK;
    }
    renewCreep(target: any): number {
      if (this.spawning) return C.ERR_BUSY;
      if (
        !target ||
        !target.id ||
        !(target instanceof Creep) ||
        target.spawning ||
        !Array.isArray(target.body) ||
        target.body.some((p: any) => p.type === C.CLAIM)
      ) {
        return C.ERR_INVALID_TARGET;
      }
      if (!this.my || !target.my) return C.ERR_NOT_OWNER;
      if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
      if (!this.pos.isNearTo(target)) return C.ERR_NOT_IN_RANGE;
      const bodyTypes = target.body.map((p: any) => p.type);
      const cost = Math.ceil((C.SPAWN_RENEW_RATIO * calcBodyCost(bodyTypes)) / C.CREEP_SPAWN_TIME / bodyTypes.length);
      if ((this.room?.energyAvailable ?? 0) < cost) return C.ERR_NOT_ENOUGH_ENERGY;
      const effect = Math.floor((C.SPAWN_RENEW_RATIO * C.CREEP_LIFE_TIME) / C.CREEP_SPAWN_TIME / bodyTypes.length);
      if ((target.ticksToLive ?? 0) + effect > C.CREEP_LIFE_TIME) return C.ERR_FULL;
      emit("renew_creep", this.id, { targetId: target.id });
      return C.OK;
    }
    recycleCreep(target: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
      if (!target || !this.pos.isNearTo(target)) return C.ERR_NOT_IN_RANGE;
      emit("recycle_creep", this.id, { targetId: target.id });
      return C.OK;
    }
  }
  (StructureSpawn as any).Spawning = StructureSpawning;

  class StructureExtension extends OwnedStructure {
    store: Store;
    constructor(s: StructureState, room: any) {
      super(s, room);
      const cap = C.EXTENSION_ENERGY_CAPACITY[room?.controller?.level ?? 1] ?? 50;
      this.store = new Store(s.store, cap, { energy: cap });
    }
    get energy() { return this.store.energy; }
    get energyCapacity() { return this.store.getCapacity("energy"); }
  }

  class StructureRoad extends Structure {
    ticksToDecay: number;
    constructor(s: StructureState, room: any) {
      super(s, room);
      this.ticksToDecay = s.ticksToDecay ?? C.ROAD_DECAY_TIME;
    }
  }

  class StructureWall extends Structure {}

  class StructureRampart extends OwnedStructure {
    isPublic: boolean;
    ticksToDecay: number;
    constructor(s: StructureState, room: any) {
      super(s, room);
      this.isPublic = Boolean(s.isPublic);
      this.ticksToDecay = s.ticksToDecay ?? C.RAMPART_DECAY_TIME;
    }
    setPublic(isPublic: boolean): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      emit("rampart_set_public", this.id, { isPublic: Boolean(isPublic) });
      return C.OK;
    }
  }

  class StructureKeeperLair extends OwnedStructure {
    ticksToSpawn?: number;
    constructor(s: StructureState, room: any) {
      super(s, room);
      this.ticksToSpawn = s.ticksToSpawn;
    }
  }

  class StructurePortal extends Structure {
    destination: RoomPosition;
    ticksToDecay?: number;
    constructor(s: StructureState, room: any) {
      super(s, room);
      const d = s.destination ?? { x: 25, y: 25, roomName: s.pos.roomName };
      this.destination = new RoomPosition(d.x, d.y, d.roomName);
      this.ticksToDecay = s.ticksToDecay;
    }
  }

  class StructureController extends OwnedStructure {
    level: number;
    progress: number;
    progressTotal: number;
    ticksToDowngrade?: number;
    upgradeBlocked: number;
    safeMode?: number;
    safeModeAvailable: number;
    safeModeCooldown?: number;
    reservation?: { username: string; ticksToEnd: number };
    sign?: { username: string; text: string; time: number; datetime: Date };
    isPowerEnabled: boolean;
    constructor(s: StructureState, room: any) {
      super(s, room);
      this.level = s.level ?? 0;
      this.progress = s.progress ?? 0;
      this.progressTotal = C.CONTROLLER_LEVELS[this.level] ?? 0;
      this.ticksToDowngrade = this.level > 0 && s.ownerId ? (s.ticksToDowngrade ?? C.CONTROLLER_DOWNGRADE[this.level] ?? 0) : undefined;
      this.upgradeBlocked = s.upgradeBlocked ?? 0;
      this.safeMode = s.safeMode;
      this.safeModeAvailable = s.safeModeAvailable ?? 0;
      this.safeModeCooldown = s.safeModeCooldown;
      this.reservation = s.reservation
        ? { username: s.reservation.username, ticksToEnd: s.reservation.ticksToEnd }
        : undefined;
      this.sign = s.sign ? { ...s.sign } : undefined;
      this.isPowerEnabled = Boolean(s.isPowerEnabled);
    }
    activateSafeMode(): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (this.safeMode && this.safeMode > 0) return C.ERR_BUSY;
      if (this.safeModeCooldown && this.safeModeCooldown > 0) return C.ERR_TIRED;
      if (this.safeModeAvailable <= 0) return C.ERR_NOT_ENOUGH_RESOURCES;
      emit("activate_safe_mode", this.id, {});
      return C.OK;
    }
    unclaim(): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      emit("unclaim_controller", this.id, {});
      return C.OK;
    }
  }

  class StructureLink extends OwnedStructure {
    cooldown: number;
    store: Store;
    constructor(s: StructureState, room: any) {
      super(s, room);
      this.cooldown = s.cooldown ?? 0;
      this.store = new Store(s.store, C.LINK_CAPACITY, { energy: C.LINK_CAPACITY });
    }
    get energy() { return this.store.energy; }
    get energyCapacity() { return C.LINK_CAPACITY; }
    transferEnergy(target: any, amount?: number): number {
      if (amount !== undefined && amount < 0) return C.ERR_INVALID_ARGS;
      if (!target?.id || target === this || target.structureType !== "link") return C.ERR_INVALID_TARGET;
      if (!this.my || !target.my) return C.ERR_NOT_OWNER;
      if (this.cooldown > 0) return C.ERR_TIRED;
      if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
      if (!this.store.energy) return C.ERR_NOT_ENOUGH_ENERGY;
      const targetFree = Math.max(0, C.LINK_CAPACITY - (target.store?.energy ?? 0));
      const amt = amount !== undefined && amount !== 0 ? amount : Math.min(this.store.energy, targetFree);
      if (this.store.energy < amt) return C.ERR_NOT_ENOUGH_ENERGY;
      if ((target.store?.energy ?? 0) + amt > C.LINK_CAPACITY) return C.ERR_FULL;
      if (target.pos.roomName !== this.pos.roomName) return C.ERR_NOT_IN_RANGE;
      emit("link_transfer", this.id, { targetId: target.id, amount: amt });
      return C.OK;
    }
  }

  class StructureStorage extends OwnedStructure {
    store: Store;
    constructor(s: StructureState, room: any) {
      super(s, room);
      const eff = s.effects.find((e) => e.effect === C.PWR_OPERATE_STORAGE);
      const bonus = eff ? C.POWER_INFO[C.PWR_OPERATE_STORAGE]?.effect?.[(eff.level ?? 1) - 1] ?? 0 : 0;
      this.store = new Store(s.store, C.STORAGE_CAPACITY + bonus);
    }
  }

  class StructureContainer extends Structure {
    store: Store;
    ticksToDecay: number;
    constructor(s: StructureState, room: any) {
      super(s, room);
      this.store = new Store(s.store, C.CONTAINER_CAPACITY);
      this.ticksToDecay = s.ticksToDecay ?? C.CONTAINER_DECAY_TIME_OWNED;
    }
  }

  class StructureTower extends OwnedStructure {
    store: Store;
    constructor(s: StructureState, room: any) {
      super(s, room);
      this.store = new Store(s.store, C.TOWER_CAPACITY, { energy: C.TOWER_CAPACITY });
    }
    get energy() { return this.store.energy; }
    get energyCapacity() { return C.TOWER_CAPACITY; }
    attack(target: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
      if (!target?.id || typeof target.hits !== "number") return C.ERR_INVALID_TARGET;
      if (this.store.energy < C.TOWER_ENERGY_COST) return C.ERR_NOT_ENOUGH_ENERGY;
      emit("tower_attack", this.id, { targetId: target.id });
      return C.OK;
    }
    heal(target: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
      if (!target?.id) return C.ERR_INVALID_TARGET;
      if (this.store.energy < C.TOWER_ENERGY_COST) return C.ERR_NOT_ENOUGH_ENERGY;
      emit("tower_heal", this.id, { targetId: target.id });
      return C.OK;
    }
    repair(target: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
      if (!target?.id || !target.structureType || typeof target.hits !== "number") return C.ERR_INVALID_TARGET;
      if (this.store.energy < C.TOWER_ENERGY_COST) return C.ERR_NOT_ENOUGH_ENERGY;
      emit("tower_repair", this.id, { targetId: target.id });
      return C.OK;
    }
  }

  class StructureObserver extends OwnedStructure {
    observeRoom(roomName: string): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (typeof roomName !== "string" || !/^(W|E)\d+(S|N)\d+$/.test(roomName)) {
        return C.ERR_INVALID_ARGS;
      }
      if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
      const hasOp = this.effects.some((e) => e.effect === C.PWR_OPERATE_OBSERVER && e.ticksRemaining > 0);
      if (!hasOp && getRoomLinearDistance(this.pos.roomName, roomName) > C.OBSERVER_RANGE) {
        return C.ERR_NOT_IN_RANGE;
      }
      emit("observe_room", this.id, { roomName });
      return C.OK;
    }
  }

  class StructurePowerBank extends Structure {
    power: number;
    ticksToDecay: number;
    constructor(s: StructureState, room: any) {
      super(s, room);
      this.power = s.power ?? C.POWER_BANK_CAPACITY_MIN;
      this.ticksToDecay = s.ticksToDecay ?? C.POWER_BANK_DECAY;
    }
  }

  class StructurePowerSpawn extends OwnedStructure {
    store: Store;
    constructor(s: StructureState, room: any) {
      super(s, room);
      this.store = new Store(s.store, null, {
        energy: C.POWER_SPAWN_ENERGY_CAPACITY,
        power: C.POWER_SPAWN_POWER_CAPACITY,
      });
    }
    get energy() { return this.store.energy; }
    get energyCapacity() { return C.POWER_SPAWN_ENERGY_CAPACITY; }
    get power() { return this.store.power ?? 0; }
    get powerCapacity() { return C.POWER_SPAWN_POWER_CAPACITY; }
    processPower(): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
      let amount = 1;
      const eff = this.effects.find((e) => e.effect === C.PWR_OPERATE_POWER && e.ticksRemaining > 0);
      if (eff) {
        amount += C.POWER_INFO[C.PWR_OPERATE_POWER]?.effect?.[(eff.level ?? 1) - 1] ?? 0;
      }
      if (this.power < amount || this.energy < amount * C.POWER_SPAWN_ENERGY_RATIO) {
        return C.ERR_NOT_ENOUGH_RESOURCES;
      }
      emit("process_power", this.id, {});
      return C.OK;
    }
  }

  class StructureExtractor extends OwnedStructure {
    cooldown: number;
    constructor(s: StructureState, room: any) {
      super(s, room);
      this.cooldown = s.cooldown ?? 0;
    }
  }

  class StructureLab extends OwnedStructure {
    cooldown: number;
    mineralType: string | null;
    store: Store;
    constructor(s: StructureState, room: any) {
      super(s, room);
      this.cooldown = s.cooldown ?? 0;
      const mineralKeys = Object.keys(s.store).filter((k) => k !== "energy" && s.store[k] > 0);
      this.mineralType = mineralKeys[0] ?? s.mineralType ?? null;
      const perCap: Record<string, number> = { energy: C.LAB_ENERGY_CAPACITY };
      if (this.mineralType) perCap[this.mineralType] = C.LAB_MINERAL_CAPACITY;
      this.store = new Store(s.store, null, perCap);
    }
    get energy() { return this.store.energy; }
    get mineralAmount() { return this.mineralType ? this.store[this.mineralType] ?? 0 : 0; }
    runReaction(lab1: any, lab2: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
      if (this.cooldown > 0) return C.ERR_TIRED;
      if (!lab1?.mineralType || !lab2?.mineralType) return C.ERR_NOT_ENOUGH_RESOURCES;
      const prod = C.REACTIONS[lab1.mineralType]?.[lab2.mineralType];
      if (!prod) return C.ERR_INVALID_ARGS;
      if (this.pos.getRangeTo(lab1) > 2 || this.pos.getRangeTo(lab2) > 2) return C.ERR_NOT_IN_RANGE;
      emit("lab_reaction", this.id, { lab1Id: lab1.id, lab2Id: lab2.id });
      return C.OK;
    }
    reverseReaction(lab1: any, lab2: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
      if (this.cooldown > 0) return C.ERR_TIRED;
      if (!this.mineralType) return C.ERR_NOT_ENOUGH_RESOURCES;
      if (this.pos.getRangeTo(lab1) > 2 || this.pos.getRangeTo(lab2) > 2) return C.ERR_NOT_IN_RANGE;
      emit("lab_reverse_reaction", this.id, { lab1Id: lab1.id, lab2Id: lab2.id });
      return C.OK;
    }
    boostCreep(creep: any, bodyPartsCount?: number): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
      if (!creep?.id || !Array.isArray(creep.body) || creep.spawning) return C.ERR_INVALID_TARGET;
      if (!this.pos.isNearTo(creep)) return C.ERR_NOT_IN_RANGE;
      if (this.store.energy < C.LAB_BOOST_ENERGY || this.mineralAmount < C.LAB_BOOST_MINERAL) {
        return C.ERR_NOT_ENOUGH_RESOURCES;
      }
      const reqParts = bodyPartsCount || 0;
      const nonBoosted = this.mineralType
        ? creep.body.filter((p: any) => !p.boost && C.BOOSTS[p.type]?.[this.mineralType!]).length
        : 0;
      if (!nonBoosted || (reqParts && reqParts > nonBoosted)) return C.ERR_NOT_FOUND;
      emit("lab_boost", this.id, { creepId: creep.id, bodyPartsCount: reqParts });
      return C.OK;
    }
    unboostCreep(creep: any): number {
      if (!creep?.id || !Array.isArray(creep.body)) return C.ERR_INVALID_TARGET;
      if (!this.my || !creep.my) return C.ERR_NOT_OWNER;
      if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
      if (this.cooldown > 0) return C.ERR_TIRED;
      if (!creep.body.some((p: any) => Boolean(p.boost))) return C.ERR_NOT_FOUND;
      if (!this.pos.isNearTo(creep)) return C.ERR_NOT_IN_RANGE;
      emit("lab_unboost", this.id, { creepId: creep.id });
      return C.OK;
    }
  }

  class StructureTerminal extends OwnedStructure {
    cooldown: number;
    store: Store;
    constructor(s: StructureState, room: any) {
      super(s, room);
      this.cooldown = s.cooldown ?? 0;
      this.store = new Store(s.store, C.TERMINAL_CAPACITY);
    }
    send(resourceType: string, amount: number, destination: string, description?: string): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
      if (!/^(W|E)\d+(N|S)\d+$/.test(destination)) return C.ERR_INVALID_ARGS;
      if (!C.RESOURCES_ALL.includes(resourceType)) return C.ERR_INVALID_ARGS;
      if (!amount || amount <= 0 || (this.store[resourceType] ?? 0) < amount) return C.ERR_NOT_ENOUGH_RESOURCES;
      if (this.cooldown > 0) return C.ERR_TIRED;
      const fee = calcTransactionCost(amount, this.pos.roomName, destination);
      const neededEnergy = resourceType === "energy" ? amount + fee : fee;
      if (this.store.energy < neededEnergy) return C.ERR_NOT_ENOUGH_RESOURCES;
      if (description && (typeof description !== "string" || description.length > 100)) return C.ERR_INVALID_ARGS;
      emit("terminal_send", this.id, { resourceType, amount, destination, description });
      return C.OK;
    }
  }

  class StructureNuker extends OwnedStructure {
    cooldown: number;
    store: Store;
    constructor(s: StructureState, room: any) {
      super(s, room);
      this.cooldown = s.cooldown ?? 0;
      this.store = new Store(s.store, null, {
        energy: C.NUKER_ENERGY_CAPACITY,
        G: C.NUKER_GHODIUM_CAPACITY,
      });
    }
    launchNuke(pos: RoomPosition): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
      if (this.cooldown > 0) return C.ERR_TIRED;
      if (this.store.energy < C.NUKER_ENERGY_CAPACITY || (this.store.G ?? 0) < C.NUKER_GHODIUM_CAPACITY) {
        return C.ERR_NOT_ENOUGH_RESOURCES;
      }
      if (!pos || !Number.isInteger(pos.x) || !Number.isInteger(pos.y) || pos.x < 0 || pos.x > 49 || pos.y < 0 || pos.y > 49 || typeof pos.roomName !== "string" || !/^(W|E)\d+(S|N)\d+$/.test(pos.roomName)) {
        return C.ERR_INVALID_ARGS;
      }
      if (getRoomLinearDistance(this.pos.roomName, pos.roomName) > C.NUKE_RANGE) {
        return C.ERR_NOT_IN_RANGE;
      }
      emit("launch_nuke", this.id, { pos: { x: pos.x, y: pos.y, roomName: pos.roomName } });
      return C.OK;
    }
  }

  class StructureFactory extends OwnedStructure {
    cooldown: number;
    level: number | undefined;
    store: Store;
    constructor(s: StructureState, room: any) {
      super(s, room);
      this.cooldown = s.cooldown ?? 0;
      this.level = s.level;
      this.store = new Store(s.store, C.FACTORY_CAPACITY);
    }
    produce(resourceType: string): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (this.cooldown > 0) return C.ERR_TIRED;
      const recipe = C.COMMODITIES[resourceType];
      if (!recipe) return C.ERR_INVALID_ARGS;
      if (recipe.level && recipe.level != this.level) {
        return C.ERR_INVALID_TARGET;
      }
      if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
      const raw = getWorld().structures[this.id];
      if (recipe.level && (this.level ?? 0) > 0) {
        const hasOp = raw?.effects?.some(
          (e) => e.effect === C.PWR_OPERATE_FACTORY && e.level === recipe.level && e.ticksRemaining >= 0,
        );
        if (!hasOp) return C.ERR_BUSY;
      }
      for (const [comp, amt] of Object.entries(recipe.components)) {
        if ((this.store[comp] ?? 0) < (amt as number)) return C.ERR_NOT_ENOUGH_RESOURCES;
      }
      const cap = raw?.storeCapacity ?? 0;
      const compSum = Object.values(recipe.components).reduce((a: number, b: any) => a + Number(b), 0);
      if (!cap || sumStore(raw!.store) - compSum + (recipe.amount || 1) > cap) {
        return C.ERR_FULL;
      }
      emit("factory_produce", this.id, { resourceType });
      return C.OK;
    }
  }

  class StructureInvaderCore extends OwnedStructure {
    level: number;
    ticksToDeploy?: number;
    ticksToDecay?: number;
    spawning: StructureSpawning | null;
    constructor(s: StructureState, room: any) {
      super(s, room);
      this.level = s.level ?? 0;
      this.ticksToDeploy = s.ticksToDeploy;
      this.ticksToDecay = s.ticksToDecay;
      this.spawning = s.spawning ? new StructureSpawning(s.spawning, this) : null;
    }
  }

  // ── Other Room Objects ───────────────────────────────────────────────────
  class Source extends RoomObject {
    id: string;
    energy: number;
    energyCapacity: number;
    ticksToRegeneration: number;
    constructor(s: any, room: any) {
      super(new RoomPosition(s.pos.x, s.pos.y, s.pos.roomName), room, s.effects);
      this.id = s.id;
      this.energy = s.energy;
      this.energyCapacity = s.energyCapacity;
      this.ticksToRegeneration = s.ticksToRegeneration;
    }
  }

  class Mineral extends RoomObject {
    id: string;
    mineralType: string;
    mineralAmount: number;
    density: number;
    ticksToRegeneration: number;
    constructor(m: any, room: any) {
      super(new RoomPosition(m.pos.x, m.pos.y, m.pos.roomName), room, m.effects);
      this.id = m.id;
      this.mineralType = m.mineralType;
      this.mineralAmount = m.mineralAmount;
      this.density = m.density;
      this.ticksToRegeneration = m.ticksToRegeneration;
    }
  }

  class Deposit extends RoomObject {
    id: string;
    depositType: string;
    cooldown: number;
    lastCooldown: number;
    ticksToDecay: number;
    constructor(d: any, room: any) {
      super(new RoomPosition(d.pos.x, d.pos.y, d.pos.roomName), room);
      this.id = d.id;
      this.depositType = d.depositType;
      this.cooldown = d.cooldown;
      this.lastCooldown = d.lastCooldown;
      this.ticksToDecay = d.ticksToDecay;
    }
  }

  class Resource extends RoomObject {
    id: string;
    amount: number;
    resourceType: string;
    constructor(r: any, room: any) {
      super(new RoomPosition(r.pos.x, r.pos.y, r.pos.roomName), room);
      this.id = r.id;
      this.amount = r.amount;
      this.resourceType = r.resourceType;
    }
  }

  class Tombstone extends RoomObject {
    id: string;
    creep: { name: string; id: string; my: boolean };
    deathTime: number;
    ticksToDecay: number;
    store: Store;
    constructor(t: any, room: any) {
      super(new RoomPosition(t.pos.x, t.pos.y, t.pos.roomName), room);
      this.id = t.id;
      this.creep = { name: t.creepName, id: t.creepId, my: t.ownerId === factionId };
      this.deathTime = t.deathTime;
      this.ticksToDecay = t.ticksToDecay;
      this.store = new Store(t.store, null);
    }
  }

  class Ruin extends RoomObject {
    id: string;
    structure: { id: string; structureType: string };
    destroyTime: number;
    ticksToDecay: number;
    store: Store;
    constructor(r: any, room: any) {
      super(new RoomPosition(r.pos.x, r.pos.y, r.pos.roomName), room);
      this.id = r.id;
      this.structure = { id: r.structureId, structureType: r.structureType };
      this.destroyTime = r.destroyTime;
      this.ticksToDecay = r.ticksToDecay;
      this.store = new Store(r.store, null);
    }
  }

  class ConstructionSite extends RoomObject {
    id: string;
    my: boolean;
    owner: { username: string };
    progress: number;
    progressTotal: number;
    structureType: string;
    name?: string;
    constructor(cs: any, room: any) {
      super(new RoomPosition(cs.pos.x, cs.pos.y, cs.pos.roomName), room);
      const world = getWorld();
      this.id = cs.id;
      this.my = cs.ownerId === factionId;
      this.owner = { username: world.factions[cs.ownerId]?.username ?? cs.ownerId };
      this.progress = cs.progress;
      this.progressTotal = cs.progressTotal;
      this.structureType = cs.structureType;
      this.name = cs.name;
    }
    remove(): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      emit("remove_site", this.id, {});
      return C.OK;
    }
  }

  class Flag extends RoomObject {
    name: string;
    color: number;
    secondaryColor: number;
    constructor(f: any, room: any) {
      super(new RoomPosition(f.pos.x, f.pos.y, f.pos.roomName), room);
      this.name = f.name;
      this.color = f.color;
      this.secondaryColor = f.secondaryColor;
    }
    get memory() {
      const m = ensureMemory();
      if (!m.flags) m.flags = {};
      if (!m.flags[this.name]) m.flags[this.name] = {};
      return m.flags[this.name];
    }
    set memory(val: any) {
      const m = ensureMemory();
      if (!m.flags) m.flags = {};
      m.flags[this.name] = val;
    }
    remove(): number {
      emit("remove_flag", this.name, {});
      return C.OK;
    }
    setColor(color: number, secondaryColor?: number): number {
      emit("flag_color", this.name, { color, secondaryColor: secondaryColor ?? color });
      return C.OK;
    }
    setPosition(pos: any, y?: number): number {
      const target = typeof pos === "number" ? { x: pos, y, roomName: this.pos.roomName } : pos.pos ?? pos;
      emit("flag_pos", this.name, { pos: target });
      return C.OK;
    }
  }

  class Nuke extends RoomObject {
    id: string;
    launchRoomName: string;
    timeToLand: number;
    constructor(n: any, room: any) {
      super(new RoomPosition(n.pos.x, n.pos.y, n.pos.roomName), room);
      this.id = n.id;
      this.launchRoomName = n.launchRoomName;
      this.timeToLand = n.timeToLand;
    }
  }

  // ── Creep ────────────────────────────────────────────────────────────────
  class Creep extends RoomObject {
    id: string;
    name: string;
    my: boolean;
    owner: { username: string };
    body: Array<{ type: string; hits: number; boost?: string }>;
    hits: number;
    hitsMax: number;
    fatigue: number;
    store: Store;
    ticksToLive: number;
    spawning: boolean;
    saying?: string;

    constructor(c: CreepState, room: any) {
      super(new RoomPosition(c.pos.x, c.pos.y, c.pos.roomName), room, c.effects);
      const world = getWorld();
      this.id = c.id;
      this.name = c.name;
      this.my = c.ownerId === factionId;
      this.owner = { username: world.factions[c.ownerId]?.username ?? c.ownerId };
      this.body = c.body.map((p) => ({ ...p }));
      this.hits = c.hits;
      this.hitsMax = c.hitsMax;
      this.fatigue = c.fatigue;
      this.store = new Store(c.store, c.storeCapacity);
      this.ticksToLive = c.ticksToLive;
      this.spawning = c.spawning;
      this.saying = c.saying;
    }

    get carry() { return this.store; }
    get carryCapacity() { return this.store.getCapacity() ?? 0; }
    get memory() {
      const m = ensureMemory();
      if (!m.creeps) m.creeps = {};
      if (!m.creeps[this.name]) m.creeps[this.name] = {};
      return m.creeps[this.name];
    }
    set memory(val: any) {
      const m = ensureMemory();
      if (!m.creeps) m.creeps = {};
      m.creeps[this.name] = val;
    }

    getActiveBodyparts(type: string): number {
      let count = 0;
      for (const p of this.body) if (p.type === type && p.hits > 0) count++;
      return count;
    }

    move(direction: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (this.spawning) return C.ERR_BUSY;
      if (typeof direction === "object" && direction?.id) {
        emit("move_follow", this.id, { targetId: direction.id });
        return C.OK;
      }
      if (this.fatigue > 0) return C.ERR_TIRED;
      if (typeof direction !== "number" || direction < 1 || direction > 8) return C.ERR_INVALID_ARGS;
      emit("move", this.id, { direction });
      return C.OK;
    }

    moveByPath(path: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (this.spawning) return C.ERR_BUSY;
      if (this.fatigue > 0) return C.ERR_TIRED;
      let steps: any[] = [];
      if (typeof path === "string") {
        steps = Room.deserializePath(path);
      } else if (Array.isArray(path)) {
        steps = path;
      }
      if (steps.length === 0) return C.ERR_NOT_FOUND;
      const idx = steps.findIndex(
        (s) => s.x - (s.dx ?? 0) === this.pos.x && s.y - (s.dy ?? 0) === this.pos.y,
      );
      if (idx >= 0 && steps[idx].direction) {
        return this.move(steps[idx].direction);
      }
      const next = steps.find((s) => this.pos.getRangeTo(s.x, s.y) === 1);
      if (next) return this.move(next.direction ?? this.pos.getDirectionTo(next.x, next.y));
      return C.ERR_NOT_FOUND;
    }

    moveTo(first: any, second?: any, opts: any = {}): number {
      checkCpuGate();
      if (!this.my) return C.ERR_NOT_OWNER;
      if (this.spawning) return C.ERR_BUSY;
      if (this.getActiveBodyparts(C.MOVE) === 0) return C.ERR_NO_BODYPART;
      if (this.fatigue > 0) return C.ERR_TIRED;
      let target: RoomPosition;
      let options = opts;
      if (typeof first === "number" && typeof second === "number") {
        target = new RoomPosition(first, second, this.pos.roomName);
      } else {
        target = first?.pos ?? first;
        options = second ?? {};
      }
      if (!target) return C.ERR_INVALID_TARGET;
      if (this.pos.isEqualTo(target)) return C.OK;
      const range = options.range ?? 1;
      if (this.pos.inRangeTo(target, range)) return C.OK;

      const reusePath = options.reusePath ?? 5;
      const world = getWorld();
      if (reusePath > 0 && !options.noPathFinding) {
        const mem = this.memory;
        const cached = mem?._move;
        if (
          cached &&
          cached.dest &&
          cached.dest.x === target.x &&
          cached.dest.y === target.y &&
          cached.dest.room === target.roomName &&
          cached.room === this.pos.roomName &&
          cached.time + reusePath >= world.time &&
          typeof cached.path === "string" &&
          cached.path.length >= 4
        ) {
          const mv = this.moveByPath(cached.path);
          if (mv === C.OK) return C.OK;
        }
      }
      if (options.noPathFinding) return C.ERR_NOT_FOUND;

      const res = PathFinder.search(
        this.pos,
        { pos: target, range },
        {
          plainCost: options.plainCost ?? 2,
          swampCost: options.swampCost ?? 10,
          maxOps: options.maxOps ?? 2000,
          maxRooms: options.maxRooms ?? 16,
          roomCallback: (rn: string) => {
            const room = wrappedRooms.get(rn);
            if (!room) return undefined;
            const m = new PathFinder.CostMatrix();
            const structs = tickIdx.structuresByRoom.get(rn) ?? [];
            for (let i = 0; i < structs.length; i++) {
              const s = structs[i];
              if (s.structureType === "road" && !options.ignoreRoads) {
                m.set(s.pos.x, s.pos.y, 1);
              } else if (
                C.OBSTACLE_OBJECT_TYPES.includes(s.structureType) ||
                (s.structureType === "rampart" && !isFriendly(world, s.ownerId, factionId) && !s.isPublic)
              ) {
                m.set(s.pos.x, s.pos.y, 255);
              }
            }
            // B.4: natural obstacles (sources, minerals, deposits) are never walkable
            markNaturalObstacles(rn, m);
            // P5: own non-walkable construction sites block movement
            markNaturalObstacles(rn, m);
            const sites = tickIdx.sitesByRoom.get(rn) ?? [];
            for (let i = 0; i < sites.length; i++) {
              const cs = sites[i];
              if (cs.ownerId === factionId && C.OBSTACLE_OBJECT_TYPES.includes(cs.structureType)) {
                m.set(cs.pos.x, cs.pos.y, 255);
              }
            }
            if (!options.ignoreCreeps) {
              const creeps = tickIdx.creepsByRoom.get(rn) ?? [];
              for (let i = 0; i < creeps.length; i++) {
                const c = creeps[i];
                if (!c.spawning && c.id !== this.id) m.set(c.pos.x, c.pos.y, 255);
              }
            }
            if (options.costCallback) {
              const out = options.costCallback(rn, m);
              if (out) return out;
            }
            return m;
          },
        },
      );
      if (res.path.length === 0) return C.ERR_NO_PATH;
      if (reusePath > 0) {
        const steps: any[] = [];
        let prev = { x: this.pos.x, y: this.pos.y };
        for (let i = 0; i < res.path.length; i++) {
          const p = res.path[i];
          if (p.roomName !== this.pos.roomName) break;
          steps.push({ x: p.x, y: p.y, dx: p.x - prev.x, dy: p.y - prev.y, direction: deltaToDirection(p.x - prev.x, p.y - prev.y) });
          prev = p;
        }
        if (steps.length > 0) {
          this.memory._move = {
            dest: { x: target.x, y: target.y, room: target.roomName },
            room: this.pos.roomName,
            time: world.time,
            path: Room.serializePath(steps),
          };
        }
      }
      return this.move(this.pos.getDirectionTo(res.path[0]));
    }

    pull(target: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!target?.id || !this.pos.isNearTo(target)) return C.ERR_NOT_IN_RANGE;
      emit("pull", this.id, { targetId: target.id });
      return C.OK;
    }

    harvest(target: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (this.getActiveBodyparts(C.WORK) === 0) return C.ERR_NO_BODYPART;
      if (!target?.id) return C.ERR_INVALID_TARGET;
      if (!this.pos.isNearTo(target)) return C.ERR_NOT_IN_RANGE;
      emit("harvest", this.id, { targetId: target.id });
      return C.OK;
    }

    transfer(target: any, resourceType: string, amount?: number): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!target?.id || !target.store) return C.ERR_INVALID_TARGET;
      if (!this.pos.isNearTo(target)) return C.ERR_NOT_IN_RANGE;
      const avail = this.store.getUsedCapacity(resourceType);
      if (avail <= 0) return C.ERR_NOT_ENOUGH_RESOURCES;
      const amt = amount ?? avail;
      if (amt <= 0 || amt > avail) return C.ERR_NOT_ENOUGH_RESOURCES;
      const free = target.store.getFreeCapacity(resourceType);
      if (free !== null && free <= 0) return C.ERR_FULL;
      emit("transfer", this.id, { targetId: target.id, resourceType, amount: amt });
      return C.OK;
    }

    withdraw(target: any, resourceType: string, amount?: number): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!target?.id || !target.store) return C.ERR_INVALID_TARGET;
      if (!this.pos.isNearTo(target)) return C.ERR_NOT_IN_RANGE;
      const avail = target.store.getUsedCapacity(resourceType);
      if (avail <= 0) return C.ERR_NOT_ENOUGH_RESOURCES;
      const free = this.store.getFreeCapacity(resourceType) ?? 0;
      if (free <= 0) return C.ERR_FULL;
      const amt = Math.min(amount ?? Math.min(avail, free), avail, free);
      emit("withdraw", this.id, { targetId: target.id, resourceType, amount: amt });
      return C.OK;
    }

    pickup(target: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!target?.id || typeof target.amount !== "number") return C.ERR_INVALID_TARGET;
      if (!this.pos.isNearTo(target)) return C.ERR_NOT_IN_RANGE;
      if ((this.store.getFreeCapacity() ?? 0) <= 0) return C.ERR_FULL;
      emit("pickup", this.id, { targetId: target.id });
      return C.OK;
    }

    drop(resourceType: string, amount?: number): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      const avail = this.store.getUsedCapacity(resourceType);
      if (avail <= 0) return C.ERR_NOT_ENOUGH_RESOURCES;
      emit("drop", this.id, { resourceType, amount: Math.min(amount ?? avail, avail) });
      return C.OK;
    }

    build(target: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (this.getActiveBodyparts(C.WORK) === 0) return C.ERR_NO_BODYPART;
      if (!target?.id) return C.ERR_INVALID_TARGET;
      if (!this.pos.inRangeTo(target, 3)) return C.ERR_NOT_IN_RANGE;
      if (this.store.energy <= 0) return C.ERR_NOT_ENOUGH_ENERGY;
      emit("build", this.id, { targetId: target.id });
      return C.OK;
    }

    repair(target: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (this.getActiveBodyparts(C.WORK) === 0) return C.ERR_NO_BODYPART;
      if (!target?.id || !target.structureType || typeof target.hits !== "number") return C.ERR_INVALID_TARGET;
      if (!this.pos.inRangeTo(target, 3)) return C.ERR_NOT_IN_RANGE;
      if (this.store.energy <= 0) return C.ERR_NOT_ENOUGH_ENERGY;
      emit("repair", this.id, { targetId: target.id });
      return C.OK;
    }

    dismantle(target: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (this.getActiveBodyparts(C.WORK) === 0) return C.ERR_NO_BODYPART;
      if (!target?.id || !target.structureType || typeof target.hits !== "number") return C.ERR_INVALID_TARGET;
      if (!this.pos.isNearTo(target)) return C.ERR_NOT_IN_RANGE;
      emit("dismantle", this.id, { targetId: target.id });
      return C.OK;
    }

    attack(target: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (this.getActiveBodyparts(C.ATTACK) === 0) return C.ERR_NO_BODYPART;
      if (!target?.id || typeof target.hits !== "number") return C.ERR_INVALID_TARGET;
      if (!this.pos.isNearTo(target)) return C.ERR_NOT_IN_RANGE;
      emit("attack", this.id, { targetId: target.id });
      return C.OK;
    }

    rangedAttack(target: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (this.getActiveBodyparts(C.RANGED_ATTACK) === 0) return C.ERR_NO_BODYPART;
      if (!target?.id || typeof target.hits !== "number") return C.ERR_INVALID_TARGET;
      if (!this.pos.inRangeTo(target, 3)) return C.ERR_NOT_IN_RANGE;
      emit("ranged_attack", this.id, { targetId: target.id });
      return C.OK;
    }

    rangedMassAttack(): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (this.getActiveBodyparts(C.RANGED_ATTACK) === 0) return C.ERR_NO_BODYPART;
      emit("ranged_mass_attack", this.id, {});
      return C.OK;
    }

    heal(target: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (this.getActiveBodyparts(C.HEAL) === 0) return C.ERR_NO_BODYPART;
      if (!target?.id) return C.ERR_INVALID_TARGET;
      if (!this.pos.isNearTo(target)) return C.ERR_NOT_IN_RANGE;
      emit("heal", this.id, { targetId: target.id });
      return C.OK;
    }

    rangedHeal(target: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (this.getActiveBodyparts(C.HEAL) === 0) return C.ERR_NO_BODYPART;
      if (!target?.id) return C.ERR_INVALID_TARGET;
      if (!this.pos.inRangeTo(target, 3)) return C.ERR_NOT_IN_RANGE;
      emit("ranged_heal", this.id, { targetId: target.id });
      return C.OK;
    }

    upgradeController(target: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (this.getActiveBodyparts(C.WORK) === 0) return C.ERR_NO_BODYPART;
      if (!target?.id || target.structureType !== "controller") return C.ERR_INVALID_TARGET;
      if (!this.pos.inRangeTo(target, 3)) return C.ERR_NOT_IN_RANGE;
      if (this.store.energy <= 0) return C.ERR_NOT_ENOUGH_ENERGY;
      emit("upgrade_controller", this.id, { targetId: target.id });
      return C.OK;
    }

    claimController(target: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (this.getActiveBodyparts(C.CLAIM) === 0) return C.ERR_NO_BODYPART;
      if (!target?.id || target.structureType !== "controller") return C.ERR_INVALID_TARGET;
      if (!this.pos.isNearTo(target)) return C.ERR_NOT_IN_RANGE;
      emit("claim_controller", this.id, { targetId: target.id });
      return C.OK;
    }

    reserveController(target: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (this.getActiveBodyparts(C.CLAIM) === 0) return C.ERR_NO_BODYPART;
      if (!target?.id || target.structureType !== "controller") return C.ERR_INVALID_TARGET;
      if (!this.pos.isNearTo(target)) return C.ERR_NOT_IN_RANGE;
      emit("reserve_controller", this.id, { targetId: target.id });
      return C.OK;
    }

    attackController(target: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (this.getActiveBodyparts(C.CLAIM) === 0) return C.ERR_NO_BODYPART;
      if (!target?.id || target.structureType !== "controller") return C.ERR_INVALID_TARGET;
      if (!this.pos.isNearTo(target)) return C.ERR_NOT_IN_RANGE;
      emit("attack_controller", this.id, { targetId: target.id });
      return C.OK;
    }

    signController(target: any, text: string): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!target?.id || target.structureType !== "controller") return C.ERR_INVALID_TARGET;
      if (!this.pos.isNearTo(target)) return C.ERR_NOT_IN_RANGE;
      emit("sign_controller", this.id, { targetId: target.id, text: String(text).slice(0, 100) });
      return C.OK;
    }

    generateSafeMode(target: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!target?.id || target.structureType !== "controller") return C.ERR_INVALID_TARGET;
      if (!this.pos.isNearTo(target)) return C.ERR_NOT_IN_RANGE;
      if ((this.store.G ?? 0) < 1000) return C.ERR_NOT_ENOUGH_RESOURCES;
      emit("generate_safe_mode", this.id, { targetId: target.id });
      return C.OK;
    }

    say(message: string, _isPublic = false): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      emit("say", this.id, { message: String(message).slice(0, 10) });
      return C.OK;
    }

    suicide(): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      emit("suicide", this.id, {});
      return C.OK;
    }

    notifyWhenAttacked(enabled: boolean): number {
      emit("notify_when_attacked", this.id, { enabled: Boolean(enabled) });
      return C.OK;
    }
  }

  // ── PowerCreep ───────────────────────────────────────────────────────────
  const calcFreePowerLevels = (): number => {
    const world = getWorld();
    const f = world.factions[factionId];
    const gpl = f?.gpl.level ?? 0;
    const ownPcs = Object.values(world.powerCreeps).filter((p) => p.ownerId === factionId);
    const used = ownPcs.length + ownPcs.reduce((sum, p) => sum + p.level, 0);
    return gpl - used;
  };

  class PowerCreep extends RoomObject {
    id: string;
    name: string;
    className: string;
    level: number;
    my: boolean;
    owner: { username: string };
    hits: number;
    hitsMax: number;
    store: Store;
    ticksToLive?: number;
    spawnCooldownTime?: number;
    deleteTime?: number;
    powers: Record<number, { level: number; cooldown: number }>;
    saying?: string;
    shard?: string;

    constructor(pc: PowerCreepState, room: any) {
      super(
        pc.pos ? new RoomPosition(pc.pos.x, pc.pos.y, pc.pos.roomName) : new RoomPosition(0, 0, ""),
        room,
        pc.effects,
      );
      const world = getWorld();
      this.id = pc.id;
      this.name = pc.name;
      this.className = pc.className;
      this.level = pc.level;
      this.my = pc.ownerId === factionId;
      this.owner = { username: world.factions[pc.ownerId]?.username ?? pc.ownerId };
      this.hits = pc.hits;
      this.hitsMax = pc.hitsMax;
      this.store = new Store(pc.store, pc.storeCapacity);
      this.ticksToLive = pc.pos ? pc.ticksToLive : undefined;
      this.shard = pc.pos ? "simlab" : undefined;
      this.deleteTime = pc.deleteTime || undefined;
      this.spawnCooldownTime = !pc.pos && pc.spawnCooldownTime > world.time ? pc.spawnCooldownTime : undefined;
      this.powers = {};
      for (const [k, v] of Object.entries(pc.powers)) {
        this.powers[Number(k)] = { ...v };
      }
      this.saying = pc.saying;
    }

    static create(name: string, className: string): number {
      if (!name || typeof name !== "string" || name.length > 100) return C.ERR_INVALID_ARGS;
      if (calcFreePowerLevels() <= 0) return C.ERR_NOT_ENOUGH_RESOURCES;
      const world = getWorld();
      if (Object.values(world.powerCreeps).some((p) => p.ownerId === factionId && p.name === name)) {
        return C.ERR_NAME_EXISTS;
      }
      if (!Object.values(C.POWER_CLASS).includes(className)) return C.ERR_INVALID_ARGS;
      emit("pc_create", factionId, { name, className });
      return C.OK;
    }

    get memory() {
      const m = ensureMemory();
      if (!m.powerCreeps) m.powerCreeps = {};
      if (!m.powerCreeps[this.name]) m.powerCreeps[this.name] = {};
      return m.powerCreeps[this.name];
    }
    set memory(val: any) {
      const m = ensureMemory();
      if (!m.powerCreeps) m.powerCreeps = {};
      m.powerCreeps[this.name] = val;
    }

    spawn(powerSpawn: any): number {
      if (this.room) return C.ERR_BUSY;
      if (!(powerSpawn instanceof StructurePowerSpawn)) return C.ERR_INVALID_TARGET;
      if (!this.my || !powerSpawn.my) return C.ERR_NOT_OWNER;
      if (!powerSpawn.isActive()) return C.ERR_RCL_NOT_ENOUGH;
      if (this.spawnCooldownTime) return C.ERR_TIRED;
      emit("pc_spawn", this.id, { powerSpawnId: powerSpawn.id });
      return C.OK;
    }

    renew(target: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!this.room) return C.ERR_BUSY;
      if (!target?.id || (!(target instanceof StructurePowerBank) && !(target instanceof StructurePowerSpawn))) {
        return C.ERR_INVALID_TARGET;
      }
      if (target instanceof StructurePowerSpawn && !target.isActive()) return C.ERR_RCL_NOT_ENOUGH;
      if (!this.pos.isNearTo(target)) return C.ERR_NOT_IN_RANGE;
      emit("pc_renew", this.id, { targetId: target.id });
      return C.OK;
    }

    upgrade(power: number): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (calcFreePowerLevels() <= 0) return C.ERR_NOT_ENOUGH_RESOURCES;
      if (this.level >= C.POWER_CREEP_MAX_LEVEL) return C.ERR_FULL;
      const powerInfo = C.POWER_INFO[power];
      if (!powerInfo || powerInfo.className !== this.className) return C.ERR_INVALID_ARGS;
      const powerLevel = this.powers[power]?.level ?? 0;
      if (powerLevel === 5) return C.ERR_FULL;
      if (this.level < powerInfo.level[powerLevel]) return C.ERR_FULL;
      emit("pc_upgrade", this.id, { power });
      return C.OK;
    }

    delete(cancel?: boolean): number {
      if (this.room) return C.ERR_BUSY;
      if (!this.my) return C.ERR_NOT_OWNER;
      emit("pc_delete", this.id, { cancel: Boolean(cancel) });
      return C.OK;
    }

    rename(name: string): number {
      if (this.room) return C.ERR_BUSY;
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!name || typeof name !== "string" || name.length > 100) return C.ERR_INVALID_ARGS;
      const world = getWorld();
      if (Object.values(world.powerCreeps).some((p) => p.ownerId === factionId && p.name === name)) {
        return C.ERR_NAME_EXISTS;
      }
      emit("pc_rename", this.id, { name });
      return C.OK;
    }

    enableRoom(controller: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!this.room) return C.ERR_BUSY;
      if (!controller?.id || controller.structureType !== "controller") return C.ERR_INVALID_TARGET;
      if (!this.pos.isNearTo(controller)) return C.ERR_NOT_IN_RANGE;
      if (controller.safeMode && !controller.my) return C.ERR_INVALID_TARGET;
      emit("pc_enable_room", this.id, { targetId: controller.id });
      return C.OK;
    }

    usePower(power: number, target?: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!this.room) return C.ERR_BUSY;
      if (this.room.controller) {
        if (!this.room.controller.isPowerEnabled) return C.ERR_INVALID_ARGS;
        if (!this.room.controller.my && this.room.controller.safeMode) return C.ERR_INVALID_ARGS;
      }
      const pState = this.powers[power];
      const info = C.POWER_INFO[power];
      if (!pState || !pState.level || !info) return C.ERR_NO_BODYPART;
      if (pState.cooldown > 0) return C.ERR_TIRED;
      if (info.ops) {
        const opsNeed = Array.isArray(info.ops) ? info.ops[pState.level - 1] ?? 0 : info.ops;
        if ((this.store.ops ?? 0) < opsNeed) return C.ERR_NOT_ENOUGH_RESOURCES;
      }
      if (info.range) {
        if (!target) return C.ERR_INVALID_TARGET;
        if (!this.pos.inRangeTo(target, info.range)) return C.ERR_NOT_IN_RANGE;
        const curEff = target.effects?.find((e: any) => e.effect === power);
        if (curEff && curEff.level > pState.level && curEff.ticksRemaining > 0) return C.ERR_FULL;
      }
      emit("pc_use_power", this.id, { power, targetId: target?.id });
      return C.OK;
    }

    move(direction: number): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (typeof direction !== "number" || direction < 1 || direction > 8) return C.ERR_INVALID_ARGS;
      emit("pc_move", this.id, { direction });
      return C.OK;
    }

    moveTo(target: any, opts: any = {}): number {
      const dest = target?.pos ?? target;
      if (!dest) return C.ERR_INVALID_TARGET;
      if (this.pos.inRangeTo(dest, opts.range ?? 1)) return C.OK;
      const res = PathFinder.search(this.pos, { pos: dest, range: opts.range ?? 1 }, { maxRooms: 4 });
      if (res.path.length === 0) return C.ERR_NO_PATH;
      return this.move(this.pos.getDirectionTo(res.path[0]));
    }

    transfer(target: any, resourceType: string, amount?: number): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!target?.id || !this.pos.isNearTo(target)) return C.ERR_NOT_IN_RANGE;
      const avail = this.store.getUsedCapacity(resourceType);
      if (avail <= 0) return C.ERR_NOT_ENOUGH_RESOURCES;
      emit("pc_transfer", this.id, { targetId: target.id, resourceType, amount: Math.min(amount ?? avail, avail) });
      return C.OK;
    }

    withdraw(target: any, resourceType: string, amount?: number): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!target?.id || !this.pos.isNearTo(target)) return C.ERR_NOT_IN_RANGE;
      emit("pc_withdraw", this.id, { targetId: target.id, resourceType, amount });
      return C.OK;
    }

    pickup(target: any): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      if (!target?.id || !this.pos.isNearTo(target)) return C.ERR_NOT_IN_RANGE;
      emit("pc_pickup", this.id, { targetId: target.id });
      return C.OK;
    }

    drop(resourceType: string, amount?: number): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      emit("pc_drop", this.id, { resourceType, amount });
      return C.OK;
    }

    say(message: string): number {
      if (!this.my) return C.ERR_NOT_OWNER;
      emit("pc_say", this.id, { message: String(message).slice(0, 10) });
      return C.OK;
    }

    suicide(): number {
      if (!this.room) return C.ERR_BUSY;
      if (!this.my) return C.ERR_NOT_OWNER;
      emit("pc_suicide", this.id, {});
      return C.OK;
    }
  }

  // ── Room ─────────────────────────────────────────────────────────────────
  class Room {
    name: string;
    controller?: StructureController;
    storage?: StructureStorage;
    terminal?: StructureTerminal;
    energyAvailable = 0;
    energyCapacityAvailable = 0;
    visual: RoomVisual;

    constructor(name: string) {
      this.name = name;
      this.controller = undefined;
      this.storage = undefined;
      this.terminal = undefined;
      const visual = new RoomVisual(name);
      this.visual = apiTracker ? apiTracker.wrap(visual, "RoomVisual") : visual;
    }

    get memory() {
      const m = ensureMemory();
      if (!m.rooms) m.rooms = {};
      if (!m.rooms[this.name]) m.rooms[this.name] = {};
      return m.rooms[this.name];
    }
    set memory(val: any) {
      const m = ensureMemory();
      if (!m.rooms) m.rooms = {};
      m.rooms[this.name] = val;
    }

    getTerrain(): RoomTerrain {
      const terrain = new RoomTerrain(this.name);
      return apiTracker ? apiTracker.wrap(terrain, "RoomTerrain") : terrain;
    }

    getPositionAt(x: number, y: number): RoomPosition | null {
      if (x < 0 || x >= 50 || y < 0 || y >= 50) return null;
      return new RoomPosition(x, y, this.name);
    }

    getEventLog(raw = false): any {
      const log = getWorld().rooms[this.name]?.eventLog ?? [];
      return raw ? JSON.stringify(log) : log;
    }

    findExitTo(room: string | Room): number {
      return findExitImpl(this.name, room);
    }

    find(type: number, opts?: { filter?: any }): any[] {
      checkCpuGate();
      chargeModelCpu(CPU_MODEL_COSTS.find);
      const world = getWorld();
      let list: any[] = [];
      if (
        type === C.FIND_EXIT ||
        type === C.FIND_EXIT_TOP ||
        type === C.FIND_EXIT_RIGHT ||
        type === C.FIND_EXIT_BOTTOM ||
        type === C.FIND_EXIT_LEFT
      ) {
        const ck = `${this.name}:${type}`;
        let tiles = exitTilesCache.get(ck);
        if (!tiles) {
          tiles = getExitTiles(world, this.name, type);
          exitTilesCache.set(ck, tiles);
        }
        return tiles.map((t) => new RoomPosition(t.x, t.y, this.name));
      }
      switch (type) {
        case C.FIND_CREEPS:
          list = (tickIdx.creepsByRoom.get(this.name) ?? []).filter((c) => !c.spawning).map((c) => wrappedObjects.get(c.id));
          break;
        case C.FIND_MY_CREEPS:
          list = (tickIdx.creepsByRoom.get(this.name) ?? []).filter((c) => !c.spawning && c.ownerId === factionId).map((c) => wrappedObjects.get(c.id));
          break;
        case C.FIND_HOSTILE_CREEPS:
          list = (tickIdx.creepsByRoom.get(this.name) ?? []).filter((c) => !c.spawning && !isFriendly(world, factionId, c.ownerId)).map((c) => wrappedObjects.get(c.id));
          break;
        case C.FIND_POWER_CREEPS:
          list = (tickIdx.powerCreepsByRoom.get(this.name) ?? []).map((p) => wrappedObjects.get(p.id));
          break;
        case C.FIND_MY_POWER_CREEPS:
          list = (tickIdx.powerCreepsByRoom.get(this.name) ?? []).filter((p) => p.ownerId === factionId).map((p) => wrappedObjects.get(p.id));
          break;
        case C.FIND_HOSTILE_POWER_CREEPS:
          list = (tickIdx.powerCreepsByRoom.get(this.name) ?? []).filter((p) => !isFriendly(world, factionId, p.ownerId)).map((p) => wrappedObjects.get(p.id));
          break;
        case C.FIND_SOURCES:
          list = (tickIdx.sourcesByRoom.get(this.name) ?? []).map((s) => wrappedObjects.get(s.id));
          break;
        case C.FIND_SOURCES_ACTIVE:
          list = (tickIdx.sourcesByRoom.get(this.name) ?? []).filter((s) => s.energy > 0).map((s) => wrappedObjects.get(s.id));
          break;
        case C.FIND_MINERALS:
          list = (tickIdx.mineralsByRoom.get(this.name) ?? []).map((m) => wrappedObjects.get(m.id));
          break;
        case C.FIND_DEPOSITS:
          list = (tickIdx.depositsByRoom.get(this.name) ?? []).map((d) => wrappedObjects.get(d.id));
          break;
        case C.FIND_DROPPED_RESOURCES:
          list = (tickIdx.resourcesByRoom.get(this.name) ?? []).map((r) => wrappedObjects.get(r.id));
          break;
        case C.FIND_STRUCTURES:
          list = (tickIdx.structuresByRoom.get(this.name) ?? []).map((s) => wrappedObjects.get(s.id));
          break;
        case C.FIND_MY_STRUCTURES:
          list = (tickIdx.structuresByRoom.get(this.name) ?? []).filter((s) => s.ownerId === factionId).map((s) => wrappedObjects.get(s.id));
          break;
        case C.FIND_HOSTILE_STRUCTURES:
          list = (tickIdx.structuresByRoom.get(this.name) ?? []).filter((s) => s.ownerId && !isFriendly(world, factionId, s.ownerId)).map((s) => wrappedObjects.get(s.id));
          break;
        case C.FIND_MY_SPAWNS:
          list = (tickIdx.structuresByRoom.get(this.name) ?? []).filter((s) => s.structureType === "spawn" && s.ownerId === factionId).map((s) => wrappedObjects.get(s.id));
          break;
        case C.FIND_HOSTILE_SPAWNS:
          list = (tickIdx.structuresByRoom.get(this.name) ?? []).filter((s) => s.structureType === "spawn" && s.ownerId && !isFriendly(world, factionId, s.ownerId)).map((s) => wrappedObjects.get(s.id));
          break;
        case C.FIND_CONSTRUCTION_SITES:
          list = (tickIdx.sitesByRoom.get(this.name) ?? []).map((s) => wrappedObjects.get(s.id));
          break;
        case C.FIND_MY_CONSTRUCTION_SITES:
          list = (tickIdx.sitesByRoom.get(this.name) ?? []).filter((s) => s.ownerId === factionId).map((s) => wrappedObjects.get(s.id));
          break;
        case C.FIND_HOSTILE_CONSTRUCTION_SITES:
          list = (tickIdx.sitesByRoom.get(this.name) ?? []).filter((s) => !isFriendly(world, factionId, s.ownerId)).map((s) => wrappedObjects.get(s.id));
          break;
        case C.FIND_FLAGS:
          list = Object.values(world.flags).filter((f) => f.pos.roomName === this.name && f.ownerId === factionId).map((f) => wrappedObjects.get(f.id));
          break;
        case C.FIND_NUKES:
          list = (tickIdx.nukesByRoom.get(this.name) ?? []).map((n) => wrappedObjects.get(n.id));
          break;
        case C.FIND_TOMBSTONES:
          list = (tickIdx.tombstonesByRoom.get(this.name) ?? []).map((t) => wrappedObjects.get(t.id));
          break;
        case C.FIND_RUINS:
          list = (tickIdx.ruinsByRoom.get(this.name) ?? []).map((r) => wrappedObjects.get(r.id));
          break;
      }
      return list.filter((o) => o && matchFilter(o, opts?.filter));
    }

    lookAt(first: any, second?: any): any[] {
      checkCpuGate();
      chargeModelCpu(CPU_MODEL_COSTS.lookAt);
      const x = typeof first === "number" ? first : first?.pos?.x ?? first?.x;
      const y = typeof first === "number" ? second : first?.pos?.y ?? first?.y;
      if (x === undefined || y === undefined) return [];
      const world = getWorld();
      const out: any[] = [
        { type: "terrain", terrain: terrainMaskToString(getRoomTerrainValue(world, this.name, x, y)) },
      ];
      const structs = tickIdx.getStructuresAt(this.name, x, y);
      for (let i = 0; i < structs.length; i++) out.push({ type: "structure", structure: wrappedObjects.get(structs[i].id) });
      const creepsAt = tickIdx.getCreepsAt(this.name, x, y);
      for (let i = 0; i < creepsAt.length; i++) {
        if (!creepsAt[i].spawning) out.push({ type: "creep", creep: wrappedObjects.get(creepsAt[i].id) });
      }
      const pcsAt = tickIdx.getPowerCreepsAt(this.name, x, y);
      for (let i = 0; i < pcsAt.length; i++) {
        out.push({ type: "powerCreep", powerCreep: wrappedObjects.get(pcsAt[i].id) });
      }
      const resAt = tickIdx.getResourcesAt(this.name, x, y);
      for (let i = 0; i < resAt.length; i++) out.push({ type: "resource", resource: wrappedObjects.get(resAt[i].id) });
      const sitesAt = tickIdx.getSitesAt(this.name, x, y);
      for (let i = 0; i < sitesAt.length; i++) out.push({ type: "constructionSite", constructionSite: wrappedObjects.get(sitesAt[i].id) });
      const sources = tickIdx.sourcesByRoom.get(this.name) ?? [];
      for (let i = 0; i < sources.length; i++) {
        if (sources[i].pos.x === x && sources[i].pos.y === y) out.push({ type: "source", source: wrappedObjects.get(sources[i].id) });
      }
      const minerals = tickIdx.mineralsByRoom.get(this.name) ?? [];
      for (let i = 0; i < minerals.length; i++) {
        if (minerals[i].pos.x === x && minerals[i].pos.y === y) out.push({ type: "mineral", mineral: wrappedObjects.get(minerals[i].id) });
      }
      const tombs = tickIdx.tombstonesByRoom.get(this.name) ?? [];
      for (let i = 0; i < tombs.length; i++) {
        if (tombs[i].pos.x === x && tombs[i].pos.y === y) out.push({ type: "tombstone", tombstone: wrappedObjects.get(tombs[i].id) });
      }
      const ruins = tickIdx.ruinsByRoom.get(this.name) ?? [];
      for (let i = 0; i < ruins.length; i++) {
        if (ruins[i].pos.x === x && ruins[i].pos.y === y) out.push({ type: "ruin", ruin: wrappedObjects.get(ruins[i].id) });
      }
      return out;
    }

    lookForAt(type: string, first: any, second?: any): any[] {
      return this.lookAt(first, second)
        .filter((e) => e.type === type)
        .map((e) => e[type]);
    }

    lookAtArea(top: number, left: number, bottom: number, right: number, asArray = false): any {
      if (asArray) {
        const res: any[] = [];
        for (let y = top; y <= bottom; y++) {
          for (let x = left; x <= right; x++) {
            for (const item of this.lookAt(x, y)) res.push({ x, y, ...item });
          }
        }
        return res;
      }
      const grid: Record<number, Record<number, any[]>> = {};
      for (let y = top; y <= bottom; y++) {
        grid[y] = {};
        for (let x = left; x <= right; x++) {
          grid[y][x] = this.lookAt(x, y);
        }
      }
      return grid;
    }

    lookForAtArea(type: string, top: number, left: number, bottom: number, right: number, asArray = false): any {
      if (asArray) {
        return this.lookAtArea(top, left, bottom, right, true)
          .filter((e: any) => e.type === type)
          .map((e: any) => ({ x: e.x, y: e.y, type, [type]: e[type] }));
      }
      const grid: Record<number, Record<number, any[]>> = {};
      for (let y = top; y <= bottom; y++) {
        grid[y] = {};
        for (let x = left; x <= right; x++) {
          grid[y][x] = this.lookForAt(type, x, y);
        }
      }
      return grid;
    }

    findPath(fromPos: RoomPosition, toPos: RoomPosition, opts: any = {}): any[] {
      const world = getWorld();
      const res = PathFinder.search(
        fromPos,
        { pos: toPos, range: opts.range ?? 0 },
        {
          plainCost: opts.plainCost ?? 2,
          swampCost: opts.ignoreSwamps ? 2 : opts.swampCost ?? 10,
          maxOps: opts.maxOps ?? 2000,
          maxRooms: 1,
          roomCallback: (rn: string) => {
            if (rn !== this.name) return false;
            const m = new PathFinder.CostMatrix();
            const structs = tickIdx.structuresByRoom.get(rn) ?? [];
            for (let i = 0; i < structs.length; i++) {
              const s = structs[i];
              if (s.structureType === "road" && !opts.ignoreRoads) {
                m.set(s.pos.x, s.pos.y, 1);
              } else if (
                C.OBSTACLE_OBJECT_TYPES.includes(s.structureType) ||
                (s.structureType === "rampart" && !isFriendly(world, s.ownerId, factionId) && !s.isPublic)
              ) {
                m.set(s.pos.x, s.pos.y, 255);
              }
            }
            markNaturalObstacles(rn, m);
            const sites = tickIdx.sitesByRoom.get(rn) ?? [];
            for (let i = 0; i < sites.length; i++) {
              const cs = sites[i];
              if (cs.ownerId === factionId && C.OBSTACLE_OBJECT_TYPES.includes(cs.structureType)) {
                m.set(cs.pos.x, cs.pos.y, 255);
              }
            }
            if (!opts.ignoreCreeps) {
              const creeps = tickIdx.creepsByRoom.get(rn) ?? [];
              for (let i = 0; i < creeps.length; i++) {
                if (!creeps[i].spawning) m.set(creeps[i].pos.x, creeps[i].pos.y, 255);
              }
            }
            if (opts.costCallback) {
              const out = opts.costCallback(rn, m);
              if (out) return out;
            }
            return m;
          },
        },
      );
      const steps: any[] = [];
      let prev = { x: fromPos.x, y: fromPos.y };
      for (const p of res.path) {
        const dx = p.x - prev.x;
        const dy = p.y - prev.y;
        steps.push({ x: p.x, y: p.y, dx, dy, direction: deltaToDirection(dx, dy) });
        prev = p;
      }
      return steps;
    }

    createConstructionSite(x: any, y: any, structureType?: string, name?: string): number {
      const world = getWorld();
      let tx = x;
      let ty = y;
      let st = structureType;
      let nm = name;
      if (typeof x === "object" && x !== null) {
        tx = x.pos?.x ?? x.x;
        ty = x.pos?.y ?? x.y;
        st = y;
        nm = structureType;
      }
      if (!st || !C.CONSTRUCTION_COST[st]) return C.ERR_INVALID_ARGS;
      let mySites = 0;
      for (const id in world.constructionSites) {
        if (world.constructionSites[id].ownerId === factionId) mySites++;
      }
      if (mySites >= (C.MAX_CONSTRUCTION_SITES ?? 100)) return C.ERR_FULL;
      const check = validateConstructionSitePlacement(world, this.name, tx, ty, st, factionId);
      if (!check.ok) return check.code;
      emit("create_site", this.name, { x: tx, y: ty, structureType: st, name: nm });
      return C.OK;
    }

    createFlag(x: any, y?: any, name?: any, color?: number, secondaryColor?: number): string | number {
      let tx = x;
      let ty = y;
      let nm = name;
      let col = color ?? C.COLOR_WHITE;
      let sec = secondaryColor ?? col;
      if (typeof x === "object" && x !== null) {
        tx = x.pos?.x ?? x.x;
        ty = x.pos?.y ?? x.y;
        nm = y;
        col = name ?? C.COLOR_WHITE;
        sec = color ?? col;
      }
      const flagName = nm ?? `Flag_${getWorld().time}_${tx}_${ty}`;
      emit("create_flag", this.name, { x: tx, y: ty, name: flagName, color: col, secondaryColor: sec });
      return flagName;
    }

    static serializePath(path: any[]): string {
      if (!Array.isArray(path) || path.length === 0) return "";
      let out = `${String(path[0].x).padStart(2, "0")}${String(path[0].y).padStart(2, "0")}`;
      for (const s of path) out += String(s.direction);
      return out;
    }

    static deserializePath(str: string): any[] {
      if (!str || str.length < 4) return [];
      let x = Number(str.slice(0, 2));
      let y = Number(str.slice(2, 4));
      const deltas: Record<number, [number, number]> = {
        1: [0, -1], 2: [1, -1], 3: [1, 0], 4: [1, 1],
        5: [0, 1], 6: [-1, 1], 7: [-1, 0], 8: [-1, -1],
      };
      const out: any[] = [];
      for (let i = 4; i < str.length; i++) {
        const dir = Number(str[i]);
        const d = deltas[dir];
        if (!d) continue;
        x += d[0];
        y += d[1];
        out.push({ x, y, dx: d[0], dy: d[1], direction: dir });
      }
      return out;
    }
  }

  function wrapStructure(s: StructureState, room: any): Structure {
    switch (s.structureType) {
      case "spawn": return new StructureSpawn(s, room);
      case "extension": return new StructureExtension(s, room);
      case "road": return new StructureRoad(s, room);
      case "constructedWall": return new StructureWall(s, room);
      case "rampart": return new StructureRampart(s, room);
      case "keeperLair": return new StructureKeeperLair(s, room);
      case "portal": return new StructurePortal(s, room);
      case "controller": return new StructureController(s, room);
      case "link": return new StructureLink(s, room);
      case "storage": return new StructureStorage(s, room);
      case "tower": return new StructureTower(s, room);
      case "observer": return new StructureObserver(s, room);
      case "powerBank": return new StructurePowerBank(s, room);
      case "powerSpawn": return new StructurePowerSpawn(s, room);
      case "extractor": return new StructureExtractor(s, room);
      case "lab": return new StructureLab(s, room);
      case "terminal": return new StructureTerminal(s, room);
      case "container": return new StructureContainer(s, room);
      case "nuker": return new StructureNuker(s, room);
      case "factory": return new StructureFactory(s, room);
      case "invaderCore": return new StructureInvaderCore(s, room);
      default: return new Structure(s, room);
    }
  }

  function calcTransactionCost(amount: number, roomName1: string, roomName2: string): number {
    const dist = getRoomLinearDistance(roomName1, roomName2);
    return Math.ceil(amount * (1 - Math.exp(-dist / 30)));
  }

  const globals: Record<string, any> = {
    RoomPosition,
    RoomObject,
    RoomTerrain,
    RoomVisual,
    Store,
    Room,
    Creep,
    PowerCreep,
    Structure,
    OwnedStructure,
    StructureSpawn,
    StructureExtension,
    StructureRoad,
    StructureWall,
    StructureRampart,
    StructureKeeperLair,
    StructurePortal,
    StructureController,
    StructureLink,
    StructureStorage,
    StructureTower,
    StructureObserver,
    StructurePowerBank,
    StructurePowerSpawn,
    StructureExtractor,
    StructureLab,
    StructureTerminal,
    StructureContainer,
    StructureNuker,
    StructureFactory,
    StructureInvaderCore,
    Source,
    Mineral,
    Deposit,
    Resource,
    Tombstone,
    Ruin,
    ConstructionSite,
    Flag,
    Nuke,
    PathFinder: apiTracker ? apiTracker.wrap(PathFinder, "PathFinder") : PathFinder,
  };
  installConstants(globals);

  function buildTickContext(opts: {
    memory?: Record<string, any>;
    cachedMemory?: Record<string, any> | null;
    rawMemoryBytes?: number;
    onRawMemoryGet?: () => string;
    visibleRooms: Set<string>;
    tickStartMs: number;
    getNowMs: () => number;
    cpuMode?: CpuMode;
    deterministicClock?: boolean;
    deterministicCpuStep?: number;
  }) {
    const world = getWorld();
    const faction = world.factions[factionId];
    tickIdx.rebuild(world);
    currentMemory = opts.memory ?? null;
    cachedMemoryRef = opts.cachedMemory ?? null;
    currentRawMemoryBytes = opts.rawMemoryBytes ?? (faction?.rawMemory?.length ?? 0);
    memoryAccessedThisTick = opts.memory !== undefined;
    currentVisibleRooms = opts.visibleRooms;
    currentTickStartMs = opts.tickStartMs;
    currentGetNowMs = opts.getNowMs;
    currentCpuMode = opts.cpuMode ?? "model";
    const useDetClock = Boolean(opts.deterministicClock);
    const detCpuStep = typeof opts.deterministicCpuStep === "number" && Number.isFinite(opts.deterministicCpuStep) && opts.deterministicCpuStep >= 0
      ? opts.deterministicCpuStep
      : undefined;
    let getUsedCallsThisTick = 0;
    currentTickLimit = Math.min(500, faction.cpuLimit + faction.cpuBucket);
    modelCpuThisTick = 0;
    tickLimitExceeded = false;
    wrappedObjects = new Map();
    wrappedRooms = new Map();
    createdCreepNames = new Set();
    intentCountThisTick = 0;
    intentCpuThisTick = 0;

    const wrapObj = <T extends object>(o: T, label?: string): T =>
      apiTracker ? apiTracker.wrap(o, label ?? o.constructor?.name ?? "RoomObject") : o;

    // 1. Wrap visible rooms
    const rawRooms = new Map<string, Room>();
    const roomsObj: Record<string, Room> = {};
    for (const rn of currentVisibleRooms) {
      if (!world.rooms[rn]) continue;
      const rawRoom = new Room(rn);
      const roomProxy = wrapObj(rawRoom, "Room");
      rawRooms.set(rn, rawRoom);
      wrappedRooms.set(rn, roomProxy);
      roomsObj[rn] = roomProxy;
    }

    // 2. Wrap structures via SpatialIndex (O(visible) instead of scanning entire world)
    const structuresObj: Record<string, Structure> = {};
    const spawnsObj: Record<string, StructureSpawn> = {};
    for (const [rn, roomProxy] of wrappedRooms.entries()) {
      const rawRoom = rawRooms.get(rn)!;
      const structs = tickIdx.structuresByRoom.get(rn);
      if (!structs) continue;
      // Controller first so extension capacity reads RCL cleanly
      for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (s.structureType !== "controller") continue;
        const w = wrapObj(wrapStructure(s, roomProxy)) as StructureController;
        wrappedObjects.set(s.id, w);
        structuresObj[s.id] = w;
        rawRoom.controller = w;
      }
      for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (s.structureType === "controller") continue;
        const w = wrapObj(wrapStructure(s, roomProxy));
        wrappedObjects.set(s.id, w);
        if (s.ownerId === factionId) structuresObj[s.id] = w;
        if (s.structureType === "storage") rawRoom.storage = w as StructureStorage;
        if (s.structureType === "terminal") rawRoom.terminal = w as StructureTerminal;
        if (s.structureType === "spawn" && s.ownerId === factionId) {
          spawnsObj[(w as StructureSpawn).name] = w as StructureSpawn;
        }
      }
      const stats = getRoomEnergyStats(world, rn, rawRoom.controller?.my ? factionId : undefined);
      rawRoom.energyAvailable = stats.energyAvailable;
      rawRoom.energyCapacityAvailable = stats.energyCapacityAvailable;
    }

    // 3. Wrap creeps & powerCreeps
    const creepsObj: Record<string, Creep> = {};
    for (const c of Object.values(world.creeps)) {
      if (!currentVisibleRooms.has(c.pos.roomName) && c.ownerId !== factionId) continue;
      const room = wrappedRooms.get(c.pos.roomName);
      const w = wrapObj(new Creep(c, room), "Creep");
      wrappedObjects.set(c.id, w);
      if (c.ownerId === factionId) creepsObj[c.name] = w;
    }
    const powerCreepsObj: Record<string, PowerCreep> = {};
    for (const pc of Object.values(world.powerCreeps)) {
      const vis = pc.pos ? currentVisibleRooms.has(pc.pos.roomName) : pc.ownerId === factionId;
      if (!vis && pc.ownerId !== factionId) continue;
      const room = pc.pos ? wrappedRooms.get(pc.pos.roomName) : undefined;
      const w = wrapObj(new PowerCreep(pc, room), "PowerCreep");
      wrappedObjects.set(pc.id, w);
      if (pc.ownerId === factionId) powerCreepsObj[pc.name] = w;
    }

    // 4. Wrap world objects in visible rooms
    for (const s of Object.values(world.sources)) {
      if (!currentVisibleRooms.has(s.pos.roomName)) continue;
      wrappedObjects.set(s.id, wrapObj(new Source(s, wrappedRooms.get(s.pos.roomName)), "Source"));
    }
    for (const m of Object.values(world.minerals)) {
      if (!currentVisibleRooms.has(m.pos.roomName)) continue;
      wrappedObjects.set(m.id, wrapObj(new Mineral(m, wrappedRooms.get(m.pos.roomName)), "Mineral"));
    }
    for (const d of Object.values(world.deposits)) {
      if (!currentVisibleRooms.has(d.pos.roomName)) continue;
      wrappedObjects.set(d.id, wrapObj(new Deposit(d, wrappedRooms.get(d.pos.roomName)), "Deposit"));
    }
    for (const r of Object.values(world.resources)) {
      if (!currentVisibleRooms.has(r.pos.roomName)) continue;
      wrappedObjects.set(r.id, wrapObj(new Resource(r, wrappedRooms.get(r.pos.roomName)), "Resource"));
    }
    for (const t of Object.values(world.tombstones)) {
      if (!currentVisibleRooms.has(t.pos.roomName)) continue;
      wrappedObjects.set(t.id, wrapObj(new Tombstone(t, wrappedRooms.get(t.pos.roomName)), "Tombstone"));
    }
    for (const ru of Object.values(world.ruins)) {
      if (!currentVisibleRooms.has(ru.pos.roomName)) continue;
      wrappedObjects.set(ru.id, wrapObj(new Ruin(ru, wrappedRooms.get(ru.pos.roomName)), "Ruin"));
    }
    const sitesObj: Record<string, ConstructionSite> = {};
    for (const cs of Object.values(world.constructionSites)) {
      if (!currentVisibleRooms.has(cs.pos.roomName)) continue;
      const w = wrapObj(new ConstructionSite(cs, wrappedRooms.get(cs.pos.roomName)), "ConstructionSite");
      wrappedObjects.set(cs.id, w);
      if (cs.ownerId === factionId) sitesObj[cs.id] = w;
    }
    const flagsObj: Record<string, Flag> = {};
    for (const f of Object.values(world.flags)) {
      if (f.ownerId !== factionId) continue;
      const w = wrapObj(new Flag(f, wrappedRooms.get(f.pos.roomName)), "Flag");
      wrappedObjects.set(f.id, w);
      flagsObj[f.name] = w;
    }
    for (const n of Object.values(world.nukes)) {
      if (!currentVisibleRooms.has(n.pos.roomName)) continue;
      wrappedObjects.set(n.id, wrapObj(new Nuke(n, wrappedRooms.get(n.pos.roomName)), "Nuke"));
    }

    // 5. Game.market
    const myOrders: Record<string, any> = {};
    for (const o of Object.values(world.marketOrders)) {
      if (o.ownerId === factionId) myOrders[o.id] = { ...o };
    }
    let ordersCreatedThisTick = 0;
    let dealsQueuedThisTick = 0;
    const market = wrapObj({
      credits: faction.credits,
      orders: myOrders,
      incomingTransactions: world.transactions.filter((t) => t.recipient?.username === faction.username),
      outgoingTransactions: world.transactions.filter((t) => t.sender?.username === faction.username),
      calcTransactionCost,
      getAllOrders(filter?: any) {
        return Object.values(world.marketOrders)
          .filter((o) => o.active && matchFilter(o, filter))
          .map((o) => ({ ...o }));
      },
      getOrderById(id: string) {
        const o = world.marketOrders[id];
        return o ? { ...o } : null;
      },
      createOrder(typeOrParams: any, resourceType?: string, price?: number, totalAmount?: number, roomName?: string) {
        let type = typeOrParams;
        let rt = resourceType;
        let pr = price;
        let ta = totalAmount;
        let rn = roomName;
        if (typeOrParams && typeof typeOrParams === "object") {
          ({ type, resourceType: rt, price: pr, totalAmount: ta, roomName: rn } = typeOrParams);
        }
        if (!rt || !C.RESOURCES_ALL.includes(rt)) return C.ERR_INVALID_ARGS;
        if (type !== C.ORDER_BUY && type !== C.ORDER_SELL) return C.ERR_INVALID_ARGS;
        const parsedPrice = parseFloat(String(pr));
        const parsedTotal = parseInt(String(ta), 10);
        if (!Number.isFinite(parsedPrice) || parsedPrice <= 0 || !Number.isInteger(parsedTotal) || parsedTotal <= 0) {
          return C.ERR_INVALID_ARGS;
        }
        if (parsedPrice * parsedTotal * C.MARKET_FEE > faction.credits) {
          return C.ERR_NOT_ENOUGH_RESOURCES;
        }
        const hasTerm =
          typeof rn === "string" &&
          Object.values(world.structures).some(
            (s) => s.structureType === "terminal" && s.pos.roomName === rn && s.ownerId === factionId,
          );
        if (!hasTerm) return C.ERR_NOT_OWNER;
        if (Object.keys(myOrders).length + ordersCreatedThisTick >= C.MARKET_MAX_ORDERS) {
          return C.ERR_FULL;
        }
        ordersCreatedThisTick++;
        emit("market_create_order", factionId, {
          type,
          resourceType: rt,
          price: parsedPrice,
          totalAmount: parsedTotal,
          roomName: rn,
        });
        return C.OK;
      },
      cancelOrder(orderId: string) {
        if (!myOrders[orderId]) return C.ERR_INVALID_ARGS;
        emit("market_cancel_order", factionId, { orderId });
        return C.OK;
      },
      changeOrderPrice(orderId: string, newPrice: number) {
        const order = myOrders[orderId];
        if (!order) return C.ERR_INVALID_ARGS;
        const parsed = parseFloat(String(newPrice));
        if (!Number.isFinite(parsed) || parsed <= 0) return C.ERR_INVALID_ARGS;
        if (parsed > order.price && (parsed - order.price) * order.remainingAmount * C.MARKET_FEE > faction.credits) {
          return C.ERR_NOT_ENOUGH_RESOURCES;
        }
        emit("market_change_price", factionId, { orderId, newPrice: parsed });
        return C.OK;
      },
      extendOrder(orderId: string, addAmount: number) {
        const order = myOrders[orderId];
        if (!order) return C.ERR_INVALID_ARGS;
        const parsed = parseInt(String(addAmount), 10);
        if (!Number.isInteger(parsed) || parsed <= 0) return C.ERR_INVALID_ARGS;
        if (order.price * parsed * C.MARKET_FEE > faction.credits) {
          return C.ERR_NOT_ENOUGH_RESOURCES;
        }
        emit("market_extend_order", factionId, { orderId, addAmount: parsed });
        return C.OK;
      },
      deal(orderId: string, amount: number, yourRoomName?: string) {
        const order = world.marketOrders[orderId];
        if (!order || !order.active) return C.ERR_INVALID_ARGS;
        const parsedAmt = parseInt(String(amount), 10);
        if (!parsedAmt || parsedAmt <= 0) return C.ERR_INVALID_ARGS;
        if (!yourRoomName) return C.ERR_INVALID_ARGS;
        const term = Object.values(world.structures).find(
          (s) => s.structureType === "terminal" && s.pos.roomName === yourRoomName && s.ownerId === factionId,
        );
        if (!term) return C.ERR_NOT_OWNER;
        const transferCost = order.roomName ? calcTransactionCost(parsedAmt, yourRoomName, order.roomName) : 0;
        if ((term.store.energy ?? 0) < transferCost) return C.ERR_NOT_ENOUGH_RESOURCES;
        if ((term.cooldown ?? 0) > 0) return C.ERR_TIRED;
        if (order.type === C.ORDER_BUY) {
          if (order.resourceType !== C.RESOURCE_ENERGY) {
            if ((term.store[order.resourceType] ?? 0) < parsedAmt) return C.ERR_NOT_ENOUGH_RESOURCES;
          } else if ((term.store.energy ?? 0) < parsedAmt + transferCost) {
            return C.ERR_NOT_ENOUGH_RESOURCES;
          }
        }
        if (order.type === C.ORDER_SELL && faction.credits < parsedAmt * order.price) {
          return C.ERR_NOT_ENOUGH_RESOURCES;
        }
        if (dealsQueuedThisTick >= 10) return C.ERR_FULL;
        dealsQueuedThisTick++;
        emit("market_deal", factionId, { orderId, amount: parsedAmt, yourRoomName });
        return C.OK;
      },
      getHistory() {
        return [];
      },
    }, "Game.market");

    // 6. Game.map
    const mapVisualItems: string[] = [];
    const mapVisual = {
      line(pos1: any, pos2: any, style?: Record<string, any>) {
        mapVisualItems.push(JSON.stringify({ t: "l", x1: pos1.x, y1: pos1.y, n1: pos1.roomName, x2: pos2.x, y2: pos2.y, n2: pos2.roomName, s: style }));
        return mapVisual;
      },
      circle(pos: any, style?: Record<string, any>) {
        mapVisualItems.push(JSON.stringify({ t: "c", x: pos.x, y: pos.y, n: pos.roomName, s: style }));
        return mapVisual;
      },
      rect(topLeftPos: any, width: number, height: number, style?: Record<string, any>) {
        mapVisualItems.push(JSON.stringify({ t: "r", x: topLeftPos.x, y: topLeftPos.y, n: topLeftPos.roomName, w: width, h: height, s: style }));
        return mapVisual;
      },
      poly(points: any[], style?: Record<string, any>) {
        mapVisualItems.push(JSON.stringify({ t: "p", points, s: style }));
        return mapVisual;
      },
      text(text: string, pos: any, style?: Record<string, any>) {
        mapVisualItems.push(JSON.stringify({ t: "t", text, x: pos.x, y: pos.y, n: pos.roomName, s: style }));
        return mapVisual;
      },
      clear() {
        mapVisualItems.length = 0;
        return mapVisual;
      },
      getSize() {
        return mapVisualItems.length === 0 ? 0 : Buffer.byteLength(mapVisualItems.join("\n"), "utf8");
      },
      export() {
        return mapVisualItems.join("\n");
      },
      import(val: string) {
        if (typeof val === "string" && val.length > 0) {
          for (const line of val.split("\n")) {
            if (line) mapVisualItems.push(line);
          }
        }
        return mapVisual;
      },
    };
    const roomNameRe = /^(W|E)\d+(N|S)\d+$/;
    const map = wrapObj({
      describeExits(roomName: string) {
        return describeExitsImpl(roomName);
      },
      findExit(fromRoom: string | Room, toRoom: string | Room, opts?: { routeCallback?: (rn: string, from: string) => number }) {
        return findExitImpl(fromRoom, toRoom, opts);
      },
      findRoute(fromRoom: string | Room, toRoom: string | Room, opts?: { routeCallback?: (rn: string, from: string) => number }) {
        return findRouteImpl(fromRoom, toRoom, opts);
      },
      getRoomLinearDistance,
      getRoomTerrain(roomName: string) {
        const terrain = new RoomTerrain(roomName);
        return apiTracker ? apiTracker.wrap(terrain, "RoomTerrain") : terrain;
      },
      getTerrainAt(xOrPos: number | { x: number; y: number; roomName: string }, y?: number | string, roomName?: string): "plain" | "swamp" | "wall" {
        const px = typeof xOrPos === "object" && xOrPos !== null ? xOrPos.x : xOrPos;
        const py = typeof xOrPos === "object" && xOrPos !== null ? xOrPos.y : Number(y);
        const rn = typeof xOrPos === "object" && xOrPos !== null ? xOrPos.roomName : String(roomName ?? "");
        const mask = new RoomTerrain(rn).get(px, py);
        if (mask & 1) return "wall";
        if (mask & 2) return "swamp";
        return "plain";
      },
      getRoomStatus(roomName: string) {
        if (typeof roomName !== "string" || !roomNameRe.test(roomName)) {
          return undefined;
        }
        const room = world.rooms[roomName];
        if (!room) {
          return { status: "closed", timestamp: null };
        }
        const st = room.status;
        return { status: st?.status ?? "normal", timestamp: st?.timestamp ?? null };
      },
      getWorldSize() {
        return 202;
      },
      hasTerminalConnection(roomName1: string, roomName2: string) {
        if (typeof roomName1 !== "string" || typeof roomName2 !== "string" || !roomNameRe.test(roomName1) || !roomNameRe.test(roomName2)) {
          return false;
        }
        const r1 = world.rooms[roomName1];
        const r2 = world.rooms[roomName2];
        if (!r1 || !r2) return false;
        return (r1.status?.status ?? "normal") !== "closed" && (r2.status?.status ?? "normal") !== "closed";
      },
      isRoomAvailable(roomName: string) {
        if (typeof roomName !== "string" || !roomNameRe.test(roomName)) {
          return false;
        }
        const room = world.rooms[roomName];
        if (!room) return false;
        return (room.status?.status ?? "normal") !== "closed";
      },
      get visual() {
        return mapVisual;
      },
    }, "Game.map");

    const validateSegmentId = (id: unknown): number => {
      if (typeof id !== "number" || !Number.isInteger(id) || id < 0 || id > 99) {
        throw new Error(`Invalid segment id '${String(id)}' (expected integer 0..99)`);
      }
      return id;
    };

    const RawMemory = wrapObj({
      segments: faction.segments,
      foreignSegment: faction.foreignSegment ? { ...faction.foreignSegment } : null,
      interShardSegment: faction.interShardSegment,
      get() {
        if (opts.onRawMemoryGet) return opts.onRawMemoryGet();
        return faction.rawMemory;
      },
      set(val: string) {
        const s = String(val);
        if (Buffer.byteLength(s, "utf8") > MEMORY_BYTE_LIMIT) {
          throw new Error(`RawMemory size exceeds ${MEMORY_BYTE_LIMIT} byte limit`);
        }
        faction.rawMemory = s;
        faction.rawMemorySetThisTick = true;
        faction.ledger.memoryBytesLast = Buffer.byteLength(s, "utf8");
      },
      setActiveSegments(ids: number[]) {
        faction.activeSegments = ids.slice(0, 10);
      },
      setPublicSegments(ids: number[]) {
        if (!Array.isArray(ids)) {
          throw new Error("setPublicSegments expects an array of segment IDs");
        }
        if (ids.length > 10) {
          throw new Error("setPublicSegments allows at most 10 segments");
        }
        const next: number[] = [];
        for (let i = 0; i < ids.length; i++) {
          const segId = validateSegmentId(ids[i]);
          if (!next.includes(segId)) next.push(segId);
        }
        faction.publicSegments = next;
      },
      setDefaultPublicSegment(id: number | null) {
        if (id === null || id === undefined) {
          faction.defaultPublicSegment = null;
          return;
        }
        faction.defaultPublicSegment = validateSegmentId(id);
      },
      setActiveForeignSegment(username: string | null, id?: number | null) {
        if (username === null || username === undefined) {
          faction.activeForeignSegmentRequest = null;
          return;
        }
        const segId = id === undefined || id === null ? null : validateSegmentId(id);
        faction.activeForeignSegmentRequest = { username: String(username), id: segId };
      },
    }, "RawMemory");

    const InterShardMemory = wrapObj({
      getLocal: () => faction.interShardSegment,
      setLocal: (val: string) => { faction.interShardSegment = String(val); },
      getRemote: () => null,
    }, "InterShardMemory");

    const cpu = wrapObj({
      limit: faction.cpuLimit,
      tickLimit: currentTickLimit,
      bucket: faction.cpuBucket,
      shardLimits: { simlab: faction.cpuLimit },
      getUsed: () => {
        if (useDetClock) {
          getUsedCallsThisTick++;
          if (currentCpuMode === "model") {
            return Number((modelCpuThisTick + (detCpuStep !== undefined ? getUsedCallsThisTick * detCpuStep : 0)).toFixed(6));
          }
          const step = detCpuStep ?? 0.01;
          return Number((intentCpuThisTick + getUsedCallsThisTick * step).toFixed(6));
        }
        return currentCpuMode === "model"
          ? modelCpuThisTick
          : Math.max(0, currentGetNowMs() - currentTickStartMs) + intentCpuThisTick;
      },
      getHeapStatistics: () => {
        if (useDetClock) {
          const heapLimit = 512 * 1024 * 1024;
          const usedHeap = 16 * 1024 * 1024 + currentRawMemoryBytes * 4 + (world.time % 1000) * 1024;
          const totalHeap = Math.min(heapLimit, usedHeap + 16 * 1024 * 1024);
          return {
            total_heap_size: totalHeap,
            total_heap_size_executable: 4 * 1024 * 1024,
            total_physical_size: totalHeap,
            total_available_size: Math.max(0, heapLimit - usedHeap),
            used_heap_size: usedHeap,
            heap_size_limit: heapLimit,
            malloced_memory: 256 * 1024,
            peak_malloced_memory: 512 * 1024,
            does_zap_garbage: 0,
            externally_allocated_size: currentRawMemoryBytes,
          };
        }
        return {
          total_heap_size: process.memoryUsage().heapTotal,
          used_heap_size: process.memoryUsage().heapUsed,
          heap_size_limit: 512 * 1024 * 1024,
        };
      },
      generatePixel: () => (faction.cpuBucket >= 10000 ? ((faction.cpuBucket -= 10000), C.OK) : C.ERR_NOT_ENOUGH_RESOURCES),
      halt: () => {},
    }, "Game.cpu");

    currentGame = wrapObj({
      time: world.time,
      rooms: roomsObj,
      creeps: creepsObj,
      powerCreeps: powerCreepsObj,
      spawns: spawnsObj,
      structures: structuresObj,
      constructionSites: sitesObj,
      flags: flagsObj,
      gcl: { ...faction.gcl },
      gpl: { ...faction.gpl },
      shard: { name: "simlab", type: "normal", ptr: false },
      resources: {},
      map,
      market,
      cpu,
      getObjectById: (id: string) => wrappedObjects.get(id) ?? null,
      notify: (message: string, groupInterval?: number) => {
        if (faction.notifyCalls.length < 500) {
          faction.notifyCalls.push({ tick: world.time, message: String(message), groupInterval });
        }
      },
    }, "Game");

    return {
      Game: currentGame,
      getMemory: ensureMemory,
      isMemoryAccessed: () => memoryAccessedThisTick,
      RawMemory,
      InterShardMemory,
      getTickIntentStats: () => ({
        intentCount: intentCountThisTick,
        intentCpu: intentCpuThisTick,
        modelCpu: modelCpuThisTick,
        tickLimitExceeded,
      }),
    };
  }

  return { globals, buildTickContext };
}
