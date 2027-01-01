// sim/scenarios/measures.ts — Authoritative measure registry, strict validator, and extractor.

import type { MatchResult } from "../runner/matchRunner.ts";
import { findNearestName } from "./validation.ts";

export interface MeasureDefinition {
  name: string;
  aliases?: string[];
  path: string;
  description: string;
}

export interface SeatMeasureField {
  field: string;
  description: string;
}

export const MEASURE_DEFINITIONS: ReadonlyArray<MeasureDefinition> = [
  { name: "winner", path: "winner", description: "Winning seat id (or 'draw' / 'invalid')." },
  { name: "outcome", path: "outcome", description: "Match outcome classification (e.g. 'held', 'core_lost', 'completed')." },
  { name: "terminationReason", aliases: ["termination_reason"], path: "terminationReason", description: "Specific condition that ended the match." },
  { name: "ticksRun", aliases: ["ticks_run"], path: "ticksRun", description: "Number of simulation ticks executed in this run." },
  { name: "startTick", aliases: ["start_tick"], path: "startTick", description: "Initial Game.time tick at which the simulation started." },
  { name: "stateHash", aliases: ["state_hash"], path: "stateHash", description: "Deterministic SHA-256 hash of final world state, Memory, and RNG states." },
  { name: "roomsLoaded", aliases: ["rooms_loaded"], path: "roomsLoaded", description: "Total number of rooms loaded into the simulation world." },
  { name: "roomsLoadedNames", aliases: ["rooms_loaded_names"], path: "roomsLoadedNames", description: "Sorted list of room names loaded into the simulation world." },
  { name: "rclReached", aliases: ["rcl_reached"], path: "rclReached", description: "Highest controller level reached by the primary (blue) seat." },
  { name: "rclProgress", aliases: ["rcl_progress"], path: "rclProgress", description: "Controller progress at the primary seat's highest RCL." },
  { name: "blueEnergyHarvested", aliases: ["blue_energy_harvested"], path: "blueEnergyHarvested", description: "Total energy harvested by the primary seat." },
  { name: "ownEnergyHarvested", aliases: ["own_energy_harvested"], path: "ownEnergyHarvested", description: "Energy harvested in the primary seat's owned rooms." },
  { name: "remoteEnergyHarvested", aliases: ["remote_energy_harvested"], path: "remoteEnergyHarvested", description: "Energy harvested in non-owned (remote) rooms by the primary seat." },
  { name: "remoteEnergyDelivered", aliases: ["remote_energy_delivered"], path: "remoteEnergyDelivered", description: "Energy delivered by scripted remote income rules." },
  { name: "blueMineralsHarvested", aliases: ["blue_minerals_harvested"], path: "blueMineralsHarvested", description: "Total minerals harvested by the primary seat." },
  { name: "blueBodyCost", aliases: ["blue_body_cost"], path: "blueBodyCost", description: "Total creep body energy cost spawned for the primary seat." },
  { name: "blueBoostCost", aliases: ["blue_boost_cost"], path: "blueBoostCost", description: "Total boost mineral units consumed by the primary seat." },
  { name: "blueTowerEnergy", aliases: ["blue_tower_energy"], path: "blueTowerEnergy", description: "Total tower energy spent by the primary seat (attack + heal + repair)." },
  { name: "blueTowerAttackEnergy", aliases: ["blue_tower_attack_energy"], path: "blueTowerAttackEnergy", description: "Tower energy spent by the primary seat on attack actions." },
  { name: "blueTowerHealEnergy", aliases: ["blue_tower_heal_energy"], path: "blueTowerHealEnergy", description: "Tower energy spent by the primary seat on heal actions." },
  { name: "blueTowerRepairEnergy", aliases: ["blue_tower_repair_energy"], path: "blueTowerRepairEnergy", description: "Tower energy spent by the primary seat on repair actions." },
  { name: "blueRepairEnergy", aliases: ["blue_repair_energy"], path: "blueRepairEnergy", description: "Total energy spent repairing structures (creeps + towers) by the primary seat." },
  { name: "blueDamageDealt", aliases: ["blue_damage_dealt"], path: "blueDamageDealt", description: "Total damage dealt to creeps and structures by the primary seat." },
  { name: "blueDamageTaken", aliases: ["blue_damage_taken"], path: "blueDamageTaken", description: "Total damage taken by creeps and structures of the primary seat." },
  { name: "blueHealingDone", aliases: ["blue_healing_done"], path: "blueHealingDone", description: "Total healing applied by the primary seat." },
  { name: "blueStructuresLost", aliases: ["blue_structures_lost"], path: "blueStructuresLost", description: "Number of structures lost by the primary seat." },
  { name: "redBodyCost", aliases: ["red_body_cost"], path: "redBodyCost", description: "Total creep body energy cost spawned for the primary attacker seat." },
  { name: "redDamageDealt", aliases: ["red_damage_dealt"], path: "redDamageDealt", description: "Total damage dealt by the primary attacker seat." },
  { name: "borderBounces", aliases: ["border_bounces"], path: "borderBounces", description: "Number of unintended room-border bounce events for the primary seat." },
  { name: "spawnBusyTicks", aliases: ["spawn_busy_ticks"], path: "spawnBusyTicks", description: "Total spawn-ticks spent actively spawning creeps for the primary seat." },
  { name: "ordersCount", aliases: ["orders_count"], path: "ordersCount", description: "Total resolved intents submitted by the primary seat." },
  { name: "memoryBytesLast", aliases: ["memory_bytes_last"], path: "memoryBytesLast", description: "Final serialized Memory size in bytes for the primary seat." },
  { name: "netEfficiencyScore", aliases: ["net_efficiency_score"], path: "netEfficiencyScore", description: "Goal-specific composite efficiency score." },
  { name: "avgModelCpu", aliases: ["avg_model_cpu"], path: "avgModelCpu", description: "Average modeled Screeps CPU per tick for the primary seat." },
  { name: "avgWallMs", aliases: ["avg_wall_ms"], path: "avgWallMs", description: "Average JS wall-clock milliseconds per tick for the primary seat." },
  { name: "avgCpuMs", aliases: ["avg_cpu_ms"], path: "avgCpuMs", description: "Average active CPU per tick (model or wall depending on cpuMode)." },
  { name: "p95CpuMs", aliases: ["p95_cpu_ms"], path: "p95CpuMs", description: "95th percentile active CPU per tick for the primary seat." },
  { name: "worstCpuMs", aliases: ["worst_cpu_ms"], path: "worstCpuMs", description: "Worst (maximum) single-tick active CPU for the primary seat." },
  { name: "ticksPerSec", aliases: ["ticks_per_sec"], path: "ticksPerSec", description: "Wall-clock simulation throughput in ticks per second." },
  { name: "botErrorsCount", aliases: ["bot_errors_count"], path: "botErrors.length", description: "Total runtime errors thrown by bots during the match." },
  { name: "ruleDiffsCount", aliases: ["rule_diffs_count"], path: "ruleDiffsCount", description: "Total fast-vs-reference engine differences observed under --shadow." },
  { name: "containmentLevel", aliases: ["containment_level"], path: "containmentLevel", description: "Execution/OS containment level used for the match (always populated: OS isolation string, 'vm context only', 'fast, shared context', or 'scripted only')." },
  { name: "opponents", path: "opponents", description: "Map of opponent seat ids to resolved repository/commit/sha256 metadata." },
  { name: "breachTick", aliases: ["breach_tick"], path: "breachTick", description: "First tick a hostile entered the defender interior or broke a core structure (null if held)." },
  { name: "firstLineRampartLostTick", aliases: ["first_line_rampart_lost_tick"], path: "firstLineRampartLostTick", description: "First tick an initial perimeter rampart in the defender room was destroyed." },
  { name: "firstRampartLostTick", aliases: ["first_rampart_lost_tick"], path: "firstLineRampartLostTick", description: "Alias for firstLineRampartLostTick." },
  { name: "coreLostTick", aliases: ["core_lost_tick"], path: "coreLostTick", description: "First tick any spawn, storage, or terminal was lost by the defender." },
  { name: "firstCoreLostType", aliases: ["first_core_lost_type"], path: "firstCoreLostType", description: "Structure type of the first core structure lost ('spawn', 'storage', or 'terminal')." },
  { name: "spawnLostTick", aliases: ["spawn_lost_tick"], path: "spawnLostTick", description: "First tick any defender spawn was destroyed." },
  { name: "allSpawnsLostTick", aliases: ["all_spawns_lost_tick"], path: "allSpawnsLostTick", description: "Tick when the defender's last spawn was destroyed." },
  { name: "storageLostTick", aliases: ["storage_lost_tick"], path: "storageLostTick", description: "First tick a defender storage was destroyed." },
  { name: "terminalLostTick", aliases: ["terminal_lost_tick"], path: "terminalLostTick", description: "First tick a defender terminal was destroyed." },
  { name: "lastTowerLostTick", aliases: ["last_tower_lost_tick"], path: "lastTowerLostTick", description: "Tick when the defender's last tower was destroyed." },
  { name: "lowestRampartHits", aliases: ["lowest_rampart_hits"], path: "lowestRampartHits", description: "Lowest hits observed across defender ramparts (0 if any lost)." },
  { name: "lowestLineRampartHits", aliases: ["lowest_line_rampart_hits"], path: "lowestLineRampartHits", description: "Lowest hits among initial defender-room ramparts (0 if any lost)." },
  { name: "lowestBuiltRampartHits", aliases: ["lowest_built_rampart_hits"], path: "lowestBuiltRampartHits", description: "Lowest hits among ramparts built during the match." },
  { name: "spawnEnergySpent", aliases: ["spawn_energy_spent"], path: "spawnEnergySpent", description: "Energy spent spawning new creeps after tick 0 by the primary seat." },
  { name: "safeModesUsed", aliases: ["safe_modes_used"], path: "safeModesUsed", description: "Number of safe modes activated by the defender." },
  { name: "safeModeTicks", aliases: ["safe_mode_ticks"], path: "safeModeTicks", description: "Total ticks spent in active safe mode by the defender." },
  { name: "attackerLosses", aliases: ["attacker_losses"], path: "attackerLosses", description: "Total hostile (non-NPC) creeps lost from all causes (killed + expired + recycled)." },
  { name: "entryRank", aliases: ["entry_rank"], path: "entryRank", description: "Weak-point rank chosen for the primary attackPlan entry." },
  { name: "entryX", aliases: ["entry_x"], path: "entryX", description: "Target X tile chosen for the primary attackPlan entry." },
  { name: "entryY", aliases: ["entry_y"], path: "entryY", description: "Target Y tile chosen for the primary attackPlan entry." },
  { name: "entryReason", aliases: ["entry_reason"], path: "entryReason", description: "Reason string explaining the primary attackPlan entry." },
  { name: "secondaryEntryRank", aliases: ["secondary_entry_rank"], path: "secondaryEntryRank", description: "Weak-point rank for the second entry in dual-squad plans." },
  { name: "secondaryEntryX", aliases: ["secondary_entry_x"], path: "secondaryEntryX", description: "Target X tile for the second entry in dual-squad plans." },
  { name: "secondaryEntryY", aliases: ["secondary_entry_y"], path: "secondaryEntryY", description: "Target Y tile for the second entry in dual-squad plans." },
  { name: "secondaryEntryReason", aliases: ["secondary_entry_reason"], path: "secondaryEntryReason", description: "Reason string for the second entry in dual-squad plans." },
  { name: "controllerDowngradeDelta", aliases: ["controller_downgrade_delta"], path: "controllerDowngradeDelta", description: "Extra controller downgrade timer lost beyond natural tick decay." },
  { name: "controllerUpgradeBlocked", aliases: ["controller_upgrade_blocked"], path: "controllerUpgradeBlocked", description: "Remaining controller upgradeBlocked ticks at match end." },
  { name: "firstLostTickByType", aliases: ["first_lost_tick_by_type"], path: "firstLostTickByType", description: "Map of structure type to first tick one owned by the primary seat was destroyed." },
  { name: "finalStorageEnergy", aliases: ["final_storage_energy"], path: "finalStorageEnergy", description: "Total energy in sampled defender room storage structures at match end." },
  { name: "finalSpawnEnergy", aliases: ["final_spawn_energy"], path: "finalSpawnEnergy", description: "Total energy in sampled defender room spawn structures at match end." },
  { name: "finalTowerEnergy", aliases: ["final_tower_energy"], path: "finalTowerEnergy", description: "Total energy in sampled defender room tower structures at match end." },
  { name: "minStorageEnergy", aliases: ["min_storage_energy"], path: "minStorageEnergy", description: "Minimum total storage energy observed across sampled defender rooms (null if none)." },
  { name: "minSpawnEnergy", aliases: ["min_spawn_energy"], path: "minSpawnEnergy", description: "Minimum total spawn energy observed across sampled defender rooms (null if none)." },
  { name: "minTowerEnergy", aliases: ["min_tower_energy"], path: "minTowerEnergy", description: "Minimum total tower energy observed across sampled defender rooms (null if none)." },
  { name: "roomEconomy", aliases: ["room_economy"], path: "roomEconomy", description: "Per-room, per-seat periodic economy rows including active non-owned (remote) rooms (harvested, delivered, deliveredTo by spawn/extension/tower/storage/terminal/link, pickedUp, spawn, build, upgrade, repair, storage contents, creep count)." },
  { name: "cpuPeriods", aliases: ["cpu_periods"], path: "cpuPeriods", description: "Per-seat periodic CPU summary (mean, p95, worst, model/wall breakdowns, minBucket, tickLimitExceededTicks) per sample.every period." },
  { name: "samples", path: "samples", description: "Periodic tile hit, tile loss tick, room energy, room economy, and seat CPU time-series samples (when spec.sample is set)." },
];

export const KNOWN_MEASURES: Record<string, string> = {};
for (const def of MEASURE_DEFINITIONS) {
  KNOWN_MEASURES[def.name] = def.path;
  if (def.aliases) {
    for (const a of def.aliases) KNOWN_MEASURES[a] = def.path;
  }
}

export const SEAT_MEASURE_FIELDS: ReadonlyArray<SeatMeasureField> = [
  { field: "seatId", description: "Seat faction id." },
  { field: "username", description: "Seat username." },
  { field: "roomName", description: "Seat primary home room name." },
  { field: "ownedRooms", description: "Sorted list of rooms owned by this seat." },
  { field: "rclReached", description: "Highest controller level reached by this seat." },
  { field: "rclProgress", description: "Controller progress at this seat's highest RCL." },
  { field: "energyHarvested", description: "Total energy harvested by this seat." },
  { field: "ownEnergyHarvested", description: "Energy harvested in owned rooms by this seat." },
  { field: "remoteEnergyHarvested", description: "Energy harvested in remote rooms by this seat." },
  { field: "mineralsHarvested", description: "Total minerals harvested by this seat." },
  { field: "damageDealt", description: "Total damage dealt (creeps + structures) by this seat." },
  { field: "damageDealtCreeps", description: "Damage dealt to creeps by this seat." },
  { field: "damageDealtStructures", description: "Damage dealt to structures by this seat." },
  { field: "damageTaken", description: "Total damage taken by this seat's creeps and structures." },
  { field: "healingDone", description: "Total healing applied by this seat." },
  { field: "towerEnergySpent", description: "Total tower energy spent by this seat (attack + heal + repair)." },
  { field: "towerAttackEnergy", description: "Tower energy spent by this seat on attack actions." },
  { field: "towerHealEnergy", description: "Tower energy spent by this seat on heal actions." },
  { field: "towerRepairEnergy", description: "Tower energy spent by this seat on repair actions." },
  { field: "repairEnergySpent", description: "Total repair energy spent (creeps + towers) by this seat." },
  { field: "creepBodyEnergyCost", description: "Total creep body energy cost spawned for this seat." },
  { field: "creepBoostMineralCost", description: "Total boost mineral units used by this seat." },
  { field: "creepSpawnEnergySpent", description: "Energy spent spawning new creeps after tick 0 by this seat." },
  { field: "creepsSpawned", description: "Total creeps spawned for this seat." },
  { field: "creepsLost", description: "Total creeps lost by this seat (killed + expired + recycled)." },
  { field: "creepsKilled", description: "Creeps killed by combat damage or nuke for this seat." },
  { field: "creepsExpired", description: "Creeps lost to old age (TTL expiry) for this seat." },
  { field: "creepsRecycled", description: "Creeps recycled or withdrawn (suicide / recycleCreep) for this seat." },
  { field: "structuresLost", description: "Total structures lost by this seat." },
  { field: "firstLostTickByType", description: "Map of structure type to first tick one owned by this seat was destroyed." },
  { field: "lowestRampartHits", description: "Lowest hits across this seat's ramparts (0 if any lost)." },
  { field: "rampartsInitial", description: "Initial rampart count owned by this seat." },
  { field: "rampartsRemaining", description: "Remaining rampart count owned by this seat." },
  { field: "safeModesUsed", description: "Number of safe modes activated by this seat." },
  { field: "safeModeTicks", description: "Total ticks spent in safe mode by this seat." },
  { field: "spawnsInitial", description: "Initial spawn count owned by this seat." },
  { field: "spawnsRemaining", description: "Remaining spawn count owned by this seat." },
  { field: "coreLostTick", description: "First tick any spawn, storage, or terminal was lost by this seat." },
  { field: "firstCoreLostType", description: "Structure type of first core structure lost by this seat." },
  { field: "spawnLostTick", description: "First tick a spawn was destroyed for this seat." },
  { field: "allSpawnsLostTick", description: "Tick the last spawn was destroyed for this seat." },
  { field: "storageLostTick", description: "First tick storage was destroyed for this seat." },
  { field: "terminalLostTick", description: "First tick terminal was destroyed for this seat." },
  { field: "lastTowerLostTick", description: "Tick the last tower was destroyed for this seat." },
  { field: "breachTick", description: "First tick a hostile breached this seat's interior or core." },
  { field: "borderBounces", description: "Number of border-bounce events for this seat." },
  { field: "spawnBusyTicks", description: "Total spawn-ticks spent spawning for this seat." },
  { field: "ordersCount", description: "Total resolved intents submitted by this seat." },
  { field: "memoryBytesLast", description: "Final serialized Memory byte count for this seat." },
  { field: "avgModelCpu", description: "Average modeled CPU per tick for this seat." },
  { field: "p95ModelCpu", description: "95th percentile modeled CPU per tick for this seat." },
  { field: "worstModelCpu", description: "Worst single-tick modeled CPU for this seat." },
  { field: "avgWallMs", description: "Average JS wall-clock ms per tick for this seat." },
  { field: "p95WallMs", description: "95th percentile wall-clock ms per tick for this seat." },
  { field: "worstWallMs", description: "Worst single-tick wall-clock ms for this seat." },
  { field: "p95Cpu", description: "95th percentile active CPU per tick for this seat." },
  { field: "worstCpu", description: "Worst single-tick active CPU for this seat." },
  { field: "cpuLimit", description: "Configured per-tick CPU limit for this seat." },
  { field: "finalBucket", description: "CPU bucket value at match end for this seat." },
  { field: "minBucket", description: "Lowest CPU bucket value observed for this seat." },
  { field: "tickLimitExceededTicks", description: "Number of ticks where active CPU exceeded tickLimit." },
  { field: "botErrorsCount", description: "Total runtime errors thrown by this seat's bot." },
];

const SEAT_FIELD_SET = new Set(SEAT_MEASURE_FIELDS.map((s) => s.field));
const SEAT_CPU_FIELDS = new Set([
  "mode",
  "limit",
  "initialBucket",
  "finalBucket",
  "minBucket",
  "mean",
  "p95",
  "worst",
  "meanModel",
  "p95Model",
  "worstModel",
  "meanWall",
  "p95Wall",
  "worstWall",
  "tickLimitExceededTicks",
]);
const ATTACKER_SUPPLY_FIELDS = new Set(["energy", "bodyEnergy", "boostEnergy", "wavesSpawned", "creepsSpawned"]);
const DEFENDER_CPU_FIELDS = new Set(["mean", "p95", "worst", "avgModel", "p95Model", "maxModel", "avgWall", "p95Wall", "maxWall"]);
const SAMPLE_SECTIONS = new Set(["firstTileLostTick", "tileHits", "energyOverTime", "economyPeriods", "economyByRoom", "cpuPeriods", "cpuPeriodsBySeat"]);

function validateSingleMeasure(key: string, knownSeats?: ReadonlySet<string>): void {
  if (!key) {
    throw new Error("Empty measure name is not allowed. Run 'npm run sim -- measures' to list valid names.");
  }
  if (KNOWN_MEASURES[key]) return;

  const parts = key.split(".");
  if (parts.length === 1) {
    const nearest = findNearestName(key, Object.keys(KNOWN_MEASURES));
    throw new Error(
      `Unknown measure '${key}'.${nearest ? ` Did you mean '${nearest}'?` : ""} Run 'npm run sim -- measures' to list valid names.`,
    );
  }

  if (parts[0] === "seatStats") {
    if (parts.length < 3 || !parts[1] || !parts[2]) {
      throw new Error(
        `Invalid measure '${key}'. Expected 'seatStats.<seat>.<field>', 'seatStats.<seat>.cpu.<field>', 'seatStats.<seat>.structuresLostByType.<type>', or 'seatStats.<seat>.firstLostTickByType.<type>'.`,
      );
    }
    const seatId = parts[1];
    if (knownSeats && knownSeats.size > 0 && !knownSeats.has(seatId)) {
      const nearestSeat = findNearestName(seatId, knownSeats);
      throw new Error(
        `Unknown seat '${seatId}' in measure '${key}'.${nearestSeat ? ` Did you mean '${nearestSeat}'?` : ` Available seats: ${Array.from(knownSeats).join(", ")}`}`,
      );
    }
    const field = parts[2];
    if ((field === "structuresLostByType" || field === "firstLostTickByType") && parts.length === 4 && parts[3]) return;
    if (field === "cpu" && parts.length === 4 && SEAT_CPU_FIELDS.has(parts[3])) return;
    if (field === "cpu" && parts.length === 4) {
      const nearestCpu = findNearestName(parts[3] ?? "", SEAT_CPU_FIELDS);
      throw new Error(
        `Unknown CPU field '${parts[3]}' in measure '${key}'.${nearestCpu ? ` Did you mean 'seatStats.${seatId}.cpu.${nearestCpu}'?` : ""}`,
      );
    }
    if (parts.length === 3 && SEAT_FIELD_SET.has(field)) return;
    const nearestField = findNearestName(field, [...SEAT_FIELD_SET, "cpu"]);
    throw new Error(
      `Unknown seatStats field '${field}' in measure '${key}'.${nearestField ? ` Did you mean 'seatStats.${seatId}.${nearestField}'?` : ""} Run 'npm run sim -- measures' to list valid fields.`,
    );
  }

  if (parts[0] === "cpuBySeat") {
    if (parts.length !== 3 || !parts[1] || !parts[2]) {
      throw new Error(`Invalid measure '${key}'. Expected 'cpuBySeat.<seat>.<field>'.`);
    }
    const seatId = parts[1];
    if (knownSeats && knownSeats.size > 0 && !knownSeats.has(seatId)) {
      const nearestSeat = findNearestName(seatId, knownSeats);
      throw new Error(
        `Unknown seat '${seatId}' in measure '${key}'.${nearestSeat ? ` Did you mean '${nearestSeat}'?` : ` Available seats: ${Array.from(knownSeats).join(", ")}`}`,
      );
    }
    if (SEAT_CPU_FIELDS.has(parts[2])) return;
    const nearestCpu = findNearestName(parts[2], SEAT_CPU_FIELDS);
    throw new Error(
      `Unknown cpuBySeat field '${parts[2]}' in measure '${key}'.${nearestCpu ? ` Did you mean 'cpuBySeat.${seatId}.${nearestCpu}'?` : ""}`,
    );
  }

  if (parts[0] === "attackerSupplyCost") {
    if (parts.length === 2 && ATTACKER_SUPPLY_FIELDS.has(parts[1])) return;
    if (parts.length === 3 && parts[1] === "compounds" && parts[2]) return;
    const nearest = findNearestName(parts[1] ?? "", [...ATTACKER_SUPPLY_FIELDS, "compounds"]);
    throw new Error(
      `Unknown measure '${key}'.${nearest ? ` Did you mean 'attackerSupplyCost.${nearest}'?` : ""}`,
    );
  }

  if (parts[0] === "defenderCpu") {
    if (parts.length === 2 && DEFENDER_CPU_FIELDS.has(parts[1])) return;
    const nearest = findNearestName(parts[1] ?? "", DEFENDER_CPU_FIELDS);
    throw new Error(
      `Unknown measure '${key}'.${nearest ? ` Did you mean 'defenderCpu.${nearest}'?` : ""}`,
    );
  }

  if ((parts[0] === "structuresLostByType" || parts[0] === "firstLostTickByType") && parts.length === 2 && parts[1]) {
    return;
  }

  if (parts[0] === "samples") {
    if (parts.length === 2 && SAMPLE_SECTIONS.has(parts[1])) return;
    if (parts.length >= 3 && SAMPLE_SECTIONS.has(parts[1]) && parts.slice(2).join(".")) return;
    const nearest = findNearestName(parts[1] ?? "", SAMPLE_SECTIONS);
    throw new Error(
      `Unknown measure '${key}'.${nearest ? ` Did you mean 'samples.${nearest}'?` : " Expected samples.<firstTileLostTick|tileHits|energyOverTime|economyPeriods|economyByRoom|cpuPeriods|cpuPeriodsBySeat>[.<key>]."}`,
    );
  }

  const nearestRoot = findNearestName(parts[0], [
    ...Object.keys(KNOWN_MEASURES),
    "seatStats",
    "cpuBySeat",
    "attackerSupplyCost",
    "defenderCpu",
    "structuresLostByType",
    "firstLostTickByType",
    "samples",
  ]);
  throw new Error(
    `Unknown measure '${key}'.${nearestRoot ? ` Did you mean '${nearestRoot}'?` : ""} Run 'npm run sim -- measures' to list valid names.`,
  );
}

export function validateMeasureNames(
  measures: string[],
  opts?: { knownSeats?: Iterable<string> },
): void {
  const knownSeats = opts?.knownSeats ? new Set(opts.knownSeats) : undefined;
  for (const rawKey of measures) {
    validateSingleMeasure(String(rawKey).trim(), knownSeats);
  }
}

function getDotMetric(root: any, path: string): any {
  const parts = path.split(".");
  let cur: any = root;
  for (let i = 0; i < parts.length; i++) {
    if (cur == null || typeof cur !== "object") return undefined;
    // Support keys that themselves contain dots (e.g. "samples.tileHits.W2N2:25,25" or custom labels).
    if (!(parts[i] in cur) && i < parts.length - 1) {
      const rest = parts.slice(i).join(".");
      if (rest in cur) return cur[rest];
    }
    cur = cur[parts[i]];
  }
  return cur;
}

export function extractMeasures(result: MatchResult, measures: string[]): Record<string, any> {
  const trimmed = measures.map((m) => String(m).trim());
  const seatKeys = Object.keys(result.seatStats ?? {});
  validateMeasureNames(trimmed, { knownSeats: seatKeys.length > 0 ? seatKeys : undefined });
  const out: Record<string, any> = {};
  for (const key of trimmed) {
    const mapped = KNOWN_MEASURES[key] ?? key;
    const val = getDotMetric(result, mapped);
    out[key] = val === undefined ? null : val;
  }
  return out;
}

export function getMeasuresCatalog(): {
  measures: Array<{ name: string; aliases: string[]; description: string }>;
  seatFields: Array<{ name: string; description: string }>;
  nestedPatterns: Array<{ pattern: string; description: string }>;
} {
  return {
    measures: MEASURE_DEFINITIONS.map((m) => ({
      name: m.name,
      aliases: m.aliases ?? [],
      description: m.description,
    })),
    seatFields: SEAT_MEASURE_FIELDS.map((s) => ({
      name: `seatStats.<seat>.${s.field}`,
      description: s.description,
    })),
    nestedPatterns: [
      { pattern: "seatStats.<seat>.structuresLostByType.<type>", description: "Count of structures of <type> lost by <seat>." },
      { pattern: "seatStats.<seat>.firstLostTickByType.<type>", description: "First tick a structure of <type> owned by <seat> was lost." },
      { pattern: "structuresLostByType.<type>", description: "Count of structures of <type> lost by the primary seat." },
      { pattern: "firstLostTickByType.<type>", description: "First tick a structure of <type> owned by the primary seat was lost." },
      { pattern: "samples.firstTileLostTick.<tileKey>", description: "First tick a watched tile lost its structure (label or room:x,y)." },
      { pattern: "samples.tileHits.<tileKey>", description: "Array of {tick, hits} samples for a watched tile." },
      { pattern: "samples.energyOverTime.<roomName>", description: "Array of {tick, storage, terminal, spawns, extensions, towers} energy samples." },
      { pattern: "samples.economyPeriods", description: "Array of per-room periodic economy rows across all sampled rooms." },
      { pattern: "samples.economyByRoom.<roomName>", description: "Array of per-period economy rows for <roomName>." },
      { pattern: "attackerSupplyCost.<energy|bodyEnergy|boostEnergy|wavesSpawned|creepsSpawned>", description: "Wave/nuke attacker supply totals." },
      { pattern: "attackerSupplyCost.compounds.<resource>", description: "Compound amount used by scripted waves/nukes." },
      { pattern: "seatStats.<seat>.cpu.<field>", description: "Per-seat CPU summary (mode, limit, initialBucket, finalBucket, minBucket, mean, p95, worst, meanModel, p95Model, worstModel, meanWall, p95Wall, worstWall, tickLimitExceededTicks)." },
      { pattern: "cpuBySeat.<seat>.<field>", description: "Top-level alias for seatStats.<seat>.cpu.<field>." },
      { pattern: "defenderCpu.<mean|p95|worst|avgModel|p95Model|maxModel|avgWall|p95Wall|maxWall>", description: "Primary defender seat CPU summary stats." },
    ],
  };
}

export function formatMeasuresList(): string {
  const cat = getMeasuresCatalog();
  const lines: string[] = [];
  lines.push("Top-level measures:");
  const maxName = Math.max(...cat.measures.map((m) => m.name.length), 24);
  for (const m of cat.measures) {
    const aliasTxt = m.aliases.length > 0 ? ` (alias: ${m.aliases.join(", ")})` : "";
    lines.push(`  ${m.name.padEnd(maxName)}  ${m.description}${aliasTxt}`);
  }
  lines.push("");
  lines.push("Per-seat measures (replace <seat> with seat id, e.g. blue, red):");
  const maxSeat = Math.max(...cat.seatFields.map((s) => s.name.length), 36);
  for (const s of cat.seatFields) {
    lines.push(`  ${s.name.padEnd(maxSeat)}  ${s.description}`);
  }
  lines.push("");
  lines.push("Nested patterns:");
  for (const p of cat.nestedPatterns) {
    lines.push(`  ${p.pattern}`);
    lines.push(`    ${p.description}`);
  }
  return lines.join("\n");
}
