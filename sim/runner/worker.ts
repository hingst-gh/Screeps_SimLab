// sim/runner/worker.ts — Worker thread entry running ScenarioSpec jobs via runMatch().

import { parentPort, workerData } from "node:worker_threads";
import { runMatch } from "./matchRunner.ts";

const workerId: number = workerData?.workerId ?? 1;

parentPort?.on("message", async (msg: any) => {
  if (msg?.type === "run") {
    try {
      const result = await runMatch(msg.spec, {
        workerId,
        runIndex: msg.runIndex,
        totalRuns: msg.totalRuns,
        snapshotEvery: msg.snapshotEvery,
        snapshotsDir: msg.snapshotsDir,
        liveFrameInterval: msg.live ? (msg.liveFrameInterval ?? 3) : undefined,
        onCameraFrame: msg.live
          ? (frame) => {
              parentPort?.postMessage({ type: "frame", workerId, frame });
            }
          : undefined,
      });
      parentPort?.postMessage({ type: "done", workerId, jobId: msg.jobId, result });
    } catch (err: any) {
      parentPort?.postMessage({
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
