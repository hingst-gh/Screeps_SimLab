// sim/engine/cpuModel.ts — Configurable deterministic Screeps Game CPU model (U1).
// Only the 0.2 per accepted intent is exact from @screeps/driver/lib/runtime/runtime.js.
// Other entries are documented estimates stored alongside CPU_MODEL_VERSION in every DB run.

export const CPU_MODEL_VERSION = "1.0.0";

export interface CpuModelCosts {
  intent: number;
  find: number;
  lookAt: number;
  lookAreaBase: number;
  pathFinderBase: number;
  pathFinderPerOp: number;
  memoryParsePerByte: number;
}

export const CPU_MODEL_COSTS: CpuModelCosts = {
  intent: 0.2, // exact from @screeps/driver
  find: 0.05,
  lookAt: 0.01,
  lookAreaBase: 0.05,
  pathFinderBase: 0.05,
  pathFinderPerOp: 0.0005,
  memoryParsePerByte: 0.000005,
};

export const FREE_INTENT_KINDS = new Set(["say", "pc_say", "notify_when_attacked"]);
