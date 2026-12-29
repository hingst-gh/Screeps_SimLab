// sim/engine/coords.ts — Continuous Screeps room coordinate math & direction helpers.

export interface RoomCoords {
  wx: number;
  wy: number;
}

export const ROOM_SIZE = 50;

export const DIRECTION_DELTAS: Record<number, readonly [number, number]> = {
  1: [0, -1],  // TOP
  2: [1, -1],  // TOP_RIGHT
  3: [1, 0],   // RIGHT
  4: [1, 1],   // BOTTOM_RIGHT
  5: [0, 1],   // BOTTOM
  6: [-1, 1],  // BOTTOM_LEFT
  7: [-1, 0],  // LEFT
  8: [-1, -1], // TOP_LEFT
};

export function parseRoomName(name: string): RoomCoords | null {
  const m = /^([WE])(\d+)([NS])(\d+)$/.exec(name);
  if (!m) return null;
  const xDir = m[1];
  const xVal = Number(m[2]);
  const yDir = m[3];
  const yVal = Number(m[4]);
  const wx = xDir === "W" ? -xVal - 1 : xVal;
  const wy = yDir === "N" ? -yVal - 1 : yVal;
  return { wx, wy };
}

export function formatRoomName(wx: number, wy: number): string {
  const xPart = wx < 0 ? `W${-wx - 1}` : `E${wx}`;
  const yPart = wy < 0 ? `N${-wy - 1}` : `S${wy}`;
  return `${xPart}${yPart}`;
}

export function getAdjacentRoomName(roomName: string, exitDir: number): string | null {
  const c = parseRoomName(roomName);
  if (!c) return null;
  if (exitDir === 1) return formatRoomName(c.wx, c.wy - 1); // TOP (FIND_EXIT_TOP)
  if (exitDir === 3) return formatRoomName(c.wx + 1, c.wy); // RIGHT
  if (exitDir === 5) return formatRoomName(c.wx, c.wy + 1); // BOTTOM
  if (exitDir === 7) return formatRoomName(c.wx - 1, c.wy); // LEFT
  return null;
}

export function getRoomLinearDistance(
  roomName1: string,
  roomName2: string,
  continuous = false,
  worldSize = 202,
): number {
  const c1 = parseRoomName(roomName1);
  const c2 = parseRoomName(roomName2);
  if (!c1 || !c2) return Infinity;
  let dx = Math.abs(c1.wx - c2.wx);
  let dy = Math.abs(c1.wy - c2.wy);
  if (continuous) {
    dx = Math.min(worldSize - dx, dx);
    dy = Math.min(worldSize - dy, dy);
  }
  return Math.max(dx, dy);
}

export function classifyRoomType(
  roomName: string,
): "normal" | "highway" | "sk" | "center" {
  const m = /^[WE](\d+)[NS](\d+)$/.exec(roomName);
  if (!m) return "normal";
  const x = Number(m[1]) % 10;
  const y = Number(m[2]) % 10;
  if (x === 0 || y === 0) return "highway";
  if (x === 5 && y === 5) return "center";
  if (x >= 4 && x <= 6 && y >= 4 && y <= 6) return "sk";
  return "normal";
}

export function deltaToDirection(dx: number, dy: number): number {
  if (dx === 0 && dy < 0) return 1;
  if (dx > 0 && dy < 0) return 2;
  if (dx > 0 && dy === 0) return 3;
  if (dx > 0 && dy > 0) return 4;
  if (dx === 0 && dy > 0) return 5;
  if (dx < 0 && dy > 0) return 6;
  if (dx < 0 && dy === 0) return 7;
  if (dx < 0 && dy < 0) return 8;
  return 0;
}

export function posRange(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  return Math.max(Math.abs(x1 - x2), Math.abs(y1 - y2));
}
