// sim/engine/spatialIndex.ts — O(1) room and tile spatial index for Fast Engine.
// Eliminates O(N) Object.values(world.structures) scans inside movement, combat, and API loops.

import type {
  WorldState,
  StructureState,
  CreepState,
  PowerCreepState,
  ConstructionSiteState,
  SourceState,
  MineralState,
  DepositState,
  ResourceState,
  TombstoneState,
  RuinState,
  NukeState,
} from "./worldState.ts";

function tileKey(roomName: string, x: number, y: number): string {
  return `${roomName}:${x}:${y}`;
}

export class SpatialIndex {
  structuresByRoom = new Map<string, StructureState[]>();
  structuresByTile = new Map<string, StructureState[]>();
  rampartsByTile = new Map<string, StructureState>();
  roadsByTile = new Map<string, StructureState>();
  controllersByRoom = new Map<string, StructureState>();
  creepsByRoom = new Map<string, CreepState[]>();
  creepsByTile = new Map<string, CreepState>();
  powerCreepsByRoom = new Map<string, PowerCreepState[]>();
  powerCreepsByTile = new Map<string, PowerCreepState>();
  sitesByRoom = new Map<string, ConstructionSiteState[]>();
  sitesByTile = new Map<string, ConstructionSiteState[]>();
  sourcesByRoom = new Map<string, SourceState[]>();
  sourcesByTile = new Set<string>();
  mineralsByRoom = new Map<string, MineralState[]>();
  mineralsByTile = new Set<string>();
  depositsByRoom = new Map<string, DepositState[]>();
  depositsByTile = new Set<string>();
  resourcesByRoom = new Map<string, ResourceState[]>();
  resourcesByTile = new Map<string, ResourceState[]>();
  tombstonesByRoom = new Map<string, TombstoneState[]>();
  ruinsByRoom = new Map<string, RuinState[]>();
  nukesByRoom = new Map<string, NukeState[]>();

  rebuild(world: WorldState): void {
    this.structuresByRoom.clear();
    this.structuresByTile.clear();
    this.rampartsByTile.clear();
    this.roadsByTile.clear();
    this.controllersByRoom.clear();
    this.creepsByRoom.clear();
    this.creepsByTile.clear();
    this.powerCreepsByRoom.clear();
    this.powerCreepsByTile.clear();
    this.sitesByRoom.clear();
    this.sitesByTile.clear();
    this.sourcesByRoom.clear();
    this.sourcesByTile.clear();
    this.mineralsByRoom.clear();
    this.mineralsByTile.clear();
    this.depositsByRoom.clear();
    this.depositsByTile.clear();
    this.resourcesByRoom.clear();
    this.resourcesByTile.clear();
    this.tombstonesByRoom.clear();
    this.ruinsByRoom.clear();
    this.nukesByRoom.clear();

    for (const s of Object.values(world.structures)) {
      this.addStructure(s);
    }
    for (const c of Object.values(world.creeps)) {
      this.addCreep(c);
    }
    for (const pc of Object.values(world.powerCreeps)) {
      if (!pc.pos) continue;
      let list = this.powerCreepsByRoom.get(pc.pos.roomName);
      if (!list) { list = []; this.powerCreepsByRoom.set(pc.pos.roomName, list); }
      list.push(pc);
      this.powerCreepsByTile.set(tileKey(pc.pos.roomName, pc.pos.x, pc.pos.y), pc);
    }
    for (const cs of Object.values(world.constructionSites)) {
      let rl = this.sitesByRoom.get(cs.pos.roomName);
      if (!rl) { rl = []; this.sitesByRoom.set(cs.pos.roomName, rl); }
      rl.push(cs);
      const tk = tileKey(cs.pos.roomName, cs.pos.x, cs.pos.y);
      let tl = this.sitesByTile.get(tk);
      if (!tl) { tl = []; this.sitesByTile.set(tk, tl); }
      tl.push(cs);
    }
    for (const s of Object.values(world.sources)) {
      let rl = this.sourcesByRoom.get(s.pos.roomName);
      if (!rl) { rl = []; this.sourcesByRoom.set(s.pos.roomName, rl); }
      rl.push(s);
      this.sourcesByTile.add(tileKey(s.pos.roomName, s.pos.x, s.pos.y));
    }
    for (const m of Object.values(world.minerals)) {
      let rl = this.mineralsByRoom.get(m.pos.roomName);
      if (!rl) { rl = []; this.mineralsByRoom.set(m.pos.roomName, rl); }
      rl.push(m);
      this.mineralsByTile.add(tileKey(m.pos.roomName, m.pos.x, m.pos.y));
    }
    for (const d of Object.values(world.deposits)) {
      let rl = this.depositsByRoom.get(d.pos.roomName);
      if (!rl) { rl = []; this.depositsByRoom.set(d.pos.roomName, rl); }
      rl.push(d);
      this.depositsByTile.add(tileKey(d.pos.roomName, d.pos.x, d.pos.y));
    }
    for (const r of Object.values(world.resources)) {
      this.addResource(r);
    }
    for (const t of Object.values(world.tombstones)) {
      let rl = this.tombstonesByRoom.get(t.pos.roomName);
      if (!rl) { rl = []; this.tombstonesByRoom.set(t.pos.roomName, rl); }
      rl.push(t);
    }
    for (const ru of Object.values(world.ruins)) {
      let rl = this.ruinsByRoom.get(ru.pos.roomName);
      if (!rl) { rl = []; this.ruinsByRoom.set(ru.pos.roomName, rl); }
      rl.push(ru);
    }
    for (const n of Object.values(world.nukes)) {
      let rl = this.nukesByRoom.get(n.pos.roomName);
      if (!rl) { rl = []; this.nukesByRoom.set(n.pos.roomName, rl); }
      rl.push(n);
    }
  }

  addStructure(s: StructureState): void {
    const rn = s.pos.roomName;
    let rl = this.structuresByRoom.get(rn);
    if (!rl) { rl = []; this.structuresByRoom.set(rn, rl); }
    rl.push(s);
    const tk = tileKey(rn, s.pos.x, s.pos.y);
    let tl = this.structuresByTile.get(tk);
    if (!tl) { tl = []; this.structuresByTile.set(tk, tl); }
    tl.push(s);
    if (s.structureType === "rampart") this.rampartsByTile.set(tk, s);
    else if (s.structureType === "road") this.roadsByTile.set(tk, s);
    else if (s.structureType === "controller") this.controllersByRoom.set(rn, s);
  }

  removeStructure(s: StructureState): void {
    const tk = tileKey(s.pos.roomName, s.pos.x, s.pos.y);
    const tl = this.structuresByTile.get(tk);
    if (tl) {
      const idx = tl.indexOf(s);
      if (idx >= 0) tl.splice(idx, 1);
    }
    if (s.structureType === "rampart") this.rampartsByTile.delete(tk);
    else if (s.structureType === "road") this.roadsByTile.delete(tk);
    const rl = this.structuresByRoom.get(s.pos.roomName);
    if (rl) {
      const idx = rl.indexOf(s);
      if (idx >= 0) rl.splice(idx, 1);
    }
  }

  addCreep(c: CreepState): void {
    let rl = this.creepsByRoom.get(c.pos.roomName);
    if (!rl) { rl = []; this.creepsByRoom.set(c.pos.roomName, rl); }
    rl.push(c);
    if (!c.spawning) {
      this.creepsByTile.set(tileKey(c.pos.roomName, c.pos.x, c.pos.y), c);
    }
  }

  addResource(r: ResourceState): void {
    let rl = this.resourcesByRoom.get(r.pos.roomName);
    if (!rl) { rl = []; this.resourcesByRoom.set(r.pos.roomName, rl); }
    rl.push(r);
    const tk = tileKey(r.pos.roomName, r.pos.x, r.pos.y);
    let tl = this.resourcesByTile.get(tk);
    if (!tl) { tl = []; this.resourcesByTile.set(tk, tl); }
    tl.push(r);
  }

  removeResource(r: ResourceState): void {
    const tk = tileKey(r.pos.roomName, r.pos.x, r.pos.y);
    const tl = this.resourcesByTile.get(tk);
    if (tl) {
      const i = tl.indexOf(r);
      if (i >= 0) tl.splice(i, 1);
    }
    const rl = this.resourcesByRoom.get(r.pos.roomName);
    if (rl) {
      const i = rl.indexOf(r);
      if (i >= 0) rl.splice(i, 1);
    }
  }

  getStructuresAt(roomName: string, x: number, y: number): StructureState[] {
    return this.structuresByTile.get(tileKey(roomName, x, y)) ?? [];
  }

  getRampartAt(roomName: string, x: number, y: number): StructureState | undefined {
    const r = this.rampartsByTile.get(tileKey(roomName, x, y));
    return r && r.hits > 0 ? r : undefined;
  }

  getRoadAt(roomName: string, x: number, y: number): StructureState | undefined {
    return this.roadsByTile.get(tileKey(roomName, x, y));
  }

  getSitesAt(roomName: string, x: number, y: number): ConstructionSiteState[] {
    return this.sitesByTile.get(tileKey(roomName, x, y)) ?? [];
  }

  getOccupantAt(roomName: string, x: number, y: number): CreepState | PowerCreepState | undefined {
    const tk = tileKey(roomName, x, y);
    return this.creepsByTile.get(tk) ?? this.powerCreepsByTile.get(tk);
  }

  getResourcesAt(roomName: string, x: number, y: number): ResourceState[] {
    return this.resourcesByTile.get(tileKey(roomName, x, y)) ?? [];
  }

  hasNaturalObstacleAt(roomName: string, x: number, y: number): boolean {
    const tk = tileKey(roomName, x, y);
    return this.sourcesByTile.has(tk) || this.mineralsByTile.has(tk) || this.depositsByTile.has(tk);
  }
}
