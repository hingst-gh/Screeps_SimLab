// sim/referee/loadEngine.ts — Loads @screeps/engine@4.4.4 processor.js in-memory
// via Module._compile (no modified copy on disk), verifying exact pinned version.

import { createRequire, Module } from "node:module";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PINNED_ENGINE_VERSION = "4.4.4";

export interface ReferenceEngineHandle {
  version: string;
  driver: {
    world: { objects: Record<string, any>; nextId: number };
    resetWorld: (objects?: Record<string, any>) => void;
  };
  processRoom: (
    roomId: string,
    payload: {
      intents: { users: Record<string, { objects: Record<string, Record<string, any>> }> };
      roomObjects: Record<string, any>;
      users: Record<string, any>;
      roomTerrain: Array<{ terrain: string }>;
      gameTime: number;
      roomInfo: Record<string, any>;
      flags: any[];
    },
  ) => Promise<any>;
}

let cachedHandle: ReferenceEngineHandle | null = null;

export function loadReferenceEngine(): ReferenceEngineHandle {
  if (cachedHandle) return cachedHandle;

  const require = createRequire(import.meta.url);
  const enginePkg = require("@screeps/engine/package.json") as { version: string };
  if (enginePkg.version !== PINNED_ENGINE_VERSION) {
    throw new Error(
      `Expected @screeps/engine@${PINNED_ENGINE_VERSION} for referee, found ${enginePkg.version}. Run npm ci.`,
    );
  }

  const driverPath = resolve(__dirname, "inMemoryDriver.cjs");
  process.env.DRIVER_MODULE = driverPath;

  const driver = require(driverPath);
  const processorPath = require.resolve("@screeps/engine/src/processor.js");
  const source = readFileSync(processorPath, "utf8");
  const patched = `${source}\nmodule.exports.processRoom = processRoom;\n`;

  const mod = new Module(processorPath);
  mod.filename = processorPath;
  mod.paths = Module._nodeModulePaths(dirname(processorPath));

  // @screeps/engine/src/processor.js:615 installs a setInterval(..., 1000) to flush
  // unhandled q rejections. Unref it so Node exits cleanly when tests/CLI finish.
  const origSetInterval = globalThis.setInterval;
  (globalThis as any).setInterval = (...args: any[]) => {
    const h = (origSetInterval as any)(...args);
    if (h && typeof h.unref === "function") h.unref();
    return h;
  };
  try {
    mod._compile(patched, processorPath);
  } finally {
    globalThis.setInterval = origSetInterval;
  }

  if (typeof mod.exports?.processRoom !== "function") {
    throw new Error(
      `Failed to export processRoom from @screeps/engine@${enginePkg.version}/src/processor.js`,
    );
  }

  cachedHandle = {
    version: enginePkg.version,
    driver,
    processRoom: mod.exports.processRoom,
  };
  return cachedHandle;
}
