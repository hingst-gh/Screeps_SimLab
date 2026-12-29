// sim/runner/recorder.ts — Deterministic JSONL replay recorder & frame reconstructor.
// Zero overhead when --record is off; flushes synchronously on finish/close so
// early match termination never drops frames.

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { constants as zlibConstants, crc32, deflateRawSync, gunzipSync } from "node:zlib";
import { encodeTerrain } from "../maps/mapGenerator.ts";
import { isFriendly, type CreepDeathRecord, type WorldState } from "../engine/worldState.ts";
import { resolveBotEntry, type BotDriver } from "../runtime/botDrivers.ts";
import type { ScenarioSpec } from "../scenarios/types.ts";

export interface RecordOptions {
  path: string;
  rooms?: string[];
  fromTick?: number;
  toTick?: number;
  every?: number;
  gzip?: boolean;
  memoryPath?: string;
}

export interface ReplaySeatHeader {
  id: string;
  username: string;
  kind: "cjs" | "scripted";
  botHash?: string;
  opponentName?: string;
  opponentCommit?: string;
  roomName?: string;
  recordMemoryPath?: string;
}

export interface ReplayHeader {
  type: "header";
  version: 1;
  scenario: string;
  suite: string;
  variantLabel: string;
  seed: number;
  commit: string;
  defaultRoom: string;
  defenderId: string;
  recordRooms: string[] | null;
  fromTick: number;
  toTick: number | null;
  startTick?: number;
  every?: number;
  rooms: string[];
  terrain: Record<string, string>;
  sources: Record<string, Array<{ x: number; y: number }>>;
  minerals: Record<string, Array<{ x: number; y: number; mineralType: string }>>;
  seats: ReplaySeatHeader[];
}

export interface ReplayCreepDef {
  id: string;
  name: string;
  owner: string;
  fullBody: Record<string, number>;
  bodyParts: string[];
  boosts: Record<string, string>;
  hitsMax: number;
  pc?: boolean;
}

export interface ReplayCreep {
  id: string;
  name: string;
  owner: string;
  room: string;
  x: number;
  y: number;
  hits: number;
  hitsMax: number;
  body: Record<string, number>;
  fullBody?: Record<string, number>;
  bodyParts?: string[];
  boosts: Record<string, string>;
  fullBoosts?: Record<string, string>;
  fatigue: number;
  say?: string;
  pc?: boolean;
}

export interface ReplayStructure {
  id: string;
  type: string;
  owner?: string;
  room: string;
  x: number;
  y: number;
  hits: number;
  hitsMax: number;
  energy: number;
  pub?: boolean;
}

export interface ReplayAction {
  kind: string;
  room: string;
  fromId?: string;
  fromOwner?: string;
  toId?: string;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  amount?: number;
}

export interface ReplayController {
  owner?: string;
  level: number;
  safeMode: number;
}

export interface ReplayFrame {
  type: "frame";
  tick: number;
  rooms: string[];
  creepDefs?: ReplayCreepDef[];
  creeps: ReplayCreep[];
  structures: ReplayStructure[];
  structuresRemoved: string[];
  actions: ReplayAction[];
  controllers: Record<string, ReplayController>;
  memory?: Record<string, any>;
}

export interface ReplayEndRecord {
  type: "end";
  tick: number;
  winner: string;
  outcome: string;
  terminationReason: string;
  deaths?: CreepDeathRecord[];
}

export interface LoadedReplay {
  header: ReplayHeader;
  creepDefs: Record<string, ReplayCreepDef>;
  frames: ReplayFrame[];
  end?: ReplayEndRecord;
}

export interface ReconstructedFrame {
  tick: number;
  creeps: ReplayCreep[];
  structures: Map<string, ReplayStructure>;
  actions: ReplayAction[];
  controllers: Record<string, ReplayController>;
  memory?: Record<string, any>;
}

let cachedCommit: string | null = null;
function getGitCommit(): string {
  if (cachedCommit !== null) return cachedCommit;
  try {
    cachedCommit = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim() || "unknown";
  } catch {
    cachedCommit = "unknown";
  }
  return cachedCommit;
}

function hashBotBundle(botPath?: string): string | undefined {
  if (!botPath) return undefined;
  try {
    const entry = resolveBotEntry(botPath);
    if (!existsSync(entry.entryFile)) return undefined;
    const data = readFileSync(entry.entryFile);
    return createHash("sha256").update(data).digest("hex").slice(0, 16);
  } catch {
    return undefined;
  }
}

export class MatchRecorder {
  readonly filePath: string;
  private fd: number;
  private buffer: string[] = [];
  private closed = false;
  private ended = false;
  private lastStructures = new Map<string, string>();
  private seenRooms = new Set<string>();
  private seenCreepDefs = new Set<string>();
  private explicitRooms: Set<string> | null;
  private defaultRoom: string;
  private defenderId: string;
  private fromTick: number;
  private toTick: number | null;
  private originOffset = 0;
  private every: number;
  private firstRecordedTick: number | null = null;
  private useGzip: boolean;
  private gzipCrc = 0;
  private gzipSize = 0;
  private gzipFinalized = false;
  private memoryPaths = new Map<string, string>();
  private rawMemCache = new Map<string, { raw: string; parsed: any }>();

  constructor(opts: {
    record: RecordOptions;
    spec: ScenarioSpec;
    world: WorldState;
    defaultRoom: string;
    defenderId: string;
    startTick?: number;
  }) {
    this.useGzip = opts.record.gzip !== false;
    const rawResolved = resolve(opts.record.path);
    this.filePath = this.useGzip && !rawResolved.endsWith(".gz") ? `${rawResolved}.gz` : rawResolved;
    const parent = dirname(this.filePath);
    if (!existsSync(parent)) mkdirSync(parent, { recursive: true });
    this.fd = openSync(this.filePath, "w");
    if (this.useGzip) {
      // Write a single RFC 1952 gzip header so Chromium DecompressionStream("gzip") decodes the whole file.
      writeSync(this.fd, Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0, 0, 0, 0, 0x00, 0xff]));
    }

    this.defaultRoom = opts.defaultRoom;
    this.defenderId = opts.defenderId;
    this.fromTick = opts.record.fromTick ?? 0;
    this.toTick = opts.record.toTick ?? null;
    const startTickVal = opts.startTick !== undefined ? Math.max(1, Math.floor(opts.startTick)) : 1;
    this.originOffset = startTickVal - 1;
    this.every = Math.max(1, Math.floor(opts.record.every ?? 1));
    this.explicitRooms =
      opts.record.rooms && opts.record.rooms.length > 0
        ? new Set(opts.record.rooms.filter(Boolean))
        : null;

    const roomsList = Object.keys(opts.world.rooms).sort();
    const headerRooms = this.explicitRooms
      ? roomsList.filter((rn) => this.explicitRooms!.has(rn))
      : roomsList;
    const terrain: Record<string, string> = {};
    const sources: Record<string, Array<{ x: number; y: number }>> = {};
    const minerals: Record<string, Array<{ x: number; y: number; mineralType: string }>> = {};
    for (const rn of headerRooms) {
      terrain[rn] = encodeTerrain(opts.world.rooms[rn].terrain);
      sources[rn] = [];
      minerals[rn] = [];
      this.seenRooms.add(rn);
    }
    for (const id in opts.world.sources) {
      const s = opts.world.sources[id];
      if (sources[s.pos.roomName]) sources[s.pos.roomName].push({ x: s.pos.x, y: s.pos.y });
    }
    for (const id in opts.world.minerals) {
      const m = opts.world.minerals[id];
      if (minerals[m.pos.roomName]) {
        minerals[m.pos.roomName].push({ x: m.pos.x, y: m.pos.y, mineralType: m.mineralType });
      }
    }

    const seats: ReplaySeatHeader[] = opts.spec.factions.map((f) => {
      const mp = f.recordMemoryPath ?? opts.record.memoryPath;
      if (mp) this.memoryPaths.set(f.id, mp);
      return {
        id: f.id,
        username: f.username,
        kind: f.kind,
        ...(f.kind === "cjs" ? { botHash: hashBotBundle(f.botPath) } : {}),
        ...(f.opponentMeta ? { opponentName: f.opponentMeta.name, opponentCommit: f.opponentMeta.commit } : {}),
        ...(f.roomName ? { roomName: f.roomName } : {}),
        ...(mp ? { recordMemoryPath: mp } : {}),
      };
    });

    const header: ReplayHeader = {
      type: "header",
      version: 1,
      scenario: opts.spec.name,
      suite: opts.spec.suite,
      variantLabel: opts.spec.variantLabel,
      seed: opts.spec.seed,
      commit: getGitCommit(),
      defaultRoom: opts.defaultRoom,
      defenderId: opts.defenderId,
      recordRooms: this.explicitRooms ? Array.from(this.explicitRooms).sort() : null,
      fromTick: this.fromTick,
      toTick: this.toTick,
      ...(startTickVal > 1 ? { startTick: startTickVal } : {}),
      ...(this.every > 1 ? { every: this.every } : {}),
      rooms: headerRooms,
      terrain,
      sources,
      minerals,
      seats,
    };
    this.buffer.push(JSON.stringify(header));
    this.flush();
  }

  private flush(): void {
    if (this.closed || this.buffer.length === 0) return;
    const chunk = `${this.buffer.join("\n")}\n`;
    if (this.useGzip) {
      const buf = Buffer.from(chunk, "utf8");
      this.gzipCrc = crc32(buf, this.gzipCrc);
      this.gzipSize = (this.gzipSize + buf.length) >>> 0;
      writeSync(this.fd, deflateRawSync(buf, { finishFlush: zlibConstants.Z_SYNC_FLUSH }));
    } else {
      writeSync(this.fd, chunk, null, "utf8");
    }
    this.buffer.length = 0;
  }

  private readSeatMemory(
    seatId: string,
    path: string,
    world: WorldState,
    driversByFaction: Map<string, BotDriver>,
  ): any {
    const drv = driversByFaction.get(seatId);
    if (drv && typeof drv.readMemoryPath === "function") {
      return drv.readMemoryPath(path, world);
    }
    const raw = world.factions[seatId]?.rawMemory;
    if (!raw) return undefined;
    let cached = this.rawMemCache.get(seatId);
    if (!cached || cached.raw !== raw) {
      try {
        cached = { raw, parsed: JSON.parse(raw) };
        this.rawMemCache.set(seatId, cached);
      } catch {
        return undefined;
      }
    }
    let cur: any = cached.parsed;
    for (const part of path.split(".")) {
      if (cur == null || typeof cur !== "object") return undefined;
      cur = cur[part];
    }
    return cur;
  }

  recordTick(
    world: WorldState,
    resolvedTick: number,
    driversByFaction: Map<string, BotDriver>,
  ): void {
    if (this.closed) return;
    const relTick = resolvedTick - this.originOffset;
    if (relTick < this.fromTick) return;
    if (this.toTick !== null && relTick > this.toTick) return;
    if (this.firstRecordedTick === null) {
      this.firstRecordedTick = resolvedTick;
    } else if (this.every > 1 && (resolvedTick - this.firstRecordedTick) % this.every !== 0) {
      return;
    }

    const activeRooms = new Set<string>();
    if (this.explicitRooms) {
      for (const rn of this.explicitRooms) {
        if (world.rooms[rn]) activeRooms.add(rn);
      }
    } else {
      if (world.rooms[this.defaultRoom]) activeRooms.add(this.defaultRoom);
      for (const id in world.creeps) {
        const c = world.creeps[id];
        if (!c.spawning && !isFriendly(world, this.defenderId, c.ownerId) && world.rooms[c.pos.roomName]) {
          activeRooms.add(c.pos.roomName);
        }
      }
      for (const id in world.powerCreeps) {
        const pc = world.powerCreeps[id];
        if (pc.pos && !isFriendly(world, this.defenderId, pc.ownerId) && world.rooms[pc.pos.roomName]) {
          activeRooms.add(pc.pos.roomName);
        }
      }
    }
    const roomsSorted = Array.from(activeRooms).sort();

    const creepDefs: ReplayCreepDef[] = [];
    const creeps: ReplayCreep[] = [];
    for (const id in world.creeps) {
      const c = world.creeps[id];
      if (c.spawning || !activeRooms.has(c.pos.roomName)) continue;
      if (!this.seenCreepDefs.has(c.id)) {
        this.seenCreepDefs.add(c.id);
        const fullBody: Record<string, number> = {};
        const fullBoosts: Record<string, string> = {};
        const bodyParts: string[] = [];
        for (let i = 0; i < c.body.length; i++) {
          const p = c.body[i];
          fullBody[p.type] = (fullBody[p.type] ?? 0) + 1;
          bodyParts.push(p.type);
          if (p.boost && !fullBoosts[p.type]) fullBoosts[p.type] = p.boost;
        }
        creepDefs.push({
          id: c.id,
          name: c.name,
          owner: c.ownerId,
          fullBody,
          bodyParts,
          boosts: fullBoosts,
          hitsMax: c.hitsMax,
        });
      }
      const body: Record<string, number> = {};
      const boosts: Record<string, string> = {};
      for (let i = 0; i < c.body.length; i++) {
        const p = c.body[i];
        if (p.hits > 0) {
          body[p.type] = (body[p.type] ?? 0) + 1;
          if (p.boost && !boosts[p.type]) boosts[p.type] = p.boost;
        }
      }
      const rec: ReplayCreep = {
        id: c.id,
        name: c.name,
        owner: c.ownerId,
        room: c.pos.roomName,
        x: c.pos.x,
        y: c.pos.y,
        hits: c.hits,
        hitsMax: c.hitsMax,
        body,
        boosts,
        fatigue: c.fatigue,
      };
      if (c.saying) rec.say = c.saying;
      creeps.push(rec);
    }
    for (const id in world.powerCreeps) {
      const pc = world.powerCreeps[id];
      if (!pc.pos || pc.ticksToLive <= 0 || !activeRooms.has(pc.pos.roomName)) continue;
      if (!this.seenCreepDefs.has(pc.id)) {
        this.seenCreepDefs.add(pc.id);
        creepDefs.push({
          id: pc.id,
          name: pc.name,
          owner: pc.ownerId,
          fullBody: { power: pc.level },
          bodyParts: ["power"],
          boosts: {},
          hitsMax: pc.hitsMax,
          pc: true,
        });
      }
      const rec: ReplayCreep = {
        id: pc.id,
        name: pc.name,
        owner: pc.ownerId,
        room: pc.pos.roomName,
        x: pc.pos.x,
        y: pc.pos.y,
        hits: pc.hits,
        hitsMax: pc.hitsMax,
        body: { power: pc.level },
        boosts: {},
        fatigue: 0,
        pc: true,
      };
      if (pc.saying) rec.say = pc.saying;
      creeps.push(rec);
    }

    const structures: ReplayStructure[] = [];
    const controllers: Record<string, ReplayController> = {};
    for (const id in world.structures) {
      const s = world.structures[id];
      if (!activeRooms.has(s.pos.roomName)) continue;
      if (s.structureType === "controller") {
        controllers[s.pos.roomName] = {
          owner: s.ownerId,
          level: s.level ?? 0,
          safeMode: s.safeMode ?? 0,
        };
      }
      const energy = s.store.energy ?? 0;
      const pub = s.structureType === "rampart" ? Boolean(s.isPublic) : undefined;
      const sig = `${s.structureType}|${s.ownerId ?? ""}|${s.pos.roomName}|${s.pos.x}|${s.pos.y}|${s.hits}|${s.hitsMax}|${energy}|${pub ? 1 : 0}`;
      if (this.lastStructures.get(id) !== sig) {
        this.lastStructures.set(id, sig);
        const rec: ReplayStructure = {
          id: s.id,
          type: s.structureType,
          owner: s.ownerId,
          room: s.pos.roomName,
          x: s.pos.x,
          y: s.pos.y,
          hits: s.hits,
          hitsMax: s.hitsMax,
          energy,
        };
        if (pub !== undefined) rec.pub = pub;
        structures.push(rec);
      }
    }

    // Only emit removals when a previously seen structure is actually gone from the world.
    const structuresRemoved: string[] = [];
    for (const id of Array.from(this.lastStructures.keys())) {
      if (!world.structures[id]) {
        structuresRemoved.push(id);
        this.lastStructures.delete(id);
      }
    }

    const actions: ReplayAction[] = [];
    for (let i = 0; i < world.lastBeams.length; i++) {
      const b = world.lastBeams[i];
      if (!activeRooms.has(b.roomName)) continue;
      const act: ReplayAction = {
        kind: b.kind,
        room: b.roomName,
        fromX: b.fromX,
        fromY: b.fromY,
        toX: b.toX,
        toY: b.toY,
      };
      if (b.fromId) act.fromId = b.fromId;
      if (b.fromOwner) act.fromOwner = b.fromOwner;
      if (b.toId) act.toId = b.toId;
      if (b.amount !== undefined) act.amount = b.amount;
      actions.push(act);
    }

    let memory: Record<string, any> | undefined;
    if (this.memoryPaths.size > 0) {
      for (const [seatId, path] of this.memoryPaths.entries()) {
        const val = this.readSeatMemory(seatId, path, world, driversByFaction);
        if (val !== undefined) {
          if (!memory) memory = {};
          memory[seatId] = val;
        }
      }
    }

    const frame: ReplayFrame = {
      type: "frame",
      tick: resolvedTick,
      rooms: roomsSorted,
      ...(creepDefs.length > 0 ? { creepDefs } : {}),
      creeps,
      structures,
      structuresRemoved,
      actions,
      controllers,
      ...(memory ? { memory } : {}),
    };
    this.buffer.push(JSON.stringify(frame));
    if (this.buffer.length >= 25) this.flush();
  }

  finish(summary: { tick: number; winner: string; outcome: string; terminationReason: string; deaths?: CreepDeathRecord[] }): void {
    if (this.closed || this.ended) return;
    this.ended = true;
    const endRec: ReplayEndRecord = {
      type: "end",
      tick: summary.tick,
      winner: summary.winner,
      outcome: summary.outcome,
      terminationReason: summary.terminationReason,
      ...(summary.deaths ? { deaths: summary.deaths } : {}),
    };
    this.buffer.push(JSON.stringify(endRec));
    this.flush();
  }

  close(): void {
    if (this.closed) return;
    this.flush();
    if (this.useGzip && !this.gzipFinalized) {
      this.gzipFinalized = true;
      writeSync(this.fd, deflateRawSync(Buffer.alloc(0), { finishFlush: zlibConstants.Z_FINISH }));
      const trailer = Buffer.alloc(8);
      trailer.writeUInt32LE(this.gzipCrc >>> 0, 0);
      trailer.writeUInt32LE(this.gzipSize >>> 0, 4);
      writeSync(this.fd, trailer);
    }
    this.closed = true;
    try {
      closeSync(this.fd);
    } catch {
      // ignore close errors
    }
  }
}

export function loadReplayFile(filePath: string): LoadedReplay {
  let abs = resolve(filePath);
  if (!existsSync(abs) && !abs.endsWith(".gz") && existsSync(`${abs}.gz`)) {
    abs = `${abs}.gz`;
  }
  const raw = readFileSync(abs);
  const text =
    raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b
      ? gunzipSync(raw).toString("utf8")
      : raw.toString("utf8");
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) throw new Error(`Replay file is empty: ${filePath}`);
  const header = JSON.parse(lines[0]) as ReplayHeader;
  if (header.type !== "header") throw new Error(`Replay file missing header record: ${filePath}`);
  const creepDefs: Record<string, ReplayCreepDef> = {};
  const frames: ReplayFrame[] = [];
  let end: ReplayEndRecord | undefined;
  for (let i = 1; i < lines.length; i++) {
    const rec = JSON.parse(lines[i]);
    if (rec.type === "frame") {
      const f = rec as ReplayFrame;
      if (Array.isArray(f.creepDefs)) {
        for (const def of f.creepDefs) creepDefs[def.id] = def;
      }
      frames.push(f);
    } else if (rec.type === "end") {
      end = rec as ReplayEndRecord;
    }
  }
  return { header, creepDefs, frames, end };
}

export function reconstructFrameState(replay: LoadedReplay, frameIndex: number): ReconstructedFrame {
  const clamped = Math.max(0, Math.min(replay.frames.length - 1, frameIndex));
  const structures = new Map<string, ReplayStructure>();
  for (let i = 0; i <= clamped; i++) {
    const f = replay.frames[i];
    for (const s of f.structures) {
      structures.set(s.id, { ...s });
    }
    for (const id of f.structuresRemoved) {
      structures.delete(id);
    }
  }
  const target = replay.frames[clamped];
  const creeps: ReplayCreep[] = target.creeps.map((c) => {
    const def = replay.creepDefs?.[c.id];
    if (!def) return c;
    return {
      ...c,
      fullBody: def.fullBody,
      bodyParts: def.bodyParts,
      fullBoosts: def.boosts,
    };
  });
  return {
    tick: target.tick,
    creeps,
    structures,
    actions: target.actions,
    controllers: target.controllers,
    memory: target.memory,
  };
}
