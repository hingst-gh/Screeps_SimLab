// sim/scenarios/weakPoint.ts — Weak-point scoring, nuke targeting, and overlay geometry comparison.

import { SCREEPS_CONSTANTS as C } from "../engine/constants.ts";
import { decodeTerrain, type RoomBlueprint } from "../maps/mapGenerator.ts";
import { computeOutsideReachableForBlueprint } from "../maps/reachability.ts";
import type { AttackPlanName, EntrySide } from "./attackPlans.ts";

export interface WeakPointCandidate {
  x: number;
  y: number;
  standX: number;
  standY: number;
  side: EntrySide;
  hits: number;
  towerDps: number;
  openGround: number;
  openGround2: number;
  hasQuadPocket: boolean;
  quadAnchor?: { x: number; y: number };
  entryDist: number;
  coreDist: number;
  hasImmediateInterior: boolean;
  score: number;
  reason: string;
  spawnPositions: Array<{ x: number; y: number }>;
  quadSpawnPositions: Array<{ x: number; y: number }>;
}

export interface OverlayGeometryComparison {
  identicalAll: boolean;
  identicalOuter: boolean;
  totalDiffCount: number;
  outerDiffCount: number;
  interiorDiffCount: number;
  outerCountA: number;
  outerCountB: number;
  sampleInteriorDiffs: string[];
  sampleOuterDiffs: string[];
}

const SIDES: readonly EntrySide[] = ["top", "right", "bottom", "left"];

function tieHash(seed: number, x: number, y: number): number {
  let h = (seed ^ Math.imul(x + 17, 73856093) ^ Math.imul(y + 31, 19349663)) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d) >>> 0;
  h ^= h >>> 15;
  return h >>> 0;
}

export function toNeighborStagingPositions(
  side: EntrySide,
  positions: Array<{ x: number; y: number }>,
  isQuad: boolean,
): Array<{ x: number; y: number }> {
  if (!isQuad) {
    return positions.map((p) => {
      if (side === "top") return { x: p.x, y: 48 };
      if (side === "bottom") return { x: p.x, y: 1 };
      if (side === "left") return { x: 48, y: p.y };
      return { x: 1, y: p.y };
    });
  }
  return positions.map((p) => {
    if (side === "top") return { x: p.x, y: p.y <= 1 ? 48 : 47 };
    if (side === "bottom") return { x: p.x, y: p.y >= 48 ? 1 : 2 };
    if (side === "left") return { x: p.x <= 1 ? 48 : 47, y: p.y };
    return { x: p.x >= 48 ? 1 : 2, y: p.y };
  });
}

function towerDamageAtRange(range: number): number {
  if (range <= C.TOWER_OPTIMAL_RANGE) return C.TOWER_POWER_ATTACK;
  if (range >= C.TOWER_FALLOFF_RANGE) {
    return Math.floor(C.TOWER_POWER_ATTACK * (1 - C.TOWER_FALLOFF));
  }
  return Math.floor(
    C.TOWER_POWER_ATTACK -
      (C.TOWER_POWER_ATTACK * C.TOWER_FALLOFF * (range - C.TOWER_OPTIMAL_RANGE)) /
        (C.TOWER_FALLOFF_RANGE - C.TOWER_OPTIMAL_RANGE),
  );
}

function isWalkableStructureType(structureType: string, ownerId: string | undefined, defenderId: string, isPublic?: boolean): boolean {
  if (structureType === "road" || structureType === "container") return true;
  if (structureType === "rampart") {
    return Boolean(isPublic) || ownerId !== defenderId;
  }
  return false;
}

interface RoomGeometry {
  terrain: Uint8Array;
  blocked: Uint8Array; // terrain wall, constructedWall, defender non-public rampart
  standable: Uint8Array; // terrain open, not blocked, not source/mineral, not obstacle structure
  outsideReachable: Uint8Array;
  distFromSide: Record<EntrySide, Int16Array>;
  barrierAt: Map<number, { x: number; y: number; hits: number; type: string }>;
  towers: Array<{ x: number; y: number; hits: number }>;
  cores: Array<{ x: number; y: number; type: string; hits: number }>;
  controller: { x: number; y: number } | null;
}

function buildRoomGeometry(roomBp: RoomBlueprint, defenderId: string): RoomGeometry {
  const terrain = decodeTerrain(roomBp.terrainEncoded);
  const reach = computeOutsideReachableForBlueprint(roomBp, defenderId);
  const blocked = reach.blocked;
  const outsideReachable = reach.outside;
  const standable = new Uint8Array(2500);
  for (let i = 0; i < 2500; i++) {
    if (!blocked[i]) standable[i] = 1;
  }

  for (const s of roomBp.sources ?? []) {
    if (s.x >= 0 && s.x < 50 && s.y >= 0 && s.y < 50) standable[s.y * 50 + s.x] = 0;
  }
  for (const m of roomBp.minerals ?? []) {
    if (m.x >= 0 && m.x < 50 && m.y >= 0 && m.y < 50) standable[m.y * 50 + m.x] = 0;
  }

  const barrierAt = new Map<number, { x: number; y: number; hits: number; type: string }>();
  const towers: Array<{ x: number; y: number; hits: number }> = [];
  const cores: Array<{ x: number; y: number; type: string; hits: number }> = [];
  let controller: { x: number; y: number } | null = null;

  for (const s of roomBp.structures ?? []) {
    const idx = s.y * 50 + s.x;
    if (idx < 0 || idx >= 2500) continue;
    const st = s.structureType;
    const hits = s.hits ?? (st === "constructedWall" || st === "rampart" ? 1 : 0);
    if (st === "constructedWall" || (st === "rampart" && s.ownerId === defenderId && !s.isPublic)) {
      standable[idx] = 0;
      const prev = barrierAt.get(idx);
      if (!prev || hits < prev.hits) {
        barrierAt.set(idx, { x: s.x, y: s.y, hits, type: st });
      }
    } else if (!isWalkableStructureType(st, s.ownerId, defenderId, s.isPublic)) {
      standable[idx] = 0;
    }

    if (st === "controller") {
      controller = { x: s.x, y: s.y };
    }
    if (s.ownerId === defenderId) {
      if (st === "tower") {
        towers.push({ x: s.x, y: s.y, hits: s.hits ?? C.TOWER_HITS });
        cores.push({ x: s.x, y: s.y, type: st, hits: s.hits ?? C.TOWER_HITS });
      } else if (st === "spawn" || st === "storage" || st === "terminal") {
        cores.push({ x: s.x, y: s.y, type: st, hits: s.hits ?? 5000 });
      }
    }
  }

  const distFromSide: Record<EntrySide, Int16Array> = {
    top: new Int16Array(2500).fill(-1),
    right: new Int16Array(2500).fill(-1),
    bottom: new Int16Array(2500).fill(-1),
    left: new Int16Array(2500).fill(-1),
  };
  const queue = new Int32Array(2500);

  for (const side of SIDES) {
    const dist = distFromSide[side];
    let head = 0;
    let tail = 0;
    for (let k = 1; k < 49; k++) {
      const bx = side === "left" ? 0 : side === "right" ? 49 : k;
      const by = side === "top" ? 0 : side === "bottom" ? 49 : k;
      const idx = by * 50 + bx;
      if (!blocked[idx] && dist[idx] === -1) {
        dist[idx] = 0;
        queue[tail++] = idx;
      }
    }
    while (head < tail) {
      const idx = queue[head++];
      const x = idx % 50;
      const y = (idx - x) / 50;
      const nd = dist[idx] + 1;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= 50) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= 50) continue;
          const nIdx = ny * 50 + nx;
          if (!blocked[nIdx] && dist[nIdx] === -1) {
            dist[nIdx] = nd;
            queue[tail++] = nIdx;
          }
        }
      }
    }
  }

  return { terrain, blocked, standable, outsideReachable, distFromSide, barrierAt, towers, cores, controller };
}

function calcTowerDps(towers: Array<{ x: number; y: number }>, x: number, y: number): number {
  let dps = 0;
  for (let i = 0; i < towers.length; i++) {
    const tw = towers[i];
    const r = Math.max(Math.abs(tw.x - x), Math.abs(tw.y - y));
    dps += towerDamageAtRange(r);
  }
  return dps;
}

function bfsFromTile(geom: RoomGeometry, startX: number, startY: number): Int16Array {
  const dist = new Int16Array(2500).fill(-1);
  const startIdx = startY * 50 + startX;
  if (geom.blocked[startIdx]) return dist;
  const q = new Int32Array(2500);
  let head = 0;
  let tail = 0;
  dist[startIdx] = 0;
  q[tail++] = startIdx;
  while (head < tail) {
    const idx = q[head++];
    const x = idx % 50;
    const y = (idx - x) / 50;
    const nd = dist[idx] + 1;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = y + dy;
      if (ny < 0 || ny >= 50) continue;
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx;
        if (nx < 0 || nx >= 50) continue;
        const nIdx = ny * 50 + nx;
        if (!geom.blocked[nIdx] && dist[nIdx] === -1) {
          dist[nIdx] = nd;
          q[tail++] = nIdx;
        }
      }
    }
  }
  return dist;
}

function computeSpawnPositions(
  geom: RoomGeometry,
  side: EntrySide,
  standX: number,
  standY: number,
): { spawnPositions: Array<{ x: number; y: number }>; quadSpawnPositions: Array<{ x: number; y: number }> } {
  const dist = bfsFromTile(geom, standX, standY);
  const apron: Array<{ x: number; y: number; d: number }> = [];
  for (let k = 1; k < 49; k++) {
    const bx = side === "left" ? 0 : side === "right" ? 49 : k;
    const by = side === "top" ? 0 : side === "bottom" ? 49 : k;
    const ax = side === "left" ? 1 : side === "right" ? 48 : k;
    const ay = side === "top" ? 1 : side === "bottom" ? 48 : k;
    if ((geom.terrain[by * 50 + bx] & 1) !== 0) continue;
    const aIdx = ay * 50 + ax;
    if (!geom.standable[aIdx] || !geom.outsideReachable[aIdx]) continue;
    const d = dist[aIdx];
    if (d >= 0) apron.push({ x: ax, y: ay, d });
  }
  apron.sort((a, b) => a.d - b.d || a.y - b.y || a.x - b.x);
  const spawnPositions = apron.map((p) => ({ x: p.x, y: p.y }));

  // Build non-overlapping 2x2 blocks along the entry apron in 1..48 reachable from (standX, standY).
  const candidateAnchors: Array<{ x: number; y: number; d: number }> = [];
  for (let k = 1; k <= 47; k++) {
    const qx = side === "left" ? 1 : side === "right" ? 47 : k;
    const qy = side === "top" ? 1 : side === "bottom" ? 47 : k;
    // Border-side edge of the 2x2 block must touch open exit tiles.
    let borderOpen = true;
    for (let o = 0; o < 2; o++) {
      const bx = side === "left" ? 0 : side === "right" ? 49 : qx + o;
      const by = side === "top" ? 0 : side === "bottom" ? 49 : qy + o;
      if ((geom.terrain[by * 50 + bx] & 1) !== 0 || !geom.outsideReachable[by * 50 + bx]) {
        borderOpen = false;
        break;
      }
    }
    if (!borderOpen) continue;
    let ok = true;
    let minD = Infinity;
    for (let dy = 0; dy < 2; dy++) {
      for (let dx = 0; dx < 2; dx++) {
        const idx = (qy + dy) * 50 + (qx + dx);
        if (!geom.standable[idx] || !geom.outsideReachable[idx] || dist[idx] < 0) {
          ok = false;
          break;
        }
        if (dist[idx] < minD) minD = dist[idx];
      }
      if (!ok) break;
    }
    if (ok) candidateAnchors.push({ x: qx, y: qy, d: minD });
  }
  candidateAnchors.sort((a, b) => a.d - b.d || a.y - b.y || a.x - b.x);
  const used = new Uint8Array(2500);
  const quadSpawnPositions: Array<{ x: number; y: number }> = [];
  for (const a of candidateAnchors) {
    let overlap = false;
    for (let dy = 0; dy < 2; dy++) {
      for (let dx = 0; dx < 2; dx++) {
        if (used[(a.y + dy) * 50 + (a.x + dx)]) overlap = true;
      }
    }
    if (overlap) continue;
    for (let dy = 0; dy < 2; dy++) {
      for (let dx = 0; dx < 2; dx++) {
        const cx = a.x + dx;
        const cy = a.y + dy;
        used[cy * 50 + cx] = 1;
        quadSpawnPositions.push({ x: cx, y: cy });
      }
    }
  }
  return { spawnPositions, quadSpawnPositions };
}

function findBestStandTile(
  geom: RoomGeometry,
  tx: number,
  ty: number,
): { standX: number; standY: number; side: EntrySide; towerDps: number; entryDist: number } | null {
  let best: { standX: number; standY: number; side: EntrySide; towerDps: number; entryDist: number } | null = null;
  for (let dy = -1; dy <= 1; dy++) {
    const ny = ty + dy;
    if (ny < 1 || ny > 48) continue;
    for (let dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dy === 0) continue;
      const nx = tx + dx;
      if (nx < 1 || nx > 48) continue;
      const idx = ny * 50 + nx;
      if (!geom.standable[idx] || !geom.outsideReachable[idx]) continue;
      let side: EntrySide | null = null;
      let entryDist = Infinity;
      for (const s of SIDES) {
        const d = geom.distFromSide[s][idx];
        if (d >= 0 && d < entryDist) {
          entryDist = d;
          side = s;
        }
      }
      if (!side) continue;
      const towerDps = calcTowerDps(geom.towers, nx, ny);
      if (
        !best ||
        towerDps < best.towerDps ||
        (towerDps === best.towerDps &&
          (entryDist < best.entryDist ||
            (entryDist === best.entryDist && (ny < best.standY || (ny === best.standY && nx < best.standX)))))
      ) {
        best = { standX: nx, standY: ny, side, towerDps, entryDist };
      }
    }
  }
  return best;
}

function isSideOpen(geom: RoomGeometry, side: EntrySide): boolean {
  for (let k = 1; k < 49; k++) {
    const bx = side === "left" ? 0 : side === "right" ? 49 : k;
    const by = side === "top" ? 0 : side === "bottom" ? 49 : k;
    if ((geom.terrain[by * 50 + bx] & 1) === 0) return true;
  }
  return false;
}

function formatCandidateReason(
  idx: number,
  total: number,
  c: { side: EntrySide; hits: number; towerDps: number; openGround: number; entryDist: number },
  prefix?: string,
): string {
  const base = `rank${idx + 1}/${total} side=${c.side} hits=${c.hits} towerDps=${c.towerDps} open=${c.openGround} dist=${c.entryDist}`;
  return prefix ? `${prefix} ${base}` : base;
}

function findQuadAnchorNear(geom: RoomGeometry, tx: number, ty: number): { x: number; y: number } | undefined {
  let best: { x: number; y: number; dps: number } | undefined;
  for (let qy = Math.max(1, ty - 2); qy <= Math.min(47, ty + 1); qy++) {
    for (let qx = Math.max(1, tx - 2); qx <= Math.min(47, tx + 1); qx++) {
      let touchesRange1 = false;
      let ok = true;
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const cx = qx + dx;
          const cy = qy + dy;
          const idx = cy * 50 + cx;
          if (!geom.standable[idx] || !geom.outsideReachable[idx]) {
            ok = false;
            break;
          }
          if (Math.max(Math.abs(cx - tx), Math.abs(cy - ty)) <= 1) {
            touchesRange1 = true;
          }
        }
        if (!ok) break;
      }
      if (!ok || !touchesRange1) continue;
      const dps = calcTowerDps(geom.towers, qx, qy);
      if (!best || dps < best.dps || (dps === best.dps && (qy < best.y || (qy === best.y && qx < best.x)))) {
        best = { x: qx, y: qy, dps };
      }
    }
  }
  return best ? { x: best.x, y: best.y } : undefined;
}

function buildFallbackCandidate(geom: RoomGeometry, roomBp: RoomBlueprint): WeakPointCandidate {
  const openSide = SIDES.find((s) => isSideOpen(geom, s)) ?? "left";
  const target = geom.cores[0] ?? geom.controller ?? { x: 25, y: 25 };
  const { spawnPositions, quadSpawnPositions } = computeSpawnPositions(
    geom,
    openSide,
    Math.min(48, Math.max(1, target.x)),
    Math.min(48, Math.max(1, target.y)),
  );
  const firstSpawn = spawnPositions[0] ?? { x: openSide === "left" ? 1 : openSide === "right" ? 48 : 25, y: openSide === "top" ? 1 : openSide === "bottom" ? 48 : 25 };
  return {
    x: target.x,
    y: target.y,
    standX: firstSpawn.x,
    standY: firstSpawn.y,
    side: openSide,
    hits: 0,
    towerDps: calcTowerDps(geom.towers, firstSpawn.x, firstSpawn.y),
    openGround: spawnPositions.length,
    openGround2: spawnPositions.length,
    hasQuadPocket: quadSpawnPositions.length >= 4,
    entryDist: 0,
    coreDist: 0,
    hasImmediateInterior: false,
    score: 0,
    reason: `fallback rank1/1 side=${openSide} hits=0 room=${roomBp.roomName}`,
    spawnPositions,
    quadSpawnPositions,
  };
}

export function analyzeWeakPoints(
  roomBp: RoomBlueprint,
  opts?: { defenderId?: string; planName?: AttackPlanName; maxCandidates?: number; seed?: number },
): WeakPointCandidate[] {
  const defenderId = opts?.defenderId ?? "blue";
  const planName = opts?.planName;
  const maxCandidates = Math.max(1, opts?.maxCandidates ?? 3);
  const tieSeed = opts?.seed ?? 0;
  const geom = buildRoomGeometry(roomBp, defenderId);

  // Special case: tower-drain enters from the open side closest to defender towers.
  if (planName === "tower-drain") {
    const drainCandidates: Array<{ side: EntrySide; standX: number; standY: number; minTowerDist: number; towerDps: number }> = [];
    for (const side of SIDES) {
      if (!isSideOpen(geom, side)) continue;
      let bestTile: { x: number; y: number; minTowerDist: number; towerDps: number } | null = null;
      for (let k = 1; k < 49; k++) {
        const bx = side === "left" ? 0 : side === "right" ? 49 : k;
        const by = side === "top" ? 0 : side === "bottom" ? 49 : k;
        const ax = side === "left" ? 1 : side === "right" ? 48 : k;
        const ay = side === "top" ? 1 : side === "bottom" ? 48 : k;
        if ((geom.terrain[by * 50 + bx] & 1) !== 0 || !geom.standable[ay * 50 + ax]) continue;
        let minTowerDist = 99;
        for (const tw of geom.towers) {
          const d = Math.max(Math.abs(tw.x - ax), Math.abs(tw.y - ay));
          if (d < minTowerDist) minTowerDist = d;
        }
        const towerDps = calcTowerDps(geom.towers, ax, ay);
        if (
          !bestTile ||
          minTowerDist < bestTile.minTowerDist ||
          (minTowerDist === bestTile.minTowerDist && towerDps > bestTile.towerDps)
        ) {
          bestTile = { x: ax, y: ay, minTowerDist, towerDps };
        }
      }
      if (bestTile) {
        drainCandidates.push({
          side,
          standX: bestTile.x,
          standY: bestTile.y,
          minTowerDist: bestTile.minTowerDist,
          towerDps: bestTile.towerDps,
        });
      }
    }
    if (drainCandidates.length === 0) return [buildFallbackCandidate(geom, roomBp)];
    drainCandidates.sort((a, b) => a.minTowerDist - b.minTowerDist || b.towerDps - a.towerDps || a.side.localeCompare(b.side));
    const selected = drainCandidates.slice(0, maxCandidates);
    return selected.map((c, idx) => {
      const { spawnPositions, quadSpawnPositions } = computeSpawnPositions(geom, c.side, c.standX, c.standY);
      return {
        x: c.standX,
        y: c.standY,
        standX: c.standX,
        standY: c.standY,
        side: c.side,
        hits: 0,
        towerDps: c.towerDps,
        openGround: spawnPositions.length,
        openGround2: spawnPositions.length,
        hasQuadPocket: quadSpawnPositions.length >= 4,
        entryDist: c.minTowerDist,
        coreDist: c.minTowerDist,
        hasImmediateInterior: false,
        score: c.minTowerDist,
        reason: `drain_entry rank${idx + 1}/${selected.length} side=${c.side} towerDist=${c.minTowerDist} towerDps=${c.towerDps}`,
        spawnPositions,
        quadSpawnPositions,
      };
    });
  }

  // Special case: controller-attack targets the controller directly if outside-reachable.
  if (planName === "controller-attack" && geom.controller) {
    const stand = findBestStandTile(geom, geom.controller.x, geom.controller.y);
    if (stand && !geom.blocked[geom.controller.y * 50 + geom.controller.x]) {
      const { spawnPositions, quadSpawnPositions } = computeSpawnPositions(geom, stand.side, stand.standX, stand.standY);
      return [
        {
          x: geom.controller.x,
          y: geom.controller.y,
          standX: stand.standX,
          standY: stand.standY,
          side: stand.side,
          hits: 0,
          towerDps: stand.towerDps,
          openGround: spawnPositions.length,
          openGround2: spawnPositions.length,
          hasQuadPocket: quadSpawnPositions.length >= 4,
          entryDist: stand.entryDist,
          coreDist: 0,
          hasImmediateInterior: false,
          score: 0,
          reason: `exposed_controller rank1/1 side=${stand.side} hits=0 towerDps=${stand.towerDps} open=${spawnPositions.length} dist=${stand.entryDist}`,
          spawnPositions,
          quadSpawnPositions,
        },
      ];
    }
  }

  const exposedCandidates: Array<{ cand: WeakPointCandidate; prefix: string }> = [];
  const corePriority: Record<string, number> = { spawn: 0, storage: 1, terminal: 2, tower: 3 };
  for (const core of geom.cores) {
    // Only exposed if the core tile itself is not covered by a defender non-public rampart/wall.
    if (geom.blocked[core.y * 50 + core.x]) continue;
    const stand = findBestStandTile(geom, core.x, core.y);
    if (!stand) continue;
    const { spawnPositions, quadSpawnPositions } = computeSpawnPositions(geom, stand.side, stand.standX, stand.standY);
    const score = (corePriority[core.type] ?? 5) * 0.5 + stand.towerDps / 600 + stand.entryDist * 0.02;
    exposedCandidates.push({
      prefix: `exposed_${core.type}`,
      cand: {
        x: core.x,
        y: core.y,
        standX: stand.standX,
        standY: stand.standY,
        side: stand.side,
        hits: core.hits,
        towerDps: stand.towerDps,
        openGround: 1,
        openGround2: 1,
        hasQuadPocket: Boolean(findQuadAnchorNear(geom, core.x, core.y)),
        entryDist: stand.entryDist,
        coreDist: 0,
        hasImmediateInterior: false,
        score,
        reason: "",
        spawnPositions,
        quadSpawnPositions,
      },
    });
  }
  exposedCandidates.sort((a, b) => a.cand.score - b.cand.score || a.cand.y - b.cand.y || a.cand.x - b.cand.x);

  // Collect all outer barrier tiles (adjacent to at least one outside-reachable standable non-border tile).
  interface ScoredBarrier {
    cand: Omit<WeakPointCandidate, "spawnPositions" | "quadSpawnPositions" | "reason">;
    key: number;
    stretchId: number;
  }
  const outerBarriers: ScoredBarrier[] = [];
  for (const [idx, b] of geom.barrierAt.entries()) {
    const stand = findBestStandTile(geom, b.x, b.y);
    if (!stand) continue;
    let openGround = 0;
    let openGround2 = 0;
    let hasImmediateInterior = false;
    for (let dy = -2; dy <= 2; dy++) {
      const ny = b.y + dy;
      if (ny < 0 || ny >= 50) continue;
      for (let dx = -2; dx <= 2; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = b.x + dx;
        if (nx < 0 || nx >= 50) continue;
        const r = Math.max(Math.abs(dx), Math.abs(dy));
        const nIdx = ny * 50 + nx;
        if (r === 1 && !geom.blocked[nIdx] && !geom.outsideReachable[nIdx]) {
          hasImmediateInterior = true;
        }
        if (nx >= 1 && nx <= 48 && ny >= 1 && ny <= 48 && geom.standable[nIdx] && geom.outsideReachable[nIdx]) {
          if (r === 1) openGround++;
          else openGround2++;
        }
      }
    }
    let coreDist = 40;
    if (planName === "controller-attack" && geom.controller) {
      coreDist = Math.max(Math.abs(b.x - geom.controller.x), Math.abs(b.y - geom.controller.y));
    } else if (geom.cores.length > 0) {
      for (const core of geom.cores) {
        const d = Math.max(Math.abs(b.x - core.x), Math.abs(b.y - core.y));
        if (d < coreDist) coreDist = d;
      }
    }
    const quadAnchor = findQuadAnchorNear(geom, b.x, b.y);
    const hasQuadPocket = Boolean(quadAnchor);
    const score =
      b.hits / 1_000_000 +
      stand.towerDps / 600 +
      Math.max(0, 3 - openGround) * 1.2 +
      Math.max(0, 5 - openGround2) * 0.25 +
      stand.entryDist * 0.04 +
      coreDist * (planName === "controller-attack" ? 0.15 : 0.03) +
      (hasImmediateInterior ? 0 : 2.5) +
      (planName === "ranged-quad" ? (hasQuadPocket ? -0.8 : 2.0) : 0);

    outerBarriers.push({
      key: idx,
      stretchId: -1,
      cand: {
        x: b.x,
        y: b.y,
        standX: stand.standX,
        standY: stand.standY,
        side: stand.side,
        hits: b.hits,
        towerDps: stand.towerDps,
        openGround,
        openGround2,
        hasQuadPocket,
        ...(quadAnchor ? { quadAnchor } : {}),
        entryDist: stand.entryDist,
        coreDist,
        hasImmediateInterior,
        score: Number(score.toFixed(4)),
      },
    });
  }

  // Group outer barriers into 8-connected components (stretchId).
  const byKey = new Map<number, ScoredBarrier>();
  for (const ob of outerBarriers) byKey.set(ob.key, ob);
  let nextStretch = 0;
  for (const ob of outerBarriers) {
    if (ob.stretchId >= 0) continue;
    const sid = nextStretch++;
    const stack = [ob];
    ob.stretchId = sid;
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nk = (cur.cand.y + dy) * 50 + (cur.cand.x + dx);
          const nbr = byKey.get(nk);
          if (nbr && nbr.stretchId < 0) {
            nbr.stretchId = sid;
            stack.push(nbr);
          }
        }
      }
    }
  }

  outerBarriers.sort(
    (a, b) =>
      (Math.abs(a.cand.score - b.cand.score) < 1e-4 ? 0 : a.cand.score - b.cand.score) ||
      a.cand.hits - b.cand.hits ||
      a.cand.towerDps - b.cand.towerDps ||
      (tieSeed !== 0
        ? tieHash(tieSeed, a.cand.x, a.cand.y) - tieHash(tieSeed, b.cand.x, b.cand.y)
        : 0) ||
      a.cand.y - b.cand.y ||
      a.cand.x - b.cand.x,
  );

  const selected: Array<{ cand: WeakPointCandidate; prefix?: string }> = [];
  for (const exp of exposedCandidates) {
    if (selected.length >= maxCandidates) break;
    selected.push(exp);
  }

  const usedSides = new Set<EntrySide>();
  const usedStretches = new Set<number>();
  for (const s of selected) usedSides.add(s.cand.side);

  // Pass 1: pick the best outer barrier per distinct side so ranks cover different sides first.
  for (const ob of outerBarriers) {
    if (selected.length >= maxCandidates) break;
    if (usedSides.has(ob.cand.side)) continue;
    usedSides.add(ob.cand.side);
    usedStretches.add(ob.stretchId);
    const { spawnPositions, quadSpawnPositions } = computeSpawnPositions(geom, ob.cand.side, ob.cand.standX, ob.cand.standY);
    selected.push({ cand: { ...ob.cand, spawnPositions, quadSpawnPositions, reason: "" } });
  }
  // Pass 2: fill remaining slots from distinct 8-connected stretches.
  if (selected.length < maxCandidates) {
    for (const ob of outerBarriers) {
      if (selected.length >= maxCandidates) break;
      if (usedStretches.has(ob.stretchId)) continue;
      usedStretches.add(ob.stretchId);
      const { spawnPositions, quadSpawnPositions } = computeSpawnPositions(geom, ob.cand.side, ob.cand.standX, ob.cand.standY);
      selected.push({ cand: { ...ob.cand, spawnPositions, quadSpawnPositions, reason: "" } });
    }
  }
  // Pass 3: fill remaining slots with tiles far enough apart (>= 6 Chebyshev).
  if (selected.length < maxCandidates) {
    for (const ob of outerBarriers) {
      if (selected.length >= maxCandidates) break;
      const farEnough = selected.every(
        (s) => Math.max(Math.abs(s.cand.x - ob.cand.x), Math.abs(s.cand.y - ob.cand.y)) >= 6,
      );
      if (!farEnough) continue;
      const { spawnPositions, quadSpawnPositions } = computeSpawnPositions(geom, ob.cand.side, ob.cand.standX, ob.cand.standY);
      selected.push({ cand: { ...ob.cand, spawnPositions, quadSpawnPositions, reason: "" } });
    }
  }

  if (selected.length === 0) {
    return [buildFallbackCandidate(geom, roomBp)];
  }

  // Deterministic seed tie-breaking strictly within clusters of near-equal outer candidates
  // (hits within 5%, score within 0.35, towerDps within 150) while leaving strongly weaker spots first.
  if (tieSeed !== 0 && selected.length > 1) {
    const startIdx = Math.min(selected.length, exposedCandidates.length);
    const isNearEqual = (a: WeakPointCandidate, b: WeakPointCandidate): boolean => {
      const hitsTol = Math.max(1000, Math.min(a.hits, b.hits) * 0.05);
      return (
        Math.abs(a.hits - b.hits) <= hitsTol &&
        Math.abs(a.score - b.score) <= 0.35 &&
        Math.abs(a.towerDps - b.towerDps) <= 150
      );
    };
    let i = startIdx;
    while (i < selected.length) {
      let j = i + 1;
      while (j < selected.length && isNearEqual(selected[i].cand, selected[j].cand)) {
        j++;
      }
      if (j - i > 1) {
        const slice = selected.slice(i, j);
        slice.sort(
          (a, b) =>
            tieHash(tieSeed, a.cand.x, a.cand.y) - tieHash(tieSeed, b.cand.x, b.cand.y) ||
            a.cand.y - b.cand.y ||
            a.cand.x - b.cand.x,
        );
        for (let k = 0; k < slice.length; k++) selected[i + k] = slice[k];
      }
      i = j;
    }
  }

  return selected.map((entry, idx) => ({
    ...entry.cand,
    reason: formatCandidateReason(idx, selected.length, entry.cand, entry.prefix),
  }));
}

export function pickNukeTarget(roomBp: RoomBlueprint, defenderId = "blue"): { x: number; y: number; value: number } {
  const terrain = decodeTerrain(roomBp.terrainEncoded);
  const weights: Record<string, number> = {
    spawn: 100,
    storage: 90,
    terminal: 80,
    tower: 70,
    lab: 20,
    rampart: 10,
  };
  const rampartHitsAt = new Int32Array(2500);
  const targets: Array<{ x: number; y: number; weight: number; hits: number; type: string }> = [];
  for (const s of roomBp.structures ?? []) {
    if (s.ownerId !== defenderId) continue;
    if (s.structureType === "rampart") {
      rampartHitsAt[s.y * 50 + s.x] += s.hits ?? 0;
    }
    const w = weights[s.structureType];
    if (w) {
      targets.push({ x: s.x, y: s.y, weight: w, hits: s.hits ?? 0, type: s.structureType });
    }
  }
  if (targets.length === 0) return { x: 25, y: 25, value: 0 };

  let best = { x: 25, y: 25, value: -1 };
  for (let y = 2; y <= 47; y++) {
    for (let x = 2; x <= 47; x++) {
      if ((terrain[y * 50 + x] & 1) !== 0) continue;
      let val = 0;
      for (let i = 0; i < targets.length; i++) {
        const tg = targets[i];
        const dx = Math.abs(tg.x - x);
        const dy = Math.abs(tg.y - y);
        if (dx > 2 || dy > 2) continue;
        const dmg = dx === 0 && dy === 0 ? C.NUKE_DAMAGE[0] : C.NUKE_DAMAGE[2];
        const effectiveHits = tg.type === "rampart" ? tg.hits : tg.hits + rampartHitsAt[tg.y * 50 + tg.x];
        val += effectiveHits <= dmg ? tg.weight * 1.5 : tg.weight;
      }
      if (val > best.value || (val === best.value && (y < best.y || (y === best.y && x < best.x)))) {
        best = { x, y, value: val };
      }
    }
  }
  return best;
}

export function compareOverlayGeometry(
  roomBpA: RoomBlueprint,
  roomBpB: RoomBlueprint,
  defenderId = "blue",
): OverlayGeometryComparison {
  const geomA = buildRoomGeometry(roomBpA, defenderId);
  const geomB = buildRoomGeometry(roomBpB, defenderId);
  const outerSet = (geom: RoomGeometry): Set<string> => {
    const out = new Set<string>();
    for (const b of geom.barrierAt.values()) {
      if (findBestStandTile(geom, b.x, b.y)) out.add(`${b.x},${b.y}`);
    }
    return out;
  };
  const allA = new Set<string>(Array.from(geomA.barrierAt.values()).map((b) => `${b.x},${b.y}`));
  const allB = new Set<string>(Array.from(geomB.barrierAt.values()).map((b) => `${b.x},${b.y}`));
  const outA = outerSet(geomA);
  const outB = outerSet(geomB);

  const outerDiffs: string[] = [];
  const interiorDiffs: string[] = [];
  const allUnion = new Set<string>([...allA, ...allB]);
  for (const k of Array.from(allUnion).sort()) {
    const inA = allA.has(k);
    const inB = allB.has(k);
    if (inA && inB) continue;
    const isOuter = outA.has(k) || outB.has(k);
    const tag = `${inA ? "+" : "-"}${k}`;
    if (isOuter) outerDiffs.push(tag);
    else interiorDiffs.push(tag);
  }
  const totalDiffCount = outerDiffs.length + interiorDiffs.length;
  return {
    identicalAll: totalDiffCount === 0,
    identicalOuter: outerDiffs.length === 0,
    totalDiffCount,
    outerDiffCount: outerDiffs.length,
    interiorDiffCount: interiorDiffs.length,
    outerCountA: outA.size,
    outerCountB: outB.size,
    sampleInteriorDiffs: interiorDiffs.slice(0, 6),
    sampleOuterDiffs: outerDiffs.slice(0, 6),
  };
}
