# Engine release checklist

Run this checklist before publishing `@mapseekai/emap`. It covers package outputs, API reference, runnable examples, and release gates. Website prose, translations, theme, and deployment live in `emap-web`.

Routine local changes use [scoped verification](../AGENTS.md#verification). Version bumps, tagging, publishing, and deployment each require explicit authorization.

## Version and commit

Commit verified worktree changes before tagging. The release tag must match `package.json` and point to that commit.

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

## Manual checks

Inspect examples locally with `pnpm run examples:dev`. Use `pnpm run examples:build:cdn` only for a published version that has already passed CDN availability and integrity checks.

- Verify modified examples load their routes, fixtures, Workers, and runtime assets.
- Verify public API exports match generated TypeDoc output and type contracts.
- Confirm `src/` contains only the six responsibility zones (`domain`, `engine`, `runtime`, `integrations`, `ui`, `shared`) plus root entry files, with colocated `foo.ts` / `foo.test.ts` unit tests and all integration/browser/contract tests under root `test/`.
- Confirm the packed tarball (`pnpm pack --dry-run`) ships intended entry points and Workers without generated website assets.
- Record browser coverage across Chrome, Firefox, and WebKit, noting any excluded platform capabilities.
