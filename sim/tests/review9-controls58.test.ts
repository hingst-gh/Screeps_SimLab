import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import vm from "node:vm";
import { formatRoomName, parseRoomName } from "../engine/coords.ts";
import { encodeTerrain } from "../maps/mapGenerator.ts";
import { importMapFromScreeps } from "../maps/mapImporter.ts";
import { importRoomFromScreeps } from "../maps/roomImporter.ts";
import { EXCLUDED_RULES } from "../referee/exclusions.ts";
import { runMatch } from "../runner/matchRunner.ts";
import { loadScenarioFile } from "../scenarios/loader.ts";

const CLI_PATH = resolve("sim/cli.ts");

function runCli(args: string[]): { stdout: string; stderr: string; status: number } {
  try {
    const out = execFileSync(process.execPath, ["--no-warnings", CLI_PATH, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { stdout: out, stderr: "", status: 0 };
  } catch (err: any) {
    return {
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? ""),
      status: typeof err.status === "number" ? err.status : 1,
    };
  }
}

function makeOpenTerrainEncoded(): string {
  const terrain = new Uint8Array(2500);
  for (let i = 0; i < 50; i++) {
    terrain[i] = 1;
    terrain[49 * 50 + i] = 1;
    terrain[i * 50] = 1;
    terrain[i * 50 + 49] = 1;
  }
  // Open exits along all 4 sides (10..39)
  for (let i = 10; i <= 39; i++) {
    terrain[i] = 0;
    terrain[49 * 50 + i] = 0;
    terrain[i * 50] = 0;
    terrain[i * 50 + 49] = 0;
  }
  return encodeTerrain(terrain);
}

async function loadOne(p: string) {
  return (await loadScenarioFile(p))[0];
}

function makeMockMapFetch(centerRoom: string, roomsObjects: Record<string, any[]>, myMem: Record<string, any>) {
  const terrainEncoded = makeOpenTerrainEncoded();
  return (async (urlInput: any) => {
    const url = String(urlInput);
    if (url.includes("/api/auth/me")) {
      return { ok: true, status: 200, json: async () => ({ _id: "u_self", username: "SelfOwner" }) };
    }
    if (url.includes("/api/user/memory")) {
      return { ok: true, status: 200, json: async () => ({ ok: 1, data: JSON.stringify(myMem) }) };
    }
    if (url.includes("/api/game/room-terrain")) {
      return { ok: true, status: 200, json: async () => ({ ok: 1, terrain: [{ terrain: terrainEncoded }] }) };
    }
    if (url.includes("/api/game/room-objects")) {
      const m = /[?&]room=([^&]+)/.exec(url);
      const rn = m ? decodeURIComponent(m[1]) : centerRoom;
      return { ok: true, status: 200, json: async () => ({ ok: 1, objects: roomsObjects[rn] ?? [] }) };
    }
    throw new Error(`Unexpected mock URL: ${url}`);
  }) as typeof fetch;
}

describe("Review 9 Controls 5–8", () => {
  it("Control 5a: --with-foreign seat takeover assigns foreign base to seat and leaves self passive & memory unattached", async () => {
    const cacheRoot = resolve(".sim-cache", `test-r9-c5a-${Date.now()}`);
    const dir = mkdtempSync(join(tmpdir(), "simlab-r9-c5a-"));
    try {
      const realCenter = "E45S45";
      const cCoords = parseRoomName(realCenter)!;
      const realForeign = formatRoomName(cCoords.wx + 1, cCoords.wy);
      const mapOut = join(cacheRoot, "map");
      const apiCache = join(cacheRoot, "api");

      const roomsObjects: Record<string, any[]> = {
        [realCenter]: [
          { type: "source", x: 10, y: 40, energyCapacity: 3000 },
          { type: "mineral", x: 40, y: 10, mineralType: "H", mineralAmount: 50000, density: 2 },
          { type: "controller", x: 40, y: 40, user: "u_self", level: 6, progress: 1000, safeModeAvailable: 2 },
          { type: "spawn", x: 20, y: 20, user: "u_self", hits: 5000, hitsMax: 5000, name: `Self_${realCenter}`, store: { energy: 300 } },
          { type: "tower", x: 22, y: 20, user: "u_self", hits: 3000, hitsMax: 3000, store: { energy: 900 } },
        ],
        [realForeign]: [
          { type: "source", x: 12, y: 40, energyCapacity: 3000 },
          { type: "mineral", x: 42, y: 10, mineralType: "O", mineralAmount: 50000, density: 2 },
          { type: "controller", x: 38, y: 38, user: "u_other", level: 6, progress: 500, safeModeAvailable: 1 },
          { type: "spawn", x: 25, y: 25, user: "u_other", hits: 5000, hitsMax: 5000, name: `Foe_${realForeign}`, store: { energy: 250 } },
          { type: "tower", x: 27, y: 25, user: "u_other", hits: 3000, hitsMax: 3000, store: { energy: 800 } },
          { type: "storage", x: 25, y: 28, user: "u_other", hits: 10000, hitsMax: 10000, store: { energy: 45000 } },
          { type: "rampart", x: 25, y: 25, user: "u_other", hits: 500000, hitsMax: 30000000, isPublic: false },
        ],
      };

      const prevToken = process.env.SCREEPS_TOKEN;
      process.env.SCREEPS_TOKEN = "dummy-test-token";
      let imported;
      try {
        imported = await importMapFromScreeps({
          center: realCenter,
          size: 3,
          outDir: mapOut,
          apiCacheDir: apiCache,
          rateMs: 0,
          withForeign: true,
          withMemory: true,
          fetchImpl: makeMockMapFetch(realCenter, roomsObjects, { secretSelfMarker: true }),
        });
      } finally {
        if (prevToken === undefined) delete process.env.SCREEPS_TOKEN;
        else process.env.SCREEPS_TOKEN = prevToken;
      }

      const selfNeutral = imported.manifest.selfRooms[0];
      const foreignNeutral = Object.values(imported.manifest.rooms).find((r) => r.ownership === "foreign")!.roomName;
      assert.ok(selfNeutral && foreignNeutral && selfNeutral !== foreignNeutral);

      // Verify spawn names sanitized against real room names
      const manifestText = readFileSync(imported.manifestPath, "utf8");
      assert.ok(!manifestText.includes(realCenter), "realCenter leaked into manifest");
      assert.ok(!manifestText.includes(realForeign), "realForeign leaked into manifest");

      const probeBot = join(dir, "probe.js");
      writeFileSync(
        probeBot,
        `
module.exports.loop = function() {
  const myRooms = Object.values(Game.rooms).filter((r) => r.controller && r.controller.my).map((r) => r.name);
  const fRoom = Game.rooms[${JSON.stringify(foreignNeutral)}];
  const sRoom = Game.rooms[${JSON.stringify(selfNeutral)}];
  Memory.report = {
    myRooms,
    hasSelfMem: Boolean(Memory.secretSelfMarker),
    fSpawns: fRoom ? fRoom.find(FIND_MY_STRUCTURES, { filter: (s) => s.structureType === STRUCTURE_SPAWN }).length : -1,
    fTowers: fRoom ? fRoom.find(FIND_MY_STRUCTURES, { filter: (s) => s.structureType === STRUCTURE_TOWER }).length : -1,
    fStorageE: fRoom && fRoom.storage ? fRoom.storage.store.energy : -1,
    fCtrlLvl: fRoom && fRoom.controller ? fRoom.controller.level : -1,
    sCtrlMy: sRoom && sRoom.controller ? sRoom.controller.my : null,
    sCtrlOwner: sRoom && sRoom.controller && sRoom.controller.owner ? sRoom.controller.owner.username : null,
    sMySpawns: sRoom ? sRoom.find(FIND_MY_STRUCTURES, { filter: (s) => s.structureType === STRUCTURE_SPAWN }).length : -1,
    sHostileSpawns: sRoom ? sRoom.find(FIND_HOSTILE_STRUCTURES, { filter: (s) => s.structureType === STRUCTURE_SPAWN }).length : -1,
  };
};
`,
        "utf8",
      );

      // 1-seat scenario: blue takes over the foreign room; self room must remain passive & self memory not attached
      const s1Path = join(dir, "s1.json");
      writeFileSync(
        s1Path,
        JSON.stringify({
          name: "c5a-one-seat",
          goal: "economy",
          maxTicks: 2,
          executionMode: "vm",
          roomSpecs: [{ kind: "map", mapId: imported.manifestPath, includeForeignStructures: true }],
          seats: [{ id: "blue", username: "Blue", kind: "cjs", botPath: probeBot, roomName: foreignNeutral }],
          endConditions: { disableEarlyStop: true },
        }),
        "utf8",
      );
      const spec1 = await loadOne(s1Path);
      const res1 = await runMatch(spec1);
      assert.equal(res1.errors.length, 0, res1.errors.join("\n"));
      assert.equal(spec1.factions[0].initialMemory, undefined, "self memory.json must NOT auto-attach to foreign seat");

      // Re-run via console probe to inspect Memory.report cleanly
      const s1ProbePath = join(dir, "s1p.json");
      writeFileSync(
        s1ProbePath,
        JSON.stringify({
          name: "c5a-one-seat-probe",
          goal: "economy",
          maxTicks: 2,
          executionMode: "vm",
          roomSpecs: [{ kind: "map", mapId: imported.manifestPath, includeForeignStructures: true }],
          seats: [{ id: "blue", username: "Blue", kind: "cjs", botPath: probeBot, roomName: foreignNeutral }],
          creeps: [{ name: "scout", ownerId: "blue", roomName: selfNeutral, x: 25, y: 25, body: ["move"] }],
          events: [{ tick: 2, kind: "console", seat: "blue", console: "JSON.stringify(Memory.report)" }],
          endConditions: { disableEarlyStop: true },
        }),
        "utf8",
      );
      const res1p = await runMatch(await loadOne(s1ProbePath));
      const r1 = JSON.parse(res1p.consoleResults![0].value);
      assert.deepEqual(r1.myRooms, [foreignNeutral]);
      assert.equal(r1.hasSelfMem, false);
      assert.equal(r1.fSpawns, 1);
      assert.equal(r1.fTowers, 1);
      assert.equal(r1.fStorageE, 45000);
      assert.equal(r1.fCtrlLvl, 6);
      assert.equal(r1.sCtrlMy, false);
      assert.equal(r1.sCtrlOwner, "self");
      assert.equal(r1.sMySpawns, 0);
      assert.equal(r1.sHostileSpawns, 1);

      // 2-seat scenario: blue in self room, red in foreign room
      const s2Path = join(dir, "s2.json");
      writeFileSync(
        s2Path,
        JSON.stringify({
          name: "c5a-two-seat",
          goal: "economy",
          maxTicks: 2,
          executionMode: "vm",
          roomSpecs: [{ kind: "map", mapId: imported.manifestPath, includeForeignStructures: true }],
          seats: [
            { id: "blue", username: "Blue", kind: "cjs", botPath: probeBot, roomName: selfNeutral },
            { id: "red", username: "Red", kind: "cjs", botPath: probeBot, roomName: foreignNeutral },
          ],
          events: [
            { tick: 2, kind: "console", seat: "blue", console: "JSON.stringify(Memory.report)" },
            { tick: 2, kind: "console", seat: "red", console: "JSON.stringify(Memory.report)" },
          ],
          endConditions: { disableEarlyStop: true },
        }),
        "utf8",
      );
      const res2 = await runMatch(await loadOne(s2Path));
      assert.equal(res2.errors.length, 0, res2.errors.join("\n"));
      const blueR2 = JSON.parse(res2.consoleResults!.find((c) => c.seat === "blue")!.value);
      const redR2 = JSON.parse(res2.consoleResults!.find((c) => c.seat === "red")!.value);
      assert.deepEqual(blueR2.myRooms, [selfNeutral]);
      assert.equal(blueR2.hasSelfMem, true);
      assert.equal(blueR2.sMySpawns, 1);
      assert.deepEqual(redR2.myRooms, [foreignNeutral]);
      assert.equal(redR2.hasSelfMem, false);
      assert.equal(redR2.fSpawns, 1);
      assert.equal(redR2.fStorageE, 45000);
    } finally {
      rmSync(cacheRoot, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Control 5b: stripStructures strips non-natural buildings, resets controllers (RCL 1 or rcl 0 unowned), and validates input", async () => {
    const cacheRoot = resolve(".sim-cache", `test-r9-c5b-${Date.now()}`);
    const dir = mkdtempSync(join(tmpdir(), "simlab-r9-c5b-"));
    try {
      const realCenter = "E46S46";
      const mapOut = join(cacheRoot, "map");
      const apiCache = join(cacheRoot, "api");
      const prevToken = process.env.SCREEPS_TOKEN;
      process.env.SCREEPS_TOKEN = "dummy-test-token";
      let imported;
      try {
        imported = await importMapFromScreeps({
          center: realCenter,
          size: 1,
          outDir: mapOut,
          apiCacheDir: apiCache,
          rateMs: 0,
          withMemory: true,
          fetchImpl: makeMockMapFetch(
            realCenter,
            {
              [realCenter]: [
                { type: "source", x: 10, y: 40, energyCapacity: 3000 },
                { type: "mineral", x: 40, y: 10, mineralType: "U", mineralAmount: 50000, density: 2 },
                { type: "controller", x: 40, y: 40, user: "u_self", level: 7, progress: 9999, safeModeAvailable: 2 },
                { type: "spawn", x: 20, y: 20, user: "u_self", hits: 5000, hitsMax: 5000, name: "S1", store: { energy: 300 } },
                { type: "tower", x: 22, y: 20, user: "u_self", hits: 3000, hitsMax: 3000, store: { energy: 1000 } },
                { type: "storage", x: 20, y: 22, user: "u_self", hits: 10000, hitsMax: 10000, store: { energy: 100000 } },
                { type: "rampart", x: 20, y: 20, user: "u_self", hits: 1000000, hitsMax: 30000000, isPublic: false },
                { type: "road", x: 21, y: 20, hits: 5000, hitsMax: 5000 },
              ],
            },
            { shouldNotAttachOnStrip: true },
          ),
        });
      } finally {
        if (prevToken === undefined) delete process.env.SCREEPS_TOKEN;
        else process.env.SCREEPS_TOKEN = prevToken;
      }

      const rn = imported.manifest.selfRooms[0];
      const probeBot = join(dir, "probe.js");
      writeFileSync(
        probeBot,
        `
module.exports.loop = function() {
  const rm = Game.rooms[${JSON.stringify(rn)}];
  Memory.out = {
    structTypes: rm.find(FIND_STRUCTURES).map((s) => s.structureType).sort(),
    sources: rm.find(FIND_SOURCES).length,
    minerals: rm.find(FIND_MINERALS).length,
    ctrlLvl: rm.controller.level,
    ctrlMy: rm.controller.my,
    hasMem: Boolean(Memory.shouldNotAttachOnStrip),
  };
};
`,
        "utf8",
      );

      // Strip via roomSpecs[].stripStructures: true -> owned controller resets to RCL 1
      const s1 = join(dir, "strip1.json");
      writeFileSync(
        s1,
        JSON.stringify({
          name: "c5b-strip-map",
          goal: "economy",
          maxTicks: 2,
          executionMode: "vm",
          roomSpecs: [{ kind: "map", mapId: imported.manifestPath, stripStructures: true }],
          seats: [{ id: "blue", username: "Blue", kind: "cjs", botPath: probeBot, roomName: rn }],
          events: [{ tick: 2, kind: "console", seat: "blue", console: "JSON.stringify(Memory.out)" }],
          endConditions: { disableEarlyStop: true },
        }),
        "utf8",
      );
      const r1 = JSON.parse((await runMatch(await loadOne(s1))).consoleResults![0].value);
      assert.deepEqual(r1.structTypes, ["controller"]);
      assert.equal(r1.sources, 1);
      assert.equal(r1.minerals, 1);
      assert.equal(r1.ctrlLvl, 1);
      assert.equal(r1.ctrlMy, true);
      assert.equal(r1.hasMem, false);

      // Strip via seat.stripStructures: true + seat.rcl: 0 -> unowned controller
      const s2 = join(dir, "strip2.json");
      writeFileSync(
        s2,
        JSON.stringify({
          name: "c5b-strip-seat-unown",
          goal: "economy",
          maxTicks: 2,
          executionMode: "vm",
          roomSpecs: [{ kind: "map", mapId: imported.manifestPath }],
          seats: [{ id: "blue", username: "Blue", kind: "cjs", botPath: probeBot, roomName: rn, stripStructures: true, rcl: 0 }],
          creeps: [{ name: "scout", ownerId: "blue", roomName: rn, x: 25, y: 25, body: ["move"] }],
          events: [{ tick: 2, kind: "console", seat: "blue", console: "JSON.stringify(Memory.out)" }],
          endConditions: { disableEarlyStop: true },
        }),
        "utf8",
      );
      const r2 = JSON.parse((await runMatch(await loadOne(s2))).consoleResults![0].value);
      assert.deepEqual(r2.structTypes, ["controller"]);
      assert.equal(r2.ctrlLvl, 0);
      assert.equal(r2.ctrlMy, false);

      // Validation rejects typo and non-boolean
      const badTypo = join(dir, "bad-typo.json");
      writeFileSync(
        badTypo,
        JSON.stringify({
          name: "bad-typo",
          goal: "economy",
          maxTicks: 2,
          stripStructres: true,
          seats: [{ id: "blue", username: "Blue", kind: "cjs", botPath: probeBot }],
        }),
        "utf8",
      );
      await assert.rejects(() => loadScenarioFile(badTypo), /stripStructures/);

      const badType = join(dir, "bad-type.json");
      writeFileSync(
        badType,
        JSON.stringify({
          name: "bad-type",
          goal: "economy",
          maxTicks: 2,
          seats: [{ id: "blue", username: "Blue", kind: "cjs", botPath: probeBot, stripStructures: "yes" }],
        }),
        "utf8",
      );
      await assert.rejects(() => loadScenarioFile(badType), /stripStructures/);
    } finally {
      rmSync(cacheRoot, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Control 6: import-room and import-map carry all structure stores (including empty 0), lab mineralType, and factory level", async () => {
    const cacheRoot = resolve(".sim-cache", `test-r9-c6-${Date.now()}`);
    const dir = mkdtempSync(join(tmpdir(), "simlab-r9-c6-"));
    try {
      const realRoom = "E47S47";
      const objs = [
        { type: "source", x: 10, y: 40, energyCapacity: 3000 },
        { type: "mineral", x: 40, y: 10, mineralType: "X", mineralAmount: 50000, density: 2 },
        { type: "controller", x: 40, y: 40, user: "u_self", level: 8, progress: 0, safeModeAvailable: 1 },
        { type: "spawn", x: 20, y: 20, user: "u_self", hits: 5000, hitsMax: 5000, name: "S1", store: { energy: 180 } },
        { type: "extension", x: 21, y: 20, user: "u_self", hits: 1000, hitsMax: 1000, store: { energy: 100 } },
        { type: "extension", x: 22, y: 20, user: "u_self", hits: 1000, hitsMax: 1000, store: { energy: 0 } },
        { type: "tower", x: 23, y: 20, user: "u_self", hits: 3000, hitsMax: 3000, store: { energy: 750 } },
        { type: "tower", x: 24, y: 20, user: "u_self", hits: 3000, hitsMax: 3000, store: { energy: 0 } },
        { type: "link", x: 25, y: 20, user: "u_self", hits: 1000, hitsMax: 1000, store: { energy: 400 } },
        { type: "storage", x: 26, y: 20, user: "u_self", hits: 10000, hitsMax: 10000, store: { energy: 250000, H: 12000 } },
        { type: "terminal", x: 27, y: 20, user: "u_self", hits: 3000, hitsMax: 3000, store: { energy: 50000, XKHO2: 3500, utrium_bar: 400 } },
        { type: "lab", x: 28, y: 20, user: "u_self", hits: 500, hitsMax: 500, store: { energy: 1500, XUH2O: 2200 } },
        { type: "factory", x: 29, y: 20, user: "u_self", hits: 1000, hitsMax: 1000, level: 3, store: { energy: 4000, battery: 250 } },
        { type: "nuker", x: 30, y: 20, user: "u_self", hits: 1000, hitsMax: 1000, store: { energy: 150000, G: 2500 } },
        { type: "container", x: 31, y: 20, hits: 250000, hitsMax: 250000, store: { energy: 900, O: 150 } },
        { type: "powerSpawn", x: 32, y: 20, user: "u_self", hits: 5000, hitsMax: 5000, store: { energy: 3000, power: 40 } },
      ];
      const mockFetch = makeMockMapFetch(realRoom, { [realRoom]: objs }, {});

      const prevToken = process.env.SCREEPS_TOKEN;
      process.env.SCREEPS_TOKEN = "dummy-test-token";
      let roomImp;
      let mapImp;
      try {
        roomImp = await importRoomFromScreeps({
          roomName: realRoom,
          neutralId: "c6-room",
          outDir: join(cacheRoot, "room"),
          cacheDir: join(cacheRoot, "room-cache"),
          fetchImpl: mockFetch,
        });
        mapImp = await importMapFromScreeps({
          center: realRoom,
          size: 1,
          outDir: join(cacheRoot, "map"),
          apiCacheDir: join(cacheRoot, "map-cache"),
          rateMs: 0,
          fetchImpl: mockFetch,
        });
      } finally {
        if (prevToken === undefined) delete process.env.SCREEPS_TOKEN;
        else process.env.SCREEPS_TOKEN = prevToken;
      }

      const mapRn = mapImp.manifest.selfRooms[0];
      const auditBot = join(dir, "audit.js");
      writeFileSync(
        auditBot,
        `
module.exports.loop = function() {
  const rm = Object.values(Game.rooms)[0];
  const byPos = {};
  for (const s of rm.find(FIND_STRUCTURES)) {
    if (s.structureType === STRUCTURE_CONTROLLER) continue;
    const entry = { type: s.structureType, store: {} };
    if (s.store) {
      for (const k of Object.keys(s.store)) entry.store[k] = s.store[k];
    }
    if (s.structureType === STRUCTURE_LAB) entry.mineralType = s.mineralType;
    if (s.structureType === STRUCTURE_FACTORY) entry.level = s.level;
    byPos[s.pos.x + "," + s.pos.y] = entry;
  }
  Memory.audit = byPos;
};
`,
        "utf8",
      );

      const assertAudit = (audit: Record<string, any>, label: string) => {
        assert.equal(audit["20,20"].store.energy, 180, `${label}: spawn`);
        assert.equal(audit["21,20"].store.energy, 100, `${label}: ext full`);
        assert.equal(audit["22,20"].store.energy, 0, `${label}: empty ext preserved as 0`);
        assert.equal(audit["23,20"].store.energy, 750, `${label}: tower 750`);
        assert.equal(audit["24,20"].store.energy, 0, `${label}: empty tower preserved as 0`);
        assert.equal(audit["25,20"].store.energy, 400, `${label}: link`);
        assert.equal(audit["26,20"].store.energy, 250000, `${label}: storage energy`);
        assert.equal(audit["26,20"].store.H, 12000, `${label}: storage H`);
        assert.equal(audit["27,20"].store.energy, 50000, `${label}: terminal energy`);
        assert.equal(audit["27,20"].store.XKHO2, 3500, `${label}: terminal XKHO2`);
        assert.equal(audit["27,20"].store.utrium_bar, 400, `${label}: terminal utrium_bar`);
        assert.equal(audit["28,20"].store.energy, 1500, `${label}: lab energy`);
        assert.equal(audit["28,20"].store.XUH2O, 2200, `${label}: lab XUH2O`);
        assert.equal(audit["28,20"].mineralType, "XUH2O", `${label}: lab mineralType`);
        assert.equal(audit["29,20"].store.energy, 4000, `${label}: factory energy`);
        assert.equal(audit["29,20"].store.battery, 250, `${label}: factory battery`);
        assert.equal(audit["29,20"].level, 3, `${label}: factory level`);
        assert.equal(audit["30,20"].store.energy, 150000, `${label}: nuker energy`);
        assert.equal(audit["30,20"].store.G, 2500, `${label}: nuker G`);
        assert.equal(audit["31,20"].store.energy, 900, `${label}: container energy`);
        assert.equal(audit["31,20"].store.O, 150, `${label}: container O`);
        assert.equal(audit["32,20"].store.energy, 3000, `${label}: powerSpawn energy`);
        assert.equal(audit["32,20"].store.power, 40, `${label}: powerSpawn power`);
      };

      // Path 1: import-room BaseStampFile + terrain file
      const stampScenario = join(dir, "stamp.json");
      const poolPath = join(dir, "pool.json");
      writeFileSync(
        poolPath,
        JSON.stringify({
          maps: [
            { id: "c6-room", source: "terrain-file", centerRoom: "W2N2", tags: ["open_ground"], holdout: false, terrainFile: roomImp.outTerrainPath },
          ],
        }),
        "utf8",
      );
      writeFileSync(
        stampScenario,
        JSON.stringify({
          name: "c6-stamp",
          goal: "economy",
          maxTicks: 2,
          executionMode: "vm",
          mapPoolPath: poolPath,
          base: roomImp.outBasePath,
          seats: [{ id: "blue", username: "Blue", kind: "cjs", botPath: auditBot, roomName: "W2N2" }],
          events: [{ tick: 2, kind: "console", seat: "blue", console: "JSON.stringify(Memory.audit)" }],
          endConditions: { disableEarlyStop: true },
        }),
        "utf8",
      );
      const stampRes = await runMatch(await loadOne(stampScenario));
      assert.equal(stampRes.errors.length, 0, stampRes.errors.join("\n"));
      assertAudit(JSON.parse(stampRes.consoleResults![0].value), "import-room");

      // Path 2: import-map map.json via roomSpecs: [{ kind: "map" }]
      const mapScenario = join(dir, "map.json");
      writeFileSync(
        mapScenario,
        JSON.stringify({
          name: "c6-map",
          goal: "economy",
          maxTicks: 2,
          executionMode: "vm",
          roomSpecs: [{ kind: "map", mapId: mapImp.manifestPath }],
          seats: [{ id: "blue", username: "Blue", kind: "cjs", botPath: auditBot, roomName: mapRn }],
          events: [{ tick: 2, kind: "console", seat: "blue", console: "JSON.stringify(Memory.audit)" }],
          endConditions: { disableEarlyStop: true },
        }),
        "utf8",
      );
      const mapRes = await runMatch(await loadOne(mapScenario));
      assert.equal(mapRes.errors.length, 0, mapRes.errors.join("\n"));
      assertAudit(JSON.parse(mapRes.consoleResults![0].value), "import-map");
    } finally {
      rmSync(cacheRoot, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Control 7: rules CLI lists all 53 matrix rows matching EXCLUDED_RULES and scope rows", () => {
    const textRes = runCli(["rules"]);
    assert.equal(textRes.status, 0, textRes.stderr);
    assert.ok(textRes.stdout.includes("total=53"), textRes.stdout);
    assert.ok(textRes.stdout.includes("partial=4"), textRes.stdout);

    const jsonRes = runCli(["rules", "--json"]);
    assert.equal(jsonRes.status, 0, jsonRes.stderr);
    const all = JSON.parse(jsonRes.stdout);
    assert.equal(all.counts.total, 53);
    assert.equal(all.rules.length, 53);
    assert.equal(all.counts.done + all.counts.partial + all.counts.excluded + all.counts.missing, 53);

    const exclRes = runCli(["rules", "--state", "excluded", "--json"]);
    assert.equal(exclRes.status, 0, exclRes.stderr);
    const excl = JSON.parse(exclRes.stdout);
    assert.deepEqual(
      excl.rules.map((r: any) => r.id),
      EXCLUDED_RULES.map((r) => r.id),
    );
    assert.deepEqual(excl.rules.map((r: any) => r.id), []);
    assert.equal(all.counts.excluded, 0);
    assert.equal(all.counts.done, 48);
    assert.equal(all.counts.partial, 4);
    assert.equal(all.counts.missing, 1);

    const missRes = runCli(["rules", "--state", "missing", "--json"]);
    assert.equal(missRes.status, 0, missRes.stderr);
    const miss = JSON.parse(missRes.stdout);
    assert.deepEqual(miss.rules.map((r: any) => r.id), ["X6"]);

    const badFlag = runCli(["rules", "--sttae", "excluded"]);
    assert.notEqual(badFlag.status, 0);
    assert.ok(badFlag.stderr.includes("state"), badFlag.stderr);
  });

  it("Control 8: replay.html decompresses real 2-room .jsonl.gz, switches rooms, and jumps to deaths", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simlab-r9-c8-"));
    try {
      const botPath = join(dir, "b.js");
      writeFileSync(
        botPath,
        `
module.exports.loop = function() {
  if (Game.time === 3 && Game.creeps.die_r1) Game.creeps.die_r1.suicide();
  if (Game.time === 5 && Game.creeps.die_r2) Game.creeps.die_r2.suicide();
};
`,
        "utf8",
      );
      const tEnc = makeOpenTerrainEncoded();
      const recBase = join(dir, "two-room.jsonl");
      const res = await runMatch(
        {
          name: "c8-replay",
          suite: "custom",
          variantLabel: "v",
          subtitle: "s",
          roomName: "W2N2",
          seed: 7,
          maxTicks: 8,
          goal: "economy",
          executionMode: "vm",
          rooms: [
            {
              roomName: "W2N2",
              roomType: "normal",
              terrainEncoded: tEnc,
              sources: [],
              minerals: [],
              structures: [{ structureType: "controller", x: 40, y: 40, ownerId: "blue", level: 2 }],
            },
            {
              roomName: "W3N2",
              roomType: "normal",
              terrainEncoded: tEnc,
              sources: [],
              minerals: [],
              structures: [{ structureType: "controller", x: 40, y: 40, level: 0 }],
            },
          ],
          factions: [{ id: "blue", username: "Blue", kind: "cjs", botPath }],
          creeps: [
            { name: "die_r1", ownerId: "blue", roomName: "W2N2", x: 20, y: 20, body: ["move"] },
            { name: "die_r2", ownerId: "blue", roomName: "W3N2", x: 25, y: 25, body: ["move"] },
          ],
          endConditions: { disableEarlyStop: true },
        } as any,
        { record: { path: recBase, gzip: true, rooms: ["W2N2", "W3N2"] } },
      );
      assert.ok(res.recordPath);
      const gzBytes = readFileSync(res.recordPath!);
      const Decomp = (globalThis as any).DecompressionStream;
      const BlobCtor = (globalThis as any).Blob;
      const RespCtor = (globalThis as any).Response;
      const stream = new BlobCtor([gzBytes]).stream().pipeThrough(new Decomp("gzip"));
      const text = await new RespCtor(stream).text();
      assert.ok(text.includes('"type":"header"') && text.includes('"type":"end"'));

      const html = readFileSync(resolve("sim/ui/replay.html"), "utf8");
      const m = /<script>([\s\S]*?)<\/script>/.exec(html);
      assert.ok(m, "replay.html script tag not found");

      const makeEl = (tag = "div") => {
        const listeners: Record<string, Function[]> = {};
        const elObj: any = {
          tagName: tag.toUpperCase(),
          value: "",
          textContent: "",
          innerHTML: "",
          disabled: false,
          min: "0",
          max: "0",
          width: 500,
          height: 500,
          style: {},
          dataset: {},
          children: [] as any[],
          classList: {
            add() {},
            remove() {},
            toggle() {},
          },
          appendChild(child: any) {
            this.children.push(child);
            return child;
          },
          remove() {},
          querySelectorAll() {
            return [];
          },
          addEventListener(ev: string, fn: Function) {
            (listeners[ev] ??= []).push(fn);
          },
          dispatch(ev: string, eventObj: any) {
            for (const fn of listeners[ev] ?? []) fn(eventObj);
          },
          getContext() {
            return {
              fillStyle: "",
              strokeStyle: "",
              lineWidth: 1,
              font: "",
              textAlign: "",
              textBaseline: "",
              fillRect() {},
              strokeRect() {},
              beginPath() {},
              arc() {},
              fill() {},
              stroke() {},
              moveTo() {},
              lineTo() {},
              fillText() {},
            };
          },
        };
        return elObj;
      };

      const elements = new Map<string, any>();
      const documentMock = {
        documentElement: makeEl("html"),
        body: makeEl("body"),
        getElementById(id: string) {
          let e = elements.get(id);
          if (!e) {
            e = makeEl(id.includes("Select") ? "select" : "div");
            elements.set(id, e);
          }
          return e;
        },
        createElement(tag: string) {
          return makeEl(tag);
        },
        addEventListener() {},
      };

      const sandbox: any = {
        document: documentMock,
        window: { addEventListener() {} },
        console,
        alert(msg: string) { throw new Error(`replay.html alert: ${msg}`); },
        setInterval,
        clearInterval,
        Math,
        Number,
        String,
        Array,
        Object,
        Map,
        Set,
        JSON,
        Date,
        Uint8Array,
        TextDecoder: (globalThis as any).TextDecoder,
      };
      vm.createContext(sandbox);
      vm.runInContext(m[1], sandbox);

      const parsed = vm.runInContext(`parseReplayText(${JSON.stringify(text)})`, sandbox);
      sandbox.__parsed = parsed;
      vm.runInContext(`loadReplayObj(__parsed, "two-room.jsonl.gz")`, sandbox);

      const allRooms = vm.runInContext("state.allRooms", sandbox);
      assert.deepEqual(Array.from(allRooms), ["W2N2", "W3N2"]);

      // Test switching room via roomSelect
      const roomSelect = documentMock.getElementById("roomSelect");
      roomSelect.dispatch("change", { target: { value: "W3N2" } });
      assert.equal(vm.runInContext("state.selectedRoom", sandbox), "W3N2");
      roomSelect.dispatch("change", { target: { value: "W2N2" } });
      assert.equal(vm.runInContext("state.selectedRoom", sandbox), "W2N2");

      // Jump to death in W3N2
      const deaths = vm.runInContext("state.deaths", sandbox);
      const d2 = deaths.find((d: any) => d.name === "die_r2");
      assert.ok(d2, "die_r2 missing from end.deaths");
      sandbox.__d2 = d2;
      vm.runInContext("jumpToDeath(__d2)", sandbox);
      assert.equal(vm.runInContext("state.selectedRoom", sandbox), "W3N2");
      assert.equal(vm.runInContext("state.frames[state.frameIndex].tick", sandbox), d2.tick);
      assert.equal(d2.cause, "suicide");
      assert.equal(d2.tick, 5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
