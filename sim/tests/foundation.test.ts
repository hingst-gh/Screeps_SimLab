// sim/tests/foundation.test.ts — Tests PRNG, Screeps constants, coords, and PathFinder.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createPrng, IdGenerator } from "../engine/prng.ts";
import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import {
  parseRoomName,
  formatRoomName,
  getRoomLinearDistance,
  classifyRoomType,
} from "../engine/coords.ts";
import { createPathFinder, CostMatrix } from "../engine/pathfinder.ts";

describe("foundation", () => {
  it("produces deterministic PRNG sequences and unique IDs", () => {
    const a = createPrng(12345);
    const b = createPrng(12345);
    assert.equal(a(), b());
    assert.equal(a(), b());
    assert.equal(a(), b());

    const ids = new IdGenerator(42);
    const id1 = ids.nextId();
    const id2 = ids.nextId();
    assert.equal(id1.length, 24);
    assert.notEqual(id1, id2);
  });

  it("loads legacy and modern Screeps constants completely", () => {
    assert.equal(C.REACTIONS.H.O, "OH");
    assert.equal(C.BOOSTS.tough.XGHO2.damage, 0.3);
    assert.equal(C.COMMODITIES.battery.amount, 50);
    assert.equal(C.COMMODITIES.battery.components.energy, 600);
    assert.equal(C.POWER_INFO[C.PWR_OPERATE_SPAWN].className, "operator");
    assert.equal(C.FIND_RUINS, 123);
    assert.equal(C.FIND_DEPOSITS, 122);
    assert.equal(C.INVADER_CORE_HITS, 100000);
    assert.equal(C.EVENT_ATTACK, 1);
  });

  it("computes continuous room coordinates, distances, and room types", () => {
    assert.deepEqual(parseRoomName("W1N1"), { wx: -2, wy: -2 });
    assert.deepEqual(parseRoomName("E0S0"), { wx: 0, wy: 0 });
    assert.equal(formatRoomName(-2, -2), "W1N1");
    assert.equal(formatRoomName(0, 0), "E0S0");
    assert.equal(getRoomLinearDistance("W0N0", "E0S0"), 1);
    assert.equal(getRoomLinearDistance("W1N1", "W1N1"), 0);
    assert.equal(classifyRoomType("W10N5"), "highway");
    assert.equal(classifyRoomType("W5N5"), "center");
    assert.equal(classifyRoomType("W4N6"), "sk");
    assert.equal(classifyRoomType("W2N3"), "normal");
  });

  it("PathFinder routes around walls, prefers plains over swamps, crosses rooms, and flees", () => {
    const rooms = new Map<string, Uint8Array>();
    const plain = () => new Uint8Array(2500);
    const w1n1 = plain();
    // Vertical wall blocking x=10 from y=0..20
    for (let y = 0; y <= 20; y++) w1n1[y * 50 + 10] = 1;
    // Swamp strip around y=21..25 at x=10
    for (let y = 21; y <= 25; y++) w1n1[y * 50 + 10] = 2;
    rooms.set("W1N1", w1n1);
    rooms.set("W0N1", plain());

    const pf = createPathFinder((name) => rooms.get(name), undefined, () => [...rooms.keys()]);

    // Obstacle avoidance + swamp cost preference (goes through y=26 plain gap)
    const res1 = pf.search(
      { x: 5, y: 10, roomName: "W1N1" },
      { pos: { x: 15, y: 10, roomName: "W1N1" }, range: 1 },
      { plainCost: 1, swampCost: 50, maxOps: 10000 },
    );
    assert.equal(res1.incomplete, false);
    assert.ok(res1.path.length > 0);
    assert.ok(res1.path.every((p) => !(p.x === 10 && p.y <= 20)));
    assert.ok(res1.path.some((p) => p.x === 10 && p.y >= 26));

    // CostMatrix obstacle blocking
    const cm = new CostMatrix();
    for (let y = 0; y < 50; y++) cm.set(20, y, 255);
    const blocked = pf.search(
      { x: 15, y: 10, roomName: "W1N1" },
      { pos: { x: 25, y: 10, roomName: "W1N1" }, range: 0 },
      { roomCallback: () => cm, maxRooms: 1 },
    );
    assert.equal(blocked.incomplete, true);

    // Multi-room transition W1N1 -> W0N1
    const multi = pf.search(
      { x: 45, y: 25, roomName: "W1N1" },
      { pos: { x: 5, y: 25, roomName: "W0N1" }, range: 1 },
      { maxOps: 5000, maxRooms: 4 },
    );
    assert.equal(multi.incomplete, false);
    assert.ok(multi.path.some((p) => p.roomName === "W0N1"));

    // Flee mode moves away to >= range 5
    const fled = pf.search(
      { x: 25, y: 25, roomName: "W1N1" },
      { pos: { x: 25, y: 25, roomName: "W1N1" }, range: 5 },
      { flee: true },
    );
    assert.equal(fled.incomplete, false);
    const last = fled.path[fled.path.length - 1];
    assert.ok(Math.max(Math.abs(last.x - 25), Math.abs(last.y - 25)) >= 5);
  });
});
