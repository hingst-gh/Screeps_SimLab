# Scenario Format (`ScenarioSpec`)

`ScenarioSpec` is the single declarative entry point for Sim Lab. Any match — economy, grown base, multi-bot PvP/co-op, remote mining with Invaders, or siege — is defined by the same JSON format and executed with `npm run sim -- run <file.json>`. Commands like `siege-matrix` are presets that generate `ScenarioSpec` configurations.

## Quick CLI Reference

```bash
# List every known measure name with one line of meaning
npm run sim -- measures [--json]

# Run a single scenario JSON (or JSON array of scenarios)
npm run sim -- run path/to/scenario.json [--ticks N] [--seed N] [--mode auto|vm|fast] [--console-out FILE] [--record FILE --record-every N] [--json]

# Save whole world state at a specific tick (or end of match if --save-state-tick is omitted)
npm run sim -- run economy --bot path/to/main.js --ticks 2000 --save-state sim/snapshots/t2000.json

# Resume / branch from a saved world state with any bot, events, or extra seats
npm run sim -- run path/to/branch.json --from-state sim/snapshots/t2000.json --ticks 3000

# Generic cross-product matrix across any ScenarioSpec fields
npm run sim -- matrix path/to/matrix.json --workers 4 --measures rclReached,blueEnergyHarvested

# Import a live room into base stamp + terrain + optional rampart overlay
# Auth token is read ONLY from SCREEPS_TOKEN; never pass --token on the CLI.
SCREEPS_TOKEN=... npm run sim -- import-room W1N1 --shard shard3 --split-ramparts --neutral-id imported-01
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
| `executionMode` | `"auto" \| "vm" \| "fast"` | `"auto"` uses `fast` for 1 CJS seat, `vm` for 2+ CJS seats or any `opponent:` seat. |
| `engineMode` | `"fast" \| "reference"` | Fast resolver (default) or `@screeps/engine@4.4.4` referee. |
| `cpuMode` | `"model" \| "wall"` | CPU accounting mode (default `"model"`). |
| `enableInvaders` | `boolean` | Enable NPC Invader spawning (default `false`). |
| `enableKeepers` | `boolean` | Enable Source Keeper NPC behavior (default `false`). |
| `enableDecay` | `boolean` | Enable structure/rampart decay (default `false`). |
| `roomSpecs` | `ScenarioRoomSpec[]` | Declarative rooms: `generated`, `terrain-file`, `pool`, `import`, or `blueprint`. |
| `rooms` | `RoomBlueprint[]` | Pre-encoded room blueprints (used directly by generated/compiled scenarios). |
| `base` | `string` | Path to a `BaseStampFile` JSON (requires `pool` map id inside `base.room`). |
| `ramparts` | `string \| string[]` | One or more `RampartOverlayFile` JSON paths layered onto `base`. |
| `mapId` | `string` | Map pool entry id (when not using `base` or `roomSpecs`). |
| `mapPoolPath` | `string` | Custom map pool manifest path (default `sim/maps/pool.json`). |
| `terrainDir` | `string` | Directory containing `*-terrain.json` files merged into the map pool. |
| `mirrorX` | `boolean` | Mirror room terrain and structures horizontally across X. |
| `factions` / `seats` | `FactionControllerSpec[]` | Any number of seats (`id`, `username`, `kind`, `botPath`, `behavior`, `roomName`, `rcl`, `basePath`, `rampartsPath`, `stock`, `supply`, `safeModes`, `initialMemory`, `initialSegments`, `cpuLimit`, `cpuBucket`, `gcl`, `gpl`, `allyIds`, `weights`, `globalResetAtTicks`). `botPath` supports `"opponent:<name>"` which fetches into an ignored cache and runs inside OS-isolated containment. |
| `creeps` | `CreepSpawnSpec[]` | Creeps already alive at tick 1 (`name`, `ownerId`, `roomName`, `x`, `y`, `body`, `boosts`, `roleHint`). |
| `stock` | `string \| string[]` | Preset name (`rcl8-boosted`, `rcl8-t2`, `rcl8-t1`, `rcl8-unboosted`, `rcl6-boosted`; aliases `rcl8`, `rcl8-t3`) and/or `key=value` overrides (e.g. `"rcl8-boosted,storage.energy=800000"`). |
| `supply` | `DefenderSupplySpec` | Explicit `storage`, `terminal`, `towers`, `spawns`, `extensions`, `labs`, and `income` (`closed` or `remote`). |
| `safeModes` | `number` | Overrides controller `safeModeAvailable`. When omitted, uses the base stamp file's value (default `1` for owned controllers). |
| `events` | `ScriptedEvent[]` | Timed events: `spawn_wave`, `spawn_power_creep`, `spawn_nuke`, `cut_remote_income`, `console`, `flag`. With `fromState`, event `tick` values are absolute `Game.time`. |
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
| `measures` | `string[]` | Validated metric names (or dotted paths like `seatStats.blue.structuresLost`, `seatStats.blue.rclReached`, `stateHash`) extracted into `measuredValues` and matrix summaries. Run `npm run sim -- measures` for the full list. |

Note on console output: `--json` writes only JSON to stdout in both `fast` and `vm` modes. Per-seat bot logs are returned in `topRuns[].botConsoleBySeat`, event console logs in `topRuns[].consoleResults[].logs`, and `--console-out FILE` writes all console output to a file (JSON when ending in `.json`, otherwise line-formatted text).

### `roomSpecs` Variants

- `generated`: `{ "kind": "generated", "roomName": "W2N2", "seed": 42, "ownerId": "blue", "rcl": 1, "tags": ["open_ground"], "autoNeighbors": true }`
- `terrain-file`: `{ "kind": "terrain-file", "terrainFile": "path/to/map-terrain.json", "roomName": "W2N2", "sources": [...], "controller": { "x": 25, "y": 22, "ownerId": "blue", "level": 1 } }`
- `pool`: `{ "kind": "pool", "mapId": "gen-open-01", "roomName": "W2N2", "mapPoolPath": "sim/maps/pool.json", "terrainDir": "path/to/terrains" }`
- `import`: `{ "kind": "import", "roomName": "W1N1", "targetRoomName": "W2N2", "shard": "shard3", "ownerId": "blue", "autoNeighbors": true }` (uses `SCREEPS_TOKEN` env var if set; caches under `sim/maps/cache/`)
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

## Generic `matrix` Example

`npm run sim -- matrix path/to/matrix.json` computes the Cartesian product of arbitrary `axes` over a `baseScenario` (inline object or file path). Axis `path` supports both numeric indices (`factions.0.botPath`) and seat-id lookup (`factions.blue.botPath`).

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

Note: `siege-matrix` is a specialized preset on top of `ScenarioSpec` that adds weak-point rank sweeping, calibration rows, overlay geometry diagnostics, and holdout splits.
