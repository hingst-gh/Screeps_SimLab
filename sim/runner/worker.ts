// sim/runner/worker.ts — Child process worker entry running ScenarioSpec jobs via runMatch().
// Runs in a separate OS process so @xxscreeps/pathfinder's process-global terrain cache is isolated per worker.

import { runMatch } from "./matchRunner.ts";

const workerId: number = Number(process.env.SIM_WORKER_ID ?? 1);

process.on("message", async (msg: any) => {
  if (msg?.type === "run") {
    try {
      const result = await runMatch(msg.spec, {
        workerId,
        runIndex: msg.runIndex,
        totalRuns: msg.totalRuns,
        snapshotEvery: msg.snapshotEvery,
        snapshotsDir: msg.snapshotsDir,
        record: msg.record,
        liveFrameInterval: msg.live ? (msg.liveFrameInterval ?? 3) : undefined,
        onCameraFrame: msg.live
          ? (frame) => {
              process.send?.({ type: "frame", workerId, frame });
            }
          : undefined,
      });
      process.send?.({ type: "done", workerId, jobId: msg.jobId, result });
    } catch (err: any) {
      process.send?.({
        type: "error",
        workerId,
        jobId: msg.jobId,
        error: err?.stack || String(err),
      });
    }
  } else if (msg?.type === "exit") {
    process.exit(0);
  }
});
