import { it, expect, onTestFinished } from 'vitest';
import { copyTableFieldOrder } from '../../../src/domain/source/layer-fields';
import { getDefaultMapshaperAdapter } from '../../../src/integrations/mapshaper/adapter';
import { createWorkspace, editorPreset } from '../../../src';
import { readVector } from '../../../src/runtime/plugins/data/io';

it('retains provider-declared order for a projected sparse layer through field remove, rename and history replay', async () => {
  const w = await createWorkspace({ preset: editorPreset, crs: 'EPSG:4326' });
  onTestFinished(() => w.dispose());
  const data = await readVector(
    {
      type: 'FeatureCollection',
      features: [{}, { keep: 7, drop: 'old' }].map((properties, id) => ({
        id,
        type: 'Feature',
        properties,
        geometry: { type: 'Point', coordinates: [id * 1000, id * 1000] },
      })),
    },
    { id: 'order', crs: 3857 },
  );
  data.layers[0].fields = [
    { name: 'declared', type: 'string' },
    { name: 'drop', type: 'string' },
    { name: 'keep', type: 'int32' },
  ];
  await w.addSource('ordered', { type: 'vector', format: 'native', data });
  const target = { sourceId: 'ordered', dataLayerId: w.getSource('ordered')!.getLayers()[0].id };
  const names = () => w.attributes.fields(target).map((field) => field.name);
  const record = { ...target, featureId: 1 };
  expect(names()).toEqual(['declared', 'drop', 'keep']);
  expect(w.features.bounds(record)?.[0]).toBeCloseTo(0.00898315, 7);
  await w.mutation.apply({
    base: [w.mutation.snapshot(target)],
    changes: [
      { type: 'field.remove', target, name: 'drop' },
      { type: 'field.rename', target, fields: { declared: 'new' } },
    ],
  });
  expect(names()).toEqual(['new', 'keep']);
  expect(w.getProperties(record)).toEqual({ keep: 7 });
  await w.history.undoAsync();
  expect(names()).toEqual(['declared', 'drop', 'keep']);
  expect(w.getProperties(record)).toEqual({ keep: 7, drop: 'old' });
  await w.history.redoAsync();
  expect(names()).toEqual(['new', 'keep']);
});
it('maps copied name-only columns through native rename and inverted filter', async () => {
  const adapter = getDefaultMapshaperAdapter();
  const table = adapter.createDataTable([{ keep: 7, drop: 'old' }]);
  copyTableFieldOrder({ getFields: () => ['declared', 'keep', 'drop'] }, table);
  const result = await adapter.runOnDatasetParsed(
    [
      { name: 'rename-fields', options: { fields: ['renamed=declared'] } },
      { name: 'filter-fields', options: { fields: ['drop'], invert: true } },
    ],
    { layers: [{ name: 'records', shapes: null, data: table }] },
  );
  expect(result.layers[0].data?.getFields?.()).toEqual(['renamed', 'keep']);
  expect(result.layers[0].fields).toBeUndefined();
});

it('exposes newly written columns while preserving a provider’s original field list', () => {
  const table = getDefaultMapshaperAdapter().createDataTable([{ name: 'first', hidden: 7 }]);
  copyTableFieldOrder({ getFields: () => ['declared', 'name'] }, table);
  table.getRecords!()[0].color = 'red';
  expect(table.getFields!()).toEqual(['declared', 'name', 'color']);
});
