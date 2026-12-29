// sim/engine/constants.ts — Loads official Screeps constants directly from
// @screeps/common@2.17.1 (ISC). Zero third-party autocomplete files.

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const officialConstants = require("@screeps/common/lib/constants.js") as Record<string, any>;
export const STRONGHOLDS = require("@screeps/common/lib/strongholds.js") as {
  templates: Record<string, { description: string; rewardLevel: number; structures: Array<{ type: string; dx: number; dy: number; level?: number; strongholdBehavior?: string }> }>;
  coreRewards: Record<string, Array<string | string[]>>;
  coreAmounts: number[];
  coreDensities: number[];
  containerRewards: Record<string, number>;
  containerAmounts: number[];
};

export const SCREEPS_CONSTANTS: Record<string, any> = {
  ...officialConstants,
};

export function installConstants(target: Record<string, any>): void {
  for (const key of Object.keys(SCREEPS_CONSTANTS)) {
    target[key] = SCREEPS_CONSTANTS[key];
  }
}

export const C = SCREEPS_CONSTANTS;
