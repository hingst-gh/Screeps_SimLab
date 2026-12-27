// sim/runner/opponentPool.ts — Opponent pool manifest combining scripted attack plans,
// pinned public opponents, and local saved bot bundles (Section 6.3, 7.2).

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { ATTACK_PLAN_NAMES } from "../scenarios/attackPlans.ts";
import { computePathSha256, DEFAULT_OPPONENTS_MANIFEST, listOpponents } from "../tools/opponents.ts";
import { isHoldoutId } from "../maps/pool.ts";

export interface PoolMember {
  name: string;
  kind: "attack-plan" | "opponent" | "bundle";
  target: string; // plan name, opponent:<name>, or relative/absolute bundle path
  role: "attacker" | "defender" | "both";
  holdout: boolean;
  sha256?: string;
  addedAt?: string;
  notes?: string;
}

export interface OpponentPoolManifest {
  version: number;
  members: PoolMember[];
}

export const DEFAULT_POOL_DIR = resolve("sim/pool");
export const POOL_MANIFEST_FILE = "manifest.json";

export function loadPoolManifest(poolDirOrFile: string): { poolDir: string; manifest: OpponentPoolManifest } {
  const abs = resolve(poolDirOrFile);
  const manifestPath = abs.endsWith(".json") ? abs : join(abs, POOL_MANIFEST_FILE);
  const poolDir = abs.endsWith(".json") ? resolve(abs, "..") : abs;
  if (!existsSync(manifestPath)) {
    return { poolDir, manifest: { version: 1, members: [] } };
  }
  const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as any;
  let members: PoolMember[];
  if (Array.isArray(raw?.members)) {
    members = raw.members;
  } else if (Array.isArray(raw?.opponents)) {
    members = raw.opponents.map((o: any) => ({
      name: String(o.name),
      kind: "opponent" as const,
      target: `opponent:${o.name}`,
      role: o.attacksOnItsOwn ? ("both" as const) : ("defender" as const),
      holdout: Boolean(o.holdout),
      ...(typeof o.howToAttack === "string" ? { notes: o.howToAttack } : {}),
    }));
  } else {
    members = [];
  }
  return { poolDir, manifest: { version: raw?.version ?? 1, members } };
}

export function buildDefaultPoolMembers(opts?: {
  includeOpponentsManifest?: boolean;
  opponentsManifestPath?: string;
}): PoolMember[] {
  const members: PoolMember[] = [];
  for (const plan of ATTACK_PLAN_NAMES) {
    members.push({
      name: plan,
      kind: "attack-plan",
      target: plan,
      role: "attacker",
      holdout: isHoldoutId(plan),
    });
  }
  if (opts?.includeOpponentsManifest !== false) {
    const manifestPath = opts?.opponentsManifestPath ?? DEFAULT_OPPONENTS_MANIFEST;
    if (existsSync(manifestPath)) {
      for (const opp of listOpponents(manifestPath)) {
        members.push({
          name: opp.name,
          kind: "opponent",
          target: `opponent:${opp.name}`,
          role: opp.attacksOnItsOwn ? "both" : "defender",
          holdout: opp.holdout,
          notes: opp.howToAttack,
        });
      }
    }
  }
  return members;
}

export function resolvePoolMembers(opts?: {
  poolPath?: string;
  includeDefaults?: boolean;
  opponentsManifestPath?: string;
}): PoolMember[] {
  if (!opts?.poolPath) {
    return buildDefaultPoolMembers({ opponentsManifestPath: opts?.opponentsManifestPath });
  }
  const { poolDir, manifest } = loadPoolManifest(opts.poolPath);
  const resolved: PoolMember[] = [];
  const seen = new Set<string>();
  for (const m of manifest.members) {
    const target =
      m.kind === "bundle" && !m.target.startsWith("/") && !/^[A-Za-z]:\\/.test(m.target)
        ? resolve(poolDir, m.target)
        : m.target;
    if (m.kind === "bundle" && m.sha256 && existsSync(target)) {
      const actual = computePathSha256(target);
      if (actual !== m.sha256) {
        throw new Error(`Pool bundle '${m.name}' SHA-256 mismatch: expected ${m.sha256}, got ${actual}`);
      }
    }
    resolved.push({ ...m, target });
    seen.add(m.name);
  }
  if (opts.includeDefaults) {
    for (const d of buildDefaultPoolMembers({ opponentsManifestPath: opts.opponentsManifestPath })) {
      if (!seen.has(d.name)) resolved.push(d);
    }
  }
  return resolved;
}

export function addToOpponentPool(opts: {
  name: string;
  bundlePath: string;
  poolDir?: string;
  role?: "attacker" | "defender" | "both";
  holdout?: boolean;
  notes?: string;
}): { poolDir: string; manifestPath: string; member: PoolMember } {
  const safeName = opts.name.trim();
  if (!/^[a-zA-Z0-9._-]+$/.test(safeName)) {
    throw new Error(`Invalid pool member name '${opts.name}'`);
  }
  const srcAbs = resolve(opts.bundlePath);
  if (!existsSync(srcAbs)) {
    throw new Error(`Bundle path not found: ${srcAbs}`);
  }
  const poolDir = resolve(opts.poolDir ?? DEFAULT_POOL_DIR);
  const bundlesDir = join(poolDir, "bundles");
  mkdirSync(bundlesDir, { recursive: true });

  const destName = `${safeName}-${basename(srcAbs)}`;
  const destAbs = join(bundlesDir, destName);
  copyFileSync(srcAbs, destAbs);
  const sha256 = createHash("sha256").update(readFileSync(destAbs)).digest("hex");

  const manifestPath = join(poolDir, POOL_MANIFEST_FILE);
  const { manifest } = loadPoolManifest(poolDir);
  const member: PoolMember = {
    name: safeName,
    kind: "bundle",
    target: `bundles/${destName}`,
    role: opts.role ?? "both",
    holdout: opts.holdout ?? isHoldoutId(safeName),
    sha256,
    addedAt: new Date().toISOString(),
    ...(opts.notes ? { notes: opts.notes } : {}),
  };
  const idx = manifest.members.findIndex((m) => m.name === safeName);
  if (idx >= 0) manifest.members[idx] = member;
  else manifest.members.push(member);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  return { poolDir, manifestPath, member };
}
