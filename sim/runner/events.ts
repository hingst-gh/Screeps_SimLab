// sim/runner/events.ts — Defender supply, remote income, attacker spawn waves, console & flag events.

import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import {
  calcBodyCost,
  spawnCreepRecord,
  sumStore,
  type StructureState,
  type WorldState,
} from "../engine/worldState.ts";
import type { BotDriver } from "../runtime/botDrivers.ts";
import type { DefenderSupplySpec, ScriptedEvent } from "../scenarios/types.ts";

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

export function parseStockFlag(raw: string, existing?: DefenderSupplySpec): DefenderSupplySpec {
  const out: DefenderSupplySpec = {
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
      throw new Error(`Invalid --stock entry '${tok}' (expected key=value)`);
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

function getEdgeCandidates(
  world: WorldState,
  roomName: string,
  edge: "top" | "right" | "bottom" | "left",
): Array<{ x: number; y: number }> {
  const room = world.rooms[roomName];
  if (!room) return [];
  const inner: Array<{ x: number; y: number }> = [];
  const border: Array<{ x: number; y: number }> = [];
  const pushIfWalkable = (list: Array<{ x: number; y: number }>, x: number, y: number) => {
    if ((room.terrain[y * 50 + x] & 1) === 0) list.push({ x, y });
  };
  // Prefer tile just inside the border (1/48) so idle creeps do not exit on their spawn tick.
  if (edge === "left") {
    for (let y = 1; y <= 48; y++) {
      if ((room.terrain[y * 50 + 0] & 1) === 0) pushIfWalkable(inner, 1, y);
      pushIfWalkable(border, 0, y);
    }
    if (inner.length === 0) for (let y = 1; y <= 48; y++) pushIfWalkable(inner, 1, y);
  } else if (edge === "right") {
    for (let y = 1; y <= 48; y++) {
      if ((room.terrain[y * 50 + 49] & 1) === 0) pushIfWalkable(inner, 48, y);
      pushIfWalkable(border, 49, y);
    }
    if (inner.length === 0) for (let y = 1; y <= 48; y++) pushIfWalkable(inner, 48, y);
  } else if (edge === "top") {
    for (let x = 1; x <= 48; x++) {
      if ((room.terrain[0 * 50 + x] & 1) === 0) pushIfWalkable(inner, x, 1);
      pushIfWalkable(border, x, 0);
    }
    if (inner.length === 0) for (let x = 1; x <= 48; x++) pushIfWalkable(inner, x, 1);
  } else {
    for (let x = 1; x <= 48; x++) {
      if ((room.terrain[49 * 50 + x] & 1) === 0) pushIfWalkable(inner, x, 48);
      pushIfWalkable(border, x, 49);
    }
    if (inner.length === 0) for (let x = 1; x <= 48; x++) pushIfWalkable(inner, x, 48);
  }
  return inner.length > 0 ? inner : border;
}

export class EventScheduler {
  private eventsByTick = new Map<number, ScriptedEvent[]>();
  private incomeRules: IncomeRuleState[] = [];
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

  constructor(opts: {
    defaultRoomName: string;
    events?: ScriptedEvent[];
    incomeRules?: IncomeRuleState[];
  }) {
    this.defaultRoomName = opts.defaultRoomName;
    if (opts.incomeRules) {
      this.incomeRules = opts.incomeRules.map((r) => ({ ...r }));
    }
    for (const ev of opts.events ?? []) {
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

  hasPendingWaves(nextTick: number): boolean {
    return nextTick <= this.maxWaveTick;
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

  processTick(world: WorldState, driversByFaction: Map<string, BotDriver>): string[] {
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
    for (let i = 0; i < this.incomeRules.length; i++) {
      const rule = this.incomeRules[i];
      if (!rule.active || world.time <= 0 || world.time % rule.interval !== 0) continue;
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

    // 3. Execute remaining scripted events for this exact tick.
    if (!due || due.length === 0) return errors;

    for (const ev of due) {
      if (ev.kind === "cut_remote_income") {
        continue;
      }

      if (ev.kind === "spawn_wave") {
        const ownerId = ev.ownerId ?? ev.seat ?? "red";
        const roomName = ev.roomName ?? this.defaultRoomName;
        if (!world.rooms[roomName]) {
          errors.push(`t=${world.time} spawn_wave: unknown room '${roomName}'`);
          continue;
        }
        const occupied = new Set<string>();
        for (const c of Object.values(world.creeps)) {
          if (c.pos.roomName === roomName) occupied.add(`${c.pos.x},${c.pos.y}`);
        }
        for (const s of Object.values(world.structures)) {
          if (s.pos.roomName !== roomName) continue;
          const walkable =
            s.structureType === "road" ||
            s.structureType === "container" ||
            (s.structureType === "rampart" && (Boolean(s.isPublic) || s.ownerId === ownerId));
          if (!walkable) occupied.add(`${s.pos.x},${s.pos.y}`);
        }
        const edgeCandidates = getEdgeCandidates(world, roomName, ev.edge ?? "left");
        let candIdx = 0;
        const nextOpenPos = (): { x: number; y: number } => {
          while (candIdx < edgeCandidates.length) {
            const p = edgeCandidates[candIdx++];
            if (!occupied.has(`${p.x},${p.y}`)) return p;
          }
          // Fallback if entire edge is occupied: pick first walkable tile along edge
          return edgeCandidates[0] ?? { x: 1, y: 25 };
        };

        const travelDistance = Math.max(0, Math.floor(ev.travelDistance ?? 0));
        let waveBodyEnergy = 0;
        let waveBoostEnergy = 0;
        const waveCompounds: Record<string, number> = {};
        let waveCreeps = 0;

        for (let i = 0; i < ev.creeps.length; i++) {
          const spec = ev.creeps[i];
          const pos =
            spec.x !== undefined && spec.y !== undefined
              ? { x: spec.x, y: spec.y }
              : ev.positions?.[i]
                ? ev.positions[i]
                : nextOpenPos();
          occupied.add(`${pos.x},${pos.y}`);

          const name = spec.name ?? `wave_${world.time}_${this.waveCreepSeq++}`;
          const creep = spawnCreepRecord(world, {
            name,
            ownerId,
            pos: { x: pos.x, y: pos.y, roomName },
            body: spec.body,
            boosts: spec.boosts,
            roleHint: spec.roleHint,
          });
          const baseTtl = spec.body.includes("claim") ? C.CREEP_CLAIM_LIFE_TIME : C.CREEP_LIFE_TIME;
          creep.ticksToLive = Math.max(1, baseTtl - travelDistance);

          const bodyCost = calcBodyCost(spec.body);
          let boostedParts = 0;
          if (spec.boosts) {
            for (const part of spec.body) {
              const comp = spec.boosts[part];
              if (comp) {
                boostedParts++;
                waveCompounds[comp] = (waveCompounds[comp] ?? 0) + C.LAB_BOOST_MINERAL;
                this.attackerSupplyCost.compounds[comp] =
                  (this.attackerSupplyCost.compounds[comp] ?? 0) + C.LAB_BOOST_MINERAL;
              }
            }
          }
          const boostEnergy = boostedParts * C.LAB_BOOST_ENERGY;
          waveBodyEnergy += bodyCost;
          waveBoostEnergy += boostEnergy;
          waveCreeps++;

          const fac = world.factions[ownerId];
          if (fac) {
            fac.ledger.bodyEnergyCost += bodyCost;
            fac.ledger.boostEnergyCost += boostEnergy;
            fac.ledger.boostMineralCost += boostedParts * C.LAB_BOOST_MINERAL;
            fac.ledger.creepsSpawned++;
          }
        }

        const waveEnergy = waveBodyEnergy + waveBoostEnergy;
        this.attackerSupplyCost.bodyEnergy += waveBodyEnergy;
        this.attackerSupplyCost.boostEnergy += waveBoostEnergy;
        this.attackerSupplyCost.energy += waveEnergy;
        this.attackerSupplyCost.wavesSpawned++;
        this.attackerSupplyCost.creepsSpawned += waveCreeps;
        this.waveRecords.push({
          tick: world.time,
          ownerId,
          roomName,
          creepsSpawned: waveCreeps,
          energy: waveEnergy,
          bodyEnergy: waveBodyEnergy,
          boostEnergy: waveBoostEnergy,
          compounds: waveCompounds,
          travelDistance,
        });
        continue;
      }

      if (ev.kind === "spawn_power_creep") {
        const ownerId = ev.ownerId ?? ev.seat ?? "red";
        const roomName = ev.roomName ?? this.defaultRoomName;
        if (!world.rooms[roomName]) {
          errors.push(`t=${world.time} spawn_power_creep: unknown room '${roomName}'`);
          continue;
        }
        const edgeCandidates = getEdgeCandidates(world, roomName, ev.edge ?? "left");
        const pos =
          ev.x !== undefined && ev.y !== undefined
            ? { x: ev.x, y: ev.y }
            : (edgeCandidates[0] ?? { x: 1, y: 25 });
        const level = ev.level ?? 22;
        const hitsMax = 1000 * (level + 1);
        const storeCapacity = 100 * (level + 1);
        const powers: Record<number, { level: number; cooldown: number }> = {};
        if (ev.powers) {
          for (const [pw, lvl] of Object.entries(ev.powers)) {
            powers[Number(pw)] = { level: Number(lvl), cooldown: 0 };
          }
        }
        const id = world.ids.nextId();
        world.powerCreeps[id] = {
          id,
          name: ev.name,
          ownerId,
          className: ev.className ?? "operator",
          level,
          pos: { x: pos.x, y: pos.y, roomName },
          hits: hitsMax,
          hitsMax,
          store: ev.ops ? { ops: Math.min(storeCapacity, ev.ops) } : {},
          storeCapacity,
          ticksToLive: C.POWER_CREEP_LIFE_TIME,
          spawnCooldownTime: 0,
          powers,
          notifyWhenAttacked: true,
          effects: [],
        };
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
        const drv = driversByFaction.get(ev.seat);
        if (!drv || typeof drv.evalConsole !== "function") {
          const err = `t=${world.time} console [${ev.seat}]: seat does not support console evaluation`;
          this.consoleResults.push({ tick: world.time, seat: ev.seat, code: ev.console, ok: false, error: err });
          errors.push(err);
          continue;
        }
        const res = drv.evalConsole(ev.console, world);
        if (res && typeof (res as any).then === "function") {
          errors.push(`t=${world.time} console [${ev.seat}]: async seat requires processTickAsync`);
          continue;
        }
        const syncRes = res as { ok: boolean; value?: any; error?: string };
        this.consoleResults.push({
          tick: world.time,
          seat: ev.seat,
          code: ev.console,
          ok: syncRes.ok,
          value: syncRes.value,
          error: syncRes.error,
        });
        if (!syncRes.ok) {
          errors.push(`t=${world.time} console [${ev.seat}]: ${syncRes.error ?? "unknown error"}`);
        }
        continue;
      }
    }

    return errors;
  }

  async processTickAsync(world: WorldState, driversByFaction: Map<string, BotDriver>): Promise<string[]> {
    const due = this.eventsByTick.get(world.time);
    const asyncConsoles = due ? due.filter((e): e is { tick: number; kind?: "console"; seat: string; console: string } => {
      if (e.kind !== "console" && !("console" in e)) return false;
      const drv = driversByFaction.get(e.seat);
      return Boolean(drv?.isAsync);
    }) : [];
    if (asyncConsoles.length === 0) {
      return this.processTick(world, driversByFaction);
    }
    const nonAsync = due!.filter((e) => !asyncConsoles.includes(e as any));
    this.eventsByTick.set(world.time, nonAsync);
    const errors = this.processTick(world, driversByFaction);
    this.eventsByTick.set(world.time, due!);
    for (const ev of asyncConsoles) {
      const drv = driversByFaction.get(ev.seat)!;
      const res = await drv.evalConsole!(ev.console, world);
      this.consoleResults.push({
        tick: world.time,
        seat: ev.seat,
        code: ev.console,
        ok: res.ok,
        value: res.value,
        error: res.error,
      });
      if (!res.ok) errors.push(`t=${world.time} console [${ev.seat}]: ${res.error ?? "unknown error"}`);
    }
    return errors;
  }
}
