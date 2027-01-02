import { readFileSync } from 'node:fs';
import { it, expect } from 'vitest';
import { createWorkspace } from '../../../src';
import { analysisPreset } from '../../../src/runtime/plugins/analysis';
import { historyPlugin } from '../../../src/runtime/presets/editor';
import {
  MemoryAssetStore,
  archivePlugin,
  snapshotPlugin,
} from '../../../src/runtime/plugins/persistence';

const preset = {
  ...analysisPreset,
  workspace: [...analysisPreset.workspace, historyPlugin, archivePlugin, snapshotPlugin],
};
const fixture = (key: string) =>
  readFileSync('packages/examples/public/fixtures/' + key + '.geojson', 'utf8');
it('publishes a union from two file imports and replaces only the simplified target behind history', async () => {
  const workspace = await createWorkspace({ preset });
  try {
    const load = async (id: string, name: string) => {
      await workspace.addSource(id, { type: 'vector', data: fixture(name) });
      return { sourceId: id, dataLayerId: workspace.getSource(id)!.getLayers()[0]!.id };
    };
    const parcels = await load('parcels', 'task-7-polygons');
    const mask = await load('mask', 'task-7-mask');
    const { operations } = workspace;
    const input = { type: 'layer' as const, ref: parcels };
    const union = await operations.run('geometry.union', { input, options: { mask } });
    expect(workspace.features.describe(union.layer).count).toBeGreaterThan(1);
    const originalIds = workspace.features
      .page(parcels, { limit: 100 })
      .items.map((row) => row.feature.featureId);
    const original = await workspace.sources.exportSource(parcels.sourceId, {
      layer: parcels.dataLayerId,
    });
    await operations.execute({
      id: 'geometry.simplify',
      input: { input, options: { percentage: 10, method: 'weighted', keepShapes: true } },
      output: { mode: 'replace', target: parcels },
    });
    expect(
      workspace.features.page(parcels, { limit: 100 }).items.map((row) => row.feature.featureId),
    ).toEqual(originalIds);
    expect(workspace.features.describe(parcels).count).toBeGreaterThan(0);
    await workspace.history.undoAsync();
    expect(
      await workspace.sources.exportSource(parcels.sourceId, { layer: parcels.dataLayerId }),
    ).toEqual(original);
  } finally {
    await workspace.dispose();
  }
});

it('lets a host group two attribute changes, preview them, publish once and restore a packaged workspace', async () => {
  const assets = new MemoryAssetStore();
  const workspace = await createWorkspace({ preset, assets });
  const copy = await createWorkspace({ preset, assets });
  try {
    await workspace.addSource('areas', { type: 'vector', data: fixture('task-6-polygons') });
    const layer = {
      sourceId: 'areas',
      dataLayerId: workspace.getSource('areas')!.getLayers()[0]!.id,
    };
    const target = workspace.features.page(layer, { limit: 1 }).items[0]!.feature;
    const previous = workspace.getProperties(target);
    const transaction = workspace.mutation.begin();
    await transaction.stage({
      type: 'attribute.update',
      target,
      set: { name: 'Audited', group: 'central' },
    });
    await transaction.stage({
      type: 'attribute.update',
      target,
      set: { pop: Number(previous.pop) + 10 },
    });
    expect(workspace.getProperties(target)).toEqual(previous);
    expect(transaction.getProperties(target).name).toEqual('Audited');
    expect((await transaction.commit()).changed).toBe(true);
    const archive = await workspace.snapshot.capture();
    await copy.snapshot.restore(JSON.parse(JSON.stringify(archive)));
    expect(copy.getProperties(target)).toMatchObject({
      name: 'Audited',
      pop: Number(previous.pop) + 10,
    });
    expect(await workspace.history.undoAsync()).toBe(true);
    expect(workspace.getProperties(target)).toEqual(previous);
    const ops = copy.services.require('operations');
    const count = copy.features.describe(layer).count;
    await ops.run('features.sort', { layer, field: 'pop', descending: true });
    const groups = await ops.run('layers.split', { layer, field: 'group' });
    expect(groups.layers.length).toBeGreaterThan(1);
    await ops.run('features.unique', { layer, field: 'group' });
    expect(copy.features.describe(layer).count).toBeLessThan(count);
    expect(copy.features.describe(layer).count).toBe(groups.layers.length);
  } finally {
    await copy.dispose();
    await workspace.dispose();
  }
});
