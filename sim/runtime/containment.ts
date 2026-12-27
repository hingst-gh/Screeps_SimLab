// sim/runtime/containment.ts — Detects OS/Node containment for untrusted `opponent:` seats
// (Sections 7.2 point 4, 8.3, 8.4, 9.4).

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { ExecutionMode } from "./botDrivers.ts";

export interface ContainmentProbe {
  platform: string;
  inContainer: boolean;
  hasNodePermission: boolean;
  unshareArgs: string[] | null;
  unshareMode: "net" | "user+net" | "none";
  level: string;
  networkIsolated: boolean;
}

export const DOCKER_ONE_LINER =
  'docker run --rm --network none -v "${PWD}:/work:ro" -v "${PWD}/sim-out:/out" screeps-simlab siege-matrix --profile routine --out /out --offline';

let cachedDefaultProbe: ContainmentProbe | null = null;

function probeNodePermission(): boolean {
  try {
    const res = spawnSync(process.execPath, ["--permission", "-e", ""], {
      encoding: "utf8",
      stdio: "pipe",
      timeout: 5000,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

function probeUnshare(): { args: string[] | null; mode: "net" | "user+net" | "none" } {
  try {
    const direct = spawnSync("unshare", ["--net", "true"], {
      encoding: "utf8",
      stdio: "pipe",
      timeout: 5000,
    });
    if (direct.status === 0) return { args: ["--net"], mode: "net" };
  } catch {
    // ignore
  }
  try {
    const userNet = spawnSync("unshare", ["--user", "--net", "true"], {
      encoding: "utf8",
      stdio: "pipe",
      timeout: 5000,
    });
    if (userNet.status === 0) return { args: ["--user", "--net"], mode: "user+net" };
  } catch {
    // ignore
  }
  return { args: null, mode: "none" };
}

function formatLevel(p: {
  inContainer: boolean;
  hasNodePermission: boolean;
  unshareMode: "net" | "user+net" | "none";
}): string {
  const parts: string[] = [];
  if (p.inContainer) parts.push("container");
  if (p.unshareMode === "net") parts.push("unshare --net");
  else if (p.unshareMode === "user+net") parts.push("unshare --user --net");
  if (p.hasNodePermission) parts.push("node --permission");
  return parts.length > 0 ? parts.join(" + ") : "none";
}

export function probeContainment(opts?: {
  platform?: string;
  env?: Record<string, string | undefined>;
  isContainer?: boolean;
  hasNodePermission?: boolean;
  unshareArgs?: string[] | null;
  unshareMode?: "net" | "user+net" | "none";
}): ContainmentProbe {
  const isDefault =
    !opts ||
    (opts.platform === undefined &&
      opts.env === undefined &&
      opts.isContainer === undefined &&
      opts.hasNodePermission === undefined &&
      opts.unshareArgs === undefined &&
      opts.unshareMode === undefined);
  if (isDefault && cachedDefaultProbe) return cachedDefaultProbe;

  const platform = opts?.platform ?? process.platform;
  const env = opts?.env ?? process.env;
  const inContainer = opts?.isContainer ?? (env.SIMLAB_CONTAINER === "1" || existsSync("/.dockerenv"));
  const hasNodePermission =
    opts?.hasNodePermission !== undefined
      ? opts.hasNodePermission
      : platform === "win32" && !inContainer
        ? false
        : probeNodePermission();
  let unshareArgs: string[] | null;
  let unshareMode: "net" | "user+net" | "none";
  if (opts?.unshareArgs !== undefined || opts?.unshareMode !== undefined) {
    unshareArgs = opts.unshareArgs ?? null;
    unshareMode = opts.unshareMode ?? (unshareArgs ? (unshareArgs.includes("--user") ? "user+net" : "net") : "none");
  } else if (platform === "linux") {
    const probed = probeUnshare();
    unshareArgs = probed.args;
    unshareMode = probed.mode;
  } else {
    unshareArgs = null;
    unshareMode = "none";
  }

  const probe: ContainmentProbe = {
    platform,
    inContainer,
    hasNodePermission,
    unshareArgs,
    unshareMode,
    level: formatLevel({ inContainer, hasNodePermission, unshareMode }),
    networkIsolated: inContainer || unshareArgs !== null,
  };
  if (isDefault) cachedDefaultProbe = probe;
  return probe;
}

export function assertOpponentContainment(opts?: {
  mode?: ExecutionMode;
  unsafeOpponents?: boolean;
  platform?: string;
  env?: Record<string, string | undefined>;
  isContainer?: boolean;
  hasNodePermission?: boolean;
  unshareArgs?: string[] | null;
  unshareMode?: "net" | "user+net" | "none";
  onLog?: (msg: string) => void;
}): ContainmentProbe {
  if (opts?.mode === "fast") {
    throw new Error("Opponent seats are refused in fast in-process mode; use --mode vm or --mode auto.");
  }
  const probe = probeContainment(opts);
  const log = opts?.onLog ?? (() => {});

  if (probe.platform === "win32" && !probe.inContainer) {
    throw new Error(
      `Opponent seats are refused on Windows outside a network-disabled container.\nRun inside Docker instead:\n  ${DOCKER_ONE_LINER}`,
    );
  }

  if (!probe.inContainer && !probe.hasNodePermission && !probe.unshareArgs) {
    if (!opts?.unsafeOpponents) {
      throw new Error(
        "Opponent seats require containment (node --permission, unshare --net / --user --net, or a network-disabled container). Pass --unsafe-opponents only if you accept running untrusted code without OS containment.",
      );
    }
    const unsafeProbe: ContainmentProbe = { ...probe, level: "unsafe-uncontained" };
    log("[containment] WARNING: running opponent seat with --unsafe-opponents (level=unsafe-uncontained)");
    return unsafeProbe;
  }

  log(`[containment] opponent seat containment level: ${probe.level}`);
  return probe;
}
