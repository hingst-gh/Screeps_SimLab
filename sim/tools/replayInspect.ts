// sim/tools/replayInspect.ts — Trace & structure-history inspection over JSONL replay files.

import type { LoadedReplay, ReplayAction, ReplayCreep, ReplayStructure } from "../runner/recorder.ts";

export interface ReplayTraceOptions {
  owner?: string;
  nameMatch?: string;
  room?: string;
  fromTick?: number;
  toTick?: number;
  every?: number;
}

export interface ReplayTraceActionSummary {
  kind: string;
  toId?: string;
  toX: number;
  toY: number;
  amount?: number;
}

export interface ReplayTraceRow {
  tick: number;
  id: string;
  name: string;
  owner: string;
  room: string;
  x: number;
  y: number;
  hits: number;
  hitsMax: number;
  liveParts: Record<string, number>;
  did: ReplayTraceActionSummary[];
  moved?: { fromRoom: string; fromX: number; fromY: number };
  took: {
    tower: number;
    melee: number;
    ranged: number;
    totalDamage: number;
    heal: number;
  };
  dead?: true;
}

export interface ReplayTraceResult {
  owner: string | null;
  nameMatch: string | null;
  room: string | null;
  fromTick: number;
  toTick: number;
  every: number;
  rows: ReplayTraceRow[];
}

export interface ReplayStructureOptions {
  room: string;
  x: number;
  y: number;
  fromTick?: number;
  toTick?: number;
}

export interface ReplayStructureActionTotals {
  dismantle: number;
  ranged: number;
  melee: number;
  towerAttack: number;
  towerRepair: number;
  builderRepair: number;
}

export interface ReplayStructureActorTotal {
  actorId: string;
  actorName: string;
  actorOwner: string;
  actorType: string;
  dismantle: number;
  ranged: number;
  melee: number;
  towerAttack: number;
  towerRepair: number;
  builderRepair: number;
  totalDamage: number;
  totalRepair: number;
}

export interface ReplayStructureHistoryEntry {
  tick: number;
  structureId: string;
  type: string;
  hits: number;
  hitsMax: number;
  destroyed?: true;
  actions: Array<{
    actorId: string;
    actorName: string;
    actorOwner: string;
    kind: keyof ReplayStructureActionTotals;
    rawKind: string;
    amount: number;
  }>;
}

export interface ReplayStructureHistoryResult {
  room: string;
  x: number;
  y: number;
  fromTick: number;
  toTick: number;
  structures: Array<{ id: string; type: string; owner?: string; firstTick: number; lastTick: number; destroyed: boolean }>;
  totalsByAction: ReplayStructureActionTotals;
  totalsByActor: ReplayStructureActorTotal[];
  history: ReplayStructureHistoryEntry[];
}

function summarizeTook(actions: ReplayAction[]): ReplayTraceRow["took"] {
  let tower = 0;
  let melee = 0;
  let ranged = 0;
  let heal = 0;
  for (const a of actions) {
    const amt = typeof a.amount === "number" ? a.amount : 0;
    if (a.kind === "tower_attack") tower += amt;
    else if (a.kind === "attack") melee += amt;
    else if (a.kind === "ranged" || a.kind === "ranged_mass") ranged += amt;
    else if (a.kind === "heal" || a.kind === "ranged_heal" || a.kind === "tower_heal") heal += amt;
  }
  return { tower, melee, ranged, totalDamage: tower + melee + ranged, heal };
}

function classifyStructAction(kind: string): keyof ReplayStructureActionTotals | null {
  if (kind === "dismantle") return "dismantle";
  if (kind === "ranged" || kind === "ranged_mass") return "ranged";
  if (kind === "attack") return "melee";
  if (kind === "tower_attack") return "towerAttack";
  if (kind === "tower_repair") return "towerRepair";
  if (kind === "repair") return "builderRepair";
  return null;
}

export function exportReplayTrace(replay: LoadedReplay, opts: ReplayTraceOptions): ReplayTraceResult {
  const frames = replay.frames;
  const minAvail = frames.length > 0 ? frames[0].tick : 0;
  const maxAvail = frames.length > 0 ? frames[frames.length - 1].tick : 0;
  const fromTick = opts.fromTick ?? minAvail;
  const toTick = opts.toTick ?? maxAvail;
  const every = Math.max(1, Math.floor(opts.every ?? 1));

  const matchesBase = (c: { owner: string; name: string }) =>
    (!opts.owner || c.owner === opts.owner) &&
    (!opts.nameMatch || c.name.includes(opts.nameMatch));

  const prevById = new Map<string, ReplayCreep>();
  const rows: ReplayTraceRow[] = [];
  let strideBase: number | null = null;

  for (let fi = 0; fi < frames.length; fi++) {
    const frame = frames[fi];
    const tick = frame.tick;
    const inWindow = tick >= fromTick && tick <= toTick;
    if (inWindow && strideBase === null) strideBase = tick;
    const onStride = inWindow && strideBase !== null && (tick - strideBase) % every === 0;

    const didByActor = new Map<string, ReplayAction[]>();
    const tookByTarget = new Map<string, ReplayAction[]>();
    for (const a of frame.actions) {
      if (a.fromId) {
        let arr = didByActor.get(a.fromId);
        if (!arr) {
          arr = [];
          didByActor.set(a.fromId, arr);
        }
        arr.push(a);
      }
      if (a.toId) {
        let arr = tookByTarget.get(a.toId);
        if (!arr) {
          arr = [];
          tookByTarget.set(a.toId, arr);
        }
        arr.push(a);
      }
    }

    const aliveNow = new Map<string, ReplayCreep>();
    for (const c of frame.creeps) {
      aliveNow.set(c.id, c);
      if (!onStride || !matchesBase(c)) continue;
      if (opts.room && c.room !== opts.room) continue;
      const prev = prevById.get(c.id);
      const moved =
        prev && (prev.room !== c.room || prev.x !== c.x || prev.y !== c.y)
          ? { fromRoom: prev.room, fromX: prev.x, fromY: prev.y }
          : undefined;
      const didActs = (didByActor.get(c.id) ?? []).map((a) => ({
        kind: a.kind,
        ...(a.toId ? { toId: a.toId } : {}),
        toX: a.toX,
        toY: a.toY,
        ...(a.amount !== undefined ? { amount: a.amount } : {}),
      }));
      rows.push({
        tick,
        id: c.id,
        name: c.name,
        owner: c.owner,
        room: c.room,
        x: c.x,
        y: c.y,
        hits: c.hits,
        hitsMax: c.hitsMax,
        liveParts: { ...c.body },
        did: didActs,
        ...(moved ? { moved } : {}),
        took: summarizeTook(tookByTarget.get(c.id) ?? []),
      });
    }

    // Emit death-tick row for any matching creep present in previous frame that vanished on this tick.
    if (inWindow) {
      for (const [prevId, prev] of prevById.entries()) {
        if (aliveNow.has(prevId)) continue;
        if (!matchesBase(prev)) continue;
        if (opts.room && prev.room !== opts.room) continue;
        const didActs = (didByActor.get(prevId) ?? []).map((a) => ({
          kind: a.kind,
          ...(a.toId ? { toId: a.toId } : {}),
          toX: a.toX,
          toY: a.toY,
          ...(a.amount !== undefined ? { amount: a.amount } : {}),
        }));
        rows.push({
          tick,
          id: prev.id,
          name: prev.name,
          owner: prev.owner,
          room: prev.room,
          x: prev.x,
          y: prev.y,
          hits: 0,
          hitsMax: prev.hitsMax,
          liveParts: {},
          did: didActs,
          took: summarizeTook(tookByTarget.get(prevId) ?? []),
          dead: true,
        });
      }
    }

    prevById.clear();
    for (const [id, c] of aliveNow.entries()) prevById.set(id, c);
  }

  return {
    owner: opts.owner ?? null,
    nameMatch: opts.nameMatch ?? null,
    room: opts.room ?? null,
    fromTick,
    toTick,
    every,
    rows,
  };
}

export function formatReplayTrace(res: ReplayTraceResult): string {
  if (res.rows.length === 0) {
    return `No matching trace rows (owner=${res.owner ?? "*"}, name=${res.nameMatch ?? "*"}, room=${res.room ?? "*"}, ticks=${res.fromTick}..${res.toTick}).`;
  }
  const lines: string[] = [];
  for (const r of res.rows) {
    const partsStr = Object.entries(r.liveParts)
      .filter(([, n]) => n > 0)
      .map(([k, n]) => `${k}:${n}`)
      .join(",");
    const didParts: string[] = [];
    if (r.moved) didParts.push(`move(${r.moved.fromRoom}:${r.moved.fromX},${r.moved.fromY}->${r.room}:${r.x},${r.y})`);
    for (const d of r.did) {
      didParts.push(`${d.kind}(${d.toX},${d.toY}${d.amount !== undefined ? `:${d.amount}` : ""})`);
    }
    const tookParts: string[] = [];
    if (r.took.tower > 0) tookParts.push(`tower=${r.took.tower}`);
    if (r.took.melee > 0) tookParts.push(`melee=${r.took.melee}`);
    if (r.took.ranged > 0) tookParts.push(`ranged=${r.took.ranged}`);
    if (r.took.heal > 0) tookParts.push(`heal=${r.took.heal}`);
    lines.push(
      `t=${r.tick} ${r.name} [${r.owner}] ${r.room} (${r.x},${r.y}) hp=${r.hits}/${r.hitsMax} parts=[${partsStr}] did=[${didParts.join(" ")}] took=[${tookParts.join(" ")}]${r.dead ? " [DEAD]" : ""}`,
    );
  }
  return lines.join("\n");
}

export function exportReplayStructure(
  replay: LoadedReplay,
  opts: ReplayStructureOptions,
): ReplayStructureHistoryResult {
  const frames = replay.frames;
  const minAvail = frames.length > 0 ? frames[0].tick : 0;
  const maxAvail = frames.length > 0 ? frames[frames.length - 1].tick : 0;
  const fromTick = opts.fromTick ?? minAvail;
  const toTick = opts.toTick ?? maxAvail;

  const currentStructs = new Map<string, ReplayStructure>();
  const actorMeta = new Map<string, { name: string; owner: string; type: string }>();
  for (const [id, def] of Object.entries(replay.creepDefs ?? {})) {
    actorMeta.set(id, { name: def.name, owner: def.owner, type: def.pc ? "powerCreep" : "creep" });
  }

  const structSummaries = new Map<string, { id: string; type: string; owner?: string; firstTick: number; lastTick: number; destroyed: boolean }>();
  const lastHitsByStructId = new Map<string, number>();
  const totalsByAction: ReplayStructureActionTotals = {
    dismantle: 0,
    ranged: 0,
    melee: 0,
    towerAttack: 0,
    towerRepair: 0,
    builderRepair: 0,
  };
  const totalsByActorMap = new Map<string, ReplayStructureActorTotal>();
  const history: ReplayStructureHistoryEntry[] = [];

  for (let fi = 0; fi < frames.length; fi++) {
    const frame = frames[fi];
    const tick = frame.tick;
    const prevTileStructs = new Map<string, ReplayStructure>();
    for (const [id, s] of currentStructs.entries()) {
      if (s.room === opts.room && s.x === opts.x && s.y === opts.y) prevTileStructs.set(id, s);
    }

    for (const s of frame.structures) {
      currentStructs.set(s.id, s);
      actorMeta.set(s.id, { name: `${s.type}@${s.x},${s.y}`, owner: s.owner ?? "", type: s.type });
    }
    for (const c of frame.creeps) {
      actorMeta.set(c.id, { name: c.name, owner: c.owner, type: c.pc ? "powerCreep" : "creep" });
    }
    const removedSet = new Set(frame.structuresRemoved);
    for (const rid of removedSet) {
      currentStructs.delete(rid);
    }

    const tileStructsNow = new Map<string, ReplayStructure>();
    for (const [id, s] of currentStructs.entries()) {
      if (s.room === opts.room && s.x === opts.x && s.y === opts.y) tileStructsNow.set(id, s);
    }

    if (tick < fromTick || tick > toTick) {
      for (const [id, s] of tileStructsNow.entries()) {
        lastHitsByStructId.set(id, s.hits);
      }
      continue;
    }

    // Group actions targeting this tile
    const actionsByStructId = new Map<string, ReplayStructureHistoryEntry["actions"]>();
    const allTileStructIds = new Set([...prevTileStructs.keys(), ...tileStructsNow.keys()]);

    for (const a of frame.actions) {
      if (a.room !== opts.room || a.toX !== opts.x || a.toY !== opts.y) continue;
      const bucket = classifyStructAction(a.kind);
      if (!bucket) continue;
      const amount = typeof a.amount === "number" ? a.amount : 0;
      const actorId = a.fromId ?? `${a.fromX},${a.fromY}`;
      const meta = a.fromId ? actorMeta.get(a.fromId) : undefined;
      const actorName = meta?.name ?? actorId;
      const actorOwner = a.fromOwner ?? meta?.owner ?? "unknown";
      const actorType = meta?.type ?? "unknown";

      let targetStructId: string | undefined;
      if (a.toId && allTileStructIds.has(a.toId)) {
        targetStructId = a.toId;
      } else if (tileStructsNow.size > 0) {
        const ramp = Array.from(tileStructsNow.values()).find((s) => s.type === "rampart");
        targetStructId = ramp ? ramp.id : Array.from(tileStructsNow.keys())[0];
      } else if (prevTileStructs.size > 0) {
        const ramp = Array.from(prevTileStructs.values()).find((s) => s.type === "rampart");
        targetStructId = ramp ? ramp.id : Array.from(prevTileStructs.keys())[0];
      }
      if (!targetStructId) continue;

      totalsByAction[bucket] += amount;
      let actorTot = totalsByActorMap.get(actorId);
      if (!actorTot) {
        actorTot = {
          actorId,
          actorName,
          actorOwner,
          actorType,
          dismantle: 0,
          ranged: 0,
          melee: 0,
          towerAttack: 0,
          towerRepair: 0,
          builderRepair: 0,
          totalDamage: 0,
          totalRepair: 0,
        };
        totalsByActorMap.set(actorId, actorTot);
      }
      actorTot[bucket] += amount;
      if (bucket === "towerRepair" || bucket === "builderRepair") actorTot.totalRepair += amount;
      else actorTot.totalDamage += amount;

      let list = actionsByStructId.get(targetStructId);
      if (!list) {
        list = [];
        actionsByStructId.set(targetStructId, list);
      }
      list.push({ actorId, actorName, actorOwner, kind: bucket, rawKind: a.kind, amount });
    }

    for (const [id, s] of tileStructsNow.entries()) {
      let sum = structSummaries.get(id);
      if (!sum) {
        sum = { id, type: s.type, owner: s.owner, firstTick: tick, lastTick: tick, destroyed: false };
        structSummaries.set(id, sum);
      } else {
        sum.lastTick = tick;
      }
      const prevHits = lastHitsByStructId.get(id);
      const acts = actionsByStructId.get(id) ?? [];
      if (prevHits === undefined || prevHits !== s.hits || acts.length > 0) {
        history.push({ tick, structureId: id, type: s.type, hits: s.hits, hitsMax: s.hitsMax, actions: acts });
      }
      lastHitsByStructId.set(id, s.hits);
    }

    for (const [id, prev] of prevTileStructs.entries()) {
      if (tileStructsNow.has(id)) continue;
      if (!removedSet.has(id)) continue;
      let sum = structSummaries.get(id);
      if (!sum) {
        sum = { id, type: prev.type, owner: prev.owner, firstTick: tick, lastTick: tick, destroyed: true };
        structSummaries.set(id, sum);
      } else {
        sum.lastTick = tick;
        sum.destroyed = true;
      }
      history.push({
        tick,
        structureId: id,
        type: prev.type,
        hits: 0,
        hitsMax: prev.hitsMax,
        destroyed: true,
        actions: actionsByStructId.get(id) ?? [],
      });
      lastHitsByStructId.delete(id);
    }
  }

  const totalsByActor = Array.from(totalsByActorMap.values()).sort(
    (a, b) => (b.totalDamage + b.totalRepair) - (a.totalDamage + a.totalRepair) || a.actorName.localeCompare(b.actorName),
  );
  return {
    room: opts.room,
    x: opts.x,
    y: opts.y,
    fromTick,
    toTick,
    structures: Array.from(structSummaries.values()),
    totalsByAction,
    totalsByActor,
    history,
  };
}

export function formatReplayStructure(res: ReplayStructureHistoryResult): string {
  const lines: string[] = [];
  lines.push(`Structure history ${res.room} (${res.x},${res.y}) ticks ${res.fromTick}..${res.toTick}`);
  if (res.structures.length === 0) {
    lines.push("  (no structures recorded on this tile)");
    return lines.join("\n");
  }
  lines.push(
    `  Structures: ${res.structures.map((s) => `${s.type}#${s.id}${s.owner ? `[${s.owner}]` : ""}${s.destroyed ? " (destroyed)" : ""}`).join(", ")}`,
  );
  const ta = res.totalsByAction;
  lines.push(
    `  Totals by action: dismantle=${ta.dismantle} ranged=${ta.ranged} melee=${ta.melee} towerAttack=${ta.towerAttack} towerRepair=${ta.towerRepair} builderRepair=${ta.builderRepair}`,
  );
  if (res.totalsByActor.length > 0) {
    lines.push("  Totals by actor:");
    for (const a of res.totalsByActor) {
      lines.push(
        `    ${a.actorName} [${a.actorOwner}]: dmg=${a.totalDamage} (dismantle=${a.dismantle}, ranged=${a.ranged}, melee=${a.melee}, towerAttack=${a.towerAttack}) repair=${a.totalRepair} (towerRepair=${a.towerRepair}, builderRepair=${a.builderRepair})`,
      );
    }
  }
  lines.push("  History:");
  for (const h of res.history) {
    const actStr = h.actions.map((a) => `${a.actorName}:${a.kind}(${a.amount})`).join(" ");
    lines.push(
      `    t=${h.tick} ${h.type}#${h.structureId} hits=${h.hits}/${h.hitsMax}${h.destroyed ? " [DESTROYED]" : ""}${actStr ? ` | ${actStr}` : ""}`,
    );
  }
  return lines.join("\n");
}
