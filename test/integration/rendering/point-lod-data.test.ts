import { afterEach, describe, expect, it } from 'vitest';
import { createWorkspace, type Workspace } from '../../../src/runtime/presets/headless';
import { editorPreset } from '../../../src/runtime/presets/editor';
import { snapshotPlugin, archivePlugin } from '../../../src/runtime/plugins/persistence';
import { DatasetSpatialIndex } from '../../../src/engine/query/spatial/dataset-index';
import { vectorStyle } from '../../../src/engine/rendering/scene/vector';
import type { CircleLayerSpecification } from '../../../src/domain/style/specification';

const workspaces: Workspace[] = [];
async function project(assets?: Workspace['ctx']['workspacePersistence']['assets']) {
  const workspace = await createWorkspace({
    preset: editorPreset,
    plugins: [archivePlugin, snapshotPlugin],
    assets,
  });
  workspaces.push(workspace);
  return workspace;
}
afterEach(async () => {
  for (const workspace of workspaces.splice(0).reverse()) await workspace.dispose();
});

const count = 20000;
const point = (id: number) => ({
  type: 'Feature',
  id,
  geometry: { type: 'Point', coordinates: [id === 0 ? 1 : 7, 1] },
  properties: { rank: id },
});
async function fixture() {
  const workspace = await project();
  await workspace.addSource('s', {
    type: 'vector',
    data: {
      type: 'FeatureCollection',
      features: Array.from({ length: count }, (_, id) => point(id)),
    },
  });
  const target = { sourceId: 's', dataLayerId: workspace.getSource('s')!.getLayers()[0].id };
  const spec: CircleLayerSpecification = {
    id: 'dots',
    source: 's',
    type: 'circle',
    pointLod: { cellSize: 8 },
    paint: { 'circle-color': '#00ff00' },
  };
  function represented(map = workspace, width = 8) {
    const { layer, dataset } = map.ctx.workspaceData.catalog.state.layers.resolve('s');
    const index = new DatasetSpatialIndex(dataset);
    try {
      const style = vectorStyle({ spec, layer, index }, { box: [0, 0, 8, 8], width, height: 8 });
      const ids = style
        .batches()
        .flatMap((batch) => batch.rows?.map((row) => layer.featureIds[row]) ?? []);
      return { ids, layer, submitted: style.submitted };
    } finally {
      index.dispose();
    }
  }
  const exported = async (map = workspace) =>
    JSON.parse(new TextDecoder().decode(await map.sources.exportSource('s')));
  return { workspace, target, represented, exported };
}
describe('point LOD and workspace persistence', () => {
  it('preserves every coordinate, feature identity and record in GeoJSON and a restored native workspace', async () => {
    const { workspace, represented, exported } = await fixture();
    const version = workspace.sources.getVersion('s');
    const before = await workspace.snapshot.capture();
    const overview = represented();
    expect(overview.ids).toEqual([0]);
    expect(overview.submitted(0)).toBe(true);
    expect(overview.submitted(1)).toBe(false);
    expect(represented(workspace, 128).ids).toEqual([0, 1]);
    expect(workspace.sources.isCurrent(version)).toBe(true);
    const json = await exported();
    expect(json.features).toHaveLength(count);
    expect(json.features[1]).toMatchObject({
      properties: { rank: 1 },
      geometry: { coordinates: [7, 1] },
    });
    expect(json.features.at(-1).properties.rank).toBe(count - 1);
    const after = await workspace.snapshot.capture();
    const assets = workspace.ctx.workspacePersistence.assets;
    const entries = async (snapshot: typeof before) => {
      const dataset = snapshot.datasets[0];
      if (dataset.kind !== 'vector') throw new Error('Expected native vector dataset');
      const layer = dataset.layers[0];
      return Promise.all(
        [layer.shapes, layer.featureIds, layer.data].map(async (ref) => {
          if (!ref || ref.kind !== 'asset') throw new Error('Missing local asset');
          return Buffer.from(await assets.read(ref.path));
        }),
      );
    };
    const initial = await entries(before),
      saved = await entries(after);
    expect(initial.map((bytes, i) => bytes.equals(saved[i]))).toEqual([true, true, true]);
    const restored = await project(workspace.ctx.workspacePersistence.assets);
    await restored.snapshot.restore(before);
    expect(restored.getSources().map((source) => source.id)).toEqual(['s']);
    expect(await exported(restored)).toEqual(json);
    expect(represented(restored).layer.shapes).toEqual(overview.layer.shapes);
    expect(represented(restored).layer.featureIds).toEqual(overview.layer.featureIds);
    expect(represented(restored).layer.data!.getRecordAt(1)).toEqual({ rank: 1 });
  });
  it('reselects a visible representative on an actual translation, undo and redo without perturbing the original dataset', async () => {
    const { workspace, target, represented, exported } = await fixture();
    const original = represented();
    expect(original.ids).toEqual([0]);
    const change = await workspace.mutation.apply({
      base: [workspace.mutation.snapshot(target)],
      changes: [{ type: 'feature.translate', target, ids: [0], delta: [40, 40] }],
    });
    expect(change.changed).toBe(true);
    expect(represented().ids).toEqual([1]);
    expect((await exported()).features[0].geometry.coordinates).toEqual([41, 41]);
    await workspace.history.undoAsync();
    expect(represented().ids).toEqual([0]);
    expect((await exported()).features[0].geometry.coordinates).toEqual([1, 1]);
    await workspace.history.redoAsync();
    expect(represented().ids).toEqual([1]);
    expect(represented().layer.featureIds).toHaveLength(count);
    if (original.layer.geometry_type !== 'point') throw new Error('Expected point layer');
    expect(original.layer.shapes.xx[0]).toBe(1);
    expect(original.layer.shapes.yy[0]).toBe(1);
  });
});
