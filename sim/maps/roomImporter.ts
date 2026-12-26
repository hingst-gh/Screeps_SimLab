// sim/maps/roomImporter.ts — Fetch real Screeps room terrain/objects via public HTTP API
// with offline local JSON cache under sim/maps/cache/.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { classifyRoomType } from "../engine/coords.ts";
import type { RoomBlueprint, BlueprintStructure } from "./mapGenerator.ts";

export interface ImportRoomOptions {
  roomName: string;
  shard?: string;
  serverUrl?: string;
  cacheDir?: string;
}

export async function importRoomFromScreeps(opts: ImportRoomOptions): Promise<{
  blueprint: RoomBlueprint;
  cachePath: string;
  fromCache: boolean;
}> {
  const shard = opts.shard ?? "shard3";
  const serverUrl = (opts.serverUrl ?? "https://screeps.com").replace(/\/+$/, "");
  const cacheDir = opts.cacheDir ?? resolve("sim/maps/cache");
  const cachePath = resolve(cacheDir, `${shard}_${opts.roomName}.json`);

  if (!existsSync(cacheDir)) mkdirSync(cacheDir, { recursive: true });

  const terrainUrl = `${serverUrl}/api/game/room-terrain?room=${encodeURIComponent(opts.roomName)}&encoded=1&shard=${encodeURIComponent(shard)}`;
  try {
    const res = await fetch(terrainUrl);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const terrainEncoded: string = data?.terrain?.[0]?.terrain;
    if (!terrainEncoded || terrainEncoded.length < 2500) {
      throw new Error("Invalid terrain payload from Screeps API");
    }

    const sources: RoomBlueprint["sources"] = [];
    const minerals: RoomBlueprint["minerals"] = [];
    const structures: BlueprintStructure[] = [];

    // Best-effort fetch of room objects (public on official server for many rooms)
    try {
      const objRes = await fetch(
        `${serverUrl}/api/game/room-objects?room=${encodeURIComponent(opts.roomName)}&shard=${encodeURIComponent(shard)}`,
      );
      if (objRes.ok) {
        const objData = await objRes.json();
        for (const o of objData?.objects ?? []) {
          if (o.type === "source") {
            sources.push({ x: o.x, y: o.y, energyCapacity: o.energyCapacity ?? 3000 });
          } else if (o.type === "mineral") {
            minerals.push({
              x: o.x,
              y: o.y,
              mineralType: o.mineralType ?? "H",
              mineralAmount: o.mineralAmount ?? 35000,
              density: o.density ?? 2,
            });
          } else if (o.type === "controller" || o.type === "keeperLair" || o.type === "constructedWall") {
            structures.push({
              structureType: o.type,
              x: o.x,
              y: o.y,
              hits: o.hits,
              hitsMax: o.hitsMax,
              level: o.level,
            });
          }
        }
      }
    } catch {
      // Terrain alone is still usable
    }

    const blueprint: RoomBlueprint = {
      roomName: opts.roomName,
      roomType: classifyRoomType(opts.roomName),
      terrainEncoded,
      sources,
      minerals,
      structures,
    };
    writeFileSync(cachePath, JSON.stringify(blueprint, null, 2), "utf8");
    return { blueprint, cachePath, fromCache: false };
  } catch (err: any) {
    if (existsSync(cachePath)) {
      const blueprint = JSON.parse(readFileSync(cachePath, "utf8")) as RoomBlueprint;
      return { blueprint, cachePath, fromCache: true };
    }
    throw new Error(
      `Failed to import ${opts.roomName} (${shard}) from ${serverUrl}: ${err?.message ?? err}. No local cache at ${cachePath}.`,
    );
  }
}
