// sim/tools/opponents.ts — On-demand pinned HTTPS opponent loader & cache verifier (Sections 7.2, 8.2).

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isHoldoutId } from "../maps/pool.ts";
import { assertIgnoredCachePath } from "../maps/roomImporter.ts";

export const DEFAULT_OPPONENTS_MANIFEST = resolve("sim/opponents.json");
export const DEFAULT_OPPONENTS_CACHE = resolve(".sim-cache/opponents");

const SENSITIVE_ENV_RE = /TOKEN|KEY|SECRET|PASSWORD|AUTH/i;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
const SAFE_NAME_RE = /^[a-zA-Z0-9._-]+$/;

export interface OpponentEntry {
  name: string;
  url: string;
  commit: string;
  licence: string;
  bundlePath: string;
  buildSteps: string[];
  needsInstallScripts: boolean;
  attacksOnItsOwn: boolean;
  howToAttack: string;
  holdout: boolean;
}

export interface OpponentMeta {
  name: string;
  url: string;
  commit: string;
  licence: string;
  bundlePath: string;
  sha256: string;
  fetchedAt: string;
}

export interface CachedOpponentResult {
  entry: OpponentEntry;
  cacheDir: string;
  bundlePath: string;
  sha256: string;
  fromCache: boolean;
}

export function validateOpponentEntry(
  raw: any,
  opts?: { allowFileUrlForTest?: boolean },
): OpponentEntry {
  if (!raw || typeof raw !== "object") {
    throw new Error("Opponent entry must be an object");
  }
  if (typeof raw.name !== "string" || !SAFE_NAME_RE.test(raw.name)) {
    throw new Error(`Invalid opponent name '${String(raw.name)}'`);
  }
  if (typeof raw.url !== "string" || !raw.url.trim()) {
    throw new Error(`Opponent '${raw.name}' is missing 'url'`);
  }
  const url = raw.url.trim();
  const isHttps = url.startsWith("https://");
  const isAllowedTestFile = Boolean(opts?.allowFileUrlForTest && url.startsWith("file://"));
  if (!isHttps && !isAllowedTestFile) {
    throw new Error(`Opponent '${raw.name}' url must use HTTPS (got '${url}')`);
  }
  if (typeof raw.commit !== "string" || !COMMIT_SHA_RE.test(raw.commit)) {
    throw new Error(
      `Opponent '${raw.name}' commit must be a 40-char lowercase hex SHA (got '${String(raw.commit)}')`,
    );
  }
  if (typeof raw.licence !== "string" || !raw.licence.trim()) {
    throw new Error(`Opponent '${raw.name}' is missing 'licence'`);
  }
  if (typeof raw.bundlePath !== "string" || !raw.bundlePath.trim() || isAbsolute(raw.bundlePath)) {
    throw new Error(`Opponent '${raw.name}' has invalid relative bundlePath '${String(raw.bundlePath)}'`);
  }
  const relCheck = relative("/root", resolve("/root", raw.bundlePath));
  if (!relCheck || relCheck.startsWith("..") || isAbsolute(relCheck)) {
    throw new Error(`Opponent '${raw.name}' bundlePath escapes cache root: '${raw.bundlePath}'`);
  }
  if (!Array.isArray(raw.buildSteps) || raw.buildSteps.some((s: any) => typeof s !== "string")) {
    throw new Error(`Opponent '${raw.name}' buildSteps must be an array of strings`);
  }
  return {
    name: raw.name,
    url,
    commit: raw.commit,
    licence: raw.licence,
    bundlePath: raw.bundlePath,
    buildSteps: [...raw.buildSteps],
    needsInstallScripts: Boolean(raw.needsInstallScripts),
    attacksOnItsOwn: Boolean(raw.attacksOnItsOwn),
    howToAttack: typeof raw.howToAttack === "string" ? raw.howToAttack : "",
    holdout: typeof raw.holdout === "boolean" ? raw.holdout : isHoldoutId(raw.name),
  };
}

export function validateOpponentManifest(
  raw: any,
  opts?: { allowFileUrlForTest?: boolean },
): OpponentEntry[] {
  const list: any[] = Array.isArray(raw) ? raw : raw?.opponents;
  if (!Array.isArray(list)) {
    throw new Error("Opponent manifest must be an array or { opponents: [...] }");
  }
  const seen = new Set<string>();
  const out: OpponentEntry[] = [];
  for (const item of list) {
    const entry = validateOpponentEntry(item, opts);
    if (seen.has(entry.name)) {
      throw new Error(`Duplicate opponent name '${entry.name}' in manifest`);
    }
    seen.add(entry.name);
    out.push(entry);
  }
  return out;
}

export function listOpponents(
  manifestPath: string = DEFAULT_OPPONENTS_MANIFEST,
  opts?: { allowFileUrlForTest?: boolean },
): OpponentEntry[] {
  const abs = resolve(manifestPath);
  if (!existsSync(abs)) {
    throw new Error(`Opponent manifest not found: ${abs}`);
  }
  const raw = JSON.parse(readFileSync(abs, "utf8"));
  return validateOpponentManifest(raw, opts);
}

/**
 * Construct a minimal clean environment for fetching/building third-party bots.
 * Strips all environment variables matching TOKEN/KEY/SECRET/PASSWORD/AUTH and isolates
 * HOME, npmrc, and git config inside `tempHome`.
 */
export function buildCleanChildEnv(
  tempHome: string,
  includeProxy: boolean,
  sourceEnv: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const tmpSub = join(tempHome, "tmp");
  const env: Record<string, string | undefined> = {
    PATH: sourceEnv.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: tempHome,
    USERPROFILE: tempHome,
    TMPDIR: tmpSub,
    TEMP: tmpSub,
    NODE_ENV: sourceEnv.NODE_ENV ?? "production",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(tempHome, ".gitconfig"),
    GIT_TERMINAL_PROMPT: "0",
    NPM_CONFIG_USERCONFIG: join(tempHome, ".npmrc"),
    NPM_CONFIG_CACHE: join(tempHome, ".npm-cache"),
  };
  if (includeProxy) {
    const proxyKeys = [
      "HTTPS_PROXY",
      "https_proxy",
      "HTTP_PROXY",
      "http_proxy",
      "NO_PROXY",
      "no_proxy",
      "NODE_EXTRA_CA_CERTS",
      "SSL_CERT_FILE",
      "SSL_CERT_DIR",
      "GIT_SSL_CAINFO",
    ];
    for (const k of proxyKeys) {
      if (sourceEnv[k]) env[k] = sourceEnv[k];
    }
  }
  for (const k of Object.keys(env)) {
    if (SENSITIVE_ENV_RE.test(k)) {
      delete env[k];
    }
  }
  return env;
}

export function computePathSha256(targetPath: string): string {
  const st = statSync(targetPath);
  if (st.isFile()) {
    return createHash("sha256").update(readFileSync(targetPath)).digest("hex");
  }
  if (!st.isDirectory()) {
    throw new Error(`Cannot hash non-file/non-directory path: ${targetPath}`);
  }
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const est = statSync(full);
      if (est.isDirectory()) walk(full);
      else if (est.isFile()) files.push(full);
    }
  };
  walk(targetPath);
  files.sort((a, b) => relative(targetPath, a).localeCompare(relative(targetPath, b)));
  const h = createHash("sha256");
  for (const f of files) {
    const relPosix = relative(targetPath, f).replace(/\\/g, "/");
    h.update(relPosix);
    h.update("\0");
    h.update(createHash("sha256").update(readFileSync(f)).digest("hex"));
    h.update("\n");
  }
  return h.digest("hex");
}

function runChecked(cmd: string, args: string[], cwd: string, env: Record<string, string | undefined>, shell = false): string {
  const res = shell
    ? spawnSync("/bin/sh", ["-c", cmd], { cwd, env, encoding: "utf8", stdio: "pipe" })
    : spawnSync(cmd, args, { cwd, env, encoding: "utf8", stdio: "pipe" });
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || res.error?.message || "").trim().slice(0, 800);
    throw new Error(`Command failed (${cmd} ${args.join(" ")}): exit=${res.status ?? "null"} ${detail}`);
  }
  return (res.stdout ?? "").trim();
}

export function ensureOpponentCached(
  name: string,
  opts?: {
    manifestPath?: string;
    cacheDir?: string;
    offline?: boolean;
    allowFileUrlForTest?: boolean;
    onLog?: (msg: string) => void;
  },
): CachedOpponentResult {
  const manifestPath = opts?.manifestPath ?? DEFAULT_OPPONENTS_MANIFEST;
  const cacheRoot = resolve(opts?.cacheDir ?? DEFAULT_OPPONENTS_CACHE);
  assertIgnoredCachePath(cacheRoot, "opponent cache");
  const log = opts?.onLog ?? ((msg: string) => process.stdout.write(`${msg}\n`));

  const entries = listOpponents(manifestPath, { allowFileUrlForTest: opts?.allowFileUrlForTest });
  const entry = entries.find((e) => e.name === name);
  if (!entry) {
    throw new Error(`Unknown opponent '${name}' (not listed in ${manifestPath})`);
  }

  const targetDir = join(cacheRoot, entry.name, entry.commit);
  const metaPath = join(targetDir, "meta.json");
  const bundlePath = resolve(targetDir, entry.bundlePath);
  const relBundle = relative(targetDir, bundlePath);
  if (!relBundle || relBundle.startsWith("..") || isAbsolute(relBundle)) {
    throw new Error(`Opponent '${entry.name}' bundlePath escapes cache dir`);
  }

  if (existsSync(metaPath) && existsSync(bundlePath)) {
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as OpponentMeta;
    if (meta.name !== entry.name || meta.commit !== entry.commit) {
      throw new Error(`Cached opponent metadata mismatch in '${metaPath}'`);
    }
    const actualSha = computePathSha256(bundlePath);
    if (actualSha !== meta.sha256) {
      throw new Error(
        `Cached opponent '${entry.name}@${entry.commit}' SHA-256 mismatch: expected ${meta.sha256}, got ${actualSha}`,
      );
    }
    return { entry, cacheDir: targetDir, bundlePath, sha256: actualSha, fromCache: true };
  }

  if (opts?.offline) {
    throw new Error(
      `Opponent '${entry.name}' (${entry.commit}) is not cached at '${targetDir}' and --offline was set`,
    );
  }

  log(`[opponents] Fetching ${entry.name}@${entry.commit} (licence: ${entry.licence})`);
  const tempHome = mkdtempSync(join(tmpdir(), "simlab-opp-"));
  mkdirSync(join(tempHome, "tmp"), { recursive: true });
  const env = buildCleanChildEnv(tempHome, true);

  try {
    rmSync(targetDir, { recursive: true, force: true });
    mkdirSync(targetDir, { recursive: true });

    runChecked("git", ["init", targetDir], tempHome, env);
    runChecked("git", ["-C", targetDir, "remote", "add", "origin", entry.url], targetDir, env);
    try {
      runChecked("git", ["-C", targetDir, "fetch", "--depth", "1", "origin", entry.commit], targetDir, env);
    } catch {
      runChecked("git", ["-C", targetDir, "fetch", "origin"], targetDir, env);
    }
    runChecked("git", ["-C", targetDir, "checkout", "--detach", entry.commit], targetDir, env);
    const head = runChecked("git", ["-C", targetDir, "rev-parse", "HEAD"], targetDir, env);
    if (head !== entry.commit) {
      throw new Error(`Fetched commit mismatch for '${entry.name}': expected ${entry.commit}, got ${head}`);
    }

    for (const step of entry.buildSteps) {
      log(`[opponents] Building ${entry.name}: ${step}`);
      runChecked(step, [], targetDir, env, true);
    }

    if (!existsSync(bundlePath)) {
      throw new Error(`Opponent '${entry.name}' build completed, but bundle path '${entry.bundlePath}' is missing`);
    }
    const sha256 = computePathSha256(bundlePath);
    const meta: OpponentMeta = {
      name: entry.name,
      url: entry.url,
      commit: entry.commit,
      licence: entry.licence,
      bundlePath: entry.bundlePath,
      sha256,
      fetchedAt: new Date().toISOString(),
    };
    writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");
    return { entry, cacheDir: targetDir, bundlePath, sha256, fromCache: false };
  } catch (err) {
    rmSync(targetDir, { recursive: true, force: true });
    throw err;
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }
}

export function fetchAllOpponents(opts?: {
  manifestPath?: string;
  cacheDir?: string;
  offline?: boolean;
  allowFileUrlForTest?: boolean;
  onLog?: (msg: string) => void;
}): CachedOpponentResult[] {
  const entries = listOpponents(opts?.manifestPath, { allowFileUrlForTest: opts?.allowFileUrlForTest });
  return entries.map((e) => ensureOpponentCached(e.name, opts));
}
