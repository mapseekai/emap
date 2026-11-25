import { expect, it } from 'vitest';
import { copyTableFieldOrder } from '../../../src/domain/source/layer-fields';
import { TopologySource } from '../../../src/domain/source/topology-source';
import { Emap } from '../../../src/engine/map/map';
import { getDefaultMapshaperAdapter } from '../../../src/integrations/mapshaper/adapter';

it('updates copied field order after filtering a reprojected structural table', async () => {
  const source = new TopologySource('ordered');
  const rows = [null, { keep: 7, drop: 'old' }];
  await source.replaceDataset({
    info: { crs_string: '+proj=merc +a=6378137 +b=6378137 +units=m' },
    layers: [
      {
        name: 'points',
        geometry_type: 'point',
        shapes: [[[0, 0]], [[1000, 1000]]],
        data: { getFields: () => ['declared', 'drop', 'keep'], getRecords: () => rows },
      },
    ],
  });
  await source.reproject('+proj=longlat +datum=WGS84');
  const map = await Emap.create({ preset: 'headless' });
  try {
    await map.addSource('ordered', source);
    const getFields = () => source.getLayers()[0].data?.getFields?.();
    expect(getFields()).toEqual(['declared', 'drop', 'keep']);
    const result = await map.ops.filterFields({
      source: 'ordered',
      target: 'points',
      fields: ['keep', 'declared'],
    });
    expect(result.ok).toBe(true);
    expect(getFields()).toEqual(['keep', 'declared']);
    expect(source.getLayers()[0].fields).toBeUndefined();
    expect(map.undo()).toBe(true);
    expect(getFields()).toEqual(['declared', 'drop', 'keep']);
    expect(map.redo()).toBe(true);
    expect(getFields()).toEqual(['keep', 'declared']);
  } finally {
    await map.dispose();
  }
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
