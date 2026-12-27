// sim/referee/exclusions.ts — Single canonical list of Phase 2 (Should/Later)
// rules excluded from Phase 1 `sim:fuzz` and `--shadow` comparisons.
// Never hide a difference: every excluded rule is listed explicitly here and counted.

export interface ExcludedRule {
  id: string;
  phase: "Should" | "Later";
  reason: string;
}

export const EXCLUDED_RULES: readonly ExcludedRule[] = [
  { id: "C8", phase: "Should", reason: "nuke splash/rampart overflow/safe mode cancel deferred to Phase 2" },
  { id: "S6", phase: "Should", reason: "source/mineral regen edge cases deferred to Phase 2" },
  { id: "S8", phase: "Later", reason: "market, factory, links, labs, observer, power spawn full parity deferred" },
  { id: "L1", phase: "Should", reason: "spawn energyStructures ordering & renew/recycle boost removal deferred" },
  { id: "L2", phase: "Should", reason: "claimer 600t TTL & non-renewable check deferred to Phase 2" },
  { id: "N5", phase: "Later", reason: "Strongholds levels 1-5 deferred to Phase 2+" },
  { id: "N6", phase: "Later", reason: "Power banks, deposits, portals fine audit deferred to Phase 2+" },
];

export function formatExclusionsNotice(): string {
  return `Excluded ${EXCLUDED_RULES.length} Phase 2/Later rules (${EXCLUDED_RULES.map((r) => r.id).join(", ")})`;
}
