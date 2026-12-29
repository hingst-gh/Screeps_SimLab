// sim/engine/pathfinder.ts — Official @xxscreeps/pathfinder@0.6.0 wrapper (ISC)
// with P1-compliant pure-JS fallback (records fallback flag and warns once if native
// binary cannot load on the current platform).

import { createRequire } from "node:module";
import { parseRoomName, formatRoomName } from "./coords.ts";

export interface PathPos {
  x: number;
  y: number;
  roomName: string;
}

export interface PathGoal {
  pos: PathPos;
  range?: number;
}

export interface PathFinderOptions {
  roomCallback?: (roomName: string) => CostMatrix | boolean | undefined;
  plainCost?: number;
  swampCost?: number;
  flee?: boolean;
  maxOps?: number;
  maxRooms?: number;
  maxCost?: number;
  heuristicWeight?: number;
}

export interface PathFinderResult {
  path: PathPos[];
  ops: number;
  cost: number;
  incomplete: boolean;
}

export class CostMatrix {
  _bits: Uint8Array;

  constructor() {
    this._bits = new Uint8Array(2500);
  }

  set(xx: number, yy: number, val: number): void {
    const x = Math.round(xx);
    const y = Math.round(yy);
    if (x < 0 || x >= 50 || y < 0 || y >= 50) return;
    this._bits[x * 50 + y] = Math.min(255, Math.max(0, Math.round(val)));
  }

  get(xx: number, yy: number): number {
    const x = Math.round(xx);
    const y = Math.round(yy);
    if (x < 0 || x >= 50 || y < 0 || y >= 50) return 0;
    return this._bits[x * 50 + y];
  }

  clone(): CostMatrix {
    const copy = new CostMatrix();
    copy._bits.set(this._bits);
    return copy;
  }

  serialize(): number[] {
    return Array.from(new Uint32Array(this._bits.buffer.slice(0)));
  }

  static deserialize(val: number[]): CostMatrix {
    const matrix = new CostMatrix();
    const u32 = new Uint32Array(val);
    matrix._bits.set(new Uint8Array(u32.buffer).subarray(0, 2500));
    return matrix;
  }
}

// ── Native @xxscreeps/pathfinder loader ─────────────────────────────────────
interface NativePf {
  loadTerrain: (world: Iterable<readonly [number, Readonly<Uint8Array>]>) => void;
  search: <Pos>(
    origin: number,
    goals: readonly { pos: number; range: number }[],
    roomCallback: ((roomId: number) => Uint8Array | false | undefined) | undefined,
    makePosition: (xx: number, yy: number) => Pos,
    options: {
      flee?: boolean;
      heuristicWeight?: number;
      maxCost?: number;
      maxOps?: number;
      maxRooms?: number;
      plainCost?: number;
      swampCost?: number;
    },
  ) => { path: Pos[]; ops: number; cost: number; incomplete: boolean };
}

let nativePf: NativePf | null = null;
let fallbackUsed = false;
let fallbackWarned = false;

try {
  const require = createRequire(import.meta.url);
  nativePf = require("@xxscreeps/pathfinder") as NativePf;
} catch (err: any) {
  fallbackUsed = true;
  if (!fallbackWarned && process.env.SIM_ISOLATED_SEAT !== "1") {
    fallbackWarned = true;
    console.warn(
      `[SimLab] Warning: @xxscreeps/pathfinder could not load (${err?.message ?? err}); using JS fallback pathfinder.`,
    );
  }
}

export function isUsingPathfinderFallback(): boolean {
  return fallbackUsed;
}

function packRoomId(roomName: string): number | null {
  const c = parseRoomName(roomName);
  if (!c) return null;
  const rx = c.wx + 0x80;
  const ry = c.wy + 0x80;
  if (rx < 0 || rx > 255 || ry < 0 || ry > 255) return null;
  return (ry << 8) | rx;
}

function unpackRoomName(roomId: number): string {
  const rx = roomId & 0xff;
  const ry = (roomId >> 8) & 0xff;
  return formatRoomName(rx - 0x80, ry - 0x80);
}

function packWorldPos(x: number, y: number, roomName: string): number | null {
  const c = parseRoomName(roomName);
  if (!c) return null;
  const rx = c.wx + 0x80;
  const ry = c.wy + 0x80;
  if (rx < 0 || rx > 255 || ry < 0 || ry > 255) return null;
  const wx = rx * 50 + Math.round(x);
  const wy = ry * 50 + Math.round(y);
  return (wy << 16) | wx;
}

// @xxscreeps/pathfinder expects 2-bit packed row-major terrain in Uint8Array(625).
function packTerrain625(rowMajor: Uint8Array): Uint8Array {
  const out = new Uint8Array(625);
  for (let i = 0; i < 2500; i++) {
    const v = rowMajor[i] & 3;
    if (v !== 0) out[i >> 2] |= v << ((i & 3) * 2);
  }
  return out;
}

const loadedTerrainKeys = new WeakMap<Uint8Array, string>();
let lastTerrainWorldSignature = "";
let lastLoadedPfToken: object | null = null;

export interface PathFinderImpl {
  CostMatrix: typeof CostMatrix;
  search: (
    origin: PathPos | { pos: PathPos },
    goal: PathPos | PathGoal | Array<PathPos | PathGoal>,
    opts?: PathFinderOptions,
  ) => PathFinderResult;
  use: (isEnabled: boolean) => void;
}

export function createPathFinder(
  getTerrain: (roomName: string) => Uint8Array | undefined,
  wrapPos?: (x: number, y: number, roomName: string) => PathPos,
  getAllRoomNames?: () => string[],
  pfOpts?: { forceFallback?: boolean },
): PathFinderImpl {
  const pfToken = {};
  const makePos = (x: number, y: number, roomName: string): PathPos =>
    wrapPos ? wrapPos(x, y, roomName) : { x, y, roomName };

  // Cache transposed terrain per room for the lifetime of this PathFinder instance
  const terrainCache = new Map<string, { src: Uint8Array; colMajor: Uint8Array }>();

  const syncNativeTerrain = (seedRooms: string[]) => {
    if (!nativePf) return;
    const names = getAllRoomNames ? getAllRoomNames() : seedRooms;
    let dirty = false;
    const entries: Array<[number, Uint8Array]> = [];
    for (const rn of names) {
      const t = getTerrain(rn);
      if (!t) continue;
      const rid = packRoomId(rn);
      if (rid === null) continue;
      let cached = terrainCache.get(rn);
      if (!cached || cached.src !== t) {
        cached = { src: t, colMajor: packTerrain625(t) };
        terrainCache.set(rn, cached);
        dirty = true;
      }
      entries.push([rid, cached.colMajor]);
    }
    const sig = names.join(",");
    if (dirty || sig !== lastTerrainWorldSignature || lastLoadedPfToken !== pfToken) {
      // Load all known rooms into @xxscreeps/pathfinder
      nativePf.loadTerrain(entries);
      lastTerrainWorldSignature = sig;
      lastLoadedPfToken = pfToken;
    }
  };

  void loadedTerrainKeys;

  return {
    CostMatrix,
    use(_isEnabled: boolean): void {
      // Native search is always enabled.
    },
    search(originInput, goalInput, opts = {}): PathFinderResult {
      const origin: PathPos = "pos" in originInput ? originInput.pos : originInput;
      const rawGoals = Array.isArray(goalInput) ? goalInput : [goalInput];
      const plainCost = Math.min(254, Math.max(1, opts.plainCost ?? 1));
      const swampCost = Math.min(254, Math.max(1, opts.swampCost ?? 5));
      const flee = Boolean(opts.flee);
      const maxOps = opts.maxOps ?? 2000;
      const maxRooms = Math.min(64, Math.max(1, opts.maxRooms ?? 16));
      const maxCost = opts.maxCost ?? 0x7fffffff;
      const heuristicWeight = opts.heuristicWeight ?? 1.2;

      if (nativePf && !pfOpts?.forceFallback) {
        const originPacked = packWorldPos(origin.x, origin.y, origin.roomName);
        if (originPacked === null) {
          return { path: [], ops: 0, cost: 0, incomplete: true };
        }
        const goals: Array<{ pos: number; range: number }> = [];
        const goalRoomNames = [origin.roomName];
        for (const g of rawGoals) {
          if (!g) continue;
          const pos = "pos" in g ? g.pos : g;
          const range = "range" in g && typeof g.range === "number" ? g.range : 0;
          const gp = packWorldPos(pos.x, pos.y, pos.roomName);
          if (gp === null) continue;
          goals.push({ pos: gp, range: Math.max(0, Math.round(range)) });
          if (!goalRoomNames.includes(pos.roomName)) goalRoomNames.push(pos.roomName);
        }
        if (goals.length === 0) {
          return { path: [], ops: 0, cost: 0, incomplete: false };
        }

        syncNativeTerrain(goalRoomNames);

        const userCb = opts.roomCallback;
        const wrappedCb = (roomId: number): Uint8Array | false | undefined => {
          const rn = unpackRoomName(roomId);
          // Block rooms that do not exist in world terrain
          if (!getTerrain(rn)) return false;
          if (userCb) {
            const res = userCb(rn);
            if (res === false) return false;
            if (typeof res === "object" && res !== null && "_bits" in res) {
              return (res as CostMatrix)._bits;
            }
          }
          return undefined;
        };

        const res = nativePf.search(
          originPacked,
          goals,
          wrappedCb,
          (wx: number, wy: number) => {
            const rx = Math.floor(wx / 50);
            const ry = Math.floor(wy / 50);
            return makePos(wx - rx * 50, wy - ry * 50, formatRoomName(rx - 0x80, ry - 0x80));
          },
          {
            flee,
            heuristicWeight,
            maxCost,
            maxOps,
            maxRooms,
            plainCost,
            swampCost,
          },
        );
        return res;
      }

      // ── Pure-JS A* Fallback (P1-compliant: blocked rooms use NO maxRooms slot) ──
      return jsFallbackSearch(
        origin,
        rawGoals,
        { plainCost, swampCost, flee, maxOps, maxRooms, maxCost, heuristicWeight, roomCallback: opts.roomCallback },
        getTerrain,
        makePos,
      );
    },
  };
}

// ── JS Fallback (only used if @xxscreeps/pathfinder native binary fails to load) ──
interface HeapNode {
  key: number;
  f: number;
  g: number;
}

class MinHeap {
  private data: HeapNode[] = [];
  get size(): number { return this.data.length; }
  push(node: HeapNode): void {
    this.data.push(node);
    let i = this.data.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.data[p].f <= this.data[i].f) break;
      const t = this.data[p]; this.data[p] = this.data[i]; this.data[i] = t;
      i = p;
    }
  }
  pop(): HeapNode | undefined {
    if (this.data.length === 0) return undefined;
    const top = this.data[0];
    const last = this.data.pop()!;
    if (this.data.length > 0) {
      this.data[0] = last;
      let i = 0;
      const n = this.data.length;
      while (true) {
        let s = i;
        const l = (i << 1) + 1;
        const r = l + 1;
        if (l < n && this.data[l].f < this.data[s].f) s = l;
        if (r < n && this.data[r].f < this.data[s].f) s = r;
        if (s === i) break;
        const t = this.data[i]; this.data[i] = this.data[s]; this.data[s] = t;
        i = s;
      }
    }
    return top;
  }
}

const NEIGHBORS: readonly (readonly [number, number])[] = [
  [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1],
];

function jsFallbackSearch(
  origin: PathPos,
  rawGoals: Array<PathPos | PathGoal>,
  opts: Required<Omit<PathFinderOptions, "roomCallback">> & { roomCallback?: PathFinderOptions["roomCallback"] },
  getTerrain: (rn: string) => Uint8Array | undefined,
  makePos: (x: number, y: number, rn: string) => PathPos,
): PathFinderResult {
  const goals: Array<{ wx: number; wy: number; range: number }> = [];
  for (const g of rawGoals) {
    if (!g) continue;
    const pos = "pos" in g ? g.pos : g;
    const range = "range" in g && typeof g.range === "number" ? g.range : 0;
    const rc = parseRoomName(pos.roomName);
    if (!rc) continue;
    goals.push({ wx: rc.wx * 50 + pos.x, wy: rc.wy * 50 + pos.y, range });
  }
  if (goals.length === 0) return { path: [], ops: 0, cost: 0, incomplete: false };

  const isSat = (gx: number, gy: number) =>
    opts.flee
      ? goals.every((g) => Math.max(Math.abs(gx - g.wx), Math.abs(gy - g.wy)) >= g.range)
      : goals.some((g) => Math.max(Math.abs(gx - g.wx), Math.abs(gy - g.wy)) <= g.range);

  const heur = (gx: number, gy: number) => {
    if (opts.flee) {
      let def = 0;
      for (const g of goals) def = Math.max(def, g.range - Math.max(Math.abs(gx - g.wx), Math.abs(gy - g.wy)));
      return def * opts.heuristicWeight;
    }
    let best = Infinity;
    for (const g of goals) best = Math.min(best, Math.max(0, Math.max(Math.abs(gx - g.wx), Math.abs(gy - g.wy)) - g.range));
    return best * opts.heuristicWeight;
  };

  const oc = parseRoomName(origin.roomName);
  if (!oc) return { path: [], ops: 0, cost: 0, incomplete: true };
  if (isSat(oc.wx * 50 + origin.x, oc.wy * 50 + origin.y)) return { path: [], ops: 0, cost: 0, incomplete: false };

  interface Cached { idx: number; name: string; wx: number; wy: number; terrain: Uint8Array; matrix?: CostMatrix; blocked: boolean; }
  const cache = new Map<string, Cached | null>();
  const list: Cached[] = [];
  let roomsLoaded = 0;

  const getRoom = (rn: string): Cached | null => {
    if (cache.has(rn)) return cache.get(rn)!;
    const coords = parseRoomName(rn);
    if (!coords) { cache.set(rn, null); return null; }
    let matrix: CostMatrix | undefined;
    if (opts.roomCallback) {
      const res = opts.roomCallback(rn);
      // P1: blocked room uses NO maxRooms slot!
      if (res === false) { cache.set(rn, null); return null; }
      if (typeof res === "object" && res !== null && "_bits" in res) matrix = res as CostMatrix;
    }
    const terrain = getTerrain(rn);
    if (!terrain) { cache.set(rn, null); return null; }
    if (roomsLoaded >= opts.maxRooms) return null;
    const entry: Cached = { idx: list.length, name: rn, wx: coords.wx, wy: coords.wy, terrain, matrix, blocked: false };
    cache.set(rn, entry);
    list.push(entry);
    roomsLoaded++;
    return entry;
  };

  const startRoom = getRoom(origin.roomName);
  if (!startRoom) return { path: [], ops: 0, cost: 0, incomplete: true };

  const heap = new MinHeap();
  const gScores = new Map<number, number>();
  const came = new Map<number, number>();
  const closed = new Set<number>();
  const startKey = startRoom.idx * 2500 + origin.x * 50 + origin.y;
  gScores.set(startKey, 0);
  heap.push({ key: startKey, g: 0, f: heur(startRoom.wx * 50 + origin.x, startRoom.wy * 50 + origin.y) });
  let bestKey = startKey;
  let bestH = heur(startRoom.wx * 50 + origin.x, startRoom.wy * 50 + origin.y);
  let ops = 0;

  const costAt = (r: Cached, x: number, y: number) => {
    // Match official Screeps & @xxscreeps/pathfinder: CostMatrix 1..254 overrides terrain (even walls), 255 blocks, 0 falls through.
    if (r.matrix) {
      const v = r.matrix.get(x, y);
      if (v >= 255) return 0;
      if (v > 0) return v;
    }
    const t = r.terrain[y * 50 + x];
    if (t & 1) return 0;
    return t & 2 ? opts.swampCost : opts.plainCost;
  };

  const reconstruct = (k: number) => {
    const out: PathPos[] = [];
    let cur = k;
    while (cur !== startKey) {
      const ri = Math.floor(cur / 2500);
      const rem = cur - ri * 2500;
      const x = Math.floor(rem / 50);
      const y = rem - x * 50;
      out.push(makePos(x, y, list[ri].name));
      const p = came.get(cur);
      if (p === undefined) break;
      cur = p;
    }
    return out.reverse();
  };

  while (heap.size > 0 && ops < opts.maxOps) {
    const node = heap.pop()!;
    if (closed.has(node.key)) continue;
    closed.add(node.key);
    ops++;
    const ri = Math.floor(node.key / 2500);
    const rem = node.key - ri * 2500;
    const cx = Math.floor(rem / 50);
    const cy = rem - cx * 50;
    const cr = list[ri];
    const gx = cr.wx * 50 + cx;
    const gy = cr.wy * 50 + cy;
    if (isSat(gx, gy)) return { path: reconstruct(node.key), ops, cost: node.g, incomplete: false };
    const ch = heur(gx, gy);
    if (ch < bestH) { bestH = ch; bestKey = node.key; }

    for (let i = 0; i < 8; i++) {
      const nx = cx + NEIGHBORS[i][0];
      const ny = cy + NEIGHBORS[i][1];
      let tr = cr;
      let tx = nx;
      let ty = ny;
      if (nx < 0 || nx >= 50 || ny < 0 || ny >= 50) {
        if (cx !== nx && cy !== ny) continue; // P3: only orthogonal room-border crossings
        let wx = cr.wx; let wy = cr.wy;
        if (nx < 0) { wx--; tx = 49; } else if (nx >= 50) { wx++; tx = 0; }
        if (ny < 0) { wy--; ty = 49; } else if (ny >= 50) { wy++; ty = 0; }
        const nextR = getRoom(formatRoomName(wx, wy));
        if (!nextR) continue;
        tr = nextR;
      } else {
        // P3: disallow moving along exit border tiles
        const curEdge = cx === 0 || cx === 49 || cy === 0 || cy === 49;
        const nxtEdge = nx === 0 || nx === 49 || ny === 0 || ny === 49;
        if (curEdge && nxtEdge && (cx === nx || cy === ny)) continue;
      }
      const sc = costAt(tr, tx, ty);
      if (sc === 0) continue;
      const ng = node.g + sc;
      if (ng > opts.maxCost) continue;
      const nk = tr.idx * 2500 + tx * 50 + ty;
      if (closed.has(nk)) continue;
      const pg = gScores.get(nk);
      if (pg === undefined || ng < pg) {
        gScores.set(nk, ng);
        came.set(nk, node.key);
        heap.push({ key: nk, g: ng, f: ng + heur(tr.wx * 50 + tx, tr.wy * 50 + ty) });
      }
    }
  }
  return { path: reconstruct(bestKey), ops, cost: gScores.get(bestKey) ?? 0, incomplete: true };
}
