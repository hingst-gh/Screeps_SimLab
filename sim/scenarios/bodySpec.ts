// sim/scenarios/bodySpec.ts — Accepts either a body part array or a part-count shorthand map.

import { findNearestName } from "./validation.ts";

export type BodySpec = string[] | Record<string, number>;

export const CANONICAL_BODY_PART_ORDER: ReadonlyArray<string> = [
  "tough",
  "work",
  "carry",
  "attack",
  "ranged_attack",
  "heal",
  "claim",
  "move",
];

const VALID_BODY_PARTS = new Set<string>(CANONICAL_BODY_PART_ORDER);

export function expandBodySpec(spec: BodySpec, contextPath = "body"): string[] {
  if (Array.isArray(spec)) {
    if (spec.length < 1 || spec.length > 50) {
      throw new Error(`Invalid '${contextPath}': expected 1..50 body parts (got ${spec.length})`);
    }
    const out: string[] = [];
    for (let i = 0; i < spec.length; i++) {
      const part = String(spec[i]);
      if (!VALID_BODY_PARTS.has(part)) {
        const nearest = findNearestName(part, VALID_BODY_PARTS);
        throw new Error(
          `Unknown body part '${part}' at '${contextPath}[${i}]'.${nearest ? ` Did you mean '${nearest}'?` : ` Valid parts: ${CANONICAL_BODY_PART_ORDER.join(", ")}`}`,
        );
      }
      out.push(part);
    }
    return out;
  }

  if (!spec || typeof spec !== "object") {
    throw new Error(`Invalid '${contextPath}': expected part array or part-count map`);
  }

  const counts = new Map<string, number>();
  let total = 0;
  for (const [part, rawCount] of Object.entries(spec)) {
    if (!VALID_BODY_PARTS.has(part)) {
      const nearest = findNearestName(part, VALID_BODY_PARTS);
      throw new Error(
        `Unknown body part '${part}' at '${contextPath}.${part}'.${nearest ? ` Did you mean '${nearest}'?` : ` Valid parts: ${CANONICAL_BODY_PART_ORDER.join(", ")}`}`,
      );
    }
    if (typeof rawCount !== "number" || !Number.isInteger(rawCount) || rawCount < 0) {
      throw new Error(
        `Invalid body part count at '${contextPath}.${part}': '${String(rawCount)}' (expected non-negative integer)`,
      );
    }
    counts.set(part, rawCount);
    total += rawCount;
  }

  if (total < 1 || total > 50) {
    throw new Error(`Invalid '${contextPath}': total body part count must be 1..50 (got ${total})`);
  }

  const out: string[] = [];
  for (const part of CANONICAL_BODY_PART_ORDER) {
    const n = counts.get(part) ?? 0;
    for (let i = 0; i < n; i++) out.push(part);
  }
  return out;
}
