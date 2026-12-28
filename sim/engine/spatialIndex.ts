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

const roomNameToInt = new Map<string, number>();
let nextRoomInt = 1;
function getRoomInt(roomName: string): number {
  let id = roomNameToInt.get(roomName);
  if (id === undefined) {
    id = nextRoomInt++;
    roomNameToInt.set(roomName, id);
  }
  return id;
}

function tileKey(roomName: string, x: number, y: number): number {
  return getRoomInt(roomName) * 2500 + y * 50 + x;
}

const EMPTY_STRUCTS: StructureState[] = [];
const EMPTY_SITES: ConstructionSiteState[] = [];
const EMPTY_CREEPS: CreepState[] = [];
const EMPTY_POWER_CREEPS: PowerCreepState[] = [];
const EMPTY_RESOURCES: ResourceState[] = [];

export class SpatialIndex {
  spawns: StructureState[] = [];
  structuresByRoom = new Map<string, StructureState[]>();
  structuresByTile = new Map<number, StructureState[]>();
  rampartsByTile = new Map<number, StructureState>();
  roadsByTile = new Map<number, StructureState>();
  containersByTile = new Map<number, StructureState>();
  controllersByRoom = new Map<string, StructureState>();
  creepsByRoom = new Map<string, CreepState[]>();
  creepsByTile = new Map<number, CreepState[]>();
  powerCreepsByRoom = new Map<string, PowerCreepState[]>();
  powerCreepsByTile = new Map<number, PowerCreepState[]>();
  sitesByRoom = new Map<string, ConstructionSiteState[]>();
  sitesByTile = new Map<number, ConstructionSiteState[]>();
  sourcesByRoom = new Map<string, SourceState[]>();
  sourcesByTile = new Set<number>();
  mineralsByRoom = new Map<string, MineralState[]>();
  mineralsByTile = new Set<number>();
  depositsByRoom = new Map<string, DepositState[]>();
  depositsByTile = new Set<number>();
  resourcesByRoom = new Map<string, ResourceState[]>();
  resourcesByTile = new Map<number, ResourceState[]>();
  tombstonesByRoom = new Map<string, TombstoneState[]>();
  ruinsByRoom = new Map<string, RuinState[]>();
  nukesByRoom = new Map<string, NukeState[]>();

  rebuild(world: WorldState, activeRooms?: Set<string>): void {
    this.spawns.length = 0;
    this.structuresByRoom.clear();
    this.structuresByTile.clear();
    this.rampartsByTile.clear();
    this.roadsByTile.clear();
    this.containersByTile.clear();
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

    const structures = world.structures;
    for (const k in structures) {
      const s = structures[k];
      if (activeRooms && !activeRooms.has(s.pos.roomName)) continue;
      this.addStructure(s);
    }
    const creeps = world.creeps;
    for (const k in creeps) {
      const c = creeps[k];
      if (activeRooms && !activeRooms.has(c.pos.roomName)) continue;
      this.addCreep(c);
    }
    const powerCreeps = world.powerCreeps;
    for (const k in powerCreeps) {
      const pc = powerCreeps[k];
      if (!pc.pos) continue;
      if (activeRooms && !activeRooms.has(pc.pos.roomName)) continue;
      let list = this.powerCreepsByRoom.get(pc.pos.roomName);
      if (!list) { list = []; this.powerCreepsByRoom.set(pc.pos.roomName, list); }
      list.push(pc);
      const tk = tileKey(pc.pos.roomName, pc.pos.x, pc.pos.y);
      let tl = this.powerCreepsByTile.get(tk);
      if (!tl) { tl = []; this.powerCreepsByTile.set(tk, tl); }
      tl.push(pc);
    }
    const sites = world.constructionSites;
    for (const k in sites) {
      const cs = sites[k];
      if (activeRooms && !activeRooms.has(cs.pos.roomName)) continue;
      let rl = this.sitesByRoom.get(cs.pos.roomName);
      if (!rl) { rl = []; this.sitesByRoom.set(cs.pos.roomName, rl); }
      rl.push(cs);
      const tk = tileKey(cs.pos.roomName, cs.pos.x, cs.pos.y);
      let tl = this.sitesByTile.get(tk);
      if (!tl) { tl = []; this.sitesByTile.set(tk, tl); }
      tl.push(cs);
    }
    const sources = world.sources;
    for (const k in sources) {
      const s = sources[k];
      if (activeRooms && !activeRooms.has(s.pos.roomName)) continue;
      let rl = this.sourcesByRoom.get(s.pos.roomName);
      if (!rl) { rl = []; this.sourcesByRoom.set(s.pos.roomName, rl); }
      rl.push(s);
      this.sourcesByTile.add(tileKey(s.pos.roomName, s.pos.x, s.pos.y));
    }
    const minerals = world.minerals;
    for (const k in minerals) {
      const m = minerals[k];
      if (activeRooms && !activeRooms.has(m.pos.roomName)) continue;
      let rl = this.mineralsByRoom.get(m.pos.roomName);
      if (!rl) { rl = []; this.mineralsByRoom.set(m.pos.roomName, rl); }
      rl.push(m);
      this.mineralsByTile.add(tileKey(m.pos.roomName, m.pos.x, m.pos.y));
    }
    const deposits = world.deposits;
    for (const k in deposits) {
      const d = deposits[k];
      if (activeRooms && !activeRooms.has(d.pos.roomName)) continue;
      let rl = this.depositsByRoom.get(d.pos.roomName);
      if (!rl) { rl = []; this.depositsByRoom.set(d.pos.roomName, rl); }
      rl.push(d);
      this.depositsByTile.add(tileKey(d.pos.roomName, d.pos.x, d.pos.y));
    }
    const resources = world.resources;
    for (const k in resources) {
      const r = resources[k];
      if (activeRooms && !activeRooms.has(r.pos.roomName)) continue;
      this.addResource(r);
    }
    const tombstones = world.tombstones;
    for (const k in tombstones) {
      const t = tombstones[k];
      if (activeRooms && !activeRooms.has(t.pos.roomName)) continue;
      let rl = this.tombstonesByRoom.get(t.pos.roomName);
      if (!rl) { rl = []; this.tombstonesByRoom.set(t.pos.roomName, rl); }
      rl.push(t);
    }
    const ruins = world.ruins;
    for (const k in ruins) {
      const ru = ruins[k];
      if (activeRooms && !activeRooms.has(ru.pos.roomName)) continue;
      let rl = this.ruinsByRoom.get(ru.pos.roomName);
      if (!rl) { rl = []; this.ruinsByRoom.set(ru.pos.roomName, rl); }
      rl.push(ru);
    }
    const nukes = world.nukes;
    for (const k in nukes) {
      const n = nukes[k];
      if (activeRooms && !activeRooms.has(n.pos.roomName)) continue;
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
    const st = s.structureType;
    if (st === "rampart") { if (!this.rampartsByTile.has(tk)) this.rampartsByTile.set(tk, s); }
    else if (st === "road") { if (!this.roadsByTile.has(tk)) this.roadsByTile.set(tk, s); }
    else if (st === "container") { if (!this.containersByTile.has(tk)) this.containersByTile.set(tk, s); }
    else if (st === "controller") this.controllersByRoom.set(rn, s);
    else if (st === "spawn") this.spawns.push(s);
  }

  removeStructure(s: StructureState): void {
    const tk = tileKey(s.pos.roomName, s.pos.x, s.pos.y);
    const tl = this.structuresByTile.get(tk);
    if (tl) {
      const idx = tl.indexOf(s);
      if (idx >= 0) tl.splice(idx, 1);
    }
    const st = s.structureType;
    if (st === "rampart") {
      if (this.rampartsByTile.get(tk) === s) {
        const next = tl?.find((x) => x.structureType === "rampart");
        if (next) this.rampartsByTile.set(tk, next);
        else this.rampartsByTile.delete(tk);
      }
    } else if (st === "road") {
      if (this.roadsByTile.get(tk) === s) {
        const next = tl?.find((x) => x.structureType === "road");
        if (next) this.roadsByTile.set(tk, next);
        else this.roadsByTile.delete(tk);
      }
    } else if (st === "container") {
      if (this.containersByTile.get(tk) === s) {
        const next = tl?.find((x) => x.structureType === "container");
        if (next) this.containersByTile.set(tk, next);
        else this.containersByTile.delete(tk);
      }
    } else if (st === "spawn") {
      const idx = this.spawns.indexOf(s);
      if (idx >= 0) this.spawns.splice(idx, 1);
    }
    const rl = this.structuresByRoom.get(s.pos.roomName);
    if (rl) {
      const idx = rl.indexOf(s);
      if (idx >= 0) rl.splice(idx, 1);
    }
  }

  addSite(cs: ConstructionSiteState): void {
    const rn = cs.pos.roomName;
    let rl = this.sitesByRoom.get(rn);
    if (!rl) { rl = []; this.sitesByRoom.set(rn, rl); }
    rl.push(cs);
    const tk = tileKey(rn, cs.pos.x, cs.pos.y);
    let tl = this.sitesByTile.get(tk);
    if (!tl) { tl = []; this.sitesByTile.set(tk, tl); }
    tl.push(cs);
  }

  addCreep(c: CreepState): void {
    let rl = this.creepsByRoom.get(c.pos.roomName);
    if (!rl) { rl = []; this.creepsByRoom.set(c.pos.roomName, rl); }
    rl.push(c);
    if (!c.spawning) {
      const tk = tileKey(c.pos.roomName, c.pos.x, c.pos.y);
      let tl = this.creepsByTile.get(tk);
      if (!tl) { tl = []; this.creepsByTile.set(tk, tl); }
      tl.push(c);
    }
  }

  removeCreep(c: CreepState): void {
    const tk = tileKey(c.pos.roomName, c.pos.x, c.pos.y);
    const tl = this.creepsByTile.get(tk);
    if (tl) {
      const idx = tl.indexOf(c);
      if (idx >= 0) {
        tl.splice(idx, 1);
        if (tl.length === 0) this.creepsByTile.delete(tk);
      }
    }
    const rl = this.creepsByRoom.get(c.pos.roomName);
    if (rl) {
      const idx = rl.indexOf(c);
      if (idx >= 0) rl.splice(idx, 1);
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
    return this.structuresByTile.get(tileKey(roomName, x, y)) ?? EMPTY_STRUCTS;
  }

  getRampartAt(roomName: string, x: number, y: number): StructureState | undefined {
    const r = this.rampartsByTile.get(tileKey(roomName, x, y));
    return r && r.hits > 0 ? r : undefined;
  }

  getRoadAt(roomName: string, x: number, y: number): StructureState | undefined {
    return this.roadsByTile.get(tileKey(roomName, x, y));
  }

  getContainerAt(roomName: string, x: number, y: number): StructureState | undefined {
    const c = this.containersByTile.get(tileKey(roomName, x, y));
    return c && c.hits > 0 ? c : undefined;
  }

  getSitesAt(roomName: string, x: number, y: number): ConstructionSiteState[] {
    return this.sitesByTile.get(tileKey(roomName, x, y)) ?? EMPTY_SITES;
  }

  getCreepsAt(roomName: string, x: number, y: number): CreepState[] {
    return this.creepsByTile.get(tileKey(roomName, x, y)) ?? EMPTY_CREEPS;
  }

  getPowerCreepsAt(roomName: string, x: number, y: number): PowerCreepState[] {
    return this.powerCreepsByTile.get(tileKey(roomName, x, y)) ?? EMPTY_POWER_CREEPS;
  }

  getOccupantAt(roomName: string, x: number, y: number): CreepState | PowerCreepState | undefined {
    const tk = tileKey(roomName, x, y);
    return this.creepsByTile.get(tk)?.[0] ?? this.powerCreepsByTile.get(tk)?.[0];
  }

  getResourcesAt(roomName: string, x: number, y: number): ResourceState[] {
    return this.resourcesByTile.get(tileKey(roomName, x, y)) ?? EMPTY_RESOURCES;
  }

  hasNaturalObstacleAt(roomName: string, x: number, y: number): boolean {
    const tk = tileKey(roomName, x, y);
    return this.sourcesByTile.has(tk) || this.mineralsByTile.has(tk) || this.depositsByTile.has(tk);
  }
}
