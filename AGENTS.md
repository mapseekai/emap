# Rules for AI agents working in `emap`

`emap` is a browser-only TypeScript topology-oriented map rendering and editing engine built on `mapshaper` data structures with Canvas2D, WebGL2, and WebGPU renderers.

## Load only task-relevant references

`AGENTS.md` is the single source of repository-wide agent rules. Read linked docs only when the task matches:

| Task | Reference |
| --- | --- |
| Locate responsibilities or change runtime composition | [README architecture](README.md#architecture) and [architecture guide](https://mapseekai.github.io/mapseekai/emap/concepts/architecture) |
| Install dependencies or pick dev commands | [README development](README.md#development); executable scripts live in `package.json` |
| Change public APIs or package entry points | Explicit exports in `src/index.ts` and type contract tests |
| Change rendering backends, GPU pipelines, or symbols | [Renderer backends](docs/renderer-backends.md), [Symbols & labels](docs/symbols-and-labels.md), [GPU raster](docs/raster-gpu.md) |
| Change Worker scheduling, pools, or Tasklane budgets | [Worker runtime](docs/worker-runtime.md) |
| Change DuckDB SQL, tables, or data access | [DuckDB guide](https://mapseekai.github.io/mapseekai/emap/data/duckdb) |
| Change expression execution or untrusted input; report vulnerabilities | [SECURITY.md](SECURITY.md) |
| Publish a package or prepare a release | [Release checklist](docs/release-checklist.md) and `.github/workflows/` |
| Navigate/refactor code with graph tools | [Code intelligence](docs/agent-tools.md#code-intelligence) |
| Profile WebGL2/WebGPU performance, GPU memory, or leaks | [luma.gl profiling guide](https://luma.gl/docs/developer-guide/profiling) and installed `lumagl` skill |
| Use or maintain a skill | [Skills](docs/agent-tools.md#skills) |

This is a browser-only library with optional DuckDB-Wasm, not a server database application; do not invent server migrations or deployment workflows.

## Source and test layout

- `src/` contains exactly six responsibility zones: `domain`, `engine`, `runtime`, `integrations`, `ui`, and `shared`. Do not add top-level zones without an ADR.
- Keep `domain` free of Cordis, DOM, UI, and concrete providers. Put Cordis composition in `runtime`, hot map/render/interaction paths in `engine`, and third-party adapters in `integrations`.
- Colocate unit tests as `foo.test.ts` next to `foo.ts` (at most one unit test file per implementation file).
- Put cross-module integration/regression tests in `test/integration/` and browser/build/type/docs/examples/security suites in their dedicated `test/` directories. Never move `*.integration.test.ts`, audit suites, or `*.test-d.ts` under `src/`.
- Run `pnpm run test-layout:check` after moving source/tests and `pnpm run typecheck:contracts` after editing public types.

## Code search and shell commands

Use GitNexus or CodeGraph first for structural navigation and blast-radius checks (see [code intelligence](docs/agent-tools.md#code-intelligence)). Use `rg` for literal text and file discovery. Skip graph queries for documentation-only edits.

When RTK is installed, prefix shell commands with `rtk` (or `rtk proxy <command>` when unfiltered output is required). Without RTK, run commands directly.

## Code conventions

- Use `EventDispatcher` (`on` / `fire`) for internal signals; never dispatch raw DOM events at the engine layer.
- Route all coordinate math through `AffineTransform`; never build ad-hoc matrices.
- Resolve layers through `LayerRegistry.resolve(...)`; never inline `layers.find(...)`.
- Defer render-loop side effects via `requestAnimationFrame` or tween callbacks; never execute them inline in `render()`.
- Declare every operation's version, input/output schema, effects, and planning checks through `src/domain/operations/contract.ts` and `OperationService` (see [operation tools](docs/operation-tools.md)), and keep `pnpm run capabilities:check` passing when adding or modifying operations.
- Never import `mapshaper` directly outside `src/integrations/mapshaper/adapter.ts`, worker entries, vendor modules, and type/shim boundaries.

## Execution and scope

Execute local edits, tests, formatting, builds, and fixes through completion without pausing for step-by-step approval. Ask only when missing information affects scope, correctness, safety, or an irreversible action.

- Keep edits scoped; preserve unrelated worktree changes and remove code made unused by your change.
- Preserve native Cordis ownership/lifecycle, public API contracts, reversible edits, history, transactions, selection restoration, and stale-result checks.
- Report unavailable checks or external blockers explicitly; never claim unrun checks passed.
- Production changes, npm publishing, git tags, destructive operations, credential edits, and external writes require explicit authorization for that action. Never expose secrets or upload private data.

## Verification

For behavioral changes, reproduce or write a focused regression test before verifying the fix. Match checks to the changed surface:

- **Source/test moves & public types:** `pnpm run test-layout:check`, `pnpm run typecheck:contracts`, and `pnpm run api:check-surface` (when exports change).
- **Dependency boundaries & runtime composition:** `pnpm run architecture:check` plus affected lifecycle tests.
- **AI capabilities:** `pnpm run capabilities:check`.
- **Other code changes:** affected tests, typecheck, and `pnpm run build` when dist artifacts change.
- **Prose / agent docs only:** check relative links, command names, and rule consistency (do not add tests that mirror prose). API/example changes require `pnpm run examples:verify`; website content is verified in `emap-web`.
- **Release preparation:** full `pnpm run release:verify` gate.

For GPU profiling: check the installed `luma.gl` version first, inspect `probe.gl` resource/memory counters, use async GPU timestamp queries when supported (reporting unavailable or disjoint samples), separate CPU submit time / GPU time / completion latency / FPS, match data/view/DPR/filter settings, and destroy owned query resources afterward. Typechecks or CPU timings alone do not verify GPU performance or pixels.

## Multica project binding

Project: `emap`.

## Security reporting

Route vulnerability reports privately per [SECURITY.md](SECURITY.md) rather than opening public issues; obtain authorization before sending external reports.
