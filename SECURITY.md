# Security

The host application owns access policy, input limits and plugin selection. Enforce access again at the service that supplies or stores data. Treat plugins and worker assets as application code.

## Workspace access

Set `authorize` on `createWorkspace` for shared data. For a single map that creates its own workspace, pass `authorize` to the map factory. A map that borrows the workspace inherits its policy. The callback receives an action and, when applicable, the instance ID, source IDs and operation name. Return `true` to grant the request. A callback failure denies access.

Use `readOnly: true` for a browsing client. Check `export` separately if users may view data but cannot copy it. After permissions change, call `await workspace.invalidateAccess()` before reading the refreshed catalog. This call revokes the current access generation and recomputes visibility. Check [operation permissions](docs/operation-tools.md) before enabling tools that publish or export results.

## Expressions and queries

Use structured operation inputs and source-scoped layer references. Declare labels and filters with the supported [style expressions](docs/symbols-and-labels.md). Keep user-provided strings in data fields. Limit dynamically selected operations to those the application exposes and approve their planned effects.

For the optional DuckDB adapter, use `validateDuckDbSelectSql` from `@mapseekai/emap/duckdb` with the allowed columns and physical table name. Use the returned `sql` field for the supported SELECT workflow. Keep database connections and plugin registration under host control.

## File imports

Set `limits.maxInputBytes` on `createWorkspace` to cap the measured inputs for a source batch. Set limits for each separate decoder call as well. The following example accepts a local shapefile ZIP and returns a detached vector dataset. The numbers illustrate an application policy.

```ts
import { readVector } from '@mapseekai/emap/data';

export function readParcelArchive(file: File, signal?: AbortSignal) {
	const MiB = 1024 ** 2;
	return readVector(file, {
		id: 'parcels',
		signal,
		resourceLimits: { maxInputBytes: 64 * MiB },
		zipLimits: {
			maxCompressedBytes: 16 * MiB,
			maxBytes: 64 * MiB,
			maxEntries: 32,
			maxRatio: 30,
		},
	});
}
```

Keep matching shapefile components together. Each filename, including its extension, must be unique across the import, ignoring case and parent directories. `resourceLimits.maxInputBytes` applies to the file set. `zipLimits` also bounds archive size, expanded bytes, entry count and expansion ratio. GeoPackage exposes separate `limits` for decoded bytes, layers, features and geometry depth. Consult [worker budgets](docs/worker-runtime.md) when several jobs share one runtime.

## Reporting a vulnerability

Use this repository's GitHub **Report a vulnerability** flow. Keep reports private while maintainers investigate and coordinate disclosure after a fix is ready.
