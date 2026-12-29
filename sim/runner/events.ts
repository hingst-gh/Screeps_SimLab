// sim/runner/events.ts — Defender supply, remote income, attacker spawn waves, console & flag events.

import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import {
  calcBodyCost,
  spawnCreepRecord,
  sumStore,
  type StructureState,
  type WorldState,
} from "../engine/worldState.ts";
import { computeOutsideReachableForWorld } from "../maps/reachability.ts";
import { invalidateRoomActivity } from "../engine/roomActivity.ts";
import { mergeCreepMemoryIntoRaw, type BotDriver } from "../runtime/botDrivers.ts";
import { expandBodySpec } from "../scenarios/bodySpec.ts";
import type {
  DefenderSupplySpec,
  ScriptedEvent,
  WaveAlternateTargetSpec,
  WaveCreepSpec,
  WaveReinforcementSpec,
} from "../scenarios/types.ts";

export interface AttackerSupplyCost {
  energy: number;
  bodyEnergy: number;
  boostEnergy: number;
  compounds: Record<string, number>;
  wavesSpawned: number;
  creepsSpawned: number;
}

export interface WaveRecord {
  tick: number;
  ownerId: string;
  roomName: string;
  creepsSpawned: number;
  energy: number;
  bodyEnergy: number;
  boostEnergy: number;
  compounds: Record<string, number>;
  travelDistance: number;
}

export interface ConsoleEventResult {
  tick: number;
  seat: string;
  code: string;
  ok: boolean;
  value?: any;
  error?: string;
  logs?: Array<{ tick: number; level: string; text: string }>;
}

export interface IncomeRuleState {
  ownerId: string;
  roomName: string;
  amount: number;
  interval: number;
  target: "storage" | "terminal";
  active: boolean;
}

function validateNonNegativeInt(val: number, label: string): number {
  if (!Number.isFinite(val) || val < 0) {
    throw new Error(`Supply '${label}' must be a non-negative finite number (got ${String(val)})`);
  }
  return Math.floor(val);
}

function fillStructureStore(
  s: StructureState,
  contents: Record<string, number>,
  capacity: number,
  label: string,
): void {
  const next: Record<string, number> = { ...s.store };
  for (const [res, amt] of Object.entries(contents)) {
    const clean = validateNonNegativeInt(amt, `${label}.${res}`);
    if (clean === 0 && res !== "energy") delete next[res];
    else next[res] = clean;
  }
  if (next.energy === undefined) next.energy = 0;
  const total = sumStore(next);
  if (total > capacity) {
    throw new Error(`Supply '${label}' total ${total} exceeds capacity ${capacity}`);
  }
  s.store = next;
}

/**
 * Populate defender storage, terminal, and lab stock in `roomName` for `ownerId`.
 * For object-form `labs`, `energy` is placed in every owned lab (capped check) and each
 * non-energy mineral is placed in the next available owned lab in deterministic (y, x) order.
 * For array-form `labs`, entry `i` is applied to the `i`-th owned lab.
 */
export function applyDefenderSupply(
  world: WorldState,
  roomName: string,
  ownerId: string,
  supply: DefenderSupplySpec,
): void {
  const structs = Object.values(world.structures).filter(
    (s) => s.pos.roomName === roomName && s.ownerId === ownerId,
  );

  if (supply.storage) {
    const storage = structs.find((s) => s.structureType === "storage");
    if (!storage) {
      throw new Error(`Defender supply specifies storage for '${ownerId}' in '${roomName}', but no storage exists`);
    }
    fillStructureStore(storage, supply.storage, C.STORAGE_CAPACITY, `storage(${roomName})`);
  }

  if (supply.terminal) {
    const terminal = structs.find((s) => s.structureType === "terminal");
    if (!terminal) {
      throw new Error(`Defender supply specifies terminal for '${ownerId}' in '${roomName}', but no terminal exists`);
    }
    fillStructureStore(terminal, supply.terminal, C.TERMINAL_CAPACITY, `terminal(${roomName})`);
  }

  if (supply.towers !== undefined) {
    const towers = structs.filter((s) => s.structureType === "tower");
    if (towers.length === 0) {
      throw new Error(`Defender supply specifies towers for '${ownerId}' in '${roomName}', but no tower exists`);
    }
    const amt = supply.towers === "full" ? C.TOWER_CAPACITY : validateNonNegativeInt(supply.towers, `towers(${roomName})`);
    if (amt > C.TOWER_CAPACITY) {
      throw new Error(`Supply 'towers(${roomName})' ${amt} exceeds TOWER_CAPACITY (${C.TOWER_CAPACITY})`);
    }
    for (const tw of towers) tw.store = { ...tw.store, energy: amt };
  }

  if (supply.spawns !== undefined) {
    const spawns = structs.filter((s) => s.structureType === "spawn");
    if (spawns.length === 0) {
      throw new Error(`Defender supply specifies spawns for '${ownerId}' in '${roomName}', but no spawn exists`);
    }
    const amt = supply.spawns === "full" ? C.SPAWN_ENERGY_CAPACITY : validateNonNegativeInt(supply.spawns, `spawns(${roomName})`);
    if (amt > C.SPAWN_ENERGY_CAPACITY) {
      throw new Error(`Supply 'spawns(${roomName})' ${amt} exceeds SPAWN_ENERGY_CAPACITY (${C.SPAWN_ENERGY_CAPACITY})`);
    }
    for (const sp of spawns) sp.store = { ...sp.store, energy: amt };
  }

  if (supply.extensions !== undefined) {
    const exts = structs.filter((s) => s.structureType === "extension");
    if (exts.length === 0) {
      throw new Error(`Defender supply specifies extensions for '${ownerId}' in '${roomName}', but no extension exists`);
    }
    if (supply.extensions === "full") {
      for (const ex of exts) ex.store = { ...ex.store, energy: ex.storeCapacity };
    } else {
      const amt = validateNonNegativeInt(supply.extensions, `extensions(${roomName})`);
      for (const ex of exts) {
        if (amt > ex.storeCapacity) {
          throw new Error(`Supply 'extensions(${roomName})' ${amt} exceeds extension capacity (${ex.storeCapacity})`);
        }
        ex.store = { ...ex.store, energy: amt };
      }
    }
  }

  if (supply.labs) {
    const labs = structs
      .filter((s) => s.structureType === "lab")
      .sort((a, b) => a.pos.y - b.pos.y || a.pos.x - b.pos.x);

    const applyToLab = (lab: StructureState, stock: Record<string, number>, idx: number) => {
      const next: Record<string, number> = { ...lab.store };
      let mineralKey: string | null = lab.mineralType ?? null;
      for (const [res, amt] of Object.entries(stock)) {
        const clean = validateNonNegativeInt(amt, `labs[${idx}].${res}`);
        if (res === "energy") {
          if (clean > C.LAB_ENERGY_CAPACITY) {
            throw new Error(`Supply labs[${idx}].energy ${clean} exceeds LAB_ENERGY_CAPACITY (${C.LAB_ENERGY_CAPACITY})`);
          }
          next.energy = clean;
        } else {
          if (clean > C.LAB_MINERAL_CAPACITY) {
            throw new Error(`Supply labs[${idx}].${res} ${clean} exceeds LAB_MINERAL_CAPACITY (${C.LAB_MINERAL_CAPACITY})`);
          }
          if (mineralKey && mineralKey !== res && (next[mineralKey] ?? 0) > 0) {
            throw new Error(`Supply labs[${idx}] cannot hold both '${mineralKey}' and '${res}'`);
          }
          if (clean > 0) {
            next[res] = clean;
            mineralKey = res;
          } else {
            delete next[res];
            if (mineralKey === res) mineralKey = null;
          }
        }
      }
      if (next.energy === undefined) next.energy = 0;
      lab.store = next;
      lab.mineralType = mineralKey;
    };

    if (Array.isArray(supply.labs)) {
      if (supply.labs.length > labs.length) {
        throw new Error(`Defender supply specifies ${supply.labs.length} labs in '${roomName}', but only ${labs.length} exist`);
      }
      for (let i = 0; i < supply.labs.length; i++) {
        applyToLab(labs[i], supply.labs[i], i);
      }
    } else {
      const energyAmt = supply.labs.energy;
      const mineralEntries = Object.entries(supply.labs).filter(([k, v]) => k !== "energy" && v > 0);
      if (mineralEntries.length > labs.length) {
        throw new Error(`Defender supply specifies ${mineralEntries.length} lab minerals in '${roomName}', but only ${labs.length} labs exist`);
      }
      for (let i = 0; i < labs.length; i++) {
        const stock: Record<string, number> = {};
        if (energyAmt !== undefined) stock.energy = energyAmt;
        if (i < mineralEntries.length) {
          const [minKey, minVal] = mineralEntries[i];
          stock[minKey] = minVal;
        }
        if (Object.keys(stock).length > 0) applyToLab(labs[i], stock, i);
      }
    }
  }
  invalidateRoomActivity(world);
}

function parseFullOrNonNegInt(raw: string, label: string): "full" | number {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "full") return "full";
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid --stock value '${raw}' for '${label}' (expected 'full' or non-negative integer)`);
  }
  return validateNonNegativeInt(Number(trimmed), label);
}

function parseLabPair(pair: string, target: Record<string, number>): void {
  const trimmed = pair.trim();
  if (!trimmed) return;
  if (trimmed.toLowerCase() === "full") {
    target.energy = C.LAB_ENERGY_CAPACITY;
    return;
  }
  const colon = trimmed.indexOf(":");
  if (colon <= 0 || colon === trimmed.length - 1) {
    throw new Error(`Invalid lab stock entry '${trimmed}' (expected RESOURCE:AMOUNT or 'full')`);
  }
  const res = trimmed.slice(0, colon).trim();
  const amtRaw = trimmed.slice(colon + 1).trim();
  if (!/^\d+$/.test(amtRaw)) {
    throw new Error(`Invalid lab stock amount '${amtRaw}' for '${res}'`);
  }
  target[res] = validateNonNegativeInt(Number(amtRaw), `labs.${res}`);
}

export const STOCK_PRESETS: Record<string, DefenderSupplySpec> = {
  "rcl8-boosted": {
    storage: { energy: 500_000 },
    terminal: {
      energy: 100_000,
      XUH2O: 6000,
      XKHO2: 6000,
      XLHO2: 6000,
      XGHO2: 6000,
      XZHO2: 6000,
      XLH2O: 6000,
    },
    towers: "full",
    spawns: "full",
    extensions: "full",
    labs: {
      energy: 2000,
      XUH2O: 3000,
      XKHO2: 3000,
      XLHO2: 3000,
      XGHO2: 3000,
      XZHO2: 3000,
      XLH2O: 3000,
    },
    income: { kind: "closed" },
  },
  "rcl8-t2": {
    storage: { energy: 500_000 },
    terminal: {
      energy: 100_000,
      UH2O: 6000,
      KHO2: 6000,
      LHO2: 6000,
      GHO2: 6000,
      ZHO2: 6000,
      LH2O: 6000,
    },
    towers: "full",
    spawns: "full",
    extensions: "full",
    labs: {
      energy: 2000,
      UH2O: 3000,
      KHO2: 3000,
      LHO2: 3000,
      GHO2: 3000,
      ZHO2: 3000,
      LH2O: 3000,
    },
    income: { kind: "closed" },
  },
  "rcl8-t1": {
    storage: { energy: 500_000 },
    terminal: {
      energy: 100_000,
      UH: 6000,
      KO: 6000,
      LO: 6000,
      GO: 6000,
      ZO: 6000,
      LH: 6000,
    },
    towers: "full",
    spawns: "full",
    extensions: "full",
    labs: {
      energy: 2000,
      UH: 3000,
      KO: 3000,
      LO: 3000,
      GO: 3000,
      ZO: 3000,
      LH: 3000,
    },
    income: { kind: "closed" },
  },
  "rcl8-unboosted": {
    storage: { energy: 500_000 },
    terminal: { energy: 100_000 },
    towers: "full",
    spawns: "full",
    extensions: "full",
    income: { kind: "closed" },
  },
  "rcl6-boosted": {
    storage: { energy: 300_000 },
    terminal: {
      energy: 50_000,
      XLH2O: 3000,
      XKHO2: 3000,
      XLHO2: 3000,
    },
    towers: "full",
    spawns: "full",
    extensions: "full",
    labs: {
      energy: 2000,
      XLH2O: 3000,
      XKHO2: 3000,
      XLHO2: 3000,
    },
    income: { kind: "closed" },
  },
};

const STOCK_PRESET_ALIASES: Record<string, string> = {
  rcl8: "rcl8-boosted",
  "rcl8-t3": "rcl8-boosted",
};

export function listStockPresets(): string[] {
  return Object.keys(STOCK_PRESETS);
}

function resolveStockPreset(name: string): DefenderSupplySpec | undefined {
  const key = name.trim().toLowerCase();
  const canonical = STOCK_PRESET_ALIASES[key] ?? key;
  const preset = STOCK_PRESETS[canonical];
  if (!preset) return undefined;
  return {
    ...preset,
    ...(preset.storage ? { storage: { ...preset.storage } } : {}),
    ...(preset.terminal ? { terminal: { ...preset.terminal } } : {}),
    ...(preset.labs
      ? { labs: Array.isArray(preset.labs) ? preset.labs.map((l) => ({ ...l })) : { ...preset.labs } }
      : {}),
    ...(preset.income ? { income: { ...preset.income } } : {}),
  };
}

export function parseStockFlag(raw: string, existing?: DefenderSupplySpec): DefenderSupplySpec {
  let out: DefenderSupplySpec = {
    ...(existing ?? {}),
    ...(existing?.storage ? { storage: { ...existing.storage } } : {}),
    ...(existing?.terminal ? { terminal: { ...existing.terminal } } : {}),
    ...(existing?.labs
      ? { labs: Array.isArray(existing.labs) ? existing.labs.map((l) => ({ ...l })) : { ...existing.labs } }
      : {}),
  };
  const ensureLabMap = (): Record<string, number> => {
    if (!out.labs || Array.isArray(out.labs)) out.labs = {};
    return out.labs;
  };

  const tokens = raw.split(",").map((t) => t.trim()).filter(Boolean);
  let lastKey = "";
  for (const tok of tokens) {
    const eq = tok.indexOf("=");
    if (eq < 0) {
      if (lastKey === "labs" && tok.includes(":")) {
        parseLabPair(tok, ensureLabMap());
        continue;
      }
      const preset = resolveStockPreset(tok);
      if (preset) {
        out = mergeDefenderSupply(out, preset)!;
        lastKey = "";
        continue;
      }
      throw new Error(
        `Invalid --stock entry '${tok}' (expected key=value or preset: ${listStockPresets().join(", ")})`,
      );
    }
    const key = tok.slice(0, eq).trim();
    const val = tok.slice(eq + 1).trim();
    if (!key || !val) {
      throw new Error(`Invalid --stock entry '${tok}' (empty key or value)`);
    }

    if (key.startsWith("storage.")) {
      const res = key.slice("storage.".length).trim();
      if (!res || !/^\d+$/.test(val)) {
        throw new Error(`Invalid --stock storage entry '${tok}' (expected storage.<resource>=<int>)`);
      }
      out.storage = { ...(out.storage ?? {}), [res]: validateNonNegativeInt(Number(val), key) };
      lastKey = "storage";
    } else if (key.startsWith("terminal.")) {
      const res = key.slice("terminal.".length).trim();
      if (!res || !/^\d+$/.test(val)) {
        throw new Error(`Invalid --stock terminal entry '${tok}' (expected terminal.<resource>=<int>)`);
      }
      out.terminal = { ...(out.terminal ?? {}), [res]: validateNonNegativeInt(Number(val), key) };
      lastKey = "terminal";
    } else if (key === "towers" || key === "tower") {
      out.towers = parseFullOrNonNegInt(val, key);
      lastKey = "towers";
    } else if (key === "spawns" || key === "spawn") {
      out.spawns = parseFullOrNonNegInt(val, key);
      lastKey = "spawns";
    } else if (key === "extensions" || key === "extension") {
      out.extensions = parseFullOrNonNegInt(val, key);
      lastKey = "extensions";
    } else if (key === "labs" || key === "lab") {
      const labMap = ensureLabMap();
      for (const part of val.split(";")) {
        parseLabPair(part, labMap);
      }
      lastKey = "labs";
    } else if (key.startsWith("labs.") || key.startsWith("lab.")) {
      const res = key.slice(key.indexOf(".") + 1).trim();
      if (!res || !/^\d+$/.test(val)) {
        throw new Error(`Invalid --stock lab entry '${tok}' (expected labs.<resource>=<int>)`);
      }
      const labMap = ensureLabMap();
      labMap[res] = validateNonNegativeInt(Number(val), key);
      lastKey = "labs";
    } else {
      throw new Error(`Unknown --stock key '${key}'`);
    }
  }
  return out;
}

export function parseIncomeFlag(raw: string): NonNullable<DefenderSupplySpec["income"]> {
  const trimmed = raw.trim();
  if (/^closed$/i.test(trimmed)) {
    return { kind: "closed" };
  }
  const m = trimmed.match(/^remote\s*:\s*(\d+)\s*(?:every\s+|\/)\s*(\d+)(?:\s+ticks?)?(?:\s+(?:to\s+)?(storage|terminal))?$/i);
  if (!m) {
    throw new Error(
      `Invalid --income value '${raw}' (expected 'closed' or 'remote: N every M ticks' [storage|terminal])`,
    );
  }
  const amount = Number(m[1]);
  const interval = Number(m[2]);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`--income amount must be > 0 (got ${m[1]})`);
  }
  if (!Number.isInteger(interval) || interval <= 0) {
    throw new Error(`--income interval must be a positive integer (got ${m[2]})`);
  }
  const target = m[3] ? (m[3].toLowerCase() as "storage" | "terminal") : undefined;
  return { kind: "remote", amount: Math.floor(amount), interval, ...(target ? { target } : {}) };
}

export function mergeDefenderSupply(
  base?: DefenderSupplySpec,
  override?: DefenderSupplySpec,
): DefenderSupplySpec | undefined {
  if (!base && !override) return undefined;
  if (!base) return override;
  if (!override) return base;
  const mergedLabs =
    override.labs !== undefined
      ? Array.isArray(override.labs) || !base.labs || Array.isArray(base.labs)
        ? override.labs
        : { ...base.labs, ...override.labs }
      : base.labs;
  return {
    ...base,
    ...override,
    ...(base.storage || override.storage ? { storage: { ...(base.storage ?? {}), ...(override.storage ?? {}) } } : {}),
    ...(base.terminal || override.terminal ? { terminal: { ...(base.terminal ?? {}), ...(override.terminal ?? {}) } } : {}),
    ...(mergedLabs !== undefined ? { labs: mergedLabs } : {}),
    ...(override.income !== undefined ? { income: override.income } : base.income !== undefined ? { income: base.income } : {}),
  };
}

function calcCreepBatchEnergy(creeps: WaveCreepSpec[]): number {
  let total = 0;
  for (const c of creeps) {
    const body = expandBodySpec(c.body);
    total += calcBodyCost(body);
    if (c.boosts) {
      for (const p of body) {
        if (c.boosts[p]) total += C.LAB_BOOST_ENERGY;
      }
    }
  }
  return total;
}

function getEdgeCandidates(
  world: WorldState,
  roomName: string,
  edge: "top" | "right" | "bottom" | "left",
  outsideMask: Uint8Array,
  nearPos?: { x: number; y: number },
): { inner: Array<{ x: number; y: number }>; border: Array<{ x: number; y: number }> } {
  const room = world.rooms[roomName];
  if (!room) return { inner: [], border: [] };

  const collectEdge = (e: "top" | "right" | "bottom" | "left") => {
    const inner: Array<{ x: number; y: number }> = [];
    const border: Array<{ x: number; y: number }> = [];
    if (e === "left") {
      for (let y = 1; y <= 48; y++) {
        if (outsideMask[y * 50 + 0] === 1) {
          border.push({ x: 0, y });
          if (outsideMask[y * 50 + 1] === 1) inner.push({ x: 1, y });
        }
      }
    } else if (e === "right") {
      for (let y = 1; y <= 48; y++) {
        if (outsideMask[y * 50 + 49] === 1) {
          border.push({ x: 49, y });
          if (outsideMask[y * 50 + 48] === 1) inner.push({ x: 48, y });
        }
      }
    } else if (e === "top") {
      for (let x = 1; x <= 48; x++) {
        if (outsideMask[0 * 50 + x] === 1) {
          border.push({ x, y: 0 });
          if (outsideMask[1 * 50 + x] === 1) inner.push({ x, y: 1 });
        }
      }
    } else {
      for (let x = 1; x <= 48; x++) {
        if (outsideMask[49 * 50 + x] === 1) {
          border.push({ x, y: 49 });
          if (outsideMask[48 * 50 + x] === 1) inner.push({ x, y: 48 });
        }
      }
    }
    return { inner, border };
  };

  let { inner, border } = collectEdge(edge);
  if (inner.length === 0 && border.length === 0) {
    const seenInner = new Set<number>();
    const seenBorder = new Set<number>();
    for (const other of ["top", "right", "bottom", "left"] as const) {
      if (other === edge) continue;
      const got = collectEdge(other);
      for (const p of got.inner) {
        const k = p.y * 50 + p.x;
        if (!seenInner.has(k)) { seenInner.add(k); inner.push(p); }
      }
      for (const p of got.border) {
        const k = p.y * 50 + p.x;
        if (!seenBorder.has(k)) { seenBorder.add(k); border.push(p); }
      }
    }
  }

  if (!nearPos || (inner.length <= 1 && border.length <= 1)) {
    return { inner, border };
  }

  const dist = new Int16Array(2500).fill(-1);
  const q = new Int32Array(2500);
  let head = 0;
  let tail = 0;
  const startX = Math.max(0, Math.min(49, Math.floor(nearPos.x)));
  const startY = Math.max(0, Math.min(49, Math.floor(nearPos.y)));
  const startIdx = startY * 50 + startX;
  if (outsideMask[startIdx] === 1) {
    dist[startIdx] = 0;
    q[tail++] = startIdx;
  } else {
    // Seed strictly from outside-reachable 8-neighbors when nearPos itself is a barrier tile.
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = startX + dx;
        const ny = startY + dy;
        if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
        const nIdx = ny * 50 + nx;
        if (outsideMask[nIdx] === 1 && dist[nIdx] === -1) {
          dist[nIdx] = 1;
          q[tail++] = nIdx;
        }
      }
    }
  }
  while (head < tail) {
    const idx = q[head++];
    const x = idx % 50;
    const y = (idx - x) / 50;
    const nd = dist[idx] + 1;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = y + dy;
      if (ny < 0 || ny >= 50) continue;
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx;
        if (nx < 0 || nx >= 50) continue;
        const nIdx = ny * 50 + nx;
        if (outsideMask[nIdx] === 1 && dist[nIdx] === -1) {
          dist[nIdx] = nd;
          q[tail++] = nIdx;
        }
      }
    }
  }
  const sortByDist = (list: Array<{ x: number; y: number }>) =>
    list.slice().sort((a, b) => {
      const da = dist[a.y * 50 + a.x];
      const db = dist[b.y * 50 + b.x];
      const ra = da >= 0 ? 0 : 1;
      const rb = db >= 0 ? 0 : 1;
      if (ra !== rb) return ra - rb;
      if (da !== db) return da - db;
      const ca = Math.max(Math.abs(a.x - startX), Math.abs(a.y - startY));
      const cb = Math.max(Math.abs(b.x - startX), Math.abs(b.y - startY));
      return ca - cb || a.y - b.y || a.x - b.x;
    });
  return { inner: sortByDist(inner), border: sortByDist(border) };
}

function snapshotTargetBarriers(
  world: WorldState,
  roomName: string,
  targetPos: { x: number; y: number },
): Array<{ id: string; hits: number }> {
  const out: Array<{ id: string; hits: number }> = [];
  for (const s of Object.values(world.structures)) {
    if (s.pos.roomName !== roomName) continue;
    if (s.structureType !== "rampart" && s.structureType !== "constructedWall") continue;
    if (s.hits <= 0) continue;
    if (Math.max(Math.abs(s.pos.x - targetPos.x), Math.abs(s.pos.y - targetPos.y)) <= 2) {
      out.push({ id: s.id, hits: s.hits });
    }
  }
  return out;
}

function hasMadeBarrierProgress(
  world: WorldState,
  prevBarriers: Array<{ id: string; hits: number }>,
): boolean {
  if (prevBarriers.length === 0) return true;
  for (let i = 0; i < prevBarriers.length; i++) {
    const prev = prevBarriers[i];
    const cur = world.structures[prev.id];
    if (!cur) return true;
    if (cur.hits <= prev.hits - Math.max(500_000, prev.hits * 0.15)) return true;
  }
  return false;
}

interface QueuedWaveCreep {
  ownerId: string;
  roomName: string;
  edge: "top" | "right" | "bottom" | "left";
  desired?: { x: number; y: number };
  nearPos?: { x: number; y: number };
  travelDistance: number;
  spec: WaveCreepSpec;
  waveTag?: string;
  namePrefix?: string;
  queuedTick: number;
}

interface QueuedPowerCreep {
  ownerId: string;
  roomName: string;
  name: string;
  className: string;
  level: number;
  desired?: { x: number; y: number };
  edge: "top" | "right" | "bottom" | "left";
  nearPos?: { x: number; y: number };
  ops?: number;
  powers?: Record<number, number>;
}

interface ReinforcementRuleState {
  spec: WaveReinforcementSpec;
  waveUnitEnergy: number;
  wavesSent: number;
  spentEnergy: number;
  nextWaveTick: number;
  exhausted: boolean;
  currentTargetIdx: number;
  lastTargetBarriers: Array<{ id: string; hits: number }> | null;
}

interface RepeatingWaveState {
  ev: Extract<ScriptedEvent, { kind: "spawn_wave" }>;
  nextTick: number;
  wavesSent: number;
  exhausted: boolean;
}

export class EventScheduler {
  private eventsByTick = new Map<number, ScriptedEvent[]>();
  private incomeRules: IncomeRuleState[] = [];
  private reinforcementRules: ReinforcementRuleState[] = [];
  private repeatingWaves: RepeatingWaveState[] = [];
  private repeatingConsoles: Array<{
    ev: Extract<ScriptedEvent, { console: string }>;
    nextTick: number;
    runsDone: number;
    exhausted: boolean;
  }> = [];
  private pendingEdgeQueue: QueuedWaveCreep[] = [];
  private pendingPowerCreepQueue: QueuedPowerCreep[] = [];
  private defaultRoomName: string;
  private waveCreepSeq = 1;
  private maxWaveTick = 0;

  readonly attackerSupplyCost: AttackerSupplyCost = {
    energy: 0,
    bodyEnergy: 0,
    boostEnergy: 0,
    compounds: {},
    wavesSpawned: 0,
    creepsSpawned: 0,
  };
  readonly waveRecords: WaveRecord[] = [];
  readonly consoleResults: ConsoleEventResult[] = [];
  readonly flagsPlaced: Array<{ tick: number; seat: string; name: string; room: string; x: number; y: number }> = [];
  remoteEnergyDelivered = 0;
  private tickOriginOffset = 0;

  constructor(opts: {
    defaultRoomName: string;
    events?: ScriptedEvent[];
    incomeRules?: IncomeRuleState[];
    reinforcements?: WaveReinforcementSpec[];
    tickOffset?: number;
    tickOriginOffset?: number;
  }) {
    this.defaultRoomName = opts.defaultRoomName;
    const offset = opts.tickOffset && opts.tickOffset > 0 ? Math.floor(opts.tickOffset) : 0;
    this.tickOriginOffset = opts.tickOriginOffset && opts.tickOriginOffset > 0 ? Math.floor(opts.tickOriginOffset) : 0;
    if (opts.incomeRules) {
      this.incomeRules = opts.incomeRules.map((r) => ({ ...r }));
    }
    for (const r of opts.reinforcements ?? []) {
      const waveUnitEnergy = calcCreepBatchEnergy(r.creeps) + calcCreepBatchEnergy(r.secondaryCreeps ?? []);
      this.reinforcementRules.push({
        spec: r,
        waveUnitEnergy,
        wavesSent: 0,
        spentEnergy: r.initialCommittedEnergy ?? 0,
        nextWaveTick: Math.max(1, Math.floor(r.startTick)) + offset,
        exhausted: false,
        currentTargetIdx: 0,
        lastTargetBarriers: null,
      });
    }
    for (const rawEv of opts.events ?? []) {
      const shiftedTick = Math.max(1, Math.floor(rawEv.tick)) + offset;
      if (rawEv.kind === "spawn_wave" && rawEv.repeatEvery !== undefined && rawEv.repeatEvery >= 1) {
        const ev: Extract<ScriptedEvent, { kind: "spawn_wave" }> =
          offset > 0
            ? {
                ...rawEv,
                tick: shiftedTick,
                ...(rawEv.untilTick !== undefined ? { untilTick: rawEv.untilTick + offset } : {}),
              }
            : rawEv;
        this.repeatingWaves.push({
          ev,
          nextTick: shiftedTick,
          wavesSent: 0,
          exhausted: false,
        });
        if (shiftedTick > this.maxWaveTick) this.maxWaveTick = shiftedTick;
        continue;
      }
      if ((rawEv.kind === "console" || "console" in rawEv) && rawEv.repeatEvery !== undefined && rawEv.repeatEvery >= 1) {
        const ev: Extract<ScriptedEvent, { console: string }> =
          offset > 0
            ? {
                ...rawEv,
                tick: shiftedTick,
                ...(rawEv.untilTick !== undefined ? { untilTick: rawEv.untilTick + offset } : {}),
              }
            : rawEv;
        this.repeatingConsoles.push({
          ev,
          nextTick: shiftedTick,
          runsDone: 0,
          exhausted: false,
        });
        continue;
      }
      const ev = offset > 0 ? ({ ...rawEv, tick: shiftedTick } as ScriptedEvent) : rawEv;
      if (
        (ev.kind === "spawn_wave" || ev.kind === "spawn_power_creep" || ev.kind === "spawn_nuke") &&
        ev.tick > this.maxWaveTick
      ) {
        this.maxWaveTick = ev.tick;
      }
      if (ev.kind === "spawn_nuke" && ev.tick + Math.max(0, ev.timeToLand) > this.maxWaveTick) {
        this.maxWaveTick = ev.tick + Math.max(0, ev.timeToLand);
      }
      const list = this.eventsByTick.get(ev.tick);
      if (list) list.push(ev);
      else this.eventsByTick.set(ev.tick, [ev]);
    }
  }

  hasPendingWaves(nextTick: number, activeNukes = 0): boolean {
    return (
      nextTick <= this.maxWaveTick ||
      activeNukes > 0 ||
      this.pendingEdgeQueue.length > 0 ||
      this.pendingPowerCreepQueue.length > 0 ||
      this.reinforcementRules.some((r) => !r.exhausted) ||
      this.repeatingWaves.some(
        (w) =>
          !w.exhausted &&
          (w.ev.repeatCount === undefined || w.wavesSent < w.ev.repeatCount) &&
          (w.ev.untilTick === undefined || w.nextTick <= w.ev.untilTick),
      )
    );
  }

  get remoteIncomeActive(): boolean {
    return this.incomeRules.some((r) => r.active);
  }

  getIncomeRules(): ReadonlyArray<IncomeRuleState> {
    return this.incomeRules;
  }

  addIncomeFromSupply(ownerId: string, defaultRoomName: string, supply?: DefenderSupplySpec): void {
    const inc = supply?.income;
    if (!inc || inc.kind !== "remote") return;
    if (!Number.isFinite(inc.amount) || inc.amount <= 0) {
      throw new Error(`Remote income amount must be > 0 (got ${String(inc.amount)})`);
    }
    if (!Number.isInteger(inc.interval) || inc.interval <= 0) {
      throw new Error(`Remote income interval must be a positive integer (got ${String(inc.interval)})`);
    }
    this.incomeRules.push({
      ownerId,
      roomName: inc.roomName ?? defaultRoomName,
      amount: Math.floor(inc.amount),
      interval: inc.interval,
      target: inc.target ?? "storage",
      active: true,
    });
  }

  private buildOccupiedSet(world: WorldState, roomName: string, ownerId: string): Set<string> {
    const occupied = new Set<string>();
    for (const c of Object.values(world.creeps)) {
      if (c.pos.roomName === roomName) occupied.add(`${c.pos.x},${c.pos.y}`);
    }
    for (const pc of Object.values(world.powerCreeps)) {
      if (pc.pos && pc.ticksToLive > 0 && pc.pos.roomName === roomName) {
        occupied.add(`${pc.pos.x},${pc.pos.y}`);
      }
    }
    for (const s of Object.values(world.structures)) {
      if (s.pos.roomName !== roomName) continue;
      const walkable =
        s.structureType === "road" ||
        s.structureType === "container" ||
        (s.structureType === "rampart" && (Boolean(s.isPublic) || s.ownerId === ownerId));
      if (!walkable) occupied.add(`${s.pos.x},${s.pos.y}`);
    }
    for (const src of Object.values(world.sources)) {
      if (src.pos.roomName === roomName) occupied.add(`${src.pos.x},${src.pos.y}`);
    }
    for (const mn of Object.values(world.minerals)) {
      if (mn.pos.roomName === roomName) occupied.add(`${mn.pos.x},${mn.pos.y}`);
    }
    return occupied;
  }

  private resolveOutsideSpawnPos(
    world: WorldState,
    roomName: string,
    ownerId: string,
    edge: "top" | "right" | "bottom" | "left",
    outside: Uint8Array,
    edgeCandidates: { inner: Array<{ x: number; y: number }>; border: Array<{ x: number; y: number }> },
    occupied: Set<string>,
    desired?: { x: number; y: number },
  ): { x: number; y: number } | null {
    const room = world.rooms[roomName];
    if (!room) return null;
    const isFreeOutsideWalkable = (x: number, y: number): boolean => {
      if (x < 0 || x > 49 || y < 0 || y > 49) return false;
      if ((room.terrain[y * 50 + x] & 1) !== 0) return false;
      if (outside[y * 50 + x] !== 1) return false;
      return !occupied.has(`${x},${y}`);
    };
    if (desired) {
      if (isFreeOutsideWalkable(desired.x, desired.y)) return desired;
      for (let rad = 1; rad <= 4; rad++) {
        for (let dy = -rad; dy <= rad; dy++) {
          for (let dx = -rad; dx <= rad; dx++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== rad) continue;
            const nx = desired.x + dx;
            const ny = desired.y + dy;
            if (nx < 1 || nx > 48 || ny < 1 || ny > 48) continue;
            if (isFreeOutsideWalkable(nx, ny)) return { x: nx, y: ny };
          }
        }
      }
    }
    for (let i = 0; i < edgeCandidates.inner.length; i++) {
      const p = edgeCandidates.inner[i];
      if (isFreeOutsideWalkable(p.x, p.y)) return p;
    }
    for (let i = 0; i < edgeCandidates.border.length; i++) {
      const p = edgeCandidates.border[i];
      if (isFreeOutsideWalkable(p.x, p.y)) return p;
    }
    void ownerId;
    void edge;
    return null;
  }

  private injectCreepMemory(
    world: WorldState,
    ownerId: string,
    creepName: string,
    mem: Record<string, any> | undefined,
    driver?: BotDriver,
  ): void {
    if (!mem || typeof mem !== "object" || Object.keys(mem).length === 0) return;
    if (driver?.setCreepMemory) {
      driver.setCreepMemory(creepName, mem, world);
    } else {
      mergeCreepMemoryIntoRaw(world, ownerId, creepName, mem, true);
    }
  }

  private resolveDirectSpawnPos(
    world: WorldState,
    roomName: string,
    desired: { x: number; y: number },
    occupied: Set<string>,
  ): { x: number; y: number } | null {
    const room = world.rooms[roomName];
    if (!room) return null;
    const isFree = (nx: number, ny: number): boolean => {
      if (nx < 0 || nx > 49 || ny < 0 || ny > 49) return false;
      if ((room.terrain[ny * 50 + nx] & 1) !== 0) return false;
      if (occupied.has(`${nx},${ny}`)) return false;
      return true;
    };
    if (isFree(desired.x, desired.y)) return { x: desired.x, y: desired.y };
    for (let rad = 1; rad <= 10; rad++) {
      for (let dy = -rad; dy <= rad; dy++) {
        for (let dx = -rad; dx <= rad; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== rad) continue;
          const nx = desired.x + dx;
          const ny = desired.y + dy;
          if (isFree(nx, ny)) return { x: nx, y: ny };
        }
      }
    }
    return null;
  }

  private placeSingleWaveCreep(
    world: WorldState,
    item: {
      ownerId: string;
      roomName: string;
      pos: { x: number; y: number };
      travelDistance: number;
      spec: WaveCreepSpec;
      waveTag?: string;
      namePrefix?: string;
      waveBoosts?: Record<string, string>;
      waveMemory?: Record<string, any>;
      driver?: BotDriver;
    },
  ): { bodyCost: number; boostEnergy: number; compounds: Record<string, number> } {
    const body = expandBodySpec(item.spec.body);
    const mergedBoosts =
      item.waveBoosts || item.spec.boosts
        ? { ...(item.waveBoosts ?? {}), ...(item.spec.boosts ?? {}) }
        : undefined;
    const mergedMemory =
      item.waveMemory || item.spec.memory
        ? { ...(item.waveMemory ?? {}), ...(item.spec.memory ?? {}) }
        : undefined;
    let name = item.spec.name ?? `wave_${world.time}_${this.waveCreepSeq++}`;
    if (item.waveTag && item.spec.name) {
      if (/_w\d+(?:p\d+)?_/.test(item.spec.name)) {
        name = item.spec.name.replace(/_w\d+(?:p\d+)?_/, `_${item.waveTag}_`);
      } else {
        const pfx = item.namePrefix ?? "w";
        name = `${pfx}_${item.waveTag}_${item.spec.name}`;
      }
    }
    if (Object.values(world.creeps).some((c) => c.ownerId === item.ownerId && c.name === name)) {
      name = `${name}_${this.waveCreepSeq++}`;
    }
    const creep = spawnCreepRecord(world, {
      name,
      ownerId: item.ownerId,
      pos: { x: item.pos.x, y: item.pos.y, roomName: item.roomName },
      body,
      boosts: mergedBoosts,
      roleHint: item.spec.roleHint,
    });
    const baseTtl = body.includes("claim") ? C.CREEP_CLAIM_LIFE_TIME : C.CREEP_LIFE_TIME;
    creep.ticksToLive = Math.max(1, baseTtl - item.travelDistance);
    this.injectCreepMemory(world, item.ownerId, name, mergedMemory, item.driver);

    const bodyCost = calcBodyCost(body);
    let boostedParts = 0;
    const compounds: Record<string, number> = {};
    if (mergedBoosts) {
      for (const part of body) {
        const comp = mergedBoosts[part];
        if (comp) {
          boostedParts++;
          compounds[comp] = (compounds[comp] ?? 0) + C.LAB_BOOST_MINERAL;
          this.attackerSupplyCost.compounds[comp] =
            (this.attackerSupplyCost.compounds[comp] ?? 0) + C.LAB_BOOST_MINERAL;
        }
      }
    }
    const boostEnergy = boostedParts * C.LAB_BOOST_ENERGY;
    const fac = world.factions[item.ownerId];
    if (fac) {
      fac.ledger.bodyEnergyCost += bodyCost;
      fac.ledger.boostEnergyCost += boostEnergy;
      fac.ledger.boostMineralCost += boostedParts * C.LAB_BOOST_MINERAL;
      fac.ledger.creepsSpawned++;
    }
    return { bodyCost, boostEnergy, compounds };
  }

  private placePowerCreep(
    world: WorldState,
    item: QueuedPowerCreep,
    pos: { x: number; y: number },
  ): void {
    const storeCapacity = 100 * (item.level + 1);
    const hitsMax = 1000 * (item.level + 1);
    const powers: Record<number, { level: number; cooldown: number }> = {};
    if (item.powers) {
      for (const [pw, lvl] of Object.entries(item.powers)) {
        powers[Number(pw)] = { level: Number(lvl), cooldown: 0 };
      }
    }
    const id = world.ids.nextId();
    world.powerCreeps[id] = {
      id,
      name: item.name,
      ownerId: item.ownerId,
      className: item.className,
      level: item.level,
      pos: { x: pos.x, y: pos.y, roomName: item.roomName },
      hits: hitsMax,
      hitsMax,
      store: item.ops ? { ops: Math.min(storeCapacity, item.ops) } : {},
      storeCapacity,
      ticksToLive: C.POWER_CREEP_LIFE_TIME,
      spawnCooldownTime: 0,
      powers,
      notifyWhenAttacked: true,
      effects: [],
    };
  }

  private drainPendingQueues(world: WorldState, driversByFaction?: Map<string, BotDriver>): void {
    if (this.pendingEdgeQueue.length > 0) {
      const remaining: QueuedWaveCreep[] = [];
      const ctxCache = new Map<string, { outside: Uint8Array; occupied: Set<string> }>();
      const getCtx = (rn: string, ownerId: string) => {
        const key = `${rn}|${ownerId}`;
        let ctx = ctxCache.get(key);
        if (!ctx) {
          ctx = {
            outside: computeOutsideReachableForWorld(world, rn, ownerId).outside,
            occupied: this.buildOccupiedSet(world, rn, ownerId),
          };
          ctxCache.set(key, ctx);
        }
        return ctx;
      };
      for (let i = 0; i < this.pendingEdgeQueue.length; i++) {
        const item = this.pendingEdgeQueue[i];
        if (!world.rooms[item.roomName]) continue;
        const ctx = getCtx(item.roomName, item.ownerId);
        const edgeCandidates = getEdgeCandidates(world, item.roomName, item.edge, ctx.outside, item.nearPos);
        const pos = this.resolveOutsideSpawnPos(
          world,
          item.roomName,
          item.ownerId,
          item.edge,
          ctx.outside,
          edgeCandidates,
          ctx.occupied,
          item.desired,
        );
        if (!pos) {
          remaining.push(item);
          continue;
        }
        ctx.occupied.add(`${pos.x},${pos.y}`);
        const placed = this.placeSingleWaveCreep(world, {
          ownerId: item.ownerId,
          roomName: item.roomName,
          pos,
          travelDistance: item.travelDistance,
          spec: item.spec,
          waveTag: item.waveTag,
          namePrefix: item.namePrefix,
          driver: driversByFaction?.get(item.ownerId),
        });
        this.attackerSupplyCost.bodyEnergy += placed.bodyCost;
        this.attackerSupplyCost.boostEnergy += placed.boostEnergy;
        this.attackerSupplyCost.energy += placed.bodyCost + placed.boostEnergy;
        this.attackerSupplyCost.creepsSpawned++;
      }
      this.pendingEdgeQueue = remaining;
    }

    if (this.pendingPowerCreepQueue.length > 0) {
      const remainingPc: QueuedPowerCreep[] = [];
      for (let i = 0; i < this.pendingPowerCreepQueue.length; i++) {
        const item = this.pendingPowerCreepQueue[i];
        if (!world.rooms[item.roomName]) continue;
        const outside = computeOutsideReachableForWorld(world, item.roomName, item.ownerId).outside;
        const occupied = this.buildOccupiedSet(world, item.roomName, item.ownerId);
        const edgeCandidates = getEdgeCandidates(world, item.roomName, item.edge, outside, item.nearPos);
        const pos = this.resolveOutsideSpawnPos(
          world,
          item.roomName,
          item.ownerId,
          item.edge,
          outside,
          edgeCandidates,
          occupied,
          item.desired,
        );
        if (!pos) {
          remainingPc.push(item);
          continue;
        }
        this.placePowerCreep(world, item, pos);
      }
      this.pendingPowerCreepQueue = remainingPc;
    }
  }

  private spawnWaveBatch(
    world: WorldState,
    opts: {
      ownerId: string;
      roomName: string;
      edge: "top" | "right" | "bottom" | "left";
      positions?: Array<{ x: number; y: number }>;
      nearPos?: { x: number; y: number };
      desired?: { x: number; y: number };
      allowDirectPos?: boolean;
      travelDistance: number;
      creeps: WaveCreepSpec[];
      occupied: Set<string>;
      waveTag?: string;
      namePrefix?: string;
      waveBoosts?: Record<string, string>;
      waveMemory?: Record<string, any>;
      driver?: BotDriver;
    },
  ): {
    waveBodyEnergy: number;
    waveBoostEnergy: number;
    waveCompounds: Record<string, number>;
    waveCreeps: number;
    queuedCreeps: number;
  } {
    const outside = computeOutsideReachableForWorld(world, opts.roomName, opts.ownerId).outside;
    const edgeCandidates = getEdgeCandidates(world, opts.roomName, opts.edge, outside, opts.nearPos ?? opts.desired);

    let waveBodyEnergy = 0;
    let waveBoostEnergy = 0;
    const waveCompounds: Record<string, number> = {};
    let waveCreeps = 0;
    let queuedCreeps = 0;

    for (let i = 0; i < opts.creeps.length; i++) {
      const spec = opts.creeps[i];
      const desired =
        spec.x !== undefined && spec.y !== undefined
          ? { x: spec.x, y: spec.y }
          : opts.positions?.[i]
            ? opts.positions[i]
            : opts.desired;
      const directPos =
        opts.allowDirectPos && desired
          ? this.resolveDirectSpawnPos(world, opts.roomName, desired, opts.occupied)
          : null;
      const pos =
        directPos ??
        this.resolveOutsideSpawnPos(
          world,
          opts.roomName,
          opts.ownerId,
          opts.edge,
          outside,
          edgeCandidates,
          opts.occupied,
          desired,
        );
      if (!pos) {
        const mergedSpec: WaveCreepSpec =
          opts.waveBoosts || opts.waveMemory
            ? {
                ...spec,
                ...(opts.waveBoosts || spec.boosts ? { boosts: { ...(opts.waveBoosts ?? {}), ...(spec.boosts ?? {}) } } : {}),
                ...(opts.waveMemory || spec.memory ? { memory: { ...(opts.waveMemory ?? {}), ...(spec.memory ?? {}) } } : {}),
              }
            : spec;
        this.pendingEdgeQueue.push({
          ownerId: opts.ownerId,
          roomName: opts.roomName,
          edge: opts.edge,
          desired,
          nearPos: opts.nearPos,
          travelDistance: opts.travelDistance,
          spec: mergedSpec,
          waveTag: opts.waveTag,
          namePrefix: opts.namePrefix,
          queuedTick: world.time,
        });
        queuedCreeps++;
        continue;
      }
      opts.occupied.add(`${pos.x},${pos.y}`);
      const placed = this.placeSingleWaveCreep(world, {
        ownerId: opts.ownerId,
        roomName: opts.roomName,
        pos,
        travelDistance: opts.travelDistance,
        spec,
        waveTag: opts.waveTag,
        namePrefix: opts.namePrefix,
        waveBoosts: opts.waveBoosts,
        waveMemory: opts.waveMemory,
        driver: opts.driver,
      });
      waveBodyEnergy += placed.bodyCost;
      waveBoostEnergy += placed.boostEnergy;
      for (const [comp, amt] of Object.entries(placed.compounds)) {
        waveCompounds[comp] = (waveCompounds[comp] ?? 0) + amt;
      }
      waveCreeps++;
    }

    return { waveBodyEnergy, waveBoostEnergy, waveCompounds, waveCreeps, queuedCreeps };
  }

  private getRoomSafeModeTicks(world: WorldState, roomName: string): number {
    for (const s of Object.values(world.structures)) {
      if (s.pos.roomName === roomName && s.structureType === "controller" && (s.safeMode ?? 0) > 0) {
        return s.safeMode ?? 0;
      }
    }
    return 0;
  }

  private executeSpawnWaveEvent(
    world: WorldState,
    ev: Extract<ScriptedEvent, { kind: "spawn_wave" }>,
    driversByFaction: Map<string, BotDriver>,
    errors: string[],
    waveTag?: string,
  ): boolean {
    const ownerId = ev.ownerId ?? ev.seat ?? "red";
    const roomName = ev.roomName ?? this.defaultRoomName;
    if (!world.rooms[roomName]) {
      errors.push(`t=${world.time} spawn_wave: unknown room '${roomName}'`);
      return false;
    }
    if (ev.respectSafeMode) {
      const sm = this.getRoomSafeModeTicks(world, roomName);
      if (sm > 0) return false;
    }
    const occupied = this.buildOccupiedSet(world, roomName, ownerId);
    const hasDirectTile =
      ev.edge === undefined &&
      ((ev.x !== undefined && ev.y !== undefined) ||
        ev.creeps.some((c) => c.x !== undefined && c.y !== undefined));
    const batch = this.spawnWaveBatch(world, {
      ownerId,
      roomName,
      edge: ev.edge ?? "left",
      positions: ev.positions,
      nearPos: ev.nearPos,
      desired: ev.x !== undefined && ev.y !== undefined ? { x: ev.x, y: ev.y } : undefined,
      allowDirectPos: hasDirectTile,
      travelDistance: Math.max(0, Math.floor(ev.travelDistance ?? 0)),
      creeps: ev.creeps,
      occupied,
      waveTag,
      waveBoosts: ev.boosts,
      waveMemory: ev.memory,
      driver: driversByFaction.get(ownerId),
    });
    const waveEnergy = batch.waveBodyEnergy + batch.waveBoostEnergy;
    this.attackerSupplyCost.bodyEnergy += batch.waveBodyEnergy;
    this.attackerSupplyCost.boostEnergy += batch.waveBoostEnergy;
    this.attackerSupplyCost.energy += waveEnergy;
    this.attackerSupplyCost.wavesSpawned++;
    this.attackerSupplyCost.creepsSpawned += batch.waveCreeps;
    this.waveRecords.push({
      tick: world.time,
      ownerId,
      roomName,
      creepsSpawned: batch.waveCreeps,
      energy: waveEnergy,
      bodyEnergy: batch.waveBodyEnergy,
      boostEnergy: batch.waveBoostEnergy,
      compounds: batch.waveCompounds,
      travelDistance: Math.max(0, Math.floor(ev.travelDistance ?? 0)),
    });
    return true;
  }

  private collectDueRepeatingConsoles(tick: number): Array<Extract<ScriptedEvent, { console: string }>> {
    const out: Array<Extract<ScriptedEvent, { console: string }>> = [];
    for (let i = 0; i < this.repeatingConsoles.length; i++) {
      const state = this.repeatingConsoles[i];
      if (state.exhausted) continue;
      const ev = state.ev;
      if (ev.repeatCount !== undefined && state.runsDone >= ev.repeatCount) {
        state.exhausted = true;
        continue;
      }
      if (ev.untilTick !== undefined && tick > ev.untilTick) {
        state.exhausted = true;
        continue;
      }
      if (tick < state.nextTick) continue;
      out.push(ev);
      state.runsDone++;
      state.nextTick = tick + Math.max(1, Math.floor(ev.repeatEvery!));
      if (
        (ev.repeatCount !== undefined && state.runsDone >= ev.repeatCount) ||
        (ev.untilTick !== undefined && state.nextTick > ev.untilTick)
      ) {
        state.exhausted = true;
      }
    }
    return out;
  }

  private runConsoleEventSync(
    world: WorldState,
    ev: Extract<ScriptedEvent, { console: string }>,
    driversByFaction: Map<string, BotDriver>,
    errors: string[],
  ): void {
    const drv = driversByFaction.get(ev.seat);
    if (!drv || typeof drv.evalConsole !== "function") {
      const err = `t=${world.time} console [${ev.seat}]: seat does not support console evaluation`;
      this.consoleResults.push({ tick: world.time, seat: ev.seat, code: ev.console, ok: false, error: err });
      errors.push(err);
      return;
    }
    const prevLogLen = world.factions[ev.seat]?.botConsoleLogs.length ?? 0;
    const res = drv.evalConsole(ev.console, world);
    if (res && typeof (res as any).then === "function") {
      errors.push(`t=${world.time} console [${ev.seat}]: async seat requires processTickAsync`);
      return;
    }
    const syncRes = res as { ok: boolean; value?: any; error?: string };
    const logs = world.factions[ev.seat]?.botConsoleLogs.slice(prevLogLen) ?? [];
    this.consoleResults.push({
      tick: world.time,
      seat: ev.seat,
      code: ev.console,
      ok: syncRes.ok,
      value: sanitizeConsoleValue(syncRes.value),
      error: syncRes.error,
      logs,
    });
    if (!syncRes.ok) {
      errors.push(`t=${world.time} console [${ev.seat}]: ${syncRes.error ?? "unknown error"}`);
    }
  }

  processTick(world: WorldState, driversByFaction: Map<string, BotDriver>, opts?: { skipRepeatingConsoles?: boolean }): string[] {
    const errors: string[] = [];
    const due = this.eventsByTick.get(world.time);

    // 1. Apply cut_remote_income events due on this tick BEFORE remote income delivery.
    if (due && due.length > 0) {
      for (const ev of due) {
        if (ev.kind === "cut_remote_income") {
          for (const rule of this.incomeRules) {
            const matchRoom = !ev.roomName || rule.roomName === ev.roomName;
            const matchSeat = !ev.seat || rule.ownerId === ev.seat;
            if (matchRoom && matchSeat) rule.active = false;
          }
        }
      }
    }

    // 2. Apply remote income rules scheduled on this tick.
    const relTick = world.time - this.tickOriginOffset;
    for (let i = 0; i < this.incomeRules.length; i++) {
      const rule = this.incomeRules[i];
      if (!rule.active || relTick <= 0 || relTick % rule.interval !== 0) continue;
      let target: StructureState | undefined;
      for (const s of Object.values(world.structures)) {
        if (s.pos.roomName === rule.roomName && s.ownerId === rule.ownerId && s.structureType === rule.target) {
          target = s;
          break;
        }
      }
      if (!target) continue;
      const cap = rule.target === "terminal" ? C.TERMINAL_CAPACITY : C.STORAGE_CAPACITY;
      const used = sumStore(target.store);
      const added = Math.min(rule.amount, Math.max(0, cap - used));
      if (added > 0) {
        target.store.energy = (target.store.energy ?? 0) + added;
        this.remoteEnergyDelivered += added;
      }
    }

    // 2b. Retry any creeps/powerCreeps queued waiting for outside-reachable edge tiles.
    this.drainPendingQueues(world, driversByFaction);

    // 3. Execute remaining scripted events for this exact tick.
    if (due && due.length > 0) {
      for (const ev of due) {
        if (ev.kind === "cut_remote_income") {
          continue;
        }

        if (ev.kind === "spawn_wave") {
          this.executeSpawnWaveEvent(world, ev, driversByFaction, errors);
          continue;
        }

      if (ev.kind === "spawn_power_creep") {
        const ownerId = ev.ownerId ?? ev.seat ?? "red";
        const roomName = ev.roomName ?? this.defaultRoomName;
        if (!world.rooms[roomName]) {
          errors.push(`t=${world.time} spawn_power_creep: unknown room '${roomName}'`);
          continue;
        }
        const edge = ev.edge ?? "left";
        const desired = ev.x !== undefined && ev.y !== undefined ? { x: ev.x, y: ev.y } : undefined;
        const outside = computeOutsideReachableForWorld(world, roomName, ownerId).outside;
        const occupied = this.buildOccupiedSet(world, roomName, ownerId);
        const edgeCandidates = getEdgeCandidates(world, roomName, edge, outside, ev.nearPos ?? desired);
        const pos = this.resolveOutsideSpawnPos(
          world,
          roomName,
          ownerId,
          edge,
          outside,
          edgeCandidates,
          occupied,
          desired,
        );
        const item: QueuedPowerCreep = {
          ownerId,
          roomName,
          name: ev.name,
          className: ev.className ?? "operator",
          level: ev.level ?? 22,
          desired,
          edge,
          nearPos: ev.nearPos,
          ops: ev.ops,
          powers: ev.powers,
        };
        if (!pos) {
          this.pendingPowerCreepQueue.push(item);
        } else {
          this.placePowerCreep(world, item, pos);
        }
        continue;
      }

      if (ev.kind === "spawn_nuke") {
        const ownerId = ev.ownerId ?? ev.seat ?? "red";
        const roomName = ev.roomName ?? this.defaultRoomName;
        if (!world.rooms[roomName]) {
          errors.push(`t=${world.time} spawn_nuke: unknown room '${roomName}'`);
          continue;
        }
        const id = world.ids.nextId();
        world.nukes[id] = {
          id,
          pos: { x: ev.x, y: ev.y, roomName },
          launchRoomName: ev.launchRoomName ?? roomName,
          ownerId,
          timeToLand: Math.max(1, Math.floor(ev.timeToLand)),
        };
        this.attackerSupplyCost.energy += C.NUKER_ENERGY_CAPACITY;
        this.attackerSupplyCost.compounds[C.RESOURCE_GHODIUM] =
          (this.attackerSupplyCost.compounds[C.RESOURCE_GHODIUM] ?? 0) + C.NUKER_GHODIUM_CAPACITY;
        continue;
      }

      if (ev.kind === "flag" || "flag" in ev) {
        const fl = ev.flag;
        if (!Number.isInteger(fl.x) || !Number.isInteger(fl.y) || fl.x < 0 || fl.x > 49 || fl.y < 0 || fl.y > 49) {
          errors.push(`t=${world.time} flag '${fl.name}': invalid coords (${fl.x}, ${fl.y})`);
          continue;
        }
        const key = `${ev.seat}:${fl.name}`;
        world.flags[key] = {
          id: world.ids.nextId(),
          name: fl.name,
          ownerId: ev.seat,
          pos: { x: fl.x, y: fl.y, roomName: fl.room },
          color: fl.color,
          secondaryColor: fl.secondaryColor ?? fl.color,
        };
        this.flagsPlaced.push({
          tick: world.time,
          seat: ev.seat,
          name: fl.name,
          room: fl.room,
          x: fl.x,
          y: fl.y,
        });
        continue;
      }

      if (ev.kind === "console" || "console" in ev) {
        this.runConsoleEventSync(world, ev, driversByFaction, errors);
        continue;
      }
      }
    }

    // 3b. Process due repeating console events (sync path).
    if (!opts?.skipRepeatingConsoles && this.repeatingConsoles.length > 0) {
      const repDue = this.collectDueRepeatingConsoles(world.time);
      for (const ev of repDue) {
        this.runConsoleEventSync(world, ev, driversByFaction, errors);
      }
    }

    // 4. Process dynamic reinforcement rules (respecting active safeMode timing and failed-wave target switching).
    for (let i = 0; i < this.reinforcementRules.length; i++) {
      const state = this.reinforcementRules[i];
      if (state.exhausted) continue;
      const r = state.spec;
      const checkRoom = r.targetRoomName ?? r.roomName;
      if (!world.rooms[r.roomName]) {
        errors.push(`t=${world.time} reinforcement: unknown room '${r.roomName}'`);
        state.exhausted = true;
        continue;
      }
      let activeSafeMode = 0;
      if (r.respectSafeMode !== false) {
        for (const s of Object.values(world.structures)) {
          if (s.pos.roomName === checkRoom && s.structureType === "controller" && (s.safeMode ?? 0) > 0) {
            activeSafeMode = s.safeMode ?? 0;
            break;
          }
        }
      }
      if (activeSafeMode > 0) {
        const safeEnd = world.time + activeSafeMode;
        if (state.nextWaveTick < safeEnd) state.nextWaveTick = safeEnd;
      }
      if (world.time < state.nextWaveTick) continue;

      const canAfford = (): boolean => {
        if (r.mode === "count") return state.wavesSent < (r.maxWaves ?? 1);
        if (r.mode === "budget") return state.spentEnergy + state.waveUnitEnergy <= (r.budgetEnergy ?? 0);
        return true;
      };
      if (!canAfford()) {
        state.exhausted = true;
        continue;
      }

      const alts = r.alternateTargets;
      if (state.wavesSent > 0 && alts && alts.length > 1) {
        const madeProgress =
          state.lastTargetBarriers === null ||
          hasMadeBarrierProgress(world, state.lastTargetBarriers);
        if (!madeProgress) {
          state.currentTargetIdx = (state.currentTargetIdx + 1) % alts.length;
        }
      }

      const active: WaveAlternateTargetSpec | null = alts && alts.length > 0 ? alts[state.currentTargetIdx] : null;
      const primaryRoom = active?.roomName ?? r.roomName;
      const primaryEdge = active?.edge ?? r.edge;
      const primaryPositions = active?.positions ?? r.positions;
      const primaryNearPos = active?.nearPos ?? r.nearPos;
      const waveTag = alts && alts.length > 1 ? `w${state.wavesSent + 1}p${state.currentTargetIdx}` : `w${state.wavesSent + 1}`;
      const travelDistance = Math.max(0, Math.floor(r.travelDistance ?? 0));
      const occupied = this.buildOccupiedSet(world, primaryRoom, r.ownerId);
      const b1 = this.spawnWaveBatch(world, {
        ownerId: r.ownerId,
        roomName: primaryRoom,
        edge: primaryEdge,
        positions: primaryPositions,
        nearPos: primaryNearPos,
        travelDistance,
        creeps: r.creeps,
        occupied,
        waveTag,
        namePrefix: r.namePrefix,
      });
      let waveBodyEnergy = b1.waveBodyEnergy;
      let waveBoostEnergy = b1.waveBoostEnergy;
      let waveCreeps = b1.waveCreeps;
      const waveCompounds: Record<string, number> = { ...b1.waveCompounds };

      if (r.secondaryCreeps && r.secondaryCreeps.length > 0) {
        const secRoom = active?.secondaryRoomName ?? r.secondaryRoomName ?? primaryRoom;
        const secEdge = active?.secondaryEdge ?? r.secondaryEdge ?? primaryEdge;
        const secPositions = active?.secondaryPositions ?? r.secondaryPositions;
        const secNearPos = active?.secondaryNearPos ?? r.secondaryNearPos;
        const secOccupied = secRoom === primaryRoom ? occupied : this.buildOccupiedSet(world, secRoom, r.ownerId);
        const b2 = this.spawnWaveBatch(world, {
          ownerId: r.ownerId,
          roomName: secRoom,
          edge: secEdge,
          positions: secPositions,
          nearPos: secNearPos,
          travelDistance,
          creeps: r.secondaryCreeps,
          occupied: secOccupied,
          waveTag,
          namePrefix: r.namePrefix,
        });
        waveBodyEnergy += b2.waveBodyEnergy;
        waveBoostEnergy += b2.waveBoostEnergy;
        waveCreeps += b2.waveCreeps;
        for (const [k, v] of Object.entries(b2.waveCompounds)) {
          waveCompounds[k] = (waveCompounds[k] ?? 0) + v;
        }
      }

      if (active) {
        state.lastTargetBarriers = snapshotTargetBarriers(world, checkRoom, active.targetPos);
      }

      const waveEnergy = waveBodyEnergy + waveBoostEnergy;
      this.attackerSupplyCost.bodyEnergy += waveBodyEnergy;
      this.attackerSupplyCost.boostEnergy += waveBoostEnergy;
      this.attackerSupplyCost.energy += waveEnergy;
      this.attackerSupplyCost.wavesSpawned++;
      this.attackerSupplyCost.creepsSpawned += waveCreeps;
      this.waveRecords.push({
        tick: world.time,
        ownerId: r.ownerId,
        roomName: primaryRoom,
        creepsSpawned: waveCreeps,
        energy: waveEnergy,
        bodyEnergy: waveBodyEnergy,
        boostEnergy: waveBoostEnergy,
        compounds: waveCompounds,
        travelDistance,
      });

      state.wavesSent++;
      state.spentEnergy += waveEnergy;
      state.nextWaveTick = world.time + Math.max(1, Math.floor(r.interval));
      if (!canAfford()) state.exhausted = true;
    }

    // 5. Process repeating spawn_wave events (repeatEvery / repeatCount / untilTick / respectSafeMode).
    for (let i = 0; i < this.repeatingWaves.length; i++) {
      const state = this.repeatingWaves[i];
      if (state.exhausted) continue;
      const ev = state.ev;
      if (ev.repeatCount !== undefined && state.wavesSent >= ev.repeatCount) {
        state.exhausted = true;
        continue;
      }
      if (ev.untilTick !== undefined && world.time > ev.untilTick) {
        state.exhausted = true;
        continue;
      }
      const roomName = ev.roomName ?? this.defaultRoomName;
      if (ev.respectSafeMode) {
        const sm = this.getRoomSafeModeTicks(world, roomName);
        if (sm > 0) {
          const safeEnd = world.time + sm;
          if (state.nextTick < safeEnd) state.nextTick = safeEnd;
        }
      }
      if (world.time < state.nextTick) continue;
      const waveTag = state.wavesSent > 0 ? `w${state.wavesSent + 1}` : undefined;
      const ok = this.executeSpawnWaveEvent(world, ev, driversByFaction, errors, waveTag);
      if (!ok && !world.rooms[roomName]) {
        state.exhausted = true;
        continue;
      }
      if (!ok) continue;
      state.wavesSent++;
      state.nextTick = world.time + Math.max(1, Math.floor(ev.repeatEvery!));
      if (
        (ev.repeatCount !== undefined && state.wavesSent >= ev.repeatCount) ||
        (ev.untilTick !== undefined && state.nextTick > ev.untilTick)
      ) {
        state.exhausted = true;
      }
    }

    return errors;
  }

  async processTickAsync(world: WorldState, driversByFaction: Map<string, BotDriver>): Promise<string[]> {
    const due = this.eventsByTick.get(world.time);
    const repDue = this.repeatingConsoles.length > 0 ? this.collectDueRepeatingConsoles(world.time) : [];
    const oneShotAsync = due ? due.filter((e): e is Extract<ScriptedEvent, { console: string }> => {
      if (e.kind !== "console" && !("console" in e)) return false;
      const drv = driversByFaction.get(e.seat);
      return Boolean(drv?.isAsync);
    }) : [];
    const repAsync = repDue.filter((e) => Boolean(driversByFaction.get(e.seat)?.isAsync));
    const repSync = repDue.filter((e) => !driversByFaction.get(e.seat)?.isAsync);

    let errors: string[];
    if (oneShotAsync.length === 0) {
      errors = this.processTick(world, driversByFaction, { skipRepeatingConsoles: true });
    } else {
      const nonAsync = due!.filter((e) => !oneShotAsync.includes(e as any));
      this.eventsByTick.set(world.time, nonAsync);
      errors = this.processTick(world, driversByFaction, { skipRepeatingConsoles: true });
      this.eventsByTick.set(world.time, due!);
    }
    for (const ev of repSync) {
      this.runConsoleEventSync(world, ev, driversByFaction, errors);
    }
    for (const ev of [...oneShotAsync, ...repAsync]) {
      const drv = driversByFaction.get(ev.seat)!;
      const prevLogLen = world.factions[ev.seat]?.botConsoleLogs.length ?? 0;
      const res = await drv.evalConsole!(ev.console, world);
      const logs = world.factions[ev.seat]?.botConsoleLogs.slice(prevLogLen) ?? [];
      this.consoleResults.push({
        tick: world.time,
        seat: ev.seat,
        code: ev.console,
        ok: res.ok,
        value: sanitizeConsoleValue(res.value),
        error: res.error,
        logs,
      });
      if (!res.ok) errors.push(`t=${world.time} console [${ev.seat}]: ${res.error ?? "unknown error"}`);
    }
    return errors;
  }
}

function sanitizeConsoleValue(val: any): any {
  if (val === undefined || val === null) return val;
  const t = typeof val;
  if (t === "string" || t === "number" || t === "boolean") return val;
  if (t === "bigint") return val.toString();
  if (t === "function" || t === "symbol") return String(val);
  try {
    const json = JSON.stringify(val);
    return json === undefined ? String(val) : JSON.parse(json);
  } catch {
    return String(val);
  }
}
