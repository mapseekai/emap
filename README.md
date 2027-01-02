# Emap

[简体中文](README.zh-CN.md)

Emap lets a browser application display, inspect and edit geographic data. A land review tool can open a parcel file once, show it in two maps and let a reviewer move a shared corner. Both maps see the same committed boundary. Each keeps its own camera, layer order and selection.

This checkout introduces a new public API. Use a package built from this checkout to run the examples. Applications written against the previous release need to change their imports, data references, editing and persistence code. See [integration notes](docs/integration.md).

## Display two stations

Install the packed artifact in an application that bundles ES modules and CSS. To build one from this checkout, run the [development commands](#development) and `pnpm pack`. In the application, run `pnpm add /path/to/mapseekai-emap-<version>.tgz` with the actual file path. Use a browser entry point after the document body exists.

```ts
import { createViewer } from '@mapseekai/emap/presets/viewer';
import '@mapseekai/emap/style.css';

export async function showStations(container: HTMLElement) {
  const map = await createViewer({ container, renderer: 'webgl2' });
  try {
    await map.addSource('stations', {
      type: 'vector',
      data: {
        type: 'FeatureCollection',
        features: [
          { type: 'Feature', id: 1, properties: { name: 'West' },
            geometry: { type: 'Point', coordinates: [120.1, 30.2] } },
          { type: 'Feature', id: 2, properties: { name: 'East' },
            geometry: { type: 'Point', coordinates: [120.3, 30.4] } },
        ],
      },
    });
    map.addLayer({
      id: 'stops', source: 'stations', type: 'circle',
      paint: { 'circle-color': '#145abc', 'circle-radius': 6 },
    });
    map.fitBounds([120, 30.1, 120.4, 30.5]);
    return map;
  } catch (error) {
    await map.dispose();
    throw error;
  }
}

const container = document.createElement('div');
container.style.height = '420px';
document.body.append(container);
const map = await showStations(container);
export const unmount = () => map.dispose();
```

Call `await unmount()` when the view closes. The container needs a nonzero size. The default renderer is Canvas2D. Choose `webgl2` or `webgpu` explicitly and handle initialization failure if the device does not support the renderer. See [renderers](docs/renderer-backends.md), [symbols](docs/symbols-and-labels.md) and [raster display](docs/raster-gpu.md).

## Share one workspace

Pass two sized containers and a GeoJSON polygon file to `inspectParcels`. A workspace created with `editorPreset` owns the data, mutations and history. The second map can navigate independently. A viewer borrowing a workspace defaults to read-only.

```ts
import { createWorkspace, createEditor, createViewer, editorPreset } from '@mapseekai/emap';

export async function inspectParcels(left: HTMLElement, right: HTMLElement, file: File) {
  const workspace = await createWorkspace({ preset: editorPreset });
  const views: { dispose(): Promise<void> }[] = [];
  const close = async () => {
    try {
      await Promise.all(views.map(view => view.dispose()));
    } finally {
      await workspace.dispose();
    }
  };
  try {
    await workspace.addSource('lots', { type: 'vector', format: 'geojson', data: file });
    const source = workspace.getSource('lots')!;
    const layer = source.getLayers().find(item => item.geometry_type === 'polygon');
    const bounds = source.getBounds();
    if (!layer || !bounds) throw new Error('Expected parcel polygons');

    const editor = await createEditor({ container: left, workspace });
    views.push(editor);
    const overview = await createViewer({ container: right, workspace, readOnly: true });
    views.push(overview);
    for (const map of [editor, overview]) {
      map.addLayer({ id: 'lots-fill', source: 'lots', 'source-layer': layer.id, type: 'fill',
        paint: { 'fill-color': '#197065', 'fill-opacity': 0.75 } });
      map.fitBounds(bounds);
    }
    editor.tools.activate('vertex');
    return { editor, overview, workspace, close };
  } catch (error) {
    await close();
    throw error;
  }
}
```

Call the returned `close()` on unmount. An open map keeps its workspace in use. Close borrowers before their owner. In a single-map application, `createEditor({ container })` owns and releases its private workspace automatically.

## Commit an edit

Keep a `FeatureRef` from a vector pick or from the feature directory. It contains `sourceId`, `dataLayerId` and `featureId`. The display layer identifier is local to a map. A row offset can change when a dataset is sorted.

For two features with a string field named `review`, stage both updates and wait for the host to confirm. Rejecting the confirmation or failing either edit leaves the original values visible.

```ts
import type { FeatureRef, Workspace } from '@mapseekai/emap';

export async function approvePair(
  workspace: Workspace,
  left: FeatureRef,
  right: FeatureRef,
  confirm: () => Promise<void>,
) {
  return workspace.mutation.transaction(async tx => {
    await tx.stage({ type: 'attribute.update', target: left, set: { review: 'approved' } });
    await tx.stage({ type: 'attribute.update', target: right, set: { review: 'approved' } });
    await confirm();
  });
}
```

The transaction returns a discriminated `CommitOutcome`. Check `changed` before reading the receipt. With history installed, `await workspace.history.undoAsync()` reverts both records together. Keep confirmation callbacks short because an open transaction pins the participating resources.

## Analyze lines without a map

Use a headless workspace for import, inspection and export. Add the analysis preset for typed operations. The following function reads GeoJSON bytes and exports a new layer simplified to a target retention of 50%, leaving the input intact.

```ts
import { createWorkspace } from '@mapseekai/emap/presets/headless';
import { analysisPreset } from '@mapseekai/emap/analysis';

export async function simplifyLines(data: Uint8Array) {
  const workspace = await createWorkspace({ preset: analysisPreset });
  try {
    await workspace.addSource('roads', { type: 'vector', format: 'geojson', data });
    const layer = workspace.getSource('roads')!.getLayers()[0];
    if (layer?.geometry_type !== 'polyline') throw new Error('Expected line data');
    const { layer: result } = await workspace.operations.run('geometry.simplify', {
      input: { type: 'layer', ref: { sourceId: 'roads', dataLayerId: layer.id } },
      options: { percentage: 50, keepShapes: true },
    });
    return await workspace.sources.exportSource(result.sourceId);
  } finally {
    await workspace.dispose();
  }
}
```

See [operation tools](docs/operation-tools.md) and the [worker guide](docs/worker-runtime.md) for host authorization, cancellation and scheduling. Install optional peer dependencies only for the adapters in use.

## Architecture

| Scope | Owner and lifetime |
| --- | --- |
| Runtime | Cordis plugins shared by workspaces. Start from `@mapseekai/emap/runtime` for a custom host. |
| Workspace | Sources, native layers, topology, revisions and optional mutation, history, compute and storage services. |
| Map | A caller-bound workspace view, renderer, camera, display layers, controls and interaction tools. |

Use `@mapseekai/emap/contracts` for shared type definitions and TypeScript module augmentation. Use the headless, viewer or editor entry under `@mapseekai/emap/presets/` to constrain the startup graph. The package root also exports the three factories. The [integration notes](docs/integration.md) describe optional entries, snapshots, ownership and failures.

The [architecture decision record](docs/migration.md#architecture-decision-record) explains shared edits, scoped notifications, resource ownership and the memory budget for the first write. Shared types such as `Dataset` and `MapAccess` can be imported from `@mapseekai/emap/contracts` in an ES2024 project without DOM declarations.

## Development

Use Node.js 22.18 or later within the engine range in `package.json` and the pinned pnpm version.

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run examples:dev
```

Run `pnpm run release:verify:local` for the non-browser gate. The [release checklist](docs/release-checklist.md) also covers real browsers, package contents, CI and versioning. The repository keeps six source zones. See [project conventions](https://github.com/mapseekai/emap/blob/master/AGENTS.md) before changing their dependencies.

## Security

Configure access and import budgets at the workspace boundary. Treat plugins as trusted code. Enforce authorization again on the server that stores or serves data. For private reporting, see [SECURITY.md](SECURITY.md).

## License

[MPL-2.0](LICENSE)
