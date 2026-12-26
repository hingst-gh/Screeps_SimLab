// sim/visuals/renderer.ts — CameraFrame extraction, dark SVG renderer, and pure-Node
// PNG encoder (node:zlib + CRC32 + built-in 5x7 bitmap font, zero native addons).

import { deflateSync } from "node:zlib";
import { encodeTerrain } from "../maps/mapGenerator.ts";
import type { WorldState, CombatBeam } from "../engine/worldState.ts";

export interface FrameStructure {
  x: number;
  y: number;
  t: string; // structureType
  o?: string; // ownerId
  hp?: number;
  hpMax?: number;
  pub?: boolean;
}

export interface FrameCreep {
  x: number;
  y: number;
  o: string; // ownerId
  lbl: string; // single letter badge D/H/A/R/M/P/K/W
  hp: number;
  hpMax: number;
  name: string;
}

export interface CameraFrame {
  workerId: number;
  runIndex: number;
  totalRuns: number;
  title: string;
  subtitle: string;
  roomName: string;
  tick: number;
  maxTicks: number;
  terrainEncoded: string;
  structures: FrameStructure[];
  sources: Array<{ x: number; y: number }>;
  minerals: Array<{ x: number; y: number; m: string }>;
  creeps: FrameCreep[];
  beams: CombatBeam[];
  counts: { blue: number; red: number; green: number };
  statusText: string;
  hasAlly: boolean;
}

function creepRoleBadge(body: Array<{ type: string }>, roleHint?: string): string {
  if (roleHint === "keeper") return "K";
  const count = (t: string) => body.filter((p) => p.type === t).length;
  const w = count("work");
  const a = count("attack");
  const r = count("ranged_attack");
  const h = count("heal");
  const c = count("carry");
  if (h > 0 && a === 0 && r === 0 && w === 0) return "H";
  if (w > 0 && a === 0 && c === 0) return "D";
  if (r > 0 && r >= a) return "R";
  if (a > 0) return "A";
  if (w > 0 && c > 0) return "P";
  if (w > 0) return "M";
  if (c > 0) return "C";
  return "O";
}

export function extractCameraFrame(
  world: WorldState,
  roomName: string,
  meta: {
    workerId: number;
    runIndex: number;
    totalRuns: number;
    title: string;
    subtitle: string;
    maxTicks: number;
    hasAlly?: boolean;
  },
): CameraFrame {
  const room = world.rooms[roomName];
  const structures: FrameStructure[] = [];
  for (const s of Object.values(world.structures)) {
    if (s.pos.roomName !== roomName) continue;
    structures.push({
      x: s.pos.x,
      y: s.pos.y,
      t: s.structureType,
      o: s.ownerId,
      hp: s.hits,
      hpMax: s.hitsMax,
      pub: s.isPublic,
    });
  }
  const sources = Object.values(world.sources)
    .filter((s) => s.pos.roomName === roomName)
    .map((s) => ({ x: s.pos.x, y: s.pos.y }));
  const minerals = Object.values(world.minerals)
    .filter((m) => m.pos.roomName === roomName)
    .map((m) => ({ x: m.pos.x, y: m.pos.y, m: m.mineralType }));

  const creeps: FrameCreep[] = [];
  let blue = 0;
  let red = 0;
  let green = 0;
  for (const c of Object.values(world.creeps)) {
    if (c.pos.roomName !== roomName || c.spawning) continue;
    const lbl = creepRoleBadge(c.body, c.roleHint);
    creeps.push({
      x: c.pos.x,
      y: c.pos.y,
      o: c.ownerId,
      lbl,
      hp: c.hits,
      hpMax: c.hitsMax,
      name: c.name,
    });
    if (c.ownerId === "blue") blue++;
    else if (c.ownerId === "green") green++;
    else red++;
  }

  const beams = world.lastBeams.filter((b) => b.roomName === roomName);
  const teamLabel = meta.hasAlly ? `our team ${blue + green}` : `blue ${blue}`;
  const statusText = `Tick ${world.time} | ${roomName} | fighters alive: ${teamLabel}, red ${red}`;

  return {
    workerId: meta.workerId,
    runIndex: meta.runIndex,
    totalRuns: meta.totalRuns,
    title: meta.title,
    subtitle: meta.subtitle,
    roomName,
    tick: world.time,
    maxTicks: meta.maxTicks,
    terrainEncoded: room ? encodeTerrain(room.terrain) : "0".repeat(2500),
    structures,
    sources,
    minerals,
    creeps,
    beams,
    counts: { blue, red, green },
    statusText,
    hasAlly: Boolean(meta.hasAlly),
  };
}

function ownerColor(ownerId?: string): string {
  if (ownerId === "blue") return "#38bdf8";
  if (ownerId === "green") return "#22c55e";
  if (ownerId === "Source Keeper") return "#f97316";
  if (ownerId === "red" || ownerId === "Invader") return "#ef4444";
  return "#94a3b8";
}

function escXml(s: string): string {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// ── Dark Vector SVG Renderer ─────────────────────────────────────────────────
export function renderRoomSvg(frame: CameraFrame, tileSize = 10): string {
  const grid = 50 * tileSize;
  const headerH = 38;
  const footerH = 26;
  const w = grid;
  const h = grid + headerH + footerH;
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`,
    `<rect width="${w}" height="${h}" fill="#11161d"/>`,
    `<text x="10" y="16" fill="#e2e8f0" font-family="monospace" font-size="11" font-weight="bold">${escXml(frame.title)}</text>`,
    `<text x="10" y="31" fill="#94a3b8" font-family="monospace" font-size="10">${escXml(frame.subtitle)}</text>`,
    `<g transform="translate(0,${headerH})">`,
    `<rect width="${grid}" height="${grid}" fill="#1c242f"/>`,
  ];

  // Terrain tiles
  for (let y = 0; y < 50; y++) {
    for (let x = 0; x < 50; x++) {
      const ch = frame.terrainEncoded.charCodeAt(y * 50 + x) - 48;
      if (ch & 1) {
        parts.push(`<rect x="${x * tileSize}" y="${y * tileSize}" width="${tileSize}" height="${tileSize}" fill="#0c1015"/>`);
      } else if (ch & 2) {
        parts.push(`<rect x="${x * tileSize}" y="${y * tileSize}" width="${tileSize}" height="${tileSize}" fill="#233329"/>`);
      }
    }
  }

  // Sources & minerals
  for (const s of frame.sources) {
    parts.push(`<circle cx="${(s.x + 0.5) * tileSize}" cy="${(s.y + 0.5) * tileSize}" r="${tileSize * 0.42}" fill="#f59e0b"/>`);
  }
  for (const m of frame.minerals) {
    parts.push(`<circle cx="${(m.x + 0.5) * tileSize}" cy="${(m.y + 0.5) * tileSize}" r="${tileSize * 0.35}" fill="#a78bfa"/>`);
  }

  // Structures
  for (const s of frame.structures) {
    const px = s.x * tileSize;
    const py = s.y * tileSize;
    const col = ownerColor(s.o);
    if (s.t === "road") {
      parts.push(`<rect x="${px + 2}" y="${py + 2}" width="${tileSize - 4}" height="${tileSize - 4}" fill="#475569" opacity="0.45"/>`);
    } else if (s.t === "constructedWall") {
      parts.push(`<rect x="${px}" y="${py}" width="${tileSize}" height="${tileSize}" fill="#334155"/>`);
    } else if (s.t === "rampart") {
      parts.push(`<rect x="${px}" y="${py}" width="${tileSize}" height="${tileSize}" fill="${col}" fill-opacity="0.22" stroke="${col}" stroke-width="0.8"/>`);
    } else if (s.t === "spawn") {
      parts.push(`<circle cx="${px + tileSize / 2}" cy="${py + tileSize / 2}" r="${tileSize * 0.46}" fill="${col}" stroke="#fff" stroke-width="1"/>`);
    } else if (s.t === "tower") {
      parts.push(`<rect x="${px + 1}" y="${py + 1}" width="${tileSize - 2}" height="${tileSize - 2}" fill="${col}" stroke="#0f172a" stroke-width="0.8"/>`);
      parts.push(`<circle cx="${px + tileSize / 2}" cy="${py + tileSize / 2}" r="${tileSize * 0.22}" fill="#0f172a"/>`);
    } else if (s.t === "controller") {
      parts.push(`<polygon points="${px + tileSize / 2},${py} ${px + tileSize},${py + tileSize / 2} ${px + tileSize / 2},${py + tileSize} ${px},${py + tileSize / 2}" fill="none" stroke="${col}" stroke-width="1.3"/>`);
    } else if (s.t === "storage" || s.t === "terminal") {
      parts.push(`<rect x="${px + 1}" y="${py + 1}" width="${tileSize - 2}" height="${tileSize - 2}" fill="${col}" opacity="0.85"/>`);
    } else {
      parts.push(`<circle cx="${px + tileSize / 2}" cy="${py + tileSize / 2}" r="${tileSize * 0.28}" fill="${col}"/>`);
    }
  }

  // Action beams
  for (const b of frame.beams) {
    const col = b.kind.includes("heal") ? "#4ade80" : b.kind.includes("repair") || b.kind === "build" ? "#fbbf24" : "#f87171";
    parts.push(`<line x1="${(b.fromX + 0.5) * tileSize}" y1="${(b.fromY + 0.5) * tileSize}" x2="${(b.toX + 0.5) * tileSize}" y2="${(b.toY + 0.5) * tileSize}" stroke="${col}" stroke-width="1.4" opacity="0.85"/>`);
  }

  // Creeps with role letters
  for (const c of frame.creeps) {
    const cx = (c.x + 0.5) * tileSize;
    const cy = (c.y + 0.5) * tileSize;
    const col = ownerColor(c.o);
    parts.push(`<circle cx="${cx}" cy="${cy}" r="${tileSize * 0.45}" fill="${col}" stroke="#fff" stroke-width="0.9"/>`);
    parts.push(`<text x="${cx}" y="${cy + 3}" text-anchor="middle" fill="#0f172a" font-family="monospace" font-size="7" font-weight="bold">${escXml(c.lbl)}</text>`);
  }

  parts.push(`</g>`);
  parts.push(`<text x="10" y="${headerH + grid + 17}" fill="#94a3b8" font-family="monospace" font-size="10">${escXml(frame.statusText)}</text>`);
  parts.push(`</svg>`);
  return parts.join("");
}

// ── Pure-Node PNG Encoder (IHDR + zlib IDAT + IEND with CRC32) ───────────────
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  out.writeUInt32BE(crc, 8 + data.length);
  return out;
}

function encodeRgbPng(width: number, height: number, rgb: Uint8Array): Uint8Array {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter type 0 (None)
    raw.set(rgb.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const idat = deflateSync(raw, { level: 6 });
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", new Uint8Array(0))]);
}

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// Compact 3x5 bitmap glyphs for labels & creep badges
const FONT_3X5: Record<string, string[]> = {
  A: ["010", "101", "111", "101", "101"], B: ["110", "101", "110", "101", "110"],
  C: ["011", "100", "100", "100", "011"], D: ["110", "101", "101", "101", "110"],
  E: ["111", "100", "110", "100", "111"], F: ["111", "100", "110", "100", "100"],
  G: ["011", "100", "101", "101", "011"], H: ["101", "101", "111", "101", "101"],
  I: ["111", "010", "010", "010", "111"], J: ["001", "001", "001", "101", "010"],
  K: ["101", "101", "110", "101", "101"], L: ["100", "100", "100", "100", "111"],
  M: ["101", "111", "111", "101", "101"], N: ["110", "101", "101", "101", "101"],
  O: ["010", "101", "101", "101", "010"], P: ["110", "101", "110", "100", "100"],
  Q: ["010", "101", "101", "011", "001"], R: ["110", "101", "110", "101", "101"],
  S: ["011", "100", "010", "001", "110"], T: ["111", "010", "010", "010", "010"],
  U: ["101", "101", "101", "101", "111"], V: ["101", "101", "101", "101", "010"],
  W: ["101", "101", "111", "111", "101"], X: ["101", "101", "010", "101", "101"],
  Y: ["101", "101", "010", "010", "010"], Z: ["111", "001", "010", "100", "111"],
  "0": ["111", "101", "101", "101", "111"], "1": ["010", "110", "010", "010", "111"],
  "2": ["110", "001", "010", "100", "111"], "3": ["110", "001", "010", "001", "110"],
  "4": ["101", "101", "111", "001", "001"], "5": ["111", "100", "110", "001", "110"],
  "6": ["011", "100", "111", "101", "111"], "7": ["111", "001", "010", "010", "010"],
  "8": ["111", "101", "111", "101", "111"], "9": ["111", "101", "111", "001", "110"],
  ":": ["000", "010", "000", "010", "000"], "|": ["010", "010", "010", "010", "010"],
  "-": ["000", "000", "111", "000", "000"], "+": ["000", "010", "111", "010", "000"],
  ",": ["000", "000", "000", "010", "100"], ".": ["000", "000", "000", "000", "010"],
  " ": ["000", "000", "000", "000", "000"],
};

export function renderRoomPng(frame: CameraFrame, tileSize = 10): Uint8Array {
  const grid = 50 * tileSize;
  const headerH = 28;
  const footerH = 20;
  const width = grid;
  const height = grid + headerH + footerH;
  const rgb = new Uint8Array(width * height * 3);

  const setPx = (x: number, y: number, r: number, g: number, b: number, alpha = 1) => {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || ix >= width || iy < 0 || iy >= height) return;
    const idx = (iy * width + ix) * 3;
    if (alpha >= 1) {
      rgb[idx] = r;
      rgb[idx + 1] = g;
      rgb[idx + 2] = b;
    } else {
      rgb[idx] = Math.round(rgb[idx] * (1 - alpha) + r * alpha);
      rgb[idx + 1] = Math.round(rgb[idx + 1] * (1 - alpha) + g * alpha);
      rgb[idx + 2] = Math.round(rgb[idx + 2] * (1 - alpha) + b * alpha);
    }
  };

  const fillRect = (x: number, y: number, w: number, h: number, hex: string, alpha = 1) => {
    const [r, g, b] = hexToRgb(hex);
    for (let py = y; py < y + h; py++) {
      for (let px = x; px < x + w; px++) setPx(px, py, r, g, b, alpha);
    }
  };

  const strokeRect = (x: number, y: number, w: number, h: number, hex: string) => {
    const [r, g, b] = hexToRgb(hex);
    for (let px = x; px < x + w; px++) {
      setPx(px, y, r, g, b);
      setPx(px, y + h - 1, r, g, b);
    }
    for (let py = y; py < y + h; py++) {
      setPx(x, py, r, g, b);
      setPx(x + w - 1, py, r, g, b);
    }
  };

  const fillCircle = (cx: number, cy: number, rad: number, hex: string) => {
    const [r, g, b] = hexToRgb(hex);
    const r2 = rad * rad;
    for (let py = Math.floor(cy - rad); py <= Math.ceil(cy + rad); py++) {
      for (let px = Math.floor(cx - rad); px <= Math.ceil(cx + rad); px++) {
        const dx = px - cx;
        const dy = py - cy;
        if (dx * dx + dy * dy <= r2) setPx(px, py, r, g, b);
      }
    }
  };

  const drawLine = (x0: number, y0: number, x1: number, y1: number, hex: string) => {
    const [r, g, b] = hexToRgb(hex);
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      setPx(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, r, g, b);
    }
  };

  const drawText = (text: string, x: number, y: number, hex: string, scale = 1) => {
    const [r, g, b] = hexToRgb(hex);
    const up = text.toUpperCase();
    let cx = x;
    for (let i = 0; i < up.length; i++) {
      const glyph = FONT_3X5[up[i]] ?? FONT_3X5[" "];
      for (let gy = 0; gy < 5; gy++) {
        for (let gx = 0; gx < 3; gx++) {
          if (glyph[gy][gx] === "1") {
            for (let sy = 0; sy < scale; sy++) {
              for (let sx = 0; sx < scale; sx++) {
                setPx(cx + gx * scale + sx, y + gy * scale + sy, r, g, b);
              }
            }
          }
        }
      }
      cx += 4 * scale;
      if (cx > width - 6) break;
    }
  };

  // Background
  fillRect(0, 0, width, height, "#11161d");
  fillRect(0, headerH, grid, grid, "#1c242f");

  // Header & Footer text
  drawText(frame.title, 6, 5, "#e2e8f0", 1);
  drawText(frame.subtitle, 6, 15, "#94a3b8", 1);
  drawText(frame.statusText, 6, headerH + grid + 7, "#94a3b8", 1);

  // Subtle tile grid lines
  for (let i = 0; i < 50; i++) {
    for (let j = 0; j < grid; j += 2) {
      setPx(i * tileSize, headerH + j, 34, 44, 58, 0.35);
    }
  }

  // Terrain
  for (let y = 0; y < 50; y++) {
    for (let x = 0; x < 50; x++) {
      const ch = frame.terrainEncoded.charCodeAt(y * 50 + x) - 48;
      if (ch & 1) fillRect(x * tileSize, headerH + y * tileSize, tileSize, tileSize, "#0c1015");
      else if (ch & 2) fillRect(x * tileSize, headerH + y * tileSize, tileSize, tileSize, "#233329");
    }
  }

  // Sources & minerals
  for (const s of frame.sources) fillCircle((s.x + 0.5) * tileSize, headerH + (s.y + 0.5) * tileSize, tileSize * 0.4, "#f59e0b");
  for (const m of frame.minerals) fillCircle((m.x + 0.5) * tileSize, headerH + (m.y + 0.5) * tileSize, tileSize * 0.35, "#a78bfa");

  // Structures
  for (const s of frame.structures) {
    const px = s.x * tileSize;
    const py = headerH + s.y * tileSize;
    const col = ownerColor(s.o);
    if (s.t === "road") {
      fillRect(px + 2, py + 2, tileSize - 4, tileSize - 4, "#475569", 0.5);
    } else if (s.t === "constructedWall") {
      fillRect(px, py, tileSize, tileSize, "#334155");
    } else if (s.t === "rampart") {
      fillRect(px, py, tileSize, tileSize, col, 0.25);
      strokeRect(px, py, tileSize, tileSize, col);
    } else if (s.t === "spawn") {
      fillCircle(px + tileSize / 2, py + tileSize / 2, tileSize * 0.45, "#ffffff");
      fillCircle(px + tileSize / 2, py + tileSize / 2, tileSize * 0.35, col);
    } else if (s.t === "tower" || s.t === "storage" || s.t === "terminal") {
      fillRect(px + 1, py + 1, tileSize - 2, tileSize - 2, col);
      if (s.t === "tower") fillCircle(px + tileSize / 2, py + tileSize / 2, 2, "#0f172a");
    } else if (s.t === "controller") {
      strokeRect(px + 1, py + 1, tileSize - 2, tileSize - 2, col);
    } else {
      fillCircle(px + tileSize / 2, py + tileSize / 2, tileSize * 0.28, col);
    }
  }

  // Combat beams
  for (const b of frame.beams) {
    const col = b.kind.includes("heal") ? "#4ade80" : b.kind.includes("repair") || b.kind === "build" ? "#fbbf24" : "#f87171";
    drawLine(
      (b.fromX + 0.5) * tileSize,
      headerH + (b.fromY + 0.5) * tileSize,
      (b.toX + 0.5) * tileSize,
      headerH + (b.toY + 0.5) * tileSize,
      col,
    );
  }

  // Creeps with centered badge letter
  for (const c of frame.creeps) {
    const cx = (c.x + 0.5) * tileSize;
    const cy = headerH + (c.y + 0.5) * tileSize;
    fillCircle(cx, cy, tileSize * 0.48, "#ffffff");
    fillCircle(cx, cy, tileSize * 0.38, ownerColor(c.o));
    drawText(c.lbl, Math.round(cx - 1.5), Math.round(cy - 2.5), "#0f172a", 1);
  }

  return encodeRgbPng(width, height, rgb);
}
