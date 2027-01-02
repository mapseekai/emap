import { readFileSync, writeFileSync } from 'node:fs';
import { capabilityRoutes, memberRoutes } from '../test/integration/operations/baseline.ts';

const inventory = JSON.parse(
  readFileSync(new URL('../test/fixtures/migration/v0.18.json', import.meta.url), 'utf8'),
);
const output = new URL('../docs/migration.md', import.meta.url);
const cell = (text) => '\u0060' + text.replaceAll('|', '\\|') + '\u0060';

function route([target, note]) {
  const [kind, id] = target.split(':');
  const label =
    kind === 'operation'
      ? 'operations.run(' + id + ')'
      : kind === 'change'
        ? 'mutation.apply → ' + id
        : kind === 'advanced'
          ? 'mutation.advanced → ' + id
          : target;
  return cell(label) + (note ? ' ' + note : '');
}

const sections = [
  '# Migrate an eMAP 0.18 integration',
  '',
  'Start a new host with the [integration guide](integration.md). Pick the headless, viewer or editor preset, register optional plugins, then port each workflow below. This is a breaking API change. The old names in this inventory are references for readers and are never installed as command aliases.',
  '',
  'For a gradual rollout, keep the last working application bundle and its original files together. Import a copy of the source data into a separate workspace, compare feature IDs, geometry, fields and CRS, then save new workspace and per-map snapshots separately. The archive plugin accepts MSX vector exchange data via `addSource` with `type: \'vector\'` and `format: \'msx\'`. Recreate the application layout, map styles and authorization in the new host. Historical project files and command logs still need their original reader. To roll back, reopen the saved files with the previous bundle. Never overwrite the only copy during migration.',
  '',
  '## Upgrade optional adapters',
  '',
  'For a MapLibre basemap, use `maplibre-gl@^6.23.1` and copy the standalone',
  '`maplibre-gl-worker.mjs` from the new distribution. Remove the previous',
  'shared module from your deployment manifest. For Parquet, install',
  '`parquet-wasm@^0.9.0` and serve the matching WASM binary. Keep',
  '`apache-arrow@^17.0.0` paired with `@duckdb/duckdb-wasm@1.33.1-dev64.0`',
  'when using the DuckDB adapter. Replace cached assets together when switching',
  'versions or rolling back. See the [integration guide](integration.md).',
  '',
  '## Architecture decision record',
  '',
  '**Decision.** A workspace owns the committed data for every map that opens it. The host can combine an editor, a read-only map and a headless consumer without copying the project for each window. Each map owns its display layers, camera, renderer and active tools. The parent runtime hosts Cordis plugins. The three scopes have separate readiness and disposal. This is a breaking change to plugin installation, data access and saved projects.',
  '',
  '**Why.** A shared boundary can belong to several sources, including one the active map does not display. A map-local edit can miss those owners. Giving each map its own editable geometry also makes undo and writeback ambiguous. The workspace can resolve every owner before publication, check the caller’s access and reject the whole change on a conflict. Map clients receive a restricted view. Only the trusted host keeps the full workspace.',
  '',
  '**Consequences for integrators.**',
  '',
  '- Store a stable feature reference and check its revision after asynchronous work. A source can be replaced under the same ID. Array positions, arc addresses and display layer names cannot identify a record across rebuilds.',
  '- Submit changes through the mutation service. A drag keeps a private preview and publishes once on release. A first edit can build a reverse index and copy coordinate columns. Budget for the old and new data to coexist during the commit and for snapshots held by history.',
  '- Use `limits.maxMemoryBytes` on the workspace to bound tracked allocations. The default is 512 MiB. This covers retained columns, index generations, internal copies and tracked device allocations. Attribute bytes are estimates. Measure the browser heap, external runtimes and driver memory separately when sizing a production host.',
  '- When the vertex tool is active, an idle browser can prepare one disposable set of coordinate and bounding-box columns for the workspace. It uses at most 32 MiB and one eighth of the remaining budget. Preparing it consumes CPU even if the next drag is cancelled. Preparation is disabled during vertex previews. A write consumes the copy only if the input columns still match. Memory pressure evicts it first. Without an idle copy, release allocates private columns before writing.',
  '- Subscribe to `commit` on the workspace for all authorized changes. A map receives commits affecting its display or originating from that instance. Listen to `sources` for directory updates and `history-changed` for changes in undo or redo availability. Use `history.peek(\'undo\')` for an authorized summary. To inspect a specific changed feature, call `sources.leaseChange(event.commitId, ref)` inside the commit listener and release the lease in a `finally` block.',
  '- The native DataTable provider loads Mapshaper on the first import with attributes. Importing points or tables alone does not construct arcs. Loading an empty viewer, a tile layer or a raster does not require this provider.',
  '- Choose a preset and declare optional services. Basic queries and display do not require an operation registry. A first topology build or analysis can load another module. Ship the workers and vendor files with their corresponding entry points.',
  '- Persist shared data and each view independently. Keep credentials and window layout in the host. Detach borrowed maps before disposing their workspace. Device buffers and worker handles are rebuilt when needed.',
  '',
  '## Service methods',
  '',
  'This inventory uses the 110 generated capabilities at f47372d. Signatures describe the original service, including its return type. The old dispatcher unwrapped successful OpResult values and rejected failures. The effects and undo flags are those of the old descriptors. By default the former agent entry permitted only read effects. A host-supplied authorizer could replace that rule.',
  '',
  'In the new API, operations.run takes a string ID and one typed input object. For another output mode use check, plan and execute on the caller-bound service. Inspect the live plan for effects, source owners and target resources. The [operation guide](operation-tools.md) covers read access and write approval. Operations returning a published layer expose a reference and a commit receipt. Direct edits use stable source, layer and feature references, and return a commit outcome. Await transactions and undo.',
  '',
  '- Geometry operations, layers.merge and layers.split default to a new output with read and manage checks. Replacement and appending require edit access to the resolved owners. A preview does not grant authority to publish.',
  '- Column edits, layer renaming and feature filtering require read and edit access. Regrouping checks read, manage and edit for all affected owners. Export and writeback are separate actions.',
  '- Direct services enforce the caller binding. The host controls the available sources, permissions and plugins. Camera, highlighting and selection state are local to one map.',
  '',
  '| Former ID | Former service signature | Effects | Undo | New entry and differences |',
  '| --- | --- | --- | --- | --- |',
];
for (const [id, { signature, effects, undoable }] of Object.entries(inventory.methods)) {
  sections.push(
    '| ' +
      [
        cell(id),
        cell(signature),
        effects,
        undoable ? 'yes' : 'no',
        route(capabilityRoutes[id]),
      ].join(' | ') +
      ' |',
  );
}
sections.push(
  '',
  '## Map client',
  '',
  'The factory is listed separately from the 93 instance methods, 24 getters and two fields. Each replacement names a public destination. Review its current types before changing a call. In particular, an asynchronous operation may replace a synchronous method, and a service can be absent in a smaller preset.',
  '',
  '| Kind | Former signature | New entry and differences |',
  '| --- | --- | --- |',
);
for (const [id, { kind, signature }] of Object.entries(inventory.sdk)) {
  sections.push('| ' + [kind, cell(signature), route(memberRoutes[id])].join(' | ') + ' |');
}
const contents = sections.join('\n') + '\n';
if (process.argv.includes('--check')) {
  if (contents !== readFileSync(output, 'utf8'))
    throw new Error('Migration inventory differs. Run pnpm run capabilities:generate.');
} else writeFileSync(output, contents);
console.log(
  'Checked ' +
    Object.keys(inventory.methods).length +
    ' service methods and ' +
    Object.keys(inventory.sdk).length +
    ' map entries against the migration inventory.',
);
