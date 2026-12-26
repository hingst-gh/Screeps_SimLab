// sim/referee/exclusions.ts — Single canonical list of Phase 2 (Should/Later)
// rules excluded from Phase 1 `sim:fuzz` and `--shadow` comparisons.
// Never hide a difference: every excluded rule is listed explicitly here and counted.

export interface ExcludedRule {
  id: string;
  phase: "Should" | "Later";
  reason: string;
}

export const EXCLUDED_RULES: readonly ExcludedRule[] = [
  { id: "C5", phase: "Should", reason: "rangedMassAttack structure splash parity deferred to Phase 2" },
  { id: "C6", phase: "Should", reason: "full boost multiplier audit across all part/action types deferred to Phase 2" },
  { id: "C7", phase: "Should", reason: "safe mode upgradeBlocked/global-account guards deferred to Phase 2" },
  { id: "C8", phase: "Should", reason: "nuke splash/rampart overflow/safe mode cancel deferred to Phase 2" },
  { id: "M8", phase: "Should", reason: "cross-border pull chain parity deferred to Phase 2" },
  { id: "M9", phase: "Should", reason: "spawn stomp / blocked birth ring deferred to Phase 2" },
  { id: "S1", phase: "Should", reason: "rampart initial decay tick timing deferred to Phase 2" },
  { id: "S2", phase: "Should", reason: "same-tick rampart.setPublic vs hostile move depends on intents.users key order in @screeps/engine processor.js:242-286 + creeps/move.js:40 (fast engine resolves all setPublic before movement)" },
  { id: "S3", phase: "Should", reason: "road/container decay timers deferred to Phase 2" },
  { id: "S4", phase: "Should", reason: "createConstructionSite placement limits/errors deferred to Phase 2" },
  { id: "S5", phase: "Should", reason: "controller downgrade structure deactivation deferred to Phase 2" },
  { id: "S6", phase: "Should", reason: "source/mineral regen edge cases deferred to Phase 2" },
  { id: "S7", phase: "Should", reason: "tombstone body energy refund & boost drop deferred to Phase 2" },
  { id: "S8", phase: "Later", reason: "market, factory, links, labs, observer, power spawn full parity deferred" },
  { id: "L1", phase: "Should", reason: "spawn energyStructures ordering & renew/recycle boost removal deferred" },
  { id: "L2", phase: "Should", reason: "claimer 600t TTL & non-renewable check deferred to Phase 2" },
  { id: "L4", phase: "Should", reason: "controller downgrade 90% progress retention & attackController deferred" },
  { id: "L5", phase: "Should", reason: "hostile reservation reduction & GCL claim check deferred to Phase 2" },
  { id: "L6", phase: "Should", reason: "full mutually exclusive action priority matrix deferred to Phase 2" },
  { id: "N1", phase: "Should", reason: "Source Keeper exact pretick AI parity deferred to Phase 2" },
  { id: "N2", phase: "Should", reason: "Keeper lair timer starting on first damage deferred to Phase 2" },
  { id: "N3", phase: "Should", reason: "Invader raid generation (backend-local cronjobs.js) deferred to Phase 2" },
  { id: "N4", phase: "Should", reason: "Level 0 Invader core controller reservation deferred to Phase 2" },
  { id: "N5", phase: "Later", reason: "Strongholds levels 1-5 deferred to Phase 2+" },
  { id: "N6", phase: "Later", reason: "Power banks, deposits, portals fine audit deferred to Phase 2+" },
];

export function formatExclusionsNotice(): string {
  return `Excluded ${EXCLUDED_RULES.length} Phase 2/Later rules (${EXCLUDED_RULES.map((r) => r.id).join(", ")})`;
}
