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
    bulkObjectsWrite: () => any;
    bulkUsersWrite: () => any;
    bulkUsersPowerCreeps: () => any;
    bulkTransactionsWrite: () => any;
    bulkUsersMoney: () => any;
    bulkUsersResources: () => any;
    bulkMarketOrders: () => any;
    bulkMarketIntershardOrders: () => any;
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
  marketProcessor: (scope: any) => void;
  powerProcessor: (scope: any) => void;
  terminalNetwork: {
    buildGrid: (activeNodeRooms: string[], bounds: { x: number; y: number; width: number; height: number }) => any;
    isConnected: (grid: any, roomName1: string, roomName2: string) => boolean;
  };
}

let cachedHandle: ReferenceEngineHandle | null = null;
let resolvePatched = false;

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
  const engineSrcDir = dirname(processorPath);

  if (!resolvePatched) {
    resolvePatched = true;
    const resolveCache = new Map<string, string>();
    const origResolveFilename = (Module as any)._resolveFilename;
    (Module as any)._resolveFilename = function (request: string, parent: any, isMain: boolean, options: any) {
      if (parent && typeof parent.filename === "string" && parent.filename.startsWith(engineSrcDir) && !options) {
        const key = `${parent.filename}\0${request}`;
        const hit = resolveCache.get(key);
        if (hit !== undefined) return hit;
        const resolved = origResolveFilename.call(this, request, parent, isMain, options);
        resolveCache.set(key, resolved);
        return resolved;
      }
      return origResolveFilename.call(this, request, parent, isMain, options);
    };
  }

  const source = readFileSync(processorPath, "utf8");
  const patched = `${source}\nmodule.exports.processRoom = processRoom;\n`;

  const mod = new Module(processorPath);
  mod.filename = processorPath;
  mod.paths = Module._nodeModulePaths(engineSrcDir);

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

  const marketProcessor = require("@screeps/engine/src/processor/global-intents/market.js");
  const powerProcessor = require("@screeps/engine/src/processor/global-intents/power.js");
  const terminalNetwork = require("@screeps/engine/src/terminal-network.js");

  cachedHandle = {
    version: enginePkg.version,
    driver,
    processRoom: mod.exports.processRoom,
    marketProcessor,
    powerProcessor,
    terminalNetwork,
  };
  return cachedHandle;
}
