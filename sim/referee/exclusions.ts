// sim/referee/exclusions.ts — Single canonical list of Phase 2 (Should/Later)
// rules excluded from Phase 1 `sim:fuzz` and `--shadow` comparisons.
// Derived directly from `RULES_CATALOG` so `rules`, `sim:bench`, `sim:fuzz`, and `--shadow` never drift.

import { RULES_CATALOG } from "./rulesCatalog.ts";

export interface ExcludedRule {
  id: string;
  phase: "Should" | "Later";
  reason: string;
}

export const EXCLUDED_RULES: readonly ExcludedRule[] = RULES_CATALOG
  .filter((r) => r.state === "excluded")
  .map((r) => ({
    id: r.id,
    phase: r.phase ?? "Later",
    reason: r.summary,
  }));

export function formatExclusionsNotice(): string {
  if (EXCLUDED_RULES.length === 0) {
    return "Excluded 0 Phase 2/Later rules (none)";
  }
  return `Excluded ${EXCLUDED_RULES.length} Phase 2/Later rules (${EXCLUDED_RULES.map((r) => r.id).join(", ")})`;
}
