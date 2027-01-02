import { connectionPlugin } from '@mapseekai/emap/presets/headless';
import { expect, it, onTestFinished } from 'vitest';
import { createWorkspace, editorPreset } from '../../../src';
import { persistencePlugin } from '../../../src/runtime/plugins/persistence';

async function openSurvey(mode: 'generated' | 'id' | 'field' | 'numeric') {
  const workspace = await createWorkspace({
    preset: editorPreset,
    plugins: [connectionPlugin, persistencePlugin],
  });
  onTestFinished(() => workspace.dispose());
  const features = ['A', 'B'].map((name, index) => ({
    type: 'Feature',
    ...(mode === 'id' ? { id: name } : mode === 'numeric' ? { id: 2 - index } : {}),
    properties: { name },
    geometry: { type: 'Point', coordinates: [10 + index, 3] },
  }));
  let revision = 1;
  workspace.connections.register(
    { id: 'files', name: 'Sites', type: 'file', assetId: 'survey' },
    async () => ({
      async list() {
        return [];
      },
      async read() {
        return {
          value: { type: 'FeatureCollection', features },
          complete: true,
          externalRevision: String(revision),
        };
      },
      async close() {},
    }),
  );
  await workspace.addSource(
    'sites',
    {
      type: 'vector',
      format: 'geojson',
      ...(mode === 'field' ? { options: { idField: 'name' } } : {}),
      resources: [{ connectionId: 'files', resourceId: 'survey', mode: 'cached' }],
    },
    { target: 'new' },
  );
  const layer = { sourceId: 'sites', dataLayerId: workspace.getSource('sites')!.getLayers()[0].id };
  const old = workspace.features.page(layer).items[0].feature;
  const refresh = async () => {
    revision++;
    await workspace.history.clear();
    await workspace.persistence.refresh('sites');
  };
  return { workspace, features, layer, old, refresh };
}

it.each(['generated', 'id', 'field'] as const)(
  'does not redirect a saved %s reference to another row after refresh',
  async (mode) => {
    const { workspace, features, layer, old, refresh } = await openSurvey(mode);
    expect(workspace.getProperties(old)).toEqual({ name: 'A' });
    features.reverse();
    await refresh();
    const latest = workspace.features.page(layer).items;
    expect(latest.map((item) => item.properties)).toEqual([{ name: 'B' }, { name: 'A' }]);
    if (mode === 'generated') {
      expect(() => workspace.getProperties(old)).toThrow(
        expect.objectContaining({ code: 'NOT_FOUND' }),
      );
      expect(latest.map((item) => item.feature.featureId)).not.toContain(old.featureId);
      await expect(workspace.attributes.update(old, { name: 'wrong' })).rejects.toThrow();
      expect(workspace.getProperties(latest[0].feature)).toEqual({ name: 'B' });
    } else {
      expect(old.featureId).toBe('A');
      expect(workspace.getProperties(old)).toEqual({ name: 'A' });
      expect(latest[1].feature).toEqual(old);
    }
  },
);

it('keeps a retired numeric primary key out of the allocator after an external deletion', async () => {
  const { workspace, features, layer, old, refresh } = await openSurvey('numeric');
  expect(old.featureId).toBe(2);
  features.shift();
  await refresh();
  await refresh();
  await workspace.mutation.apply({
    base: [workspace.mutation.snapshot(layer)],
    changes: [
      {
        type: 'feature.insert',
        target: layer,
        geometry: { type: 'Point', coordinates: [13, 3] },
        properties: { name: 'C' },
      },
    ],
  });
  expect(workspace.features.page(layer).items.map((item) => item.feature.featureId)).toEqual([
    1, 3,
  ]);
  expect(() => workspace.getProperties(old)).toThrow(
    expect.objectContaining({ code: 'NOT_FOUND' }),
  );
});
