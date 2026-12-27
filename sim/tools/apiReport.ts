// sim/tools/apiReport.ts — Opt-in Proxy-based API coverage report (Section 6.1(5)).
// Zero overhead in normal runs: Proxies are created only when explicitly passed to createScreepsRealm.

import { createFactionState, createWorldState } from "../engine/worldState.ts";
import { resolveTick } from "../engine/tickResolver.ts";
import { generate3x3FromCenterBlueprint, generateStandardRoom, loadRoomBlueprint } from "../maps/mapGenerator.ts";
import { FastRealmDriver, VmSandboxDriver, type BotDriver } from "../runtime/botDrivers.ts";
import type { ApiTrackerLike, CpuMode } from "../engine/apiFactory.ts";

export interface ApiAccessEntry {
  target: string;
  member: string;
  kind: "missing" | "stub";
  count: number;
  firstStackLine: string;
}

export const STUB_MEMBERS: Record<string, Set<string>> = {
  "Game.cpu": new Set(["halt", "setShardLimits", "unlock"]),
  "Game.market": new Set(["getHistory"]),
  InterShardMemory: new Set(["getRemote"]),
};

const IGNORED_PROPS = new Set([
  "toJSON",
  "toString",
  "valueOf",
  "constructor",
  "then",
  "inspect",
  "__esModule",
  "$$typeof",
  "prototype",
]);

function extractFirstBotStackLine(): string {
  const stack = new Error().stack ?? "";
  const lines = stack.split("\n").slice(1);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (
      line.includes("apiReport.ts") ||
      line.includes("apiFactory.ts") ||
      line.includes("node:internal") ||
      line.includes("internal/")
    ) {
      continue;
    }
    return line;
  }
  return lines[0]?.trim() ?? "";
}

export class ApiReportTracker implements ApiTrackerLike {
  private entries = new Map<string, ApiAccessEntry>();
  private proxyCache = new WeakMap<object, object>();

  record(target: string, member: string, kind: "missing" | "stub"): void {
    const key = `${target}|${member}|${kind}`;
    const existing = this.entries.get(key);
    if (existing) {
      existing.count++;
      return;
    }
    this.entries.set(key, {
      target,
      member,
      kind,
      count: 1,
      firstStackLine: extractFirstBotStackLine(),
    });
  }

  wrap<T extends object>(obj: T, label: string): T {
    if (!obj || (typeof obj !== "object" && typeof obj !== "function")) return obj;
    const cached = this.proxyCache.get(obj);
    if (cached) return cached as T;

    const tracker = this;
    const stubs = STUB_MEMBERS[label];
    const proxy = new Proxy(obj, {
      get(target, prop, receiver) {
        if (typeof prop === "symbol" || IGNORED_PROPS.has(prop) || prop.startsWith("_")) {
          return Reflect.get(target, prop, receiver);
        }
        const has = prop in target;
        if (!has) {
          tracker.record(label, prop, "missing");
          return undefined;
        }
        if (stubs && stubs.has(prop)) {
          tracker.record(label, prop, "stub");
        }
        const value = Reflect.get(target, prop, receiver);
        if (value && typeof value === "object") {
          const desc = Reflect.getOwnPropertyDescriptor(target, prop);
          if (desc && desc.configurable === false && desc.writable === false) {
            return value;
          }
          if (value.constructor?.name === "RoomPosition") {
            return tracker.wrap(value, "RoomPosition");
          }
        }
        return value;
      },
    });
    this.proxyCache.set(obj, proxy);
    return proxy;
  }

  getEntries(): ApiAccessEntry[] {
    return Array.from(this.entries.values()).sort(
      (a, b) => b.count - a.count || a.target.localeCompare(b.target) || a.member.localeCompare(b.member),
    );
  }

  formatTable(): string {
    const rows = this.getEntries();
    if (rows.length === 0) {
      return "No missing or stubbed API accesses recorded.";
    }
    const header = [
      "TARGET".padEnd(18),
      "MEMBER".padEnd(26),
      "KIND".padEnd(8),
      "COUNT".padStart(6),
      "FIRST STACK LINE",
    ].join(" ");
    const sep = "-".repeat(Math.min(120, header.length + 24));
    const body = rows.map((r) =>
      [
        r.target.padEnd(18),
        r.member.padEnd(26),
        r.kind.padEnd(8),
        String(r.count).padStart(6),
        r.firstStackLine,
      ].join(" "),
    );
    return [header, sep, ...body].join("\n");
  }
}

export interface ApiReportAchievements {
  creepsSpawned: number;
  energyHarvested: number;
  controllerLevel: number;
  controllerProgress: number;
  roomsEntered: number;
  roomsEnteredList: string[];
}

export interface ApiReportResult {
  botPath: string;
  ticksRun: number;
  seed: number;
  entries: ApiAccessEntry[];
  botErrors: Array<{ tick: number; message: string; stack?: string }>;
  achievements: ApiReportAchievements;
  table: string;
}

export function runApiReport(opts: {
  botPath: string;
  ticks?: number;
  seed?: number;
  roomName?: string;
  rcl?: number;
  cpuMode?: CpuMode;
  mode?: "fast" | "vm";
}): ApiReportResult {
  const ticks = opts.ticks ?? 20;
  const seed = opts.seed ?? 42;
  const roomName = opts.roomName ?? "W2N2";
  const rcl = opts.rcl ?? 4;
  const mode = opts.mode ?? "vm";
  const tracker = new ApiReportTracker();

  const world = createWorldState(seed, { enableInvaders: false, enableKeepers: false });
  world.factions["blue"] = createFactionState("blue", "Bot");
  const sector = generate3x3FromCenterBlueprint(generateStandardRoom(roomName, seed, "blue", rcl), seed);
  for (const bp of sector) loadRoomBlueprint(world, bp);

  const driver: BotDriver =
    mode === "fast"
      ? new FastRealmDriver({
          factionId: "blue",
          botPath: opts.botPath,
          world,
          quiet: true,
          cpuMode: opts.cpuMode ?? "model",
          apiTracker: tracker,
        })
      : new VmSandboxDriver({
          factionId: "blue",
          botPath: opts.botPath,
          world,
          quiet: true,
          cpuMode: opts.cpuMode ?? "model",
          apiTracker: tracker,
        });

  const roomsEnteredSet = new Set<string>();
  try {
    for (let t = 0; t < ticks; t++) {
      driver.runTick(world);
      resolveTick(world);
      for (const c of Object.values(world.creeps)) {
        if (c.ownerId === "blue") roomsEnteredSet.add(c.pos.roomName);
      }
    }
  } finally {
    driver.dispose?.();
  }

  const faction = world.factions["blue"];
  const homeCtrl = Object.values(world.structures).find(
    (s) => s.structureType === "controller" && s.pos.roomName === roomName,
  );
  const roomsEnteredList = Array.from(roomsEnteredSet).sort();
  const achievements: ApiReportAchievements = {
    creepsSpawned: faction.ledger.creepsSpawned,
    energyHarvested: faction.ledger.energyHarvested,
    controllerLevel: homeCtrl?.level ?? 0,
    controllerProgress: homeCtrl?.progress ?? 0,
    roomsEntered: roomsEnteredList.length,
    roomsEnteredList,
  };

  const entries = tracker.getEntries();
  return {
    botPath: opts.botPath,
    ticksRun: ticks,
    seed,
    entries,
    botErrors: faction.botErrors,
    achievements,
    table: tracker.formatTable(),
  };
}
