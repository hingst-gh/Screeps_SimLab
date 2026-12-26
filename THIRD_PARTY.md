# Third-Party Dependencies

All third-party packages are installed via `npm ci` at exact pinned versions in `package-lock.json` (no copied/vendored source trees):

| Package | Version | License | Role |
|---|---|---|---|
| `@screeps/engine` | `4.4.4` | ISC | Reference referee loaded in-process via `Module._compile` (`sim/referee/loadEngine.ts`) |
| `@screeps/common` | `2.17.1` | ISC | Authoritative Screeps game constants (`sim/engine/constants.ts`) |
| `@xxscreeps/pathfinder` | `0.6.0` | ISC (copyright Marcel Laverdet) | Native prebuilt path search engine (`sim/engine/pathfinder.ts`) with P1-compliant JS fallback |
| `lodash` | `3.10.1` | MIT | Real lodash 3.10.1 exposed as `_` and `require("lodash")` to bots (`sim/runtime/botDrivers.ts`) |
| `typescript` | `5.9.3` | Apache-2.0 | Dev-only type checking (`npm run sim:typecheck`) |

No code from `ScreepsAutocomplete`, `Traveler`, `StatsExporter`, or external bots is included in `sim/`.
