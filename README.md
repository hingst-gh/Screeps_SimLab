# Unified Screeps Sim Lab

> **License note:** The simulator's own source code has not yet been assigned a license. Please ask the repository owner before redistributing or publishing. See [THIRD_PARTY.md](THIRD_PARTY.md) for third-party dependency licenses.

A standalone, deterministic, three-layer Screeps simulator for automated bot testing (Phase 1: Must complete).

## Architecture (3 Layers)

1. **Fast Engine (`sim/engine/tickResolver.ts`, default):** Spatially indexed TypeScript tick resolver implementing all Must Screeps mechanics with O(1) tile/room lookups via `SpatialIndex`.
2. **Referee (`sim/referee/`):** The real `@screeps/engine@4.4.4` `processRoom` loaded directly in-process via `Module._compile` and an in-memory driver shim (`inMemoryDriver.cjs`), powering `sim:fuzz`, `--shadow N`, and `--engine reference`.
3. **Official Packages Directly:** `@screeps/common@2.17.1` (constants), `lodash@3.10.1` (real package), and `@xxscreeps/pathfinder@0.6.0` (native prebuilt N-API binary with P1-compliant JS fallback; fallback status is recorded in every run).

## Phase 1 Status & Known Exclusions

All **Must** rules (`C1..C4`, `M1..M7`, `P1`, `P5`, `L3`, `U1..U4`) are implemented and verified against `@screeps/engine@4.4.4` (`sim:fuzz -- --cases 5000 --seed 1`: 0 diffs).

The 25 **Should / Later** rules deferred to Phase 2 are listed explicitly in `sim/referee/exclusions.ts` and printed on every `sim:fuzz` and `--shadow` run:
- `C5..C8`, `M8..M9`, `S1..S8`, `L1..L2`, `L4..L6`, `N1..N6`.
- Notable engine nuance found during fuzzing (`S2`): in `@screeps/engine@4.4.4`, `movement.js` (`checkObstacleAtXY`, called when moves are executed) blocks moves onto any rampart that is private at the end of intent processing regardless of user order, so **shutting** a gate (`setPublic(false)`) always protects that tick. Only **opening** (`setPublic(true)`) depends on whether the owner's orders are processed before the mover's (`creeps/move.js:40` drops the move immediately if the rampart is private at that moment). Fast engine applies all `setPublic` intents before movement.

## Commands

Requires Node `22.18+` (tested on Node `25.9.0`).

```bash
npm ci
npm run sim:typecheck
npm run sim:test
npm run sim:fuzz -- --cases 5000 --seed 1
npm run sim:bench

# Run any declarative scenario file (see docs/scenarios.md for schema & 5 worked examples)
npm run sim -- run path/to/scenario.json --json
npm run sim -- run economy --bot /path/to/dist/main.js --ticks 6000 --save-state sim/snapshots/t6000.json
npm run sim -- run path/to/branch.json --from-state sim/snapshots/t6000.json --ticks 2000
npm run sim -- matrix path/to/matrix.json --workers 4 --measures rclReached,blueEnergyHarvested

# Import a live room into base stamp + terrain + optional overlay (token via SCREEPS_TOKEN env var only)
SCREEPS_TOKEN=... npm run sim -- import-room W1N1 --shard shard3 --split-ramparts --neutral-id imported-01

# Run suites (always pass --bot <path to dist/main.js>)
npm run sim -- run economy --bot /path/to/dist/main.js --ticks 12000 --seed 700 --json
npm run sim -- run economy --bot /path/to/dist/main.js --ticks 1000 --shadow 50 --json
npm run sim -- run arena --bot /path/to/dist/main.js --opponent /path/to/opp.js --mode vm --ticks 3000 --json
npm run sim -- run defense-matrix --scripted-baseline --limit 2 --ticks 200 --snapshot-every 50
npm run sim -- compare <expA> <expB> --json
# Run siege-matrix preset (built on ScenarioSpec)
npm run siege -- --profile routine --out sim/data/siege
npm run siege -- --base base.json --ramparts a.json,b.json,c.json --attacks melee-breach,ranged-quad,dismantler,tower-drain --seeds 3 --ticks 20000
npm run siege -- --profile routine --resume sim/data/siege/siege.sqlite
npm run siege -- merge pc.sqlite cloud.sqlite --out combined.sqlite
npm run sim -- pool add --name v-prev --bundle /path/to/dist/main.js
npm run sim -- plan-base --map gen-open-02 --seat /path/to/dist/main.js --rcl 8 --out out-base.json
```

## Untrusted Opponent Containment

`opponent:` seats never run in fast in-process mode. They run inside a separate OS process (`sim/runtime/isolatedSeatWorker.ts`) hosted by `IsolatedSeatDriver` with a scrubbed environment (`PATH` and temp `HOME` only — zero `TOKEN`/`KEY`/`SECRET`/`PASSWORD`/`AUTH` variables).

| Mode | File Write | File Read | Child Process / Workers | Network | Notes |
|---|---|---|---|---|---|
| Fast in-process (`--mode fast`) | Refused for `opponent:` | Refused | Refused | Refused | Owner's own bundle and scripted plans only |
| `node --permission` | Blocked | Bundle + `sim/` + `node_modules/` only | Blocked | OS-level only | Native addons disabled (`--allow-addons` omitted) |
| `unshare --net` (or `--user --net`) + `node --permission` | Blocked | Bundle + `sim/` + `node_modules/` only | Blocked | **Blocked (`ENETUNREACH`)** | Default on Linux cloud containers |
| Network-disabled container (Docker) | Read-only `/work` mount | Mounted workspace only | Blocked by `--permission` | **Disabled (`--network none`)** | **Required on Windows**; recommended in CI |

Windows / CI one-liner (builds from [Dockerfile](Dockerfile) and runs with networking disabled):

```bash
docker build -t screeps-simlab .
docker run --rm --network none -v "${PWD}:/work:ro" -v "${PWD}/sim-out:/out" screeps-simlab siege-matrix --profile routine --out /out --offline
```

See `sim/bots/README.md` for adding opponent bots.
