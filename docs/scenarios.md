# Scenario Format (`ScenarioSpec`)

`ScenarioSpec` is the single declarative entry point for Sim Lab. Any match — economy, grown base, multi-bot PvP/co-op, remote mining with Invaders, or siege — is defined by the same JSON format and executed with `npm run sim -- run <file.json>`. Commands like `siege-matrix` are presets that generate `ScenarioSpec` configurations.

## Quick CLI Reference

```bash
# List every known measure name with one line of meaning
npm run sim -- measures [--json]

# Run a single scenario JSON (or JSON array of scenarios); --repeat N fails if stateHash differs across runs
npm run sim -- run path/to/scenario.json [--ticks N] [--warmup-ticks N] [--seed N] [--repeat N] [--mode auto|vm|fast] [--console-out FILE] [--record FILE --record-every N] [--json]

# Save whole world state at a specific tick (or end of match if --save-state-tick is omitted)
npm run sim -- run economy --bot path/to/main.js --ticks 2000 --save-state sim/snapshots/t2000.json

# Resume / branch from a saved world state with any bot, events, or extra seats
npm run sim -- run path/to/branch.json --from-state sim/snapshots/t2000.json --ticks 3000

# Generic cross-product matrix across ScenarioSpec fields or whole files, with --resume support
npm run sim -- matrix path/to/matrix.json --workers 4 --db out.sqlite --resume [--measures rclReached,blueEnergyHarvested] [--csv]

# Merge two or more matrix SQLite databases into one deduplicated DB (preserving scenario_json and room_economy_periods)
npm run sim -- matrix merge part1.sqlite part2.sqlite --out merged.sqlite [--measures a,b] [--group-by x,y] [--csv]

# Import a live room into base stamp + terrain + optional rampart overlay, creeps, and memory (cache only)
# Auth token is read ONLY from SCREEPS_TOKEN; never pass --token on the CLI.
SCREEPS_TOKEN=... npm run sim -- import-room W1N1 --shard shard3 --split-ramparts --with-creeps --with-memory --neutral-id imported-01

# Import a neutral N×N map section (odd size 1..9, default 5) into .sim-cache/maps/<neutralId>
SCREEPS_TOKEN=... npm run sim -- import-map W1N1 --size 5 --shard shard3 --split-ramparts --with-foreign --with-creeps --with-memory

# Trace matching creeps per tick from a recording (text or --json)
npm run sim -- replay trace path/to/match.jsonl.gz --owner red [--name-match raider] [--room W2N2] --from 1 --to 200 [--every 1] [--json]

# Inspect structure hits over time and totals by actor/action from a recording
npm run sim -- replay structure path/to/match.jsonl.gz --room W2N2 --x 25 --y 22 [--from 1] [--to 200] [--json]

# Export a recording into one self-contained HTML viewer page (auto-loads on open, zero external requests)
npm run sim -- replay export path/to/match.jsonl.gz --out path/to/dir-or-file.html [--title TEXT] [--json]
```

## Schema Overview

Unknown CLI flags and unknown fields inside scenario or matrix JSON files fail immediately with the field path and nearest known name. Relative file paths inside a scenario JSON are checked relative to the scenario file's directory first, then relative to the repository root.

| Field | Type | Description |
|---|---|---|
| `schemaVersion` | `1` | Optional schema version tag. |
| `name` | `string` | Required scenario identifier. |
| `suite` | `string` | Grouping label (`"custom"`, `"economy"`, `"siege"`, etc.). Defaults to `"siege"` if `attackPlan` is set, else `"custom"`. |
| `goal` | `"economy" \| "defense" \| "arena" \| "keeper_harvest"` | Scoring and default end-condition mode. |
| `roomName` | `string` | Primary room name (inferred from first room when omitted). |
| `seed` | `number` | Deterministic PRNG seed (default `100`). |
| `maxTicks` | `number` | Tick cap (default `endConditions.maxTicks ?? 1000`). When resuming with `fromState`, `maxTicks` counts ticks run from the resume point. |
| `warmupTicks` | `number` | Optional ticks seats play alone before `events` and `reinforcements` begin (short form of save/resume so stamped bases can staff themselves). Shifts scheduled event ticks by `+warmupTicks`, runs `warmupTicks + maxTicks` ticks total, and suppresses early-stop checks during warmup. |
| `executionMode` | `"auto" \| "vm" \| "fast"` | `"auto"` uses `fast` for 1 CJS seat, `vm` for 2+ CJS seats or any `opponent:` seat. |
| `engineMode` | `"fast" \| "reference"` | Fast resolver (default) or `@screeps/engine@4.4.4` referee. |
| `cpuMode` | `"model" \| "wall"` | CPU accounting mode (default `"model"`). |
| `enableInvaders` | `boolean` | Enable NPC Invader spawning (default `false`). |
| `enableKeepers` | `boolean` | Enable Source Keeper NPC behavior (default `false`). |
| `enableDecay` | `boolean` | Enable structure/rampart decay (default `false`). |
| `roomSpecs` | `ScenarioRoomSpec[]` | Declarative rooms: `generated`, `terrain-file`, `pool`, `import`, `map`, or `blueprint`. |
| `rooms` | `RoomBlueprint[]` | Pre-encoded room blueprints (used directly by generated/compiled scenarios). |
| `base` | `string` | Path to a `BaseStampFile` JSON (requires `pool` map id inside `base.room`). Supports an optional `creeps` array (`name`, `x`, `y`, `body` as `BodySpec`, `boosts`, `memory`, `ticksToLive`, `store`) populated by `--with-creeps` on import or authored directly so bases start staffed. |
| `ramparts` | `string \| string[]` | One or more `RampartOverlayFile` JSON paths layered onto `base`. |
| `mapId` | `string` | Map pool entry id (when not using `base` or `roomSpecs`). |
| `mapPoolPath` | `string` | Custom map pool manifest path (default `sim/maps/pool.json`). |
| `terrainDir` | `string` | Directory containing `*-terrain.json` files merged into the map pool. |
| `mirrorX` | `boolean` | Mirror room terrain and structures horizontally across X. |
| `factions` / `seats` | `FactionControllerSpec[]` | Any number of seats (`id`, `username`, `kind`, `botPath`, `behavior`, `roomName`, `rooms`, `rcl`, `basePath`, `rampartsPath`, `stock`, `supply`, `safeModes`, `initialMemory`, `initialMemoryFile`, `initialSegments`, `cpuLimit`, `cpuBucket`, `gcl`, `gpl`, `allyIds`, `weights`, `globalResetAtTicks`). `rooms` is an optional array of `{ roomName, rcl?, basePath?, rampartsPath?, stock?, supply?, safeModes? }` allowing one bot seat to own multiple rooms (duplicate spawn names across stamped rooms are disambiguated automatically). `initialMemoryFile` loads JSON Memory from disk (merged beneath `initialMemory`); `kind: "map"` auto-loads imported `memory.json` from the ignored cache for the primary/self seat when unset. `botPath` supports `"opponent:<name>"` which fetches into an ignored cache and runs inside OS-isolated containment. |
| `creeps` | `CreepSpawnSpec[]` | Creeps already alive at tick 1 (`name`, `ownerId`, `roomName`, `x`, `y`, `body`, `boosts`, `memory`, `ticksToLive`, `roleHint`). `body` accepts either a part list (e.g. `["move","attack"]`) or a part-count map (e.g. `{"tough":10,"ranged_attack":15,"heal":15,"move":10}`) expanded in canonical Screeps order. |
| `stock` | `string \| string[]` | Preset name (`rcl8-boosted`, `rcl8-t2`, `rcl8-t1`, `rcl8-unboosted`, `rcl6-boosted`; aliases `rcl8`, `rcl8-t3`) and/or `key=value` overrides (e.g. `"rcl8-boosted,storage.energy=800000"`). |
| `supply` | `DefenderSupplySpec` | Explicit `storage`, `terminal`, `towers`, `spawns`, `extensions`, `labs`, and `income` (`closed` or `remote`). |
| `safeModes` | `number` | Overrides controller `safeModeAvailable`. When omitted, uses the base stamp file's value (default `1` for owned controllers). |
| `events` | `ScriptedEvent[]` | Timed events: `spawn_wave` (supports `ownerId`/`seat`, `roomName`, `edge` or explicit `x`/`y`, `boosts`, `memory`, `repeatEvery`, `repeatCount`, `untilTick`, `respectSafeMode`, and `creeps` with `BodySpec` and per-creep `memory`/`boosts`), `spawn_power_creep`, `spawn_nuke`, `cut_remote_income`, `console` (supports optional `repeatEvery`, `repeatCount`, `untilTick`), `flag`. With `fromState`, event `tick` values are absolute `Game.time`. |
| `reinforcements` | `WaveReinforcementSpec[]` | Dynamic wave spawner (`count`, `budget`, or `continuous`) with safe-mode waiting and target switching. |
| `attackPlan` | `ScenarioAttackPlanSpec` | Declarative built-in attack plan (`planName`, `ownerId`, `defenderId`, `boostTier`, `size`, `waves`, `entryRank`, `seed`, etc.). |
| `fromState` | `string` | Path to a saved `WorldSnapshot` JSON to resume/branch from (preserves rooms, structures, creeps, Memory, segments, RNG state). Event ticks and reported ticks remain absolute `Game.time`, while `maxTicks` counts ticks from the resume point. |
| `saveState` | `{ path, tick? }` | Saves full `WorldSnapshot` JSON after `tick` (or end of match when `tick` is omitted). |
| `record` | `string` | Output path for replay recording. Written as gzip JSONL by default (`.gz` is appended if missing). Frames record each creep's full body once in `creepDefs` and live part counts per frame. |
| `recordFrom` | `number` | First absolute tick to include in the replay recording. |
| `recordTo` | `number` | Last absolute tick to include in the replay recording. |
| `recordEvery` | `number` | Record every Nth eligible tick (anchored at the first eligible tick; integer >= 1). |
| `recordRooms` | `string[]` | Restrict recorded frames to these room names. |
| `endConditions` | `ScenarioEndConditions` | `{ maxTicks, stopOnCoreLost, stopOnAllSpawnsLost, stopOnRaidersEliminated, stopOnAttackersWithdrew, quietTicks, stopAtRcl, disableEarlyStop }`. |
| `sample` | `{ every?, tiles?, rooms? }` | Optional periodic sampling into `samples` and `roomEconomy`: `every` (default `50`), `tiles` (`[{ room?, x, y, label?, structureType? }]`), and `rooms` (defaults to defender's owned rooms for energy sampling, or all non-NPC owned rooms for `roomEconomy`). Tracks `samples.firstTileLostTick.<key>`, `samples.tileHits.<key>`, `samples.energyOverTime.<room>`, `samples.economyPeriods`, and `samples.economyByRoom.<room>`. When `structureType` is omitted on a tile with a rampart or wall at tick 0, barrier hits are tracked exclusively so roads underneath do not mask destruction. |
| `measures` | `string[]` | Validated metric names (or dotted paths like `seatStats.blue.structuresLost`, `seatStats.blue.ownedRooms`, `seatStats.blue.firstLostTickByType.rampart`, `firstLostTickByType.rampart`, `samples.firstTileLostTick.<key>`, `samples.tileHits.<key>`, `samples.energyOverTime.<room>`, `samples.economyPeriods`, `samples.economyByRoom.<room>`, `roomEconomy`, `containmentLevel`, `finalStorageEnergy`, `finalSpawnEnergy`, `finalTowerEnergy`, `minStorageEnergy`, `minSpawnEnergy`, `minTowerEnergy`, `stateHash`, `roomsLoaded`, `roomsLoadedNames`) extracted into `measuredValues` and matrix summaries. Run `npm run sim -- measures` for the full list. |

Note on console output: `--json` writes only JSON to stdout in both `fast` and `vm` modes. Per-seat bot logs are returned in `topRuns[].botConsoleBySeat`, event console logs in `topRuns[].consoleResults[].logs`, and `--console-out FILE` writes all console output to a file (JSON when ending in `.json`, otherwise line-formatted text).

Note on `deaths`: every match result (plus `finalStatsJson`, `topRuns[].deaths` in `--json`, and the replay `end` record) includes `deaths[]` with `{ tick, id, name, owner, room, x, y, cause }` where `cause` is `"killed" | "expired" | "recycled" | "suicide" | "nuke"`. For `"killed"` creeps it also attaches `recentCombat` (last 3 ticks ending on `tick`, each `{ tick, tower, melee, ranged, heal }`), `damageBySource` (`{ tower, melee, ranged }` keyed by attacker owner), and `healingReceived`.

### `roomSpecs` Variants

- `generated`: `{ "kind": "generated", "roomName": "W2N2", "seed": 42, "ownerId": "blue", "rcl": 1, "tags": ["open_ground"], "autoNeighbors": true }`
- `terrain-file`: `{ "kind": "terrain-file", "terrainFile": "path/to/map-terrain.json", "roomName": "W2N2", "sources": [...], "controller": { "x": 25, "y": 22, "ownerId": "blue", "level": 1 } }`
- `pool`: `{ "kind": "pool", "mapId": "gen-open-01", "roomName": "W2N2", "mapPoolPath": "sim/maps/pool.json", "terrainDir": "path/to/terrains" }`
- `import`: `{ "kind": "import", "roomName": "W1N1", "targetRoomName": "W2N2", "shard": "shard3", "ownerId": "blue", "autoNeighbors": true }` (uses `SCREEPS_TOKEN` env var if set; caches under `sim/maps/cache/`)
- `map`: `{ "kind": "map", "mapId": "map-W21N21-5x5", "size": 3, "center": "W21N21", "rooms": [...], "mapsDir": ".sim-cache/maps", "includeForeignStructures": true }` (loads a neutral section created by `import-map`; omitted neighbors have their shared borders walled off automatically, and `roomsLoaded` / `roomsLoadedNames` report the loaded rooms).
- `blueprint`: `{ "kind": "blueprint", "blueprint": { ... } }`

### Built-In Stock Presets

- `rcl8-boosted` (aliases `rcl8`, `rcl8-t3`): 500k storage energy, 100k terminal energy + 6000 each of T3 boosts (`XUH2O`, `XKHO2`, `XLHO2`, `XGHO2`, `XZHO2`, `XLH2O`), full towers/spawns/extensions, labs loaded with 2000 energy + 3000 each T3 boost, closed income.
- `rcl8-t2`: same with T2 boosts (`UH2O`, `KHO2`, `LHO2`, `GHO2`, `ZHO2`, `LH2O`).
- `rcl8-t1`: same with T1 boosts (`UH`, `KO`, `LO`, `GO`, `ZO`, `LH`).
- `rcl8-unboosted`: 500k storage energy, 100k terminal energy, full towers/spawns/extensions, closed income.
- `rcl6-boosted`: 300k storage energy, 50k terminal energy + 3000 each of `XLH2O`, `XKHO2`, `XLHO2`, full towers/spawns/extensions, labs loaded with 2000 energy + 3000 each, closed income.

## Five Worked Examples

Every example below runs directly with `npm run sim -- run <file.json>`.

### 1. Economy from an Empty Room

```json
{
  "schemaVersion": 1,
  "name": "example-eco-empty",
  "goal": "economy",
  "seed": 42,
  "roomSpecs": [
    {
      "kind": "generated",
      "roomName": "W2N2",
      "seed": 42,
      "ownerId": "blue",
      "rcl": 1
    }
  ],
  "seats": [
    {
      "id": "blue",
      "username": "StarterBlue",
      "kind": "cjs",
      "botPath": "sim/bots/starter-eco/main.js",
      "roomName": "W2N2",
      "initialMemory": { "mode": "economy" }
    }
  ],
  "endConditions": {
    "maxTicks": 3000,
    "stopAtRcl": 3
  },
  "measures": [
    "outcome",
    "ticksRun",
    "rclReached",
    "rclProgress",
    "blueEnergyHarvested",
    "avgModelCpu"
  ]
}
```

### 2. Economy from a Grown Level 6 Base

```json
{
  "schemaVersion": 1,
  "name": "example-eco-rcl6",
  "goal": "economy",
  "seed": 77,
  "base": "sim/maps/examples/rcl6-sample-base.json",
  "ramparts": "sim/maps/examples/rcl6-sample-ramparts.json",
  "stock": "rcl6-boosted,storage.energy=250000",
  "seats": [
    {
      "id": "blue",
      "username": "StarterBlue",
      "kind": "cjs",
      "botPath": "sim/bots/starter-eco/main.js",
      "roomName": "W2N2"
    }
  ],
  "creeps": [
    {
      "name": "harv_seed_1",
      "ownerId": "blue",
      "roomName": "W2N2",
      "x": 24,
      "y": 24,
      "body": ["work", "work", "carry", "carry", "move", "move"]
    }
  ],
  "endConditions": {
    "maxTicks": 2000
  },
  "measures": [
    "ticksRun",
    "rclReached",
    "blueEnergyHarvested",
    "memoryBytesLast",
    "avgModelCpu"
  ]
}
```

### 3. Two Bots in Neighbouring Rooms

```json
{
  "schemaVersion": 1,
  "name": "example-two-bots-neighbors",
  "goal": "arena",
  "seed": 101,
  "executionMode": "vm",
  "roomSpecs": [
    {
      "kind": "generated",
      "roomName": "W2N2",
      "seed": 101,
      "ownerId": "blue",
      "rcl": 2
    },
    {
      "kind": "generated",
      "roomName": "W3N2",
      "seed": 102,
      "ownerId": "red",
      "rcl": 2
    }
  ],
  "seats": [
    {
      "id": "blue",
      "username": "BlueBot",
      "kind": "cjs",
      "botPath": "sim/bots/starter-eco/main.js",
      "roomName": "W2N2",
      "initialMemory": { "tag": "blue-seat" }
    },
    {
      "id": "red",
      "username": "RedBot",
      "kind": "cjs",
      "botPath": "sim/bots/starter-eco/main.js",
      "roomName": "W3N2",
      "initialMemory": { "tag": "red-seat" }
    }
  ],
  "endConditions": {
    "maxTicks": 1500
  },
  "measures": [
    "winner",
    "outcome",
    "ticksRun",
    "blueEnergyHarvested",
    "seatStats.blue.creepsSpawned",
    "seatStats.red.creepsSpawned"
  ]
}
```

### 4. A Siege

```json
{
  "schemaVersion": 1,
  "name": "example-siege",
  "suite": "siege",
  "goal": "defense",
  "seed": 100,
  "base": "sim/maps/examples/rcl6-sample-base.json",
  "ramparts": "sim/maps/examples/rcl6-sample-ramparts.json",
  "stock": "rcl6-boosted",
  "seats": [
    {
      "id": "blue",
      "username": "Defender",
      "kind": "scripted",
      "behavior": "tower_only",
      "roomName": "W2N2"
    }
  ],
  "attackPlan": {
    "planName": "dismantler",
    "ownerId": "red",
    "defenderId": "blue",
    "boostTier": 2,
    "size": 1,
    "waves": { "kind": "count", "count": 2 },
    "entryRank": 1,
    "respectSafeMode": true
  },
  "endConditions": {
    "maxTicks": 4000,
    "stopOnCoreLost": false
  },
  "measures": [
    "winner",
    "outcome",
    "breachTick",
    "coreLostTick",
    "firstLineRampartLostTick",
    "blueTowerEnergy",
    "blueStructuresLost",
    "entryX",
    "entryY"
  ]
}
```

### 5. Remote Mining Setup with Invaders

```json
{
  "schemaVersion": 1,
  "name": "example-remote-invaders",
  "goal": "economy",
  "seed": 202,
  "enableInvaders": true,
  "roomSpecs": [
    {
      "kind": "generated",
      "roomName": "W2N2",
      "seed": 202,
      "ownerId": "blue",
      "rcl": 3,
      "autoNeighbors": true
    }
  ],
  "seats": [
    {
      "id": "blue",
      "username": "RemoteBot",
      "kind": "cjs",
      "botPath": "sim/bots/starter-eco/main.js",
      "roomName": "W2N2"
    }
  ],
  "events": [
    {
      "tick": 100,
      "kind": "spawn_wave",
      "ownerId": "invader",
      "roomName": "W2N3",
      "edge": "top",
      "creeps": [
        {
          "name": "inv_scout_1",
          "body": ["tough", "ranged_attack", "move", "move"]
        }
      ]
    }
  ],
  "endConditions": {
    "maxTicks": 2000
  },
  "measures": [
    "outcome",
    "ticksRun",
    "ownEnergyHarvested",
    "remoteEnergyHarvested",
    "blueEnergyHarvested",
    "blueDamageTaken"
  ]
}
```

### 6. Roomless Bot Controlling a Handed Force

A CJS bot seat with no owned room receives starting creeps via `creeps` (using part-count map shorthand and per-creep `memory`), target commands via `initialMemory`, `flag`, and `console`, and recurring reinforcements via `spawn_wave` with `repeatEvery`.

```json
{
  "schemaVersion": 1,
  "name": "example-handed-force",
  "goal": "defense",
  "seed": 303,
  "executionMode": "vm",
  "base": "sim/maps/examples/rcl6-sample-base.json",
  "ramparts": "sim/maps/examples/rcl6-sample-ramparts.json",
  "stock": "rcl6-boosted",
  "seats": [
    {
      "id": "blue",
      "username": "Defender",
      "kind": "scripted",
      "behavior": "tower_only",
      "roomName": "W2N2"
    },
    {
      "id": "red",
      "username": "AttackerBot",
      "kind": "cjs",
      "botPath": "sim/bots/raider-bot/main.js",
      "initialMemory": { "targetRoom": "W2N2" }
    }
  ],
  "creeps": [
    {
      "name": "squad_lead_1",
      "ownerId": "red",
      "roomName": "W2N2",
      "x": 2,
      "y": 25,
      "body": { "tough": 2, "ranged_attack": 3, "heal": 2, "move": 7 },
      "boosts": { "ranged_attack": "XKHO2", "heal": "XLHO2" },
      "memory": { "role": "raider", "squad": "alpha" }
    }
  ],
  "events": [
    {
      "tick": 1,
      "kind": "flag",
      "seat": "red",
      "flag": { "name": "target", "room": "W2N2", "x": 25, "y": 25, "color": 1 }
    },
    {
      "tick": 1,
      "kind": "console",
      "seat": "red",
      "console": "Memory.command = 'attack'; 'ok';"
    },
    {
      "tick": 150,
      "kind": "spawn_wave",
      "ownerId": "red",
      "roomName": "W2N2",
      "edge": "left",
      "boosts": { "tough": "XGHO2", "move": "XZHO2" },
      "memory": { "role": "raider", "wave": "reinforce" },
      "repeatEvery": 150,
      "repeatCount": 2,
      "respectSafeMode": true,
      "creeps": [
        {
          "name": "reinf_r1",
          "body": { "tough": 2, "ranged_attack": 2, "move": 4 }
        }
      ]
    }
  ],
  "endConditions": {
    "maxTicks": 500
  },
  "measures": [
    "outcome",
    "ticksRun",
    "blueTowerAttackEnergy",
    "seatStats.red.creepsSpawned",
    "seatStats.red.creepsKilled",
    "seatStats.red.creepsExpired",
    "seatStats.red.creepsRecycled"
  ]
}
```

### 7. Full-Colony Attacking Bot in a Second Room

Both seats own complete stamped bases on adjacent rooms of the same map (`W2N2` and `W3N2`) with their own stock presets, so the attacking bot builds and dispatches forces from its own economy.

```json
{
  "schemaVersion": 1,
  "name": "example-two-colonies",
  "goal": "arena",
  "seed": 404,
  "executionMode": "vm",
  "seats": [
    {
      "id": "blue",
      "username": "BlueColony",
      "kind": "cjs",
      "botPath": "sim/bots/starter-eco/main.js",
      "roomName": "W2N2",
      "rcl": 6,
      "basePath": "sim/maps/examples/rcl6-sample-base.json",
      "rampartsPath": "sim/maps/examples/rcl6-sample-ramparts.json",
      "stock": "rcl6-boosted"
    },
    {
      "id": "red",
      "username": "RedColony",
      "kind": "cjs",
      "botPath": "sim/bots/raider-bot/main.js",
      "roomName": "W3N2",
      "rcl": 6,
      "basePath": "sim/maps/examples/rcl6-sample-base.json",
      "stock": "rcl6-boosted",
      "initialMemory": { "targetRoom": "W2N2" }
    }
  ],
  "endConditions": {
    "maxTicks": 500
  },
  "measures": [
    "winner",
    "outcome",
    "ticksRun",
    "seatStats.blue.rclReached",
    "seatStats.red.rclReached",
    "seatStats.blue.energyHarvested",
    "seatStats.red.energyHarvested"
  ]
}
```

### 8. One Bot Owning Two Rooms

One CJS seat owns two stamped rooms via `seats[].rooms[]`, each with its own base stamp, rampart overlay, and stock. Duplicate spawn names across rooms (e.g. `Spawn1` in both stamps) are disambiguated automatically so both spawns appear in `Game.spawns`, and `seatStats.<seat>.ownedRooms` lists both rooms.

```json
{
  "schemaVersion": 1,
  "name": "example-one-bot-two-rooms",
  "goal": "economy",
  "seed": 505,
  "seats": [
    {
      "id": "blue",
      "username": "MultiRoomBlue",
      "kind": "cjs",
      "botPath": "sim/bots/starter-eco/main.js",
      "rooms": [
        {
          "roomName": "W2N2",
          "rcl": 6,
          "basePath": "sim/maps/examples/rcl6-sample-base.json",
          "rampartsPath": "sim/maps/examples/rcl6-sample-ramparts.json",
          "stock": "rcl6-boosted"
        },
        {
          "roomName": "W3N2",
          "rcl": 6,
          "basePath": "sim/maps/examples/rcl6-sample-base.json",
          "stock": "rcl6-boosted"
        }
      ]
    }
  ],
  "endConditions": {
    "maxTicks": 300
  },
  "measures": [
    "outcome",
    "ticksRun",
    "roomsLoaded",
    "seatStats.blue.ownedRooms",
    "seatStats.blue.energyHarvested",
    "finalStorageEnergy",
    "firstLostTickByType"
  ]
}
```

## Generic `matrix` Example

`npm run sim -- matrix path/to/matrix.json` computes the Cartesian product of arbitrary `axes` over a `baseScenario` (inline object or file path). Axis `path` supports both numeric indices (`factions.0.botPath`) and seat-id lookup (`factions.blue.botPath`).

File-swapping axes set `kind` to `"base"`, `"overlay"` (alias `"ramparts"`), `"state"` (alias `"fromState"`), `"bot"`, or `"scenario"`, with optional `seat` and `roomName` selectors and value entries `{ "label": "...", "file": "path/to/file" }` (pass `"file": null` to omit an optional base, overlay, or state).

Each executed cell is persisted to SQLite (`--db PATH`) with its full resolved scenario JSON stored in `runs.scenario_json`. Pass bare `--resume` (or `--resume DB`) to skip cells that already finished in the DB, and combine partial DBs with `npm run sim -- matrix merge <db1> <db2> [...] --out merged.sqlite` (deduplicated, preserving `scenario_json`).

```json
{
  "name": "eco-vs-rcl",
  "baseScenario": {
    "name": "eco-base",
    "goal": "economy",
    "maxTicks": 300,
    "roomSpecs": [
      { "kind": "generated", "roomName": "W2N2", "seed": 42, "ownerId": "blue", "rcl": 1 }
    ],
    "seats": [
      { "id": "blue", "username": "Blue", "kind": "cjs", "botPath": "sim/bots/starter-eco/main.js", "roomName": "W2N2" }
    ]
  },
  "axes": [
    { "name": "rcl", "path": "roomSpecs.0.rcl", "values": [1, 3] },
    { "name": "seed", "path": "seed", "values": [100, 101] }
  ],
  "measures": ["ticksRun", "rclReached", "blueEnergyHarvested", "netEfficiencyScore"]
}
```

File-swapping matrix example:

```json
{
  "name": "swap-files-example",
  "baseScenario": {
    "name": "swap-base",
    "goal": "defense",
    "maxTicks": 200,
    "seats": [
      { "id": "blue", "username": "Blue", "kind": "scripted", "behavior": "tower_only", "roomName": "W2N2", "rcl": 6, "stock": "rcl6-boosted" }
    ]
  },
  "axes": [
    {
      "name": "base",
      "kind": "base",
      "values": [
        { "label": "sample", "file": "sim/maps/examples/rcl6-sample-base.json" }
      ]
    },
    {
      "name": "overlay",
      "kind": "overlay",
      "values": [
        { "label": "none", "file": null },
        { "label": "sample-ramparts", "file": "sim/maps/examples/rcl6-sample-ramparts.json" }
      ]
    },
    {
      "name": "bot",
      "kind": "bot",
      "seat": "blue",
      "values": [
        { "label": "starter", "file": "sim/bots/starter-eco/main.js" }
      ]
    }
  ],
  "measures": ["ticksRun", "finalStorageEnergy", "finalTowerEnergy", "minTowerEnergy"]
}
```

Note: `siege-matrix` is a specialized preset on top of `ScenarioSpec` that adds weak-point rank sweeping, calibration rows, overlay geometry diagnostics, and holdout splits.

## Replay Inspection (`replay trace`, `replay structure`, `replay export`)

- **Trace matching creeps per tick:**
  ```bash
  npm run sim -- replay trace match.jsonl.gz --owner red --name-match squad_ --room W2N2 --from 1 --to 200 --every 1 [--json]
  ```
  Outputs each matching creep's `tick`, `room`, `(x, y)`, `hits`/`hitsMax`, `liveParts`, `did` (movement + actions), `took` (`tower`, `melee`, `ranged`, `totalDamage`, `heal`), and a `[DEAD]` row on the tick it disappears.

- **Structure hits & actor totals on a tile:**
  ```bash
  npm run sim -- replay structure match.jsonl.gz --room W2N2 --x 25 --y 22 --from 1 --to 200 [--json]
  ```
  Outputs structures seen on `(room, x, y)`, hits over time (`history`), `totalsByAction` (`dismantle`, `ranged`, `melee`, `towerAttack`, `towerRepair`, `builderRepair`), and `totalsByActor` (resolved actor name, owner, damage, and repair totals).

- **Self-contained HTML replay export:**
  ```bash
  npm run sim -- replay export match.jsonl.gz --out DIR_OR_FILE.html [--title TEXT] [--json]
  ```
  Re-packs the recording as a single-member gzip base64 payload inside a copy of `sim/ui/replay.html` (`<script id="embeddedReplay" type="application/json">`). Opens directly in a browser with auto-load and zero external network requests. Recordings, exported replay HTML files, saved states, and everything under `.sim-cache/` hold real terrain and must stay out of the repository.

## Repeating `console` Events

`console` events accept optional `repeatEvery`, `repeatCount`, and `untilTick` fields (same semantics as `spawn_wave`, shifted automatically by `warmupTicks`):

```json
{
  "tick": 20,
  "kind": "console",
  "seat": "blue",
  "console": "console.log(Game.time, Object.keys(Game.creeps).length);",
  "repeatEvery": 20,
  "repeatCount": 10,
  "untilTick": 200
}
```

## Foreign Room Takeover & `stripStructures`

- **Taking over an imported foreign room (`--with-foreign`):** import a map with `npm run sim -- import-map <CENTER> --with-foreign`, then point any seat's `roomName` (or `rooms[].roomName`) at the neutral name of that foreign room. All structures and reservations belonging to that `foreign_*` owner are reassigned to the seat (and if only one seat claims a room of `foreign_*`, that seat takes ownership across all rooms of that owner). When a seat claims a `foreign_*` room and no seat claims `"self"`, `"self"` remains a passive owner instead of being reassigned to `defenderId`, and `self`'s `memory.json` is not auto-attached to the foreign seat.
- **Starting from bare terrain (`stripStructures`):** set `stripStructures: true` on the scenario top level, on a seat (`seats[]`), on a seat room entry (`seats[].rooms[]`), or on `roomSpecs[]` (`boolean` for `import`/`blueprint`; `boolean | string[]` of room names for `map`). Non-natural structures (everything except `controller`, `keeperLair`, `portal`, and `invaderCore`) are removed while terrain, sources, minerals, and controllers stay intact. Controllers in stripped unstamped rooms reset to RCL 1 if owned by an active seat (or unowned otherwise), and explicit `seats[].rcl` / `seats[].rooms[].rcl` values (`0` unclaims, `1..8` sets level) apply afterward.

## Imported Structure Stores

Both `import-room` and `import-map` preserve live 24-character object `_id`s (sources, minerals, deposits, controller, structures, construction sites, creeps, dropped resources, tombstones, ruins, and flags), real spawn/flag/creep names (rewriting only embedded real room tokens on neutral map imports), `controller.progress`, partial `source.energy`, regen/decay timers, and resource stores across `lab` (plus `mineralType` derived on load), `terminal`, `storage`, `factory` (plus `level`), `nuker` (energy and `G`), `tower`, `spawn`, `extension`, `link`, `container`, and `powerSpawn`. Empty store-bearing structures (such as an empty tower, extension, spawn, or link) are preserved as `{ "energy": 0 }` instead of being refilled with base-stamp defaults.

Not carried on import: in-flight `nuke`, `powerBank`, `powerCreep`, active `cooldown`s, `spawning` queues, `effects`, active `safeMode`/`safeModeCooldown`/`upgradeBlocked`/`ticksToDowngrade`, `controller.sign`, `controller.isPowerEnabled`, `portal.destination`, `keeperLair.nextSpawnTime`, and foreign or spawning creeps.

## Rules Matrix (`rules`)

List every rule row from the 3.1–3.8 matrix with its current state (`done`, `partial`, `excluded`, or `missing`):

```bash
npm run sim -- rules [--state done|partial|excluded|missing] [--json]
```

`EXCLUDED_RULES` used by `sim:bench`, `sim:fuzz`, and `--shadow` is derived directly from `sim/referee/rulesCatalog.ts`. Matrix counts are `total=53`, `done=48`, `partial=4`, `excluded=0`, `missing=1`: section `3.8 Scope` records power creep abilities (`X1`, `partial`), factory levels (`X2`, `done`), market orders and deals (`X3`, `partial`), deposits (`X4`, `partial`), strongholds (`X5`, `partial`), and inter-shard portals (`X6`, `missing`).

## Replay Viewer (`sim/ui/replay.html`)

Open `sim/ui/replay.html` locally (zero network requests) and drop any `.jsonl` or `.jsonl.gz` recording:

- **Gzip loading & errors:** `--record` writes a single-member RFC 1952 gzip stream (so Chromium `DecompressionStream("gzip")` decodes it directly); legacy multi-member concatenated `.jsonl.gz` files are also decoded via fallback. Load errors render in an inline banner (`#loadError`) instead of `alert()`.
- **Multi-room switcher:** room tabs show live creep and death counts alongside a primary room `<select>` (and secondary room `<select>` in `2-Room View`) built only from rooms recorded in header/frames/terrain (unrecorded death rooms are not added as empty tabs).
- **Deaths panel & jump:** lists `end.deaths` (falling back to frame disappearances on older recordings) with owner/cause filters, Prev/Next buttons, and 3-tick combat breakdown for `killed` creeps. Deaths in unrecorded rooms are labeled `(not recorded)`; clicking or stepping to them moves to that tick and highlights the death while keeping the canvas on a recorded room.

## Opponent Bots on Load (`seats[].bot: "opponent:<name>"`)

Any seat can specify `"bot": "opponent:<name>"` (alias for `botPath`; `kind` defaults to `"cjs"` and `username` defaults to `id` when omitted):

```json
{ "id": "red", "bot": "opponent:Overmind", "roomName": "W2N2" }
```

- **Ignored cache only:** `ensureOpponentCached` fetches the pinned commit from `sim/opponents.json` into `.sim-cache/opponents/<name>/<commit>` (refuses non-ignored paths inside the repository via `assertIgnoredCachePath`) with a scrubbed build environment (`buildCleanChildEnv`).
- **Commit recording:** the fetched `name`, `commit`, `url`, `licence`, `sha256`, and `fromCache` are recorded in `MatchResult.opponents[seatId]`, `seatStats[seatId].opponent`, `finalStatsJson.opponents`, CLI `--json` `topRuns[].opponents`, and the replay header (`opponentName`, `opponentCommit`).
- **What `--mode vm` isolates vs does NOT isolate:**
  - Plain `--mode vm` (`VmSandboxDriver`) isolates JS globals (`Game`, `Memory`, `Creep.prototype`, `global`) between seats inside a Node `vm.Context` in the parent process. It does **NOT** provide OS-level process, filesystem, environment, or network isolation, and is NOT a security boundary for untrusted code.
  - `opponent:<name>` seats run inside `IsolatedSeatDriver` (`unshare --user --net` or `unshare --net` + `node --permission` + scrubbed env + separate child process). They get **no host environment variables** (anything matching `TOKEN|KEY|SECRET|PASSWORD|AUTH` and all non-minimal vars are stripped), **no outbound network**, and **read-only FS access** restricted strictly to `sim/runtime`, `sim/engine`, `sim/maps/mapGenerator.ts`, `node_modules/`, `package.json`, and the bot bundle directory (no access to `sim/data`, `sim/snapshots`, `sim/maps/cache`, or other `.sim-cache/` contents).
  - **Protocol isolation & intent validation:** NDJSON replies travel on a dedicated pipe (`fd 3`) tagged with a per-process 128-bit session token sent in `init` before loading the bot bundle; `stdout` (`fd 1`) is drained strictly as diagnostic text and never parsed as protocol frames. On every tick, the parent passes child intents through `filterIsolatedSeatIntents`, accepting only allow-listed player intent kinds (excluding `invader_core_*` and unknown kinds) whose `actorId` belongs to that seat (or, for `structure_destroy`/`remove_site` on unowned structures/sites, rooms whose controller is owned by that seat), always stamping `factionId` from the parent. `observedRoomsNextTick` is gated by the seat's owned `observer` count, `rawMemory` is capped at `MEMORY_BYTE_LIMIT`, and `cpuBucket` is clamped to `[0, 10000]`.
  - On hosts without OS network isolation (`unshare --net` / `--user --net` or a `--network none` container), `opponent:<name>` seats are refused unless `--unsafe-opponents` is explicitly passed. `--mode fast` always refuses `opponent:<name>`.

## Bot Memory on Import (`import-map --with-memory`) and Seats (`seats[].memoryFile`)

- **`import-map --with-memory`:** caches the raw `/api/user/memory` response only inside the ignored API cache (`apiCacheDir/memory.json`). The published `outDir/memory.json` is sanitized via `sanitizeImportedMapMemory` and verified by `assertNoUnimportedRoomsInMemory` (fails `import-map` if any room name outside the neutral grid remains anywhere in keys or string values):
  - **`--memory-mode strip` (default):**
    - **`Memory.rooms`:** keeps **only** rooms included in the imported map grid, re-keyed to their neutral names; values are sanitized recursively.
    - **`Memory.creeps`:** when `--with-creeps` is also passed, keeps **only** entries matching exported creeps across the imported grid (including prefix-named creeps such as `HW12N34_1`); otherwise `Memory.creeps` is `{}`.
    - **All other top-level keys:** drops every object key, scalar string value, and array entry referencing a room outside the imported grid (checked before neutral rewriting), rewrites mapped rooms longest-first with boundary safety, and anonymizes own username to `self` and foreign player names (from API `users`, player-list keys such as `allies`/`enemies`/`hostiles`/`diplomacy`/`players`, and owner fields) to `player_1`, `player_2`, ...
  - **`--memory-mode keys --memory-keys a,b,c`:** keeps only the allow-listed top-level keys (still running full room stripping, player anonymization, and the post-sanitization neutrality leak check).
  - **`memoryIdCheck`:** `import-map --with-memory` strips memory entries keyed by or referencing object IDs found in cached outside-grid room files under `apiCacheDir/objects/` (excluding any ID present in the imported world so moved creeps/objects are kept), checks every remaining distinct 24-character lowercase hex ID against the imported world's object IDs, and reports `totalInMemory`, `foundInWorld`, `missingFromWorld`, up to 10 `missingSample` IDs, up to 10 `missingPaths` (`{ id, path }`, also printed in CLI text output), and `outsideIdsDropped` (when > 0). `Memory.spawns` and `Memory.flags` stay synced with imported spawn/flag names.
- **Per-room `gameTime` caching & `startTick`:** `import-map` records `gameTime` inside each cached `apiCacheDir/objects/<realName>.json` when fetching live room objects. Without `--refresh`, creep `ticksToLive`, reservation `ticksToEnd`, tombstone/ruin `ticksToDecay`, and source/mineral `ticksToRegeneration` are computed against that room's cached tick, and `manifest.gameTime` is taken from the cached objects' tick. If live `/api/user/memory` is fetched while cached room objects lack `gameTime` or are older by more than 20 ticks, `import-map` refuses with an error naming `--refresh` (and warns if cached memory tick differs from cached objects tick). A `map`-kind scenario starts `Game.time` at `gameTime` by default when memory is attached (`startTick` on the scenario overrides it). Event ticks, reinforcements, `maxTicks`, `recordFrom`/`recordTo`, `sample.every`, `saveState.tick`, and `globalResetAtTicks` stay relative to the start (as with `warmupTicks`).
- **`--with-creeps` on `map`-kind rooms:** `import-map --with-creeps` exports own live creeps across all rooms in the imported grid with remaining `ticksToLive` (`ageTime - gameTime`), `store`, `boosts`, and matching sanitized `Memory.creeps` entries, saved in `map.json` (and `rooms/*-base.json` for owned rooms). Loading a `map`-kind scenario places those creeps owned by the seat claiming `"self"` (skipping stripped or explicitly base-stamped rooms).
- **`seats[].memoryFile`:** alias for `initialMemoryFile`. Loads a JSON object from disk (relative to the scenario file first, then repo root), merges inline `initialMemory` on top (`{ ...fileMem, ...initialMemory }`), and suppresses automatic attachment of imported map `memory.json` on that seat.

## Per-Seat CPU Limit, Bucket, and Statistics (`seats[].cpu`)

Each seat can configure CPU limits using `"cpu": { "limit": N, "bucket": M }` (aliases for `cpuLimit` and `cpuBucket`; conflicts fail validation; `limit > 0`, `bucket` in `[0, 10000]`):

```json
{ "id": "blue", "bot": "sim/bots/starter-eco/main.js", "cpu": { "limit": 20, "bucket": 5000 } }
```

- **Reported fields:** every match result includes `cpuBySeat[seatId]` (and `seatStats[seatId].cpu`), plus `worstCpuMs`, `p95CpuMs`, and flat fields on `seatStats[seatId]` (`p95Cpu`, `worstCpu`, `cpuLimit`, `finalBucket`, `minBucket`, `p95ModelCpu`, `worstModelCpu`, `p95WallMs`, `worstWallMs`, `tickLimitExceededTicks`). `defenderCpu` also exposes `mean`, `p95`, `worst`, `p95Model`, and `p95Wall`.
- **`containmentLevel`:** always populated (never `null`): reports the OS isolation string (e.g. `unshare...`) when an isolated opponent seat ran, `"vm context only"` for non-isolated `--mode vm` runs, `"fast, shared context"` for `--mode fast` runs, or `"scripted only"` when no CJS bot seat ran.
- **CLI `--json` & measures:** `topRuns[]` includes `p95CpuMs`, `worstCpuMs`, `cpuBySeat`, `opponents`, and `containmentLevel`. All fields are selectable via `measures` (e.g. `worstCpuMs`, `cpuBySeat.blue.p95`, `seatStats.blue.cpu.worst`, `seatStats.blue.minBucket`, `defenderCpu.p95`).
- **Sample retention:** CPU sample arrays retain up to 200,000 ticks per seat (`worst` and `minBucket` are tracked exact across every tick even beyond the sample cap).

## Whole-Run Determinism Check (`run --repeat N`)

Pass `--repeat N` (integer `>= 2`) to `npm run sim -- run <file.json> --repeat N` to execute each scenario `N` independent times (with distinct `.repeatK` suffixes if `--save-state` is set) and verify every repetition produces an identical `stateHash` across `fast`, `vm`, and isolated opponent seats:

- On success, prints `Determinism check (repeat=N): PASS (...)` and returns exit code `0`.
- On any mismatch, prints each mismatched scenario's `mode`, `containmentLevel`, and per-repeat `stateHash`, attaches `repeatCheck` to `--json` output, and exits with code `1`.

## Per-Room Periodic Economy (`roomEconomy` & `room_economy_periods`)

When `sample` is set on a scenario (for example `"sample": { "every": 50 }`), Sim Lab records periodic economy rows keyed by `(roomName, seatId)` at each `sample.every` boundary relative to the run's start tick, plus any trailing partial period at the end of the match. When `sample.rooms` is omitted, rows include every non-NPC owned room `(room, ownerId)` **plus** every non-owned (remote) room where a non-NPC seat's creeps harvested, delivered energy, picked up dropped energy, spawned/renewed, built, repaired, or upgraded during the period:

- **Fields per row:** `roomName`, `seatId`, `ownerId` (`"unowned"` for remote/unowned rooms), `periodStart`, `periodEnd`, `energyHarvested`, `energyDelivered` (gross energy transferred into the seat's own `spawn`, `extension`, `tower`, `storage`, `terminal`, or `link`; containers and creeps excluded), `deliveredTo` (`{ spawn, extension, tower, storage, terminal, link }` summing to `energyDelivered`, printed as `deliv(sp/ex/tw/st/tm/lk)` in CLI table output), `energyPickedUp` (dropped energy picked up), `spawnEnergySpent` (creep spawn + renew energy), `buildEnergySpent`, `upgradeEnergySpent`, `repairEnergySpent` (creep + tower repair), `storageEnergy`, `storageTotal`, `storageContents` (positive resource amounts in storage owned by `seatId` or unowned), and `creepCount` (live creeps owned by `seatId` currently in the room, including spawning creeps).
- **Result & measures:** returned on `MatchResult.roomEconomy`, `finalStatsJson.roomEconomy`, `samples.economyPeriods`, `samples.economyByRoom[roomName]`, and CLI `--json` `topRuns[].roomEconomy`. Selectable via `measures` as `roomEconomy` (alias `room_economy`), `samples.economyPeriods`, or `samples.economyByRoom.<roomName>`. Non-JSON `run` output prints the aligned table automatically when rows are present.
- **SQLite:** persisted to the `room_economy_periods` table (with `seat_id`, `energy_delivered`, `delivered_to_json`, and `energy_picked_up`, safely migrated on older DBs via `ALTER TABLE`), ordered by `(room_name, seat_id, period_end)` on read, attached to `SimDatabase.getRunById(runId).roomEconomy`, and preserved when merging databases with `matrix merge`.
- **Counters:** tracked via dedicated per-seat monotonic room counters (`room.econBySeat`) in the fast engine (independent of `harvestedEnergyTotal`, which resets when invaders spawn).

## Matrix Summary Tables, CSV, and `matrix merge`

After `matrix` and `matrix merge`, Sim Lab builds one summary table per requested measure across all seeds for each combination of `groupBy` axes:

- **Top-level `"seeds": [5, 6, 7]`:** built-in seed axis expanded into the matrix and averaged over automatically without grouping by `seed` (cannot be combined with an explicit `axes[]` entry having `name === "seed"` or `path === "seed"`). Matrix `axes` may be omitted when `seeds` is provided.
- **Seed in `match_key`:** every matrix run always includes `seed=<N>` in `match_key` (even when `seed` comes only from `baseScenario.seed` or the default `100`), so merging runs differing only in seed never collides. Older DBs lacking `seed=` in `match_key` are normalized by `(match_key, seed)` during `matrix merge`.
- **Numeric measures:** columns `[...groupBy, "runs", "mean", "min", "max"]` (mean/min/max computed across present finite numeric values in each group; `"-"` when a group has no numeric values).
- **Non-numeric measures:** columns `[...groupBy, "runs", "values"]` showing aggregated scalar summaries.
- **Files written next to the SQLite DB** (stem = DB path with trailing `.sqlite` stripped):
  - `<stem>.summary.txt` — combined formatted text tables for all measures.
  - `<stem>.summary.csv` — combined RFC 4180 CSV with header `measure,<...groupBy>,runs,count,mean,min,max,values`.
  - `<stem>.<measure>.csv` — one RFC 4180 CSV file per measure matching its summary table.
- **CLI `--csv`:** passing `--csv` (without `--json`) to `matrix` or `matrix merge` writes the combined summary CSV directly to stdout.
- **`matrix merge A.sqlite B.sqlite --out merged.sqlite`:** deduplicates runs by seed-normalized `match_key`, preserves `scenario_json`, `room_economy_periods`, and `seat_cpu_periods` rows from all input databases (safely skipping missing tables on older DBs), recomputes the per-measure `mean`/`min`/`max` summaries across the merged seeds, and writes the updated `.summary.txt`, `.summary.csv`, and `.<measure>.csv` files.

## Seat Starting Sets on Imported Maps (`skipWallTiles`, `spawn`, `structures`)

Seats placed on any room of an imported map (or `rooms[]` entry) can define a starting set on real terrain:

- **`skipWallTiles`:** defaults to `false` on standalone stamps and `true` when stamping onto an existing blueprint/imported map. Skips structures, sites, resources, tombstones, and ruins landing on natural walls, out-of-bounds tiles, sources/controllers, or missing minerals, reporting `skippedCount`, `skippedByType`, and `skippedStructures` in `MatchResult.stampedSeats` and CLI output.
- **`spawn` and `structures`:** place a spawn (`{ x, y, name?, energy? }`) or arbitrary structures (`{ structureType, x, y, ownerId?, hits?, hitsMax?, store?, level?, ... }`) directly on a seat's room (validated against walls when `skipWallTiles` is `false`).
- **Roomless seat visibility:** every room containing a seat's creep or structure is visible to that seat from tick 1, whether or not any seat owns the room's controller.

## Deterministic Clock, Clean Snapshots, and `--repeat` Diff Paths

- **`sign.datetime`:** controller signatures derive `datetime` from the simulated tick (`SIM_CLOCK_EPOCH_MS + tick * SIM_CLOCK_TICK_MS`) instead of the host wall clock.
- **`deterministicClock` / `deterministicCpuStep`:** scenario fields (and CLI flags `--deterministic-clock`, `--deterministic-cpu-step N`) replace `Date.now()`, `new Date()`, `Date()`, `Game.cpu.getHeapStatistics()`, and optionally `Game.cpu.getUsed()` (in both `model` and `wall` modes, across `fast`, `vm`, and `IsolatedSeatDriver`) with tick-derived values so bots sensitive to clock/heap/CPU remain repeatable.
- **`--repeat` diff paths:** on mismatch, `run --repeat N` prints and returns (`repeatCheck.scenarios[].diffPaths` and `comparedRepeats`) the first 10 differing canonical state paths (descending into `/rawMemory` JSON strings).
- **`saveState.omitLedger` / `saveState.ledgerPath` / `--save-state-clean`:** omits the wall-clock CPU ledger from the main snapshot file (optionally writing it to `ledgerPath`) so saved snapshots of repeated runs compare byte-equal.

## Per-Seat CPU by Period (`cpuPeriods` & `seat_cpu_periods`)

When `sample` is set (e.g. `"sample": { "every": 50 }`), Sim Lab records per-seat `mean`, `p95`, `worst` (plus model/wall breakdowns, `minBucket`, and `tickLimitExceededTicks`) for each `sample.every` period and any trailing partial period:

- Returned on `MatchResult.cpuPeriods`, `finalStatsJson.cpuPeriods`, `samples.cpuPeriods`, `samples.cpuPeriodsBySeat[seatId]`, and CLI `--json` `topRuns[].cpuPeriods`, and printed as a formatted table after `roomEconomy` on non-JSON runs.
- Selectable via `measures` as `cpuPeriods` (alias `cpu_periods`), `samples.cpuPeriods`, or `samples.cpuPeriodsBySeat.<seatId>`.
- Persisted to the `seat_cpu_periods` SQLite table, returned on `SimDatabase.getRunById(runId).cpuPeriods`, and preserved by `matrix merge`.

## `import-map` Cost Controls (`--dry-run`, `--objects-for`, `--terrain-cache-dir`)

- **`--dry-run`:** prints the planned API call breakdown (exact counts, or a `min..max` range when owned rooms are not yet cached) and exits with zero API calls and zero files or directories created.
- **`--objects-for owned|all|none`:** defaults to `all`. `none` fetches terrain only (skipping `/api/auth/me`, `/api/user/rooms`, `/api/game/room-objects`, and `/api/game/time` when `--with-memory` is not set). `owned` calls `/api/user/rooms?id=<userId>` once (cached at `apiCacheDir/user-rooms.json`) and fetches objects only for owned rooms in the grid.
- **Shared terrain cache reuse:** cached terrain is checked in order across `apiCacheDir/terrain/<room>.json`, `--terrain-cache-dir <DIR>/<room>.json`, `.sim-cache/screeps-api/<shard>/terrain/<room>.json`, and legacy `sim/maps/cache/<shard>_<room>.json` (shard-verified), allowing larger grids (7x7, 9x9) to reuse tiles already imported under another map ID.
- **Confidentiality:** recordings, exported replay HTML files, saved states, and everything under `.sim-cache/` hold real terrain and must stay out of the repository.



