// sim/referee/rulesCatalog.ts — Canonical list of every rule row in the Sim Lab rules matrix (3.1–3.8).
// Single source of truth consumed by `npm run sim -- rules` and `sim/referee/exclusions.ts`.

export type RuleState = "done" | "partial" | "excluded" | "missing";

export interface RuleCatalogEntry {
  id: string;
  section: string;
  state: RuleState;
  summary: string;
  phase?: "Should" | "Later";
  note?: string;
}

export const RULES_CATALOG: readonly RuleCatalogEntry[] = [
  // 3.1 Combat
  { id: "C1", section: "3.1 Combat", state: "done", summary: "Melee hit-back applies automatically; rampart shields attacker from hit-back" },
  { id: "C2", section: "3.1 Combat", state: "done", summary: "Any rampart (including hostile public) shields creep from melee, ranged, and tower" },
  { id: "C3", section: "3.1 Combat", state: "done", summary: "Tower linear falloff across range 5 (600) to range 20 (150)" },
  { id: "C4", section: "3.1 Combat", state: "done", summary: "Simultaneous damage and heal nets overkill before clamping to 0" },
  { id: "C5", section: "3.1 Combat", state: "done", summary: "rangedMassAttack splash hits hostile owned structures and skips rampart-covered tiles" },
  { id: "C6", section: "3.1 Combat", state: "done", summary: "Boost multipliers apply across build, repair, upgrade, combat, carry, fatigue, and tough" },
  { id: "C7", section: "3.1 Combat", state: "done", summary: "Safe mode enforces upgradeBlocked, global single-room guard, and blocks hostile heal" },
  { id: "C8", section: "3.1 Combat", state: "done", summary: "Nuke launch, pretick, 10M/5M splash, rampart overflow, fortify bypass, wipe, safeMode cancel, and same-tick build skip" },

  // 3.2 Movement and room borders
  { id: "M1", section: "3.2 Movement", state: "done", summary: "Stepping onto exit tile transitions immediately to adjacent room next tick" },
  { id: "M2", section: "3.2 Movement", state: "done", summary: "Idle creep on exit tile bounces back next tick and increments borderBounces" },
  { id: "M3", section: "3.2 Movement", state: "done", summary: "Stepping from inner tile onto exit tile leaves fatigue at 0" },
  { id: "M4", section: "3.2 Movement", state: "done", summary: "Fatigue accrual on plain/swamp/road and boosted MOVE decay" },
  { id: "M5", section: "3.2 Movement", state: "done", summary: "Contested destination priority: swap > queued behind > pulled/puller > moves/weight" },
  { id: "M6", section: "3.2 Movement", state: "done", summary: "Transitive line block fails all; cycle/ring of movers all succeed" },
  { id: "M7", section: "3.2 Movement", state: "done", summary: "Own non-walkable site blocks; own road site and hostile sites do not" },
  { id: "M8", section: "3.2 Movement", state: "done", summary: "Pull transfers fatigue to puller and pulls 0-MOVE creep across room borders" },
  { id: "M9", section: "3.2 Movement", state: "done", summary: "Spawn waits when birth ring is blocked and retries next tick" },

  // 3.3 PathFinder & Game.map
  { id: "P1", section: "3.3 PathFinder", state: "done", summary: "Blocked room via roomCallback=false consumes no maxRooms slot" },
  { id: "P2", section: "3.3 PathFinder", state: "done", summary: "Default plain/swamp costs and CostMatrix overrides (1..254 overrides terrain/wall, 255 blocks, 0 preserves terrain) verified on native & fallback" },
  { id: "P3", section: "3.3 PathFinder", state: "done", summary: "Border crossings enforce orthogonal steps (no diagonal room-border clip or edge walk) verified on native & fallback" },
  { id: "P4", section: "3.3 PathFinder", state: "done", summary: "incomplete/maxOps/maxCost/flee and cross-instance native terrain cache isolation verified on native & fallback" },
  { id: "P5", section: "3.3 PathFinder", state: "done", summary: "moveTo returns ERR_NO_BODYPART, ERR_TIRED, avoids shut ramparts, caches reusePath" },
  { id: "P6", section: "3.3 PathFinder", state: "done", summary: "Game.map helpers (describeExits, findExit, findRoute, getRoomLinearDistance continuous, getRoomTerrain, getTerrainAt, getRoomStatus, isRoomAvailable, getWorldSize, hasTerminalConnection, visual)" },

  // 3.4 Structures, decay and limits
  { id: "S1", section: "3.4 Structures", state: "done", summary: "Rampart decay timing, hitsMax sync, PWR_SHIELD skip/expire, and new-rampart timer" },
  { id: "S2", section: "3.4 Structures", state: "done", summary: "rampart.setPublic runs in Stage 1 intents.users order matching processor.js" },
  { id: "S3", section: "3.4 Structures", state: "done", summary: "Road/container decay timers, swamp/wall scaling, wearout after decay, and container drop" },
  { id: "S4", section: "3.4 Structures", state: "done", summary: "createConstructionSite enforces MAX_CONSTRUCTION_SITES, CONTROLLER_STRUCTURES, exits, walls, and overlap" },
  { id: "S5", section: "3.4 Structures", state: "done", summary: "Downgrade deactivates farthest structures by Chebyshev distance excluding inactive spawns/extensions" },
  { id: "S6", section: "3.4 Structures", state: "done", summary: "Source/mineral regen timers, PWR_DISRUPT_SOURCE, PWR_REGEN_SOURCE/MINERAL, pre-reroll density, extractor cooldown" },
  { id: "S7", section: "3.4 Structures", state: "done", summary: "Tombstone body energy refund, boost drop, container priority, and decay ordering" },
  { id: "S8", section: "3.4 Structures", state: "done", summary: "Market orders/deals, factory levels/operate, observer vision/operate, powerSpawn/GPL, and PowerCreep lifecycle" },

  // 3.5 Spawning, controllers, creeps' lives
  { id: "L1", section: "3.5 Lifecycle", state: "done", summary: "spawnCreep energyStructures ordering/dedupe, renewCreep boost stripping + excess drop, recycleCreep" },
  { id: "L2", section: "3.5 Lifecycle", state: "done", summary: "CLAIM creep 600t TTL at birth and non-renewable rejection in API and tickResolver" },
  { id: "L3", section: "3.5 Lifecycle", state: "done", summary: "RCL 8 controller caps upgrading at 15 energy per controller per tick total" },
  { id: "L4", section: "3.5 Lifecycle", state: "done", summary: "Downgrade retains 90% progress; attackController blocks safe mode and upgrading" },
  { id: "L5", section: "3.5 Lifecycle", state: "done", summary: "reserveController early-returns at 5000 without clamping; claimController enforces GCL" },
  { id: "L6", section: "3.5 Lifecycle", state: "done", summary: "Mutually exclusive creep action priority matrix matches creeps/intents.js" },

  // 3.6 Invaders, Source Keepers, strongholds & neutral features
  { id: "N1", section: "3.6 NPCs", state: "done", summary: "Source Keeper pretick AI picks lowest-HP melee, RMA when massDamage > 13, else ranged" },
  { id: "N2", section: "3.6 NPCs", state: "done", summary: "Keeper lair starts exact 299-tick countdown on first damage and alternates keeper bodies" },
  { id: "N3", section: "3.6 NPCs", state: "done", summary: "Invader raid generator matches body choice, raid size bounds, SK rooms, and energy trigger" },
  { id: "N4", section: "3.6 NPCs", state: "done", summary: "Level 0 Invader core reserves unowned controller each tick up to CONTROLLER_RESERVE_MAX" },
  { id: "N5", section: "3.6 NPCs", state: "done", summary: "Strongholds levels 1-5 templates, deploy/collapse timers, spawning, tower refill, coreRewards ruin" },
  { id: "N6", section: "3.6 NPCs", state: "done", summary: "Power bank hit-back/ruin/decay, deposit cooldown/decay reset, portal teleport & wall cleanup" },

  // 3.7 CPU and Memory
  { id: "U1", section: "3.7 CPU/Mem", state: "done", summary: "10 accepted move orders charge exactly 2.0 Game CPU in model mode" },
  { id: "U2", section: "3.7 CPU/Mem", state: "done", summary: "Watchdog stops infinite loops, adapts batch size, and blocks orders after tickLimit" },
  { id: "U3", section: "3.7 CPU/Mem", state: "done", summary: "Global survives ticks and resets on forced global reset while Memory persists" },
  { id: "U4", section: "3.7 CPU/Mem", state: "done", summary: "Console output, uncaught errors (tick+stack), and Game.notify are captured" },

  // 3.8 Scope (what is and is not simulated)
  { id: "X1", section: "3.8 Scope", state: "partial", summary: "Power creep abilities: 19 Operator powers accepted and 17 resolved/fuzzed; PWR_OPERATE_LAB bonus and PWR_DISRUPT_TERMINAL blocking are not applied" },
  { id: "X2", section: "3.8 Scope", state: "done", summary: "Factory levels: levels 1-5 set by PWR_OPERATE_FACTORY, commodity recipes, store caps, and cooldowns are simulated" },
  { id: "X3", section: "3.8 Scope", state: "partial", summary: "Market orders and deals: player/NPC orders, deals, fees, credits, and transaction logs work; getHistory(), live price ticks, and inter-shard token orders are not simulated" },
  { id: "X4", section: "3.8 Scope", state: "partial", summary: "Deposits: harvesting, exhaustion cooldown scaling, and decay reset work for placed/imported deposits; automatic highway deposit spawning is not simulated" },
  { id: "X5", section: "3.8 Scope", state: "partial", summary: "Strongholds: levels 1-5 templates, deploy/collapse timers, defenders, tower refill, and coreRewards work when placed/spawned; automatic sector spawning is not simulated" },
  { id: "X6", section: "3.8 Scope", state: "missing", summary: "Inter-shard portals: intra-shard portals work, but inter-shard portals, cross-shard travel, and InterShardMemory.getRemote() are not simulated" },
];

export interface RulesSummaryResult {
  counts: {
    total: number;
    done: number;
    partial: number;
    excluded: number;
    missing: number;
  };
  filter: RuleState | null;
  rules: RuleCatalogEntry[];
}

export function getRulesSummary(stateFilter?: RuleState): RulesSummaryResult {
  const counts = {
    total: RULES_CATALOG.length,
    done: 0,
    partial: 0,
    excluded: 0,
    missing: 0,
  };
  for (const r of RULES_CATALOG) {
    counts[r.state]++;
  }
  const rules = stateFilter
    ? RULES_CATALOG.filter((r) => r.state === stateFilter)
    : RULES_CATALOG.slice();
  return {
    counts,
    filter: stateFilter ?? null,
    rules,
  };
}

export function formatRulesTable(stateFilter?: RuleState): string {
  const res = getRulesSummary(stateFilter);
  const lines: string[] = [
    `Rules: total=${res.counts.total} done=${res.counts.done} partial=${res.counts.partial} excluded=${res.counts.excluded} missing=${res.counts.missing}` +
      (res.filter ? ` (filter: ${res.filter})` : ""),
  ];
  for (const r of res.rules) {
    lines.push(`${r.id.padEnd(3)} ${r.state.padEnd(8)} [${r.section}] ${r.summary}`);
  }
  return lines.join("\n");
}
