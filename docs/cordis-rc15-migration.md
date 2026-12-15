# Cordis rc.15 migration for emap-plugin and Loom

Use this eMAP build with exactly `cordis@4.0.0-rc.15` (npm latest at verification). The local tarball still carries the 0.17.1 manifest version. It is **not** the published 0.17.1 build, which pins rc.10. Do not override Cordis beneath that older build: its context entry imports a removed export.

## emap-plugin

- Build against the new eMAP tarball and rc.15. Keep Cordis external and share the host's copy. Replace `Plugin.Object` with `Component.Object` and remove the component's `provide` list. Still declare dependencies in `inject` and publish services with `ctx.provide()`.
- Use `ctx[Context.root]` for the root and `impl.ctx.fiber` for a service's owner. Register request cancellation in the activation's own `ctx.effect()`, creating a fresh controller on every activation. Use `EffectMetadata` instead of `EffectMeta` and handle fiber lifecycle failures with `FiberError` rather than importing `CordisError`.

## Loom

Install the rebuilt plugin and the same eMAP tarball together. Pin Cordis to rc.15, refresh the lockfile, and verify a single runtime with `npm ls cordis` or `pnpm why cordis`. Replace the tarball with the first published eMAP version containing this migration once available.

```ts
const fiber = map.ctx.use(component); // retain the handle, not the awaited result
await fiber;
fiber.restart(); // schedules a reload
await fiber; // wait for the next activation
await fiber.dispose();
await map.dispose(); // before reusing the container
```

## Verification on this branch

- `pnpm examples:verify` (including production build and type contracts), test typecheck, architecture check and lint passed.
- `pnpm exec vitest run test/integration --testTimeout=30000`: 691 passed, 22 skipped. The timeout accommodates the local glyph server under parallel build load. With `DUCKDB_WASM_INTEGRATION=1`, the DuckDB integration directory passed all 122 tests (overlaps the default suite). Coverage includes restart cancellation, dependency restoration, control-before-manager cleanup, repeated disposal and the painter close barrier.
- Built with `pnpm pack`, installed the tarball and exact Cordis version in a clean npm consumer, and ran Vite 7 production bundling with imports from the root, `/context` and `/maplibre`. The packed context shared the consumer's Cordis constructor and passed a restart and repeated-disposal smoke check. This verifies a standalone consumer, not the downstream repositories themselves.
