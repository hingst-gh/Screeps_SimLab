// sim/maps/planBase.ts — Starts a bot in an empty pool map at RCL N, lets it plan,
// and exports the planned layout as a Section 10 base stamp JSON (Section 7.1 point 3).

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createFactionState, createWorldState } from "../engine/worldState.ts";
import { resolveTick } from "../engine/tickResolver.ts";
import { VmSandboxDriver } from "../runtime/botDrivers.ts";
import { loadRoomBlueprint } from "./mapGenerator.ts";
import { DEFAULT_MAP_POOL_PATH, loadMapPool, resolveMapFromPool } from "./pool.ts";
import type { BaseStampFile, BaseStampStructureInput } from "./baseStamp.ts";

export interface PlanBaseOptions {
  mapId: string;
  botPath: string;
  rcl: number;
  outPath: string;
  mapPoolPath?: string;
  terrainDir?: string;
  hook?: string;
  ticks?: number;
  seed?: number;
}

export interface PlanBaseResult {
  outPath: string;
  mapId: string;
  centerRoom: string;
  rcl: number;
  ticksRun: number;
  structuresCount: number;
  stamp: BaseStampFile;
}

export async function runPlanBase(opts: PlanBaseOptions): Promise<PlanBaseResult> {
  if (!Number.isInteger(opts.rcl) || opts.rcl < 1 || opts.rcl > 8) {
    throw new Error(`plan-base --rcl must be an integer 1..8 (got ${String(opts.rcl)})`);
  }
  const ticks = Math.max(1, Math.floor(opts.ticks ?? 50));
  const seed = opts.seed ?? 42;
  const pool = loadMapPool(opts.mapPoolPath ?? DEFAULT_MAP_POOL_PATH, opts.terrainDir);
  const resolved = resolveMapFromPool(pool, opts.mapId);

  const world = createWorldState(seed, { enableInvaders: false, enableKeepers: false, enableDecay: false });
  world.factions["blue"] = createFactionState("blue", "Planner");
  for (const bp of resolved.rooms) {
    loadRoomBlueprint(world, bp);
  }
  for (const s of Object.values(world.structures)) {
    if (s.pos.roomName === resolved.centerRoom && s.structureType === "controller") {
      s.ownerId = "blue";
      s.level = opts.rcl;
      s.progress = 0;
    }
  }

  const driver = new VmSandboxDriver({
    factionId: "blue",
    botPath: resolve(opts.botPath),
    world,
    quiet: true,
  });

  let hookOutput: any = undefined;
  try {
    for (let t = 0; t < ticks; t++) {
      driver.runTick(world);
      resolveTick(world);
    }
    if (opts.hook) {
      const res = await driver.evalConsole(opts.hook, world);
      if (!res.ok) {
        throw new Error(`plan-base hook failed: ${res.error ?? "unknown error"}`);
      }
      hookOutput = res.value;
    }
  } finally {
    driver.dispose?.();
  }

  let structures: BaseStampStructureInput[] = [];
  if (opts.hook) {
    const parsed = typeof hookOutput === "string" ? JSON.parse(hookOutput) : hookOutput;
    const rawList: any[] = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.structures) ? parsed.structures : [];
    if (!Array.isArray(rawList)) {
      throw new Error("plan-base hook must return an array of {type, x, y} or { structures: [...] }");
    }
    structures = rawList.map((s) => ({
      type: String(s.type ?? s.structureType),
      x: Number(s.x),
      y: Number(s.y),
    }));
  } else {
    for (const s of Object.values(world.structures)) {
      if (s.pos.roomName !== resolved.centerRoom) continue;
      if (s.structureType === "controller" || s.structureType === "extractor") continue;
      if (s.structureType === "rampart" || s.structureType === "constructedWall") continue;
      structures.push({ type: s.structureType, x: s.pos.x, y: s.pos.y });
    }
    for (const cs of Object.values(world.constructionSites)) {
      if (cs.pos.roomName !== resolved.centerRoom) continue;
      if (cs.structureType === "rampart" || cs.structureType === "constructedWall") continue;
      structures.push({ type: cs.structureType, x: cs.pos.x, y: cs.pos.y });
    }
  }

  const stamp: BaseStampFile = {
    room: opts.mapId,
    rcl: opts.rcl,
    structures,
    meta: {
      source: "plan-base",
      ticks,
      seed,
      ...(opts.hook ? { hook: opts.hook } : {}),
    },
  };

  const outAbs = resolve(opts.outPath);
  mkdirSync(dirname(outAbs), { recursive: true });
  writeFileSync(outAbs, JSON.stringify(stamp, null, 2), "utf8");
  return {
    outPath: outAbs,
    mapId: opts.mapId,
    centerRoom: resolved.centerRoom,
    rcl: opts.rcl,
    ticksRun: ticks,
    structuresCount: structures.length,
    stamp,
  };
}
