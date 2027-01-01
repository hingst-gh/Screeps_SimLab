// sim/runner/pool.ts — Parallel child_process.fork batch runner with live terminal
// progress, SQLite persistence on the main thread, and optional live camera callbacks.
// Uses separate OS processes so @xxscreeps/pathfinder's process-global terrain cache never races.

import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { availableParallelism } from "node:os";
import { dirname, extname, basename, join } from "node:path";
import type { ScenarioSpec } from "../scenarios/types.ts";
import type { MatchResult } from "./matchRunner.ts";
import type { RecordOptions } from "./recorder.ts";
import type { CameraFrame } from "../visuals/renderer.ts";
import type { SimDatabase } from "../db/database.ts";

export interface PoolRunOptions {
  experimentId: number;
  scenarios: ScenarioSpec[];
  workers?: number;
  db?: SimDatabase;
  live?: boolean;
  liveFrameInterval?: number;
  snapshotEvery?: number;
  snapshotsDir?: string;
  record?: RecordOptions;
  recordForScenario?: (spec: ScenarioSpec, idx: number) => RecordOptions | undefined;
  quiet?: boolean;
  onCameraFrame?: (frame: CameraFrame) => void;
  onProgress?: (done: number, total: number, ratePerMin: number, workers: number, etaText: string) => void;
}

export function defaultWorkerCount(): number {
  try {
    return Math.max(1, Math.min(8, availableParallelism() - 2));
  } catch {
    return 2;
  }
}

function formatEta(remaining: number, ratePerMin: number): string {
  if (remaining <= 0) return "done";
  if (ratePerMin <= 0.1) return "estimating...";
  const mins = remaining / ratePerMin;
  if (mins < 1) return `about ${Math.max(1, Math.round(mins * 60))} sec left`;
  return `about ${Math.ceil(mins)} min left`;
}

export async function runBatchWithPool(opts: PoolRunOptions): Promise<{
  results: Array<MatchResult & { runId?: number }>;
  durationMs: number;
  ratePerMin: number;
}> {
  const total = opts.scenarios.length;
  const workerCount = Math.max(1, Math.min(opts.workers ?? defaultWorkerCount(), total || 1));
  const startMs = performance.now();
  const workerPath = fileURLToPath(new URL("./worker.ts", import.meta.url));

  let nextIdx = 0;
  let completed = 0;
  const resultsByJob: Array<(MatchResult & { runId?: number }) | undefined> = new Array(total);

  if (total === 0) {
    return { results: [], durationMs: 0, ratePerMin: 0 };
  }

  const persistResult = (r: MatchResult, jobId?: number): MatchResult & { runId?: number } => {
    if (!opts.db) return r;
    const scenarioObj = jobId !== undefined ? opts.scenarios[jobId] : undefined;
    const runId = opts.db.insertRun({
      experiment_id: opts.experimentId,
      scenario_name: r.scenarioName,
      variant_label: r.variantLabel,
      room_name: r.roomName,
      seed: r.seed,
      execution_mode: r.executionMode,
      engine_mode: r.engineMode,
      cpu_model_version: r.cpuModelVersion,
      ticks_run: r.ticksRun,
      duration_ms: r.durationMs,
      ticks_per_sec: r.ticksPerSec,
      bot_time_ms: r.botTimeMs,
      engine_time_ms: r.engineTimeMs,
      winner: r.winner,
      outcome: r.outcome,
      termination_reason: r.terminationReason,
      failure_diagnosis: r.failureDiagnosis,
      blue_body_cost: r.blueBodyCost,
      blue_boost_cost: r.blueBoostCost,
      blue_tower_energy: r.blueTowerEnergy,
      blue_repair_energy: r.blueRepairEnergy,
      blue_energy_harvested: r.blueEnergyHarvested,
      own_energy_harvested: r.ownEnergyHarvested,
      remote_energy_harvested: r.remoteEnergyHarvested,
      blue_minerals_harvested: r.blueMineralsHarvested,
      blue_damage_dealt: r.blueDamageDealt,
      damage_taken: r.blueDamageTaken,
      healing_done: r.blueHealingDone,
      blue_structures_lost: r.blueStructuresLost,
      red_body_cost: r.redBodyCost,
      red_damage_dealt: r.redDamageDealt,
      border_bounces: r.borderBounces,
      spawn_busy_ticks: r.spawnBusyTicks,
      orders_count: r.ordersCount,
      memory_bytes_last: r.memoryBytesLast,
      net_efficiency_score: r.netEfficiencyScore,
      rcl_reached: r.rclReached,
      rcl_progress: r.rclProgress,
      avg_cpu_ms: r.avgCpuMs,
      avg_model_cpu: r.avgModelCpu,
      avg_wall_ms: r.avgWallMs,
      p95_cpu_ms: r.p95CpuMs,
      non_deterministic: r.nonDeterministic ? 1 : 0,
      pathfinder_fallback: r.pathfinderFallback ? 1 : 0,
      rule_diffs_count: r.ruleDiffsCount,
      bot_console_json: JSON.stringify(r.botConsoleLogs),
      bot_errors_json: JSON.stringify(r.botErrors),
      notify_json: JSON.stringify(r.notifyCalls),
      final_stats_json: r.finalStatsJson,
      breach_tick: r.breachTick ?? null,
      core_lost_tick: r.coreLostTick ?? null,
      lowest_rampart_hits: r.lowestRampartHits ?? null,
      spawn_energy_spent: r.spawnEnergySpent ?? 0,
      safe_modes_used: r.safeModesUsed ?? 0,
      attacker_losses: r.attackerLosses ?? 0,
      attacker_cost_json: JSON.stringify(r.attackerSupplyCost ?? {}),
      defender_cpu_avg: r.defenderCpu?.avgModel ?? r.avgModelCpu,
      defender_cpu_max: r.defenderCpu?.maxModel ?? 0,
      match_key: r.matchKey ?? null,
      map_id: r.mapId ?? r.loadedStamp?.mapId ?? null,
      shape_tags_json: JSON.stringify(r.shapeTags ?? []),
      is_holdout: r.isHoldout ? 1 : 0,
      safe_mode_ticks: r.safeModeTicks ?? 0,
      first_rampart_lost_tick: r.firstRampartLostTick ?? null,
      first_line_rampart_lost_tick: r.firstLineRampartLostTick ?? null,
      lowest_line_rampart_hits: r.lowestLineRampartHits ?? null,
      lowest_built_rampart_hits: r.lowestBuiltRampartHits ?? null,
      entry_rank: r.entryRank ?? null,
      entry_x: r.entryX ?? null,
      entry_y: r.entryY ?? null,
      entry_reason: r.entryReason ?? null,
      secondary_entry_rank: r.secondaryEntryRank ?? null,
      secondary_entry_x: r.secondaryEntryX ?? null,
      secondary_entry_y: r.secondaryEntryY ?? null,
      secondary_entry_reason: r.secondaryEntryReason ?? null,
      first_core_lost_type: r.firstCoreLostType ?? null,
      spawn_lost_tick: r.spawnLostTick ?? null,
      all_spawns_lost_tick: r.allSpawnsLostTick ?? null,
      storage_lost_tick: r.storageLostTick ?? null,
      terminal_lost_tick: r.terminalLostTick ?? null,
      last_tower_lost_tick: r.lastTowerLostTick ?? null,
      console_results_json: JSON.stringify(r.consoleResults ?? []),
      bot_console_by_seat_json: JSON.stringify(r.botConsoleLogsBySeat ?? {}),
      seat_stats_json: JSON.stringify(r.seatStats ?? {}),
      scenario_json: scenarioObj !== undefined ? JSON.stringify(scenarioObj) : null,
    });
    opts.db.insertTimeseriesBatch(runId, r.timeseries);
    if (r.roomEconomy && r.roomEconomy.length > 0) {
      opts.db.insertRoomEconomyPeriodsBatch(runId, r.roomEconomy);
    }
    if (r.cpuPeriods && r.cpuPeriods.length > 0) {
      opts.db.insertSeatCpuPeriodsBatch(runId, r.cpuPeriods);
    }
    if (r.ruleDiffs.length > 0) {
      opts.db.insertRuleDiffsBatch(runId, r.ruleDiffs);
    }
    for (const snap of r.snapshots) {
      opts.db.insertSnapshot({
        runId,
        tick: snap.tick,
        roomName: snap.roomName,
        label: snap.label,
        pngPath: snap.pngPath,
        svgPath: snap.svgPath,
      });
    }
    return { ...r, runId };
  };

  await new Promise<void>((resolveAll, rejectAll) => {
    const workers: ChildProcess[] = [];
    let failed = false;

    const cleanup = () => {
      for (const w of workers) {
        if (w.connected) {
          try { w.send({ type: "exit" }); } catch {}
        }
        w.kill();
      }
    };

    const assignNext = (w: ChildProcess) => {
      if (failed) return;
      if (nextIdx >= total) {
        if (w.connected) {
          try { w.send({ type: "exit" }); } catch {}
        }
        return;
      }
      const idx = nextIdx++;
      const spec = opts.scenarios[idx];
      let runRecord: RecordOptions | undefined;
      if (opts.recordForScenario) {
        runRecord = opts.recordForScenario(spec, idx);
      } else if (opts.record) {
        if (total === 1) {
          runRecord = opts.record;
        } else {
          const rawPath = opts.record.path;
          const isGz = rawPath.endsWith(".gz");
          const stemPath = isGz ? rawPath.slice(0, -3) : rawPath;
          const ext = extname(stemPath) || ".jsonl";
          const base = basename(stemPath, extname(stemPath));
          const suffix = isGz ? `${ext}.gz` : ext;
          runRecord = { ...opts.record, path: join(dirname(rawPath), `${base}.run${idx + 1}${suffix}`) };
        }
      } else if (spec.record && total > 1) {
        const rawPath = spec.record;
        const isGz = rawPath.endsWith(".gz");
        const stemPath = isGz ? rawPath.slice(0, -3) : rawPath;
        const ext = extname(stemPath) || ".jsonl";
        const base = basename(stemPath, extname(stemPath));
        const suffix = isGz ? `${ext}.gz` : ext;
        runRecord = {
          path: join(dirname(rawPath), `${base}.run${idx + 1}${suffix}`),
          rooms: spec.recordRooms,
          fromTick: spec.recordFrom,
          toTick: spec.recordTo,
          every: spec.recordEvery,
          memoryPath: spec.recordMemoryPath,
        };
      }
      w.send({
        type: "run",
        jobId: idx,
        runIndex: idx + 1,
        totalRuns: total,
        spec,
        live: Boolean(opts.live),
        liveFrameInterval: opts.liveFrameInterval ?? 3,
        snapshotEvery: opts.snapshotEvery,
        snapshotsDir: opts.snapshotsDir,
        record: runRecord,
      });
    };

    for (let i = 0; i < workerCount; i++) {
      const w = fork(workerPath, [], {
        execArgv: ["--no-warnings"],
        env: { ...process.env, SIM_WORKER_ID: String(i + 1) },
      });
      workers.push(w);

      w.on("message", (msg: any) => {
        if (msg.type === "frame") {
          opts.onCameraFrame?.(msg.frame);
        } else if (msg.type === "done") {
          const saved = persistResult(msg.result as MatchResult, msg.jobId);
          resultsByJob[msg.jobId] = saved;
          completed++;

          const elapsedMin = Math.max(0.001, (performance.now() - startMs) / 60_000);
          const ratePerMin = Math.round(completed / elapsedMin);
          const etaText = formatEta(total - completed, completed / elapsedMin);
          opts.onProgress?.(completed, total, ratePerMin, workerCount, etaText);
          if (!opts.quiet) {
            process.stdout.write(
              `${completed} of ${total} runs | ${saved.ticksPerSec} t/s (bot ${saved.botTimeMs}ms / eng ${saved.engineTimeMs}ms) | ${workerCount} workers | ${etaText}\n`,
            );
          }

          if (completed === total) {
            cleanup();
            resolveAll();
          } else {
            assignNext(w);
          }
        } else if (msg.type === "error") {
          failed = true;
          cleanup();
          rejectAll(new Error(`Worker ${msg.workerId} failed job ${msg.jobId}: ${msg.error}`));
        }
      });

      w.on("error", (err) => {
        if (failed) return;
        failed = true;
        cleanup();
        rejectAll(err);
      });

      assignNext(w);
    }
  });

  const results = resultsByJob.filter((r): r is MatchResult & { runId?: number } => r !== undefined);
  const durationMs = Number((performance.now() - startMs).toFixed(2));
  const ratePerMin = Math.round(total / Math.max(0.001, durationMs / 60_000));
  return { results, durationMs, ratePerMin };
}
