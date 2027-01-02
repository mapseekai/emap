# Engine release checklist

Run this checklist before publishing `@mapseekai/emap`. It covers package outputs, API reference, runnable examples, and release gates. Website prose, translations, theme, and deployment live in `emap-web`.

Routine local changes use [scoped verification](https://github.com/mapseekai/emap/blob/master/AGENTS.md#verification). Version bumps, tagging, publishing, and deployment each require explicit authorization.

## Version and commit

When publication is approved, replace the pending changelog heading with the release date and pin its comparison link to the release tag. Commit verified worktree changes before tagging. The release tag must match `package.json` and point to that commit.

- `Core quality and build` CI and `.github/workflows/publish-npm.yml` both run `pnpm run release:verify:local` (non-browser gate).
- `Minimum Node compatibility` runs separately on Linux.
- `.github/workflows/browser-tests.yml` (`Browser tests`) triggers only via `workflow_dispatch` on macOS 15 with Metal.
  Separate Chrome, Firefox, and WebKit jobs cover the full Playwright matrix and let failed jobs be retried independently.

## Build outputs

- `dist/`: engine bundles, TypeScript declarations, and Workers (`pnpm run build`).
- `dist/api/`: TypeDoc reflections and API reference (`pnpm run api:build`).
- `packages/examples/dist/`: runnable examples (`pnpm run examples:build`).

`emap-web` consumes `dist/api/` and `packages/examples/dist/`. Keep no website source copies in this repository.

## Required gates

`publishConfig.registry` pins publication to `https://registry.npmjs.org/`. Authenticate with `npm login --registry=https://registry.npmjs.org/` before manual publication.

`prepublishOnly` runs the non-browser gate automatically:

```bash
pnpm run release:verify:local
```

Run the full gate with real browsers locally or via the manual `Browser tests` workflow:

```bash
pnpm install --frozen-lockfile
pnpm run browser:install
pnpm run release:verify
```

`release:verify` runs `release:verify:local` followed by `browser:check`, stopping on the first failure and reusing one production build:

| Stage | Gates |
| --- | --- |
| Source | `runtime:check`, `format:check`, `lint`, `typecheck`, `typecheck:tests`, `typecheck:tooling`, `typecheck:contracts`, `typecheck:examples`, `test-layout:check`, `api:check-surface`, `architecture:check`, `capabilities:check` |
| Package | `build`, `bundle:smoke`, `test:run`, `test:duckdb` |
| API and examples | `examples:build`, `examples:check-artifacts`, `api:build`, `examples:check` |
| Distribution | `pnpm pack --dry-run`, `audit:prod` |
| Real browsers (`release:verify` only) | `browser:check` (Playwright + Canvas pixel checks across Chrome, Firefox, and WebKit) |

Gate notes:

- **Focused debugging**: `test:browser` rebuilds examples before Playwright; `test:rendering` rebuilds the package before pixel checks. `examples:verify` chains typechecking, API surface checks, example builds, TypeDoc generation, and catalog checks.
- **Browser GPU matrix**: `browser:install` installs Firefox and WebKit before checking system Chrome. Chrome and Firefox test Canvas2D, WebGL2, and WebGPU; WebKit tests Canvas2D and WebGL2 (Safari WebGPU remains excluded until tested on a WebKit build with a real WebGPU adapter). Confirm real WebGPU adapter creation via `node scripts/check-browser-gpu.mjs`.
- **macOS Firefox headless constraint**: The Firefox Playwright project runs headed with one worker (avoiding native `requestAnimationFrame` stalls seen with multiple headed instances) and disables inactive-window throttling. Keep the display awake (`caffeinate -di` in CI) when running headed GPU checks; validate multi-instance Firefox loads separately if required.
- **Dependency audit**: `pnpm run audit:prod` fails closed if the registry does not return a complete report. `security/audit-allowlist.json` currently permits zero exceptions; all high and critical advisories block release. Any future high-severity exception requires advisory IDs, exact dependency path prefixes, and an expiry date; critical findings are never exempted.

## External consumer

Run `pnpm run package:verify` after the production build. The script installs the same archive into two isolated projects outside the monorepo using pnpm with install scripts disabled. It needs registry access if dependencies are missing locally.

- The minimal project verifies exported files, checks strict TypeScript, runs headless without a DOM and bundles a viewer with esbuild and Vite. Optional peers stay absent. A separate Node process retains twelve closed transaction handles across commit, rollback, workspace disposal and callback completion. It forces collection and checks weak references to each workspace and authorization policy, plus the remaining array buffer bytes.
- The extension project installs the declared peers, resolves every typed entry and compiles the TypeScript examples in the published guides. It round-trips native and WKB geometries and attributes through the host’s ESM and CommonJS Apache Arrow readers, then writes the result with the host’s ESM encoder. It also builds a separate plugin package and exercises registration, invocation, removal and reinstallation through the consumer.

Review the [migration inventory](migration.md) and the [provider matrix](provider-integrations.md) with the teams that own dependent applications.

Use `pnpm run package:verify --preview` to keep the Vite build open on the loopback interface. Open each link and check for a passing result, then stop the process to remove its temporary directory. The raster tile, local TIFF and HTTP range pages should make zero Mapshaper requests. Verify the 206 responses for the remote TIFF, successful retry after cancellation, cache reuse and zero outstanding window leases. The lines page imports a common edge in opposite directions and checks 100 picks. One vendor download serves both imports and the queries. This checks module loading separately from the number of topology builds.

The worker snapshot page loads 100,001 rows through the installed worker. It changes the original input during startup and a field selection while a read is pending. Verify that the returned values and numeric ID column reflect the submitted revision and that it reports zero remaining scopes, leases and resident bytes. For the standalone basemap, verify that the standalone `maplibre-gl-worker.mjs` loads successfully, no request targets `maplibre-gl-shared.mjs`, and a point from the local GeoJSON source is visible.

Record the package hash, browser results, memory and paired timings. Read the [integration and rollback guide](integration.md) before deploying a breaking change. Keep related scripts, code-split modules, workers, styles and vendor assets from the same build. Choose a new package version before tagging.

## Measure the breaking upgrade

Use one machine with a quiet foreground browser and matching device, display scale and power settings. Build the old and new packages with the same dependencies. These commands assume a clean candidate build and an existing checkout containing `f47372d`.

```sh
baseline="$(mktemp -d)"
git archive f47372d | tar -x -C "$baseline"
ln -s "$PWD/node_modules" "$baseline/node_modules"
(cd "$baseline" && npm run build)
node scripts/benchmark-workspace.mjs "$baseline/dist" dist 4359
```

Open `http://127.0.0.1:4359/compare?mode=viewer&renderer=canvas2d`. Repeat with `editor`, and repeat both modes with `webgl2` and `webgpu`. Use `headless` with `canvas2d` for the point table. Headless creates no map. Save the JSON shown on each page. The runner checks the build fingerprints, pixel coverage, IDs, request counts and checksums across seven alternating pairs. It measures a fresh document on loopback. It does not emulate a new browser profile or a production CDN.

For maps, the elapsed time starts before the SDK import and ends after the visible 100,000-polygon grid and 503 picks. For headless it includes 100,000 point rows and 5,000 property reads. For each workload, report the paired reductions. Require a lower median, a majority of faster pairs and a median difference greater than the larger interquartile range. Inspect the per-stage results and P95 even when the total passes. Keep profiled GPU runs separate.

Verify that the empty presets request no Mapshaper vendor module. Both benchmark inputs have attributes, so the first import loads the vendor once for DataTable. Check topology builder calls separately. The point table requires zero builds and the polygon fixture requires one. For editor runs, report the idle column preparation cost alongside synchronous gesture costs.

Open `http://127.0.0.1:4359/rollback`. Check the backup digest, the edit and undo results, denial of raster writes and the restored prior data. Then stop the server and collect the CPU and memory evidence in the same shell.

```sh
node scripts/benchmark-spatial.mjs "$baseline" > "$baseline/spatial.json"
node scripts/benchmark-spatial.mjs --aggregate "$baseline/spatial.json"
node scripts/benchmark-render-invalidation.mjs "$baseline" > "$baseline/invalidation.json"
node scripts/benchmark-render-invalidation.mjs --summary "$baseline/invalidation.json"
for size in 1024 4096
do
  DUCKDB_WASM_INTEGRATION=1 EMAP_COMPUTE_BASELINE="$baseline" EMAP_COMPUTE_ROWS="$size" EMAP_COMPUTE_TRIALS=21 \
    pnpm exec vitest run --reporter=verbose test/integration/compute/spatial.test.ts -t 'five-step publication'
done
```

The invalidation benchmark uses an instrumented memory device to verify byte ranges. Measure actual device execution separately using the [renderer guide](renderer-backends.md). The five-step test times a warm DuckDB-Wasm computation through publication and readback. Its baseline uses two explicit WKB conversions because the installed spatial extension rejects the old BLOB arguments. Keep that qualification with any comparison.

## Exercise host applications

After a production build, verify the standalone JavaScript host from the repository root.

```sh
node test/fixtures/loom/build.mjs --vanilla
node test/fixtures/loom/verify.mjs vanilla
```

The React host uses a frozen copy of Loom’s metadata fields, task dock and workspace store. It requires a local Loom checkout with its dependencies installed. Run the archive step once in a fresh evidence directory. The script exports the specified revision into `.audit/emap-v114/loom-host` and links to the checkout’s installed dependencies. Use the archived host’s TypeScript 5.9.3 for this fixture. TypeScript 6 changes DOM iterator typings and rejects a suppression in the frozen host. The host build checks that it resolved the local Emap distribution.

```sh
node test/fixtures/loom/archive.mjs ../mapseek-loom 9ad42e5ffebf6f6f5cd7b2c8b12df4727d875f6c
node test/fixtures/loom/build.mjs
pnpm --package=typescript@5.9.3 dlx tsc --noEmit -p test/fixtures/loom/tsconfig.json
node test/fixtures/loom/verify.mjs react
```

For browser checks, serve the generated hosts locally.

```sh
python3 -m http.server 8978 --bind 127.0.0.1 --directory .audit/emap-v114/scopes/host
```

Open `http://127.0.0.1:8978/vanilla/` and, after building the React host, `http://127.0.0.1:8978/react/`. Select a station, edit its attributes and undo. Check plugin installation and disposal in each host.

Reload each page and wait for the map to be ready. In the page console run `await globalThis.loomShared(globalThis.loomFixture)` to exercise the shared-boundary edit and restore cases. Confirm that linking synchronizes the cameras and styles while selections remain independent. These globals belong to the test hosts. A complete application migration also requires the host project’s own build, type checks and release tests.

## Manual checks

Inspect examples locally with `pnpm run examples:dev`. Use `pnpm run examples:build:cdn` only for a published version that has already passed CDN availability and integrity checks.

- Verify modified examples load their routes, fixtures, Workers, and runtime assets.
- Verify public API exports match generated TypeDoc output and type contracts.
- Confirm `src/` contains only the six responsibility zones (`domain`, `engine`, `runtime`, `integrations`, `ui`, `shared`) plus root entry files, with colocated `foo.ts` / `foo.test.ts` unit tests and all integration/browser/contract tests under root `test/`.
- Confirm the packed tarball (`pnpm pack --dry-run`) ships intended entry points and Workers without generated website assets.
- Record browser coverage across Chrome, Firefox, and WebKit, noting any excluded platform capabilities.
