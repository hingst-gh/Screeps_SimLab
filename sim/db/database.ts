// sim/db/database.ts — Built-in node:sqlite analytics database for Screeps Sim Lab.

import { DatabaseSync } from "node:sqlite";
import { mkdirSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { RuleDiff } from "../referee/converter.ts";
import { createEmptyDeliveredBreakdown, type EnergyDeliveredBreakdown } from "../engine/worldState.ts";

export const DEFAULT_DB_PATH = resolve("sim/data/simlab.sqlite");

export interface ExperimentRow {
  id: number;
  name: string;
  suite: string;
  execution_mode: string;
  workers: number;
  config_json: string;
  created_at: string;
  summary_json: string | null;
}

export interface RunInsert {
  experiment_id: number;
  scenario_name: string;
  variant_label: string;
  room_name: string;
  seed: number;
  execution_mode: string;
  engine_mode: string;
  cpu_model_version: string;
  ticks_run: number;
  duration_ms: number;
  ticks_per_sec: number;
  bot_time_ms: number;
  engine_time_ms: number;
  winner: string;
  outcome: string;
  termination_reason: string;
  failure_diagnosis: string;
  blue_body_cost: number;
  blue_boost_cost: number;
  blue_tower_energy: number;
  blue_repair_energy: number;
  blue_energy_harvested: number;
  own_energy_harvested: number;
  remote_energy_harvested: number;
  blue_minerals_harvested: number;
  blue_damage_dealt: number;
  damage_taken: number;
  healing_done: number;
  blue_structures_lost: number;
  red_body_cost: number;
  red_damage_dealt: number;
  border_bounces: number;
  spawn_busy_ticks: number;
  orders_count: number;
  memory_bytes_last: number;
  net_efficiency_score: number;
  rcl_reached: number;
  rcl_progress: number;
  avg_cpu_ms: number;
  avg_model_cpu: number;
  avg_wall_ms: number;
  p95_cpu_ms: number;
  non_deterministic: number;
  pathfinder_fallback: number;
  rule_diffs_count: number;
  bot_console_json: string;
  bot_errors_json: string;
  notify_json: string;
  final_stats_json: string;
  breach_tick?: number | null;
  core_lost_tick?: number | null;
  lowest_rampart_hits?: number | null;
  spawn_energy_spent?: number;
  safe_modes_used?: number;
  attacker_losses?: number;
  attacker_cost_json?: string;
  defender_cpu_avg?: number;
  defender_cpu_max?: number;
  match_key?: string | null;
  map_id?: string | null;
  shape_tags_json?: string;
  is_holdout?: number;
  safe_mode_ticks?: number;
  first_rampart_lost_tick?: number | null;
  first_line_rampart_lost_tick?: number | null;
  lowest_line_rampart_hits?: number | null;
  lowest_built_rampart_hits?: number | null;
  entry_rank?: number | null;
  entry_x?: number | null;
  entry_y?: number | null;
  entry_reason?: string | null;
  secondary_entry_rank?: number | null;
  secondary_entry_x?: number | null;
  secondary_entry_y?: number | null;
  secondary_entry_reason?: string | null;
  first_core_lost_type?: string | null;
  spawn_lost_tick?: number | null;
  all_spawns_lost_tick?: number | null;
  storage_lost_tick?: number | null;
  terminal_lost_tick?: number | null;
  last_tower_lost_tick?: number | null;
  console_results_json?: string;
  bot_console_by_seat_json?: string;
  seat_stats_json?: string;
  scenario_json?: string | null;
}

const ALLOWED_SORT_COLS = new Set([
  "net_efficiency_score",
  "ticks_run",
  "duration_ms",
  "ticks_per_sec",
  "blue_body_cost",
  "blue_boost_cost",
  "blue_tower_energy",
  "blue_energy_harvested",
  "own_energy_harvested",
  "remote_energy_harvested",
  "blue_minerals_harvested",
  "blue_damage_dealt",
  "damage_taken",
  "healing_done",
  "blue_structures_lost",
  "border_bounces",
  "avg_cpu_ms",
  "avg_model_cpu",
  "avg_wall_ms",
  "p95_cpu_ms",
  "rcl_reached",
  "breach_tick",
  "core_lost_tick",
  "spawn_lost_tick",
  "all_spawns_lost_tick",
  "storage_lost_tick",
  "terminal_lost_tick",
  "last_tower_lost_tick",
  "entry_rank",
  "lowest_rampart_hits",
  "lowest_line_rampart_hits",
  "lowest_built_rampart_hits",
  "first_line_rampart_lost_tick",
  "spawn_energy_spent",
  "attacker_losses",
  "id",
]);

export class SimDatabase {
  private db: DatabaseSync;
  readonly dbPath: string;

  constructor(dbPath = DEFAULT_DB_PATH) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      const dir = dirname(dbPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    }
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS experiments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        suite TEXT NOT NULL,
        execution_mode TEXT NOT NULL,
        workers INTEGER NOT NULL,
        config_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        summary_json TEXT
      );

      CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        experiment_id INTEGER NOT NULL,
        scenario_name TEXT NOT NULL,
        variant_label TEXT NOT NULL,
        room_name TEXT NOT NULL,
        seed INTEGER NOT NULL,
        execution_mode TEXT NOT NULL,
        engine_mode TEXT NOT NULL DEFAULT 'fast',
        cpu_model_version TEXT NOT NULL DEFAULT '1.0.0',
        ticks_run INTEGER NOT NULL,
        duration_ms REAL NOT NULL,
        ticks_per_sec REAL NOT NULL DEFAULT 0,
        bot_time_ms REAL NOT NULL DEFAULT 0,
        engine_time_ms REAL NOT NULL DEFAULT 0,
        winner TEXT NOT NULL,
        outcome TEXT NOT NULL,
        termination_reason TEXT NOT NULL,
        failure_diagnosis TEXT NOT NULL,
        blue_body_cost INTEGER NOT NULL,
        blue_boost_cost INTEGER NOT NULL,
        blue_tower_energy INTEGER NOT NULL,
        blue_repair_energy INTEGER NOT NULL,
        blue_energy_harvested INTEGER NOT NULL,
        own_energy_harvested INTEGER NOT NULL DEFAULT 0,
        remote_energy_harvested INTEGER NOT NULL DEFAULT 0,
        blue_minerals_harvested INTEGER NOT NULL,
        blue_damage_dealt INTEGER NOT NULL,
        damage_taken INTEGER NOT NULL DEFAULT 0,
        healing_done INTEGER NOT NULL DEFAULT 0,
        blue_structures_lost INTEGER NOT NULL,
        red_body_cost INTEGER NOT NULL,
        red_damage_dealt INTEGER NOT NULL,
        border_bounces INTEGER NOT NULL DEFAULT 0,
        spawn_busy_ticks INTEGER NOT NULL DEFAULT 0,
        orders_count INTEGER NOT NULL DEFAULT 0,
        memory_bytes_last INTEGER NOT NULL DEFAULT 0,
        net_efficiency_score REAL NOT NULL,
        rcl_reached INTEGER NOT NULL,
        rcl_progress INTEGER NOT NULL DEFAULT 0,
        avg_cpu_ms REAL NOT NULL,
        avg_model_cpu REAL NOT NULL DEFAULT 0,
        avg_wall_ms REAL NOT NULL DEFAULT 0,
        p95_cpu_ms REAL NOT NULL,
        non_deterministic INTEGER NOT NULL DEFAULT 0,
        pathfinder_fallback INTEGER NOT NULL DEFAULT 0,
        rule_diffs_count INTEGER NOT NULL DEFAULT 0,
        bot_console_json TEXT NOT NULL DEFAULT '[]',
        bot_errors_json TEXT NOT NULL DEFAULT '[]',
        notify_json TEXT NOT NULL DEFAULT '[]',
        final_stats_json TEXT NOT NULL,
        breach_tick INTEGER,
        core_lost_tick INTEGER,
        lowest_rampart_hits INTEGER,
        spawn_energy_spent INTEGER NOT NULL DEFAULT 0,
        safe_modes_used INTEGER NOT NULL DEFAULT 0,
        attacker_losses INTEGER NOT NULL DEFAULT 0,
        attacker_cost_json TEXT NOT NULL DEFAULT '{}',
        defender_cpu_avg REAL NOT NULL DEFAULT 0,
        defender_cpu_max REAL NOT NULL DEFAULT 0,
        match_key TEXT,
        map_id TEXT,
        shape_tags_json TEXT NOT NULL DEFAULT '[]',
        is_holdout INTEGER NOT NULL DEFAULT 0,
        safe_mode_ticks INTEGER NOT NULL DEFAULT 0,
        first_rampart_lost_tick INTEGER,
        first_line_rampart_lost_tick INTEGER,
        lowest_line_rampart_hits INTEGER,
        lowest_built_rampart_hits INTEGER,
        entry_rank INTEGER,
        entry_x INTEGER,
        entry_y INTEGER,
        entry_reason TEXT,
        secondary_entry_rank INTEGER,
        secondary_entry_x INTEGER,
        secondary_entry_y INTEGER,
        secondary_entry_reason TEXT,
        first_core_lost_type TEXT,
        spawn_lost_tick INTEGER,
        all_spawns_lost_tick INTEGER,
        storage_lost_tick INTEGER,
        terminal_lost_tick INTEGER,
        last_tower_lost_tick INTEGER,
        console_results_json TEXT NOT NULL DEFAULT '[]',
        bot_console_by_seat_json TEXT NOT NULL DEFAULT '{}',
        seat_stats_json TEXT NOT NULL DEFAULT '{}',
        scenario_json TEXT,
        FOREIGN KEY (experiment_id) REFERENCES experiments(id)
      );

      CREATE TABLE IF NOT EXISTS rule_diffs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER NOT NULL,
        tick INTEGER NOT NULL,
        room_name TEXT NOT NULL,
        object_id TEXT NOT NULL,
        object_type TEXT NOT NULL,
        field TEXT NOT NULL,
        fast_value TEXT,
        ref_value TEXT,
        intents_json TEXT NOT NULL DEFAULT '[]',
        FOREIGN KEY (run_id) REFERENCES runs(id)
      );

      CREATE TABLE IF NOT EXISTS run_timeseries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER NOT NULL,
        tick INTEGER NOT NULL,
        metrics_json TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES runs(id)
      );

      CREATE TABLE IF NOT EXISTS snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER NOT NULL,
        tick INTEGER NOT NULL,
        room_name TEXT NOT NULL,
        label TEXT NOT NULL,
        png_path TEXT NOT NULL,
        svg_path TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES runs(id)
      );

      CREATE TABLE IF NOT EXISTS room_economy_periods (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER NOT NULL,
        room_name TEXT NOT NULL,
        seat_id TEXT NOT NULL DEFAULT '',
        owner_id TEXT NOT NULL,
        period_start INTEGER NOT NULL,
        period_end INTEGER NOT NULL,
        energy_harvested INTEGER NOT NULL,
        energy_delivered INTEGER NOT NULL DEFAULT 0,
        delivered_to_json TEXT NOT NULL DEFAULT '{}',
        energy_picked_up INTEGER NOT NULL DEFAULT 0,
        spawn_energy_spent INTEGER NOT NULL,
        build_energy_spent INTEGER NOT NULL,
        upgrade_energy_spent INTEGER NOT NULL,
        repair_energy_spent INTEGER NOT NULL,
        storage_energy INTEGER NOT NULL,
        storage_total INTEGER NOT NULL,
        storage_contents_json TEXT NOT NULL,
        creep_count INTEGER NOT NULL,
        FOREIGN KEY (run_id) REFERENCES runs(id)
      );

      CREATE INDEX IF NOT EXISTS idx_room_economy_run ON room_economy_periods(run_id, room_name, period_end);

      CREATE TABLE IF NOT EXISTS seat_cpu_periods (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER NOT NULL,
        seat_id TEXT NOT NULL,
        period_start INTEGER NOT NULL,
        period_end INTEGER NOT NULL,
        ticks INTEGER NOT NULL,
        mode TEXT NOT NULL,
        mean REAL NOT NULL,
        p95 REAL NOT NULL,
        worst REAL NOT NULL,
        mean_model REAL NOT NULL,
        p95_model REAL NOT NULL,
        worst_model REAL NOT NULL,
        mean_wall REAL NOT NULL,
        p95_wall REAL NOT NULL,
        worst_wall REAL NOT NULL,
        min_bucket INTEGER NOT NULL,
        tick_limit_exceeded_ticks INTEGER NOT NULL,
        FOREIGN KEY (run_id) REFERENCES runs(id)
      );

      CREATE INDEX IF NOT EXISTS idx_seat_cpu_periods_run ON seat_cpu_periods(run_id, seat_id, period_end);
    `);

    // Add columns safely if opening an older DB
    const existingCols = new Set(
      (this.db.prepare("PRAGMA table_info(runs)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    const additions: Array<[string, string]> = [
      ["engine_mode", "TEXT NOT NULL DEFAULT 'fast'"],
      ["cpu_model_version", "TEXT NOT NULL DEFAULT '1.0.0'"],
      ["ticks_per_sec", "REAL NOT NULL DEFAULT 0"],
      ["bot_time_ms", "REAL NOT NULL DEFAULT 0"],
      ["engine_time_ms", "REAL NOT NULL DEFAULT 0"],
      ["own_energy_harvested", "INTEGER NOT NULL DEFAULT 0"],
      ["remote_energy_harvested", "INTEGER NOT NULL DEFAULT 0"],
      ["damage_taken", "INTEGER NOT NULL DEFAULT 0"],
      ["healing_done", "INTEGER NOT NULL DEFAULT 0"],
      ["border_bounces", "INTEGER NOT NULL DEFAULT 0"],
      ["spawn_busy_ticks", "INTEGER NOT NULL DEFAULT 0"],
      ["orders_count", "INTEGER NOT NULL DEFAULT 0"],
      ["memory_bytes_last", "INTEGER NOT NULL DEFAULT 0"],
      ["rcl_progress", "INTEGER NOT NULL DEFAULT 0"],
      ["avg_model_cpu", "REAL NOT NULL DEFAULT 0"],
      ["avg_wall_ms", "REAL NOT NULL DEFAULT 0"],
      ["non_deterministic", "INTEGER NOT NULL DEFAULT 0"],
      ["pathfinder_fallback", "INTEGER NOT NULL DEFAULT 0"],
      ["rule_diffs_count", "INTEGER NOT NULL DEFAULT 0"],
      ["bot_console_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["bot_errors_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["notify_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["breach_tick", "INTEGER"],
      ["core_lost_tick", "INTEGER"],
      ["lowest_rampart_hits", "INTEGER"],
      ["spawn_energy_spent", "INTEGER NOT NULL DEFAULT 0"],
      ["safe_modes_used", "INTEGER NOT NULL DEFAULT 0"],
      ["attacker_losses", "INTEGER NOT NULL DEFAULT 0"],
      ["attacker_cost_json", "TEXT NOT NULL DEFAULT '{}'"],
      ["defender_cpu_avg", "REAL NOT NULL DEFAULT 0"],
      ["defender_cpu_max", "REAL NOT NULL DEFAULT 0"],
      ["match_key", "TEXT"],
      ["map_id", "TEXT"],
      ["shape_tags_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["is_holdout", "INTEGER NOT NULL DEFAULT 0"],
      ["safe_mode_ticks", "INTEGER NOT NULL DEFAULT 0"],
      ["first_rampart_lost_tick", "INTEGER"],
      ["first_line_rampart_lost_tick", "INTEGER"],
      ["lowest_line_rampart_hits", "INTEGER"],
      ["lowest_built_rampart_hits", "INTEGER"],
      ["entry_rank", "INTEGER"],
      ["entry_x", "INTEGER"],
      ["entry_y", "INTEGER"],
      ["entry_reason", "TEXT"],
      ["secondary_entry_rank", "INTEGER"],
      ["secondary_entry_x", "INTEGER"],
      ["secondary_entry_y", "INTEGER"],
      ["secondary_entry_reason", "TEXT"],
      ["first_core_lost_type", "TEXT"],
      ["spawn_lost_tick", "INTEGER"],
      ["all_spawns_lost_tick", "INTEGER"],
      ["storage_lost_tick", "INTEGER"],
      ["terminal_lost_tick", "INTEGER"],
      ["last_tower_lost_tick", "INTEGER"],
      ["console_results_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["bot_console_by_seat_json", "TEXT NOT NULL DEFAULT '{}'"],
      ["seat_stats_json", "TEXT NOT NULL DEFAULT '{}'"],
      ["scenario_json", "TEXT"],
    ];
    for (const [col, spec] of additions) {
      if (!existingCols.has(col)) {
        this.db.exec(`ALTER TABLE runs ADD COLUMN ${col} ${spec};`);
      }
    }
    const rdCols = new Set(
      (this.db.prepare("PRAGMA table_info(rule_diffs)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!rdCols.has("intents_json")) {
      this.db.exec("ALTER TABLE rule_diffs ADD COLUMN intents_json TEXT NOT NULL DEFAULT '[]';");
    }
    const reCols = new Set(
      (this.db.prepare("PRAGMA table_info(room_economy_periods)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!reCols.has("seat_id")) {
      this.db.exec("ALTER TABLE room_economy_periods ADD COLUMN seat_id TEXT NOT NULL DEFAULT '';");
    }
    if (!reCols.has("energy_delivered")) {
      this.db.exec("ALTER TABLE room_economy_periods ADD COLUMN energy_delivered INTEGER NOT NULL DEFAULT 0;");
    }
    if (!reCols.has("delivered_to_json")) {
      this.db.exec("ALTER TABLE room_economy_periods ADD COLUMN delivered_to_json TEXT NOT NULL DEFAULT '{}';");
    }
    if (!reCols.has("energy_picked_up")) {
      this.db.exec("ALTER TABLE room_economy_periods ADD COLUMN energy_picked_up INTEGER NOT NULL DEFAULT 0;");
    }
  }

  createExperiment(opts: {
    name: string;
    suite: string;
    executionMode: string;
    workers: number;
    config: Record<string, any>;
  }): number {
    const stmt = this.db.prepare(
      `INSERT INTO experiments (name, suite, execution_mode, workers, config_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const res = stmt.run(
      opts.name,
      opts.suite,
      opts.executionMode,
      opts.workers,
      JSON.stringify(opts.config),
      new Date().toISOString(),
    );
    return Number(res.lastInsertRowid);
  }

  finalizeExperiment(experimentId: number, summary: Record<string, any>): void {
    this.db
      .prepare("UPDATE experiments SET summary_json = ? WHERE id = ?")
      .run(JSON.stringify(summary), experimentId);
  }

  insertRun(run: RunInsert): number {
    const stmt = this.db.prepare(`
      INSERT INTO runs (
        experiment_id, scenario_name, variant_label, room_name, seed, execution_mode,
        engine_mode, cpu_model_version, ticks_run, duration_ms, ticks_per_sec, bot_time_ms, engine_time_ms,
        winner, outcome, termination_reason, failure_diagnosis,
        blue_body_cost, blue_boost_cost, blue_tower_energy, blue_repair_energy,
        blue_energy_harvested, own_energy_harvested, remote_energy_harvested,
        blue_minerals_harvested, blue_damage_dealt, damage_taken, healing_done, blue_structures_lost,
        red_body_cost, red_damage_dealt, border_bounces, spawn_busy_ticks, orders_count, memory_bytes_last,
        net_efficiency_score, rcl_reached, rcl_progress,
        avg_cpu_ms, avg_model_cpu, avg_wall_ms, p95_cpu_ms,
        non_deterministic, pathfinder_fallback, rule_diffs_count,
        bot_console_json, bot_errors_json, notify_json, final_stats_json,
        breach_tick, core_lost_tick, lowest_rampart_hits, spawn_energy_spent, safe_modes_used,
        attacker_losses, attacker_cost_json, defender_cpu_avg, defender_cpu_max,
        match_key, map_id, shape_tags_json, is_holdout,
        safe_mode_ticks, first_rampart_lost_tick, first_line_rampart_lost_tick,
        lowest_line_rampart_hits, lowest_built_rampart_hits, entry_rank, entry_x, entry_y, entry_reason,
        secondary_entry_rank, secondary_entry_x, secondary_entry_y, secondary_entry_reason,
        first_core_lost_type, spawn_lost_tick, all_spawns_lost_tick, storage_lost_tick, terminal_lost_tick, last_tower_lost_tick,
        console_results_json, bot_console_by_seat_json, seat_stats_json, scenario_json
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?
      )
    `);
    const res = stmt.run(
      run.experiment_id, run.scenario_name, run.variant_label, run.room_name, run.seed, run.execution_mode,
      run.engine_mode, run.cpu_model_version, run.ticks_run, run.duration_ms, run.ticks_per_sec, run.bot_time_ms, run.engine_time_ms,
      run.winner, run.outcome, run.termination_reason, run.failure_diagnosis,
      run.blue_body_cost, run.blue_boost_cost, run.blue_tower_energy, run.blue_repair_energy,
      run.blue_energy_harvested, run.own_energy_harvested, run.remote_energy_harvested,
      run.blue_minerals_harvested, run.blue_damage_dealt, run.damage_taken, run.healing_done, run.blue_structures_lost,
      run.red_body_cost, run.red_damage_dealt, run.border_bounces, run.spawn_busy_ticks, run.orders_count, run.memory_bytes_last,
      run.net_efficiency_score, run.rcl_reached, run.rcl_progress,
      run.avg_cpu_ms, run.avg_model_cpu, run.avg_wall_ms, run.p95_cpu_ms,
      run.non_deterministic, run.pathfinder_fallback, run.rule_diffs_count,
      run.bot_console_json, run.bot_errors_json, run.notify_json, run.final_stats_json,
      run.breach_tick ?? null, run.core_lost_tick ?? null, run.lowest_rampart_hits ?? null,
      run.spawn_energy_spent ?? 0, run.safe_modes_used ?? 0, run.attacker_losses ?? 0,
      run.attacker_cost_json ?? "{}", run.defender_cpu_avg ?? 0, run.defender_cpu_max ?? 0,
      run.match_key ?? null, run.map_id ?? null, run.shape_tags_json ?? "[]", run.is_holdout ?? 0,
      run.safe_mode_ticks ?? 0, run.first_rampart_lost_tick ?? null,
      run.first_line_rampart_lost_tick ?? null, run.lowest_line_rampart_hits ?? null, run.lowest_built_rampart_hits ?? null,
      run.entry_rank ?? null, run.entry_x ?? null, run.entry_y ?? null, run.entry_reason ?? null,
      run.secondary_entry_rank ?? null, run.secondary_entry_x ?? null, run.secondary_entry_y ?? null, run.secondary_entry_reason ?? null,
      run.first_core_lost_type ?? null, run.spawn_lost_tick ?? null, run.all_spawns_lost_tick ?? null,
      run.storage_lost_tick ?? null, run.terminal_lost_tick ?? null, run.last_tower_lost_tick ?? null,
      run.console_results_json ?? "[]", run.bot_console_by_seat_json ?? "{}", run.seat_stats_json ?? "{}",
      run.scenario_json ?? null,
    );
    return Number(res.lastInsertRowid);
  }

  insertRuleDiffsBatch(runId: number, diffs: RuleDiff[]): void {
    if (diffs.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO rule_diffs (run_id, tick, room_name, object_id, object_type, field, fast_value, ref_value, intents_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const encodeDiffVal = (v: any): string => (v === undefined ? "undefined" : (JSON.stringify(v) ?? "undefined"));
    this.db.exec("BEGIN");
    try {
      for (const d of diffs) {
        stmt.run(
          runId, d.tick, d.roomName, d.objectId, d.objectType, d.field,
          encodeDiffVal(d.fastValue), encodeDiffVal(d.refValue), JSON.stringify(d.intents ?? []),
        );
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  insertTimeseriesBatch(runId: number, rows: Array<{ tick: number; metrics: Record<string, any> }>): void {
    if (rows.length === 0) return;
    const stmt = this.db.prepare(
      "INSERT INTO run_timeseries (run_id, tick, metrics_json) VALUES (?, ?, ?)",
    );
    this.db.exec("BEGIN");
    try {
      for (const r of rows) stmt.run(runId, r.tick, JSON.stringify(r.metrics));
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  insertRoomEconomyPeriodsBatch(
    runId: number,
    rows: Array<{
      roomName: string;
      seatId: string;
      ownerId: string;
      periodStart: number;
      periodEnd: number;
      energyHarvested: number;
      energyDelivered: number;
      deliveredTo?: EnergyDeliveredBreakdown;
      energyPickedUp: number;
      spawnEnergySpent: number;
      buildEnergySpent: number;
      upgradeEnergySpent: number;
      repairEnergySpent: number;
      storageEnergy: number;
      storageTotal: number;
      storageContents: Record<string, number>;
      creepCount: number;
    }>,
  ): void {
    if (rows.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO room_economy_periods (
        run_id, room_name, seat_id, owner_id, period_start, period_end,
        energy_harvested, energy_delivered, delivered_to_json, energy_picked_up,
        spawn_energy_spent, build_energy_spent,
        upgrade_energy_spent, repair_energy_spent,
        storage_energy, storage_total, storage_contents_json, creep_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.db.exec("BEGIN");
    try {
      for (const r of rows) {
        stmt.run(
          runId,
          r.roomName,
          r.seatId ?? r.ownerId,
          r.ownerId,
          r.periodStart,
          r.periodEnd,
          r.energyHarvested,
          r.energyDelivered ?? 0,
          JSON.stringify({ ...createEmptyDeliveredBreakdown(), ...(r.deliveredTo ?? {}) }),
          r.energyPickedUp ?? 0,
          r.spawnEnergySpent,
          r.buildEnergySpent,
          r.upgradeEnergySpent,
          r.repairEnergySpent,
          r.storageEnergy,
          r.storageTotal,
          JSON.stringify(r.storageContents ?? {}),
          r.creepCount,
        );
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  getRoomEconomyPeriods(runId: number): Array<{
    roomName: string;
    seatId: string;
    ownerId: string;
    periodStart: number;
    periodEnd: number;
    energyHarvested: number;
    energyDelivered: number;
    deliveredTo: EnergyDeliveredBreakdown;
    energyPickedUp: number;
    spawnEnergySpent: number;
    buildEnergySpent: number;
    upgradeEnergySpent: number;
    repairEnergySpent: number;
    storageEnergy: number;
    storageTotal: number;
    storageContents: Record<string, number>;
    creepCount: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT room_name, seat_id, owner_id, period_start, period_end,
                energy_harvested, energy_delivered, delivered_to_json, energy_picked_up,
                spawn_energy_spent, build_energy_spent,
                upgrade_energy_spent, repair_energy_spent,
                storage_energy, storage_total, storage_contents_json, creep_count
         FROM room_economy_periods
         WHERE run_id = ?
         ORDER BY room_name, seat_id, period_end`,
      )
      .all(runId) as any[];
    return rows.map((r) => {
      let storageContents: Record<string, number> = {};
      try {
        storageContents = JSON.parse(r.storage_contents_json || "{}");
      } catch {
        storageContents = {};
      }
      let parsedDelivered: Partial<EnergyDeliveredBreakdown> = {};
      try {
        const raw = JSON.parse(r.delivered_to_json || "{}");
        if (raw && typeof raw === "object") parsedDelivered = raw;
      } catch {
        parsedDelivered = {};
      }
      return {
        roomName: String(r.room_name),
        seatId: String(r.seat_id || r.owner_id),
        ownerId: String(r.owner_id),
        periodStart: Number(r.period_start),
        periodEnd: Number(r.period_end),
        energyHarvested: Number(r.energy_harvested),
        energyDelivered: Number(r.energy_delivered ?? 0),
        deliveredTo: { ...createEmptyDeliveredBreakdown(), ...parsedDelivered },
        energyPickedUp: Number(r.energy_picked_up ?? 0),
        spawnEnergySpent: Number(r.spawn_energy_spent),
        buildEnergySpent: Number(r.build_energy_spent),
        upgradeEnergySpent: Number(r.upgrade_energy_spent),
        repairEnergySpent: Number(r.repair_energy_spent),
        storageEnergy: Number(r.storage_energy),
        storageTotal: Number(r.storage_total),
        storageContents,
        creepCount: Number(r.creep_count),
      };
    });
  }

  insertSnapshot(opts: {
    runId: number;
    tick: number;
    roomName: string;
    label: string;
    pngPath: string;
    svgPath: string;
  }): number {
    const res = this.db
      .prepare(
        "INSERT INTO snapshots (run_id, tick, room_name, label, png_path, svg_path) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(opts.runId, opts.tick, opts.roomName, opts.label, opts.pngPath, opts.svgPath);
    return Number(res.lastInsertRowid);
  }

  insertSeatCpuPeriodsBatch(
    runId: number,
    rows: Array<{
      seatId: string;
      periodStart: number;
      periodEnd: number;
      ticks: number;
      mode: string;
      mean: number;
      p95: number;
      worst: number;
      meanModel: number;
      p95Model: number;
      worstModel: number;
      meanWall: number;
      p95Wall: number;
      worstWall: number;
      minBucket: number;
      tickLimitExceededTicks: number;
    }>,
  ): void {
    if (rows.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO seat_cpu_periods (
        run_id, seat_id, period_start, period_end, ticks, mode,
        mean, p95, worst,
        mean_model, p95_model, worst_model,
        mean_wall, p95_wall, worst_wall,
        min_bucket, tick_limit_exceeded_ticks
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.db.exec("BEGIN");
    try {
      for (const r of rows) {
        stmt.run(
          runId,
          r.seatId,
          r.periodStart,
          r.periodEnd,
          r.ticks,
          r.mode,
          r.mean,
          r.p95,
          r.worst,
          r.meanModel,
          r.p95Model,
          r.worstModel,
          r.meanWall,
          r.p95Wall,
          r.worstWall,
          r.minBucket,
          r.tickLimitExceededTicks,
        );
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  getSeatCpuPeriods(runId: number): Array<{
    seatId: string;
    periodStart: number;
    periodEnd: number;
    ticks: number;
    mode: "model" | "wall";
    mean: number;
    p95: number;
    worst: number;
    meanModel: number;
    p95Model: number;
    worstModel: number;
    meanWall: number;
    p95Wall: number;
    worstWall: number;
    minBucket: number;
    tickLimitExceededTicks: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT seat_id, period_start, period_end, ticks, mode,
                mean, p95, worst,
                mean_model, p95_model, worst_model,
                mean_wall, p95_wall, worst_wall,
                min_bucket, tick_limit_exceeded_ticks
         FROM seat_cpu_periods
         WHERE run_id = ?
         ORDER BY seat_id, period_end`,
      )
      .all(runId) as any[];
    return rows.map((r) => ({
      seatId: String(r.seat_id),
      periodStart: Number(r.period_start),
      periodEnd: Number(r.period_end),
      ticks: Number(r.ticks),
      mode: r.mode === "wall" ? "wall" : "model",
      mean: Number(r.mean),
      p95: Number(r.p95),
      worst: Number(r.worst),
      meanModel: Number(r.mean_model),
      p95Model: Number(r.p95_model),
      worstModel: Number(r.worst_model),
      meanWall: Number(r.mean_wall),
      p95Wall: Number(r.p95_wall),
      worstWall: Number(r.worst_wall),
      minBucket: Number(r.min_bucket),
      tickLimitExceededTicks: Number(r.tick_limit_exceeded_ticks),
    }));
  }

  getRunById(runId: number): any {
    const run = this.db.prepare("SELECT * FROM runs WHERE id = ?").get(runId);
    if (!run) return null;
    const snapshots = this.db.prepare("SELECT * FROM snapshots WHERE run_id = ? ORDER BY tick").all(runId);
    const ruleDiffs = this.db.prepare("SELECT * FROM rule_diffs WHERE run_id = ? ORDER BY tick").all(runId);
    const roomEconomy = this.getRoomEconomyPeriods(runId);
    const cpuPeriods = this.getSeatCpuPeriods(runId);
    return { ...run, snapshots, ruleDiffs, roomEconomy, cpuPeriods };
  }

  queryRuns(opts: {
    experimentId?: number;
    suite?: string;
    sort?: string;
    order?: "ASC" | "DESC";
    limit?: number;
  } = {}): any[] {
    const sortCol = ALLOWED_SORT_COLS.has(opts.sort ?? "") ? opts.sort! : "net_efficiency_score";
    const order = opts.order === "ASC" ? "ASC" : "DESC";
    const limit = Math.min(500, Math.max(1, opts.limit ?? 20));
    const where: string[] = [];
    const params: any[] = [];
    if (opts.experimentId !== undefined) {
      where.push("r.experiment_id = ?");
      params.push(opts.experimentId);
    }
    if (opts.suite) {
      where.push("e.suite = ?");
      params.push(opts.suite);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const sql = `
      SELECT r.*, e.suite, e.name AS experiment_name
      FROM runs r
      JOIN experiments e ON e.id = r.experiment_id
      ${whereSql}
      ORDER BY r.${sortCol} ${order}
      LIMIT ?
    `;
    params.push(limit);
    return this.db.prepare(sql).all(...params);
  }

  compareExperiments(expA: number, expB: number): Record<string, any> {
    const summarize = (id: number) => {
      const exp = this.db.prepare("SELECT * FROM experiments WHERE id = ?").get(id) as ExperimentRow | undefined;
      if (!exp) throw new Error(`Experiment ${id} not found`);
      const agg = this.db
        .prepare(`
          SELECT
            COUNT(*) AS runs,
            SUM(CASE WHEN winner = 'blue' THEN 1 ELSE 0 END) AS blue_wins,
            MIN(cpu_model_version) AS cpu_model_version,
            AVG(net_efficiency_score) AS avg_efficiency,
            AVG(rcl_reached) AS avg_rcl,
            AVG(rcl_progress) AS avg_rcl_progress,
            AVG(blue_body_cost + blue_boost_cost) AS avg_blue_cost,
            AVG(blue_tower_energy) AS avg_tower_energy,
            AVG(blue_repair_energy) AS avg_repair_energy,
            AVG(blue_energy_harvested) AS avg_energy_harvested,
            AVG(own_energy_harvested) AS avg_own_energy_harvested,
            AVG(remote_energy_harvested) AS avg_remote_energy_harvested,
            AVG(blue_damage_dealt) AS avg_damage_dealt,
            AVG(damage_taken) AS avg_damage_taken,
            AVG(healing_done) AS avg_healing_done,
            AVG(blue_structures_lost) AS avg_structures_lost,
            AVG(border_bounces) AS avg_border_bounces,
            AVG(spawn_busy_ticks) AS avg_spawn_busy_ticks,
            AVG(orders_count) AS avg_orders_count,
            AVG(memory_bytes_last) AS avg_memory_bytes,
            AVG(avg_model_cpu) AS avg_model_cpu,
            AVG(avg_wall_ms) AS avg_wall_ms,
            AVG(ticks_run) AS avg_ticks,
            SUM(rule_diffs_count) AS total_rule_diffs
          FROM runs WHERE experiment_id = ?
        `)
        .get(id);
      return { experiment: exp, metrics: agg };
    };
    const a = summarize(expA);
    const b = summarize(expB);
    const warnings: string[] = [];
    if (a.metrics.cpu_model_version !== b.metrics.cpu_model_version) {
      warnings.push(
        `CPU model version mismatch: experiment ${expA} used '${a.metrics.cpu_model_version}', experiment ${expB} used '${b.metrics.cpu_model_version}'.`,
      );
    }
    const diff = (k: string, dec = 2) => Number(((b.metrics[k] ?? 0) - (a.metrics[k] ?? 0)).toFixed(dec));
    return {
      warnings,
      a,
      b,
      delta: {
        blue_wins: (b.metrics.blue_wins ?? 0) - (a.metrics.blue_wins ?? 0),
        avg_efficiency: diff("avg_efficiency"),
        avg_rcl: diff("avg_rcl"),
        avg_rcl_progress: diff("avg_rcl_progress"),
        avg_blue_cost: diff("avg_blue_cost"),
        avg_tower_energy: diff("avg_tower_energy"),
        avg_repair_energy: diff("avg_repair_energy"),
        avg_energy_harvested: diff("avg_energy_harvested"),
        avg_own_energy_harvested: diff("avg_own_energy_harvested"),
        avg_remote_energy_harvested: diff("avg_remote_energy_harvested"),
        avg_damage_dealt: diff("avg_damage_dealt"),
        avg_damage_taken: diff("avg_damage_taken"),
        avg_healing_done: diff("avg_healing_done"),
        avg_structures_lost: diff("avg_structures_lost"),
        avg_border_bounces: diff("avg_border_bounces"),
        avg_spawn_busy_ticks: diff("avg_spawn_busy_ticks"),
        avg_orders_count: diff("avg_orders_count"),
        avg_memory_bytes: diff("avg_memory_bytes", 0),
        avg_model_cpu: diff("avg_model_cpu", 4),
        avg_wall_ms: diff("avg_wall_ms", 4),
      },
    };
  }

  getCompletedMatchKeys(): Set<string> {
    const rows = this.db
      .prepare("SELECT DISTINCT match_key FROM runs WHERE match_key IS NOT NULL AND match_key != ''")
      .all() as Array<{ match_key: string }>;
    return new Set(rows.map((r) => r.match_key));
  }

  getRunsByMatchKeys(keys: string[]): any[] {
    if (keys.length === 0) return [];
    const out: any[] = [];
    const stmt = this.db.prepare("SELECT * FROM runs WHERE match_key = ? ORDER BY id DESC LIMIT 1");
    for (const k of keys) {
      const row = stmt.get(k);
      if (row) out.push(row);
    }
    return out;
  }

  runRawReadOnlyQuery(sql: string): any[] {
    const trimmed = sql.trim().replace(/;+$/, "");
    if (!/^(SELECT|WITH|EXPLAIN|PRAGMA)\b/i.test(trimmed)) {
      throw new Error("Only read-only SELECT/WITH/EXPLAIN/PRAGMA queries are permitted in `sim query --sql`.");
    }
    return this.db.prepare(trimmed).all();
  }

  close(): void {
    this.db.close();
  }
}

export function mergeMultipleDatabases(
  inPaths: string[],
  outPath: string,
): { outPath: string; experimentsCopied: number; runsCopied: number; duplicatesSkipped: number } {
  if (inPaths.length === 0) {
    throw new Error("mergeMultipleDatabases requires at least one input database path");
  }
  const dst = new SimDatabase(outPath);
  const srcs = inPaths.map((p) => new SimDatabase(p));
  const dedupMatchKey = (mk: unknown, seed: unknown): string | null => {
    if (typeof mk !== "string" || !mk) return null;
    return /(?:^|\|)seed=/.test(mk) ? mk : `${mk}|seed=${seed ?? ""}`;
  };
  const seenKeys = new Set<string>();
  for (const existing of dst.runRawReadOnlyQuery(
    "SELECT match_key, seed FROM runs WHERE match_key IS NOT NULL AND match_key != ''",
  )) {
    const dk = dedupMatchKey(existing.match_key, existing.seed);
    if (dk) seenKeys.add(dk);
  }
  let experimentsCopied = 0;
  let runsCopied = 0;
  let duplicatesSkipped = 0;

  const copyFrom = (src: SimDatabase) => {
    const exps = src.runRawReadOnlyQuery("SELECT * FROM experiments ORDER BY id ASC");
    const expMap = new Map<number, number>();
    for (const e of exps) {
      let cfg: Record<string, any> = {};
      try { cfg = JSON.parse(e.config_json || "{}"); } catch { cfg = {}; }
      const newExpId = dst.createExperiment({
        name: e.name,
        suite: e.suite,
        executionMode: e.execution_mode,
        workers: e.workers,
        config: cfg,
      });
      if (e.summary_json) {
        try { dst.finalizeExperiment(newExpId, JSON.parse(e.summary_json)); } catch { /* ignore */ }
      }
      expMap.set(e.id, newExpId);
      experimentsCopied++;
    }

    const runs = src.runRawReadOnlyQuery("SELECT * FROM runs ORDER BY id ASC");
    for (const r of runs) {
      const dk = dedupMatchKey(r.match_key, r.seed);
      if (dk && seenKeys.has(dk)) {
        duplicatesSkipped++;
        continue;
      }
      const newExpId = expMap.get(r.experiment_id) ?? dst.createExperiment({
        name: "merged",
        suite: "siege",
        executionMode: r.execution_mode ?? "auto",
        workers: 1,
        config: {},
      });
      const newRunId = dst.insertRun({
        ...r,
        experiment_id: newExpId,
        scenario_json: r.scenario_json ?? null,
      });
      if (dk) seenKeys.add(dk);
      runsCopied++;

      const ts = src.runRawReadOnlyQuery(`SELECT tick, metrics_json FROM run_timeseries WHERE run_id = ${Number(r.id)} ORDER BY id ASC`);
      if (ts.length > 0) {
        dst.insertTimeseriesBatch(
          newRunId,
          ts.map((row) => ({ tick: row.tick, metrics: JSON.parse(row.metrics_json || "{}") })),
        );
      }
      const diffs = src.runRawReadOnlyQuery(`SELECT tick, room_name, object_id, object_type, field, fast_value, ref_value, intents_json FROM rule_diffs WHERE run_id = ${Number(r.id)} ORDER BY id ASC`);
      if (diffs.length > 0) {
        const parseVal = (v: string | null) => {
          if (v === null || v === "undefined") return undefined;
          try { return JSON.parse(v); } catch { return v; }
        };
        dst.insertRuleDiffsBatch(
          newRunId,
          diffs.map((d) => ({
            tick: d.tick,
            roomName: d.room_name,
            objectId: d.object_id,
            objectType: d.object_type,
            field: d.field,
            fastValue: parseVal(d.fast_value),
            refValue: parseVal(d.ref_value),
            intents: JSON.parse(d.intents_json || "[]"),
          })),
        );
      }
      const snaps = src.runRawReadOnlyQuery(`SELECT tick, room_name, label, png_path, svg_path FROM snapshots WHERE run_id = ${Number(r.id)} ORDER BY id ASC`);
      for (const s of snaps) {
        dst.insertSnapshot({
          runId: newRunId,
          tick: s.tick,
          roomName: s.room_name,
          label: s.label,
          pngPath: s.png_path,
          svgPath: s.svg_path,
        });
      }
      const econRows = src.runRawReadOnlyQuery(
        `SELECT room_name, seat_id, owner_id, period_start, period_end,
                energy_harvested, energy_delivered, delivered_to_json, energy_picked_up,
                spawn_energy_spent, build_energy_spent,
                upgrade_energy_spent, repair_energy_spent,
                storage_energy, storage_total, storage_contents_json, creep_count
         FROM room_economy_periods WHERE run_id = ${Number(r.id)} ORDER BY id ASC`,
      );
      if (econRows.length > 0) {
        dst.insertRoomEconomyPeriodsBatch(
          newRunId,
          econRows.map((er) => {
            let storageContents: Record<string, number> = {};
            try { storageContents = JSON.parse(er.storage_contents_json || "{}"); } catch { storageContents = {}; }
            let parsedDelivered: Partial<EnergyDeliveredBreakdown> = {};
            try {
              const raw = JSON.parse(er.delivered_to_json || "{}");
              if (raw && typeof raw === "object") parsedDelivered = raw;
            } catch {
              parsedDelivered = {};
            }
            return {
              roomName: String(er.room_name),
              seatId: String(er.seat_id || er.owner_id),
              ownerId: String(er.owner_id),
              periodStart: Number(er.period_start),
              periodEnd: Number(er.period_end),
              energyHarvested: Number(er.energy_harvested),
              energyDelivered: Number(er.energy_delivered ?? 0),
              deliveredTo: { ...createEmptyDeliveredBreakdown(), ...parsedDelivered },
              energyPickedUp: Number(er.energy_picked_up ?? 0),
              spawnEnergySpent: Number(er.spawn_energy_spent),
              buildEnergySpent: Number(er.build_energy_spent),
              upgradeEnergySpent: Number(er.upgrade_energy_spent),
              repairEnergySpent: Number(er.repair_energy_spent),
              storageEnergy: Number(er.storage_energy),
              storageTotal: Number(er.storage_total),
              storageContents,
              creepCount: Number(er.creep_count),
            };
          }),
        );
      }
      const hasCpuTable = src.runRawReadOnlyQuery(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='seat_cpu_periods'",
      );
      if (hasCpuTable.length > 0) {
        const cpuRows = src.runRawReadOnlyQuery(
          `SELECT seat_id, period_start, period_end, ticks, mode,
                  mean, p95, worst,
                  mean_model, p95_model, worst_model,
                  mean_wall, p95_wall, worst_wall,
                  min_bucket, tick_limit_exceeded_ticks
           FROM seat_cpu_periods WHERE run_id = ${Number(r.id)} ORDER BY id ASC`,
        );
        if (cpuRows.length > 0) {
          dst.insertSeatCpuPeriodsBatch(
            newRunId,
            cpuRows.map((cr) => ({
              seatId: String(cr.seat_id),
              periodStart: Number(cr.period_start),
              periodEnd: Number(cr.period_end),
              ticks: Number(cr.ticks),
              mode: cr.mode === "wall" ? "wall" : "model",
              mean: Number(cr.mean),
              p95: Number(cr.p95),
              worst: Number(cr.worst),
              meanModel: Number(cr.mean_model),
              p95Model: Number(cr.p95_model),
              worstModel: Number(cr.worst_model),
              meanWall: Number(cr.mean_wall),
              p95Wall: Number(cr.p95_wall),
              worstWall: Number(cr.worst_wall),
              minBucket: Number(cr.min_bucket),
              tickLimitExceededTicks: Number(cr.tick_limit_exceeded_ticks),
            })),
          );
        }
      }
    }
  };

  try {
    for (const src of srcs) copyFrom(src);
    return { outPath, experimentsCopied, runsCopied, duplicatesSkipped };
  } finally {
    for (const src of srcs) src.close();
    dst.close();
  }
}

export function mergeDatabases(
  aPath: string,
  bPath: string,
  outPath: string,
): { outPath: string; experimentsCopied: number; runsCopied: number; duplicatesSkipped: number } {
  return mergeMultipleDatabases([aPath, bPath], outPath);
}
