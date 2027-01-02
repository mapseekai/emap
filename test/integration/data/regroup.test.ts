import { defaultDataAdapters as adapters } from '../../../src/runtime/plugins/data/adapters';
import { describe, it, expect } from 'vitest';
import { prepareRegroup, prepareMerge } from '../../../src/engine/editing/regroup';
import { createArcUsage } from '../../../src/domain/data/arc-usage';
import { validateVectorDataset } from '../../../src/domain/data/validate';
import { buildVectorDataset, stageGeoJSON, layerToGeoJSON } from '../../../src/engine/data/vector';
import { parseCRS } from '../../../src/domain/geo/crs/crs';
import {
  Catalog,
  type DatasetWrite,
  type SourceRecord,
} from '../../../src/engine/workspace/catalog';

const crs = parseCRS(4326);
const shell = [
  [0, 0],
  [1, 0],
  [1, 1],
  [0, 1],
  [0, 0],
];
function input(sourceId: string, id: string, geometry: object, properties: object) {
  return stageGeoJSON(
    { type: 'Feature', properties, geometry, id: 'common' },
    { layerId: id, sourceId, name: 'same', crs },
  );
}
async function fixture() {
  const catalog = new Catalog();
  const datasets = new Map<string, DatasetWrite>();
  const sources = new Map<string, SourceRecord>();
  const a = input(
    'a',
    'west',
    { type: 'Polygon', coordinates: [shell] },
    { label: 'west', amount: '1.000000000011' },
  );
  const b = input(
    'b',
    'east',
    {
      type: 'Polygon',
      coordinates: [
        [
          [1, 0],
          [2, 0],
          [2, 1],
          [1, 1],
          [1, 0],
        ],
      ],
    },
    { label: 'east', amount: 12.5 },
  );
  const c = input(
    'c',
    'line',
    {
      type: 'LineString',
      coordinates: [
        [1, 1],
        [1, 0],
      ],
    },
    { owner: 'road' },
  );
  const d = input('a', 'marks', { type: 'Point', coordinates: [0, 0] }, {});
  const e = input('e', 'stop', { type: 'Point', coordinates: [2, 1] }, {});
  for (const [id, batch] of [
    ['one', [a, c, d]],
    ['two', [b]],
    ['three', [e]],
  ] as const) {
    const dataset = await buildVectorDataset({
      adapters,
      id,
      name: id,
      info: { crs },
      staged: batch,
    });
    datasets.set(id, { dataset, changed: ['topology'], isDefault: id === 'one' });
    for (const layer of dataset.layers) {
      const id = layer.sourceId;
      sources.set(id, {
        snapshot: { id, name: id, type: 'vector', config: {} },
        generation: 'boot',
      });
    }
  }
  catalog.publish({
    base: catalog.state,
    origin: 'system',
    sourceIds: [...sources.keys()],
    datasets,
    sources,
  });
  return catalog;
}
describe('private regroup and merge plans', () => {
  it('compacts both sides, preserves unaffected stable identities and rebuilds shared directed arcs once', async () => {
    const catalog = await fixture();
    const base = catalog.state;
    const first = base.layers.exact('a', 'west');
    const original = layerToGeoJSON(first.layer, first.dataset.arcs);
    const plan = await prepareRegroup(
      base,
      { sources: ['a', 'c'], target: { source: 'b' } },
      undefined,
      adapters,
    );
    expect(plan.datasets.get('one')).toBeUndefined();
    expect(plan.datasets.has('one')).toBe(true);
    expect([...plan.sourceIds].sort()).toEqual(['a', 'b', 'c']);
    const target = plan.datasets.get('two')?.dataset;
    if (!target) throw new Error('Missing prepared dataset');
    expect(target.layers.map((layer) => layer.id)).toEqual(['east', 'west', 'line', 'marks']);
    expect(target.layers[1].featureIds).toEqual(['common']);
    expect(layerToGeoJSON(target.layers[1], target.arcs)).toEqual(original);
    const line = target.layers[2];
    if (line.geometry_type !== 'polyline') throw new Error('Missing line');
    expect(createArcUsage(target).references(line.shapes.arcIds[0])).toHaveLength(3);
    expect(base).toBe(catalog.state);
    expect(base.layers.exact('a', 'west').dataset).toBe(first.dataset);
    catalog.publish({ base, origin: 'system', datasets: plan.datasets, sourceIds: plan.sourceIds });
    const detach = await prepareRegroup(
      catalog.state,
      { sources: ['a'], target: 'new' },
      undefined,
      adapters,
    );
    const separated = [...detach.datasets.values()].find(
      (write) => write?.dataset.id !== 'two',
    )?.dataset;
    const remaining = detach.datasets.get('two')?.dataset;
    if (!separated?.arcs || !remaining?.arcs) throw new Error('Missing separated arcs');
    expect(separated.layers.map((layer) => layer.id)).toEqual(['west', 'marks']);
    expect(remaining.layers.map((layer) => layer.id)).toEqual(['east', 'line']);
    expect(separated.arcs.xx.buffer).not.toBe(remaining.arcs.xx.buffer);
    expect(layerToGeoJSON(separated.layers[0], separated.arcs)).toEqual(original);
    expect(layerToGeoJSON(target.layers[1], target.arcs)).toEqual(original);
    validateVectorDataset(remaining);
    expect(detach.sourceIds).toEqual(expect.arrayContaining(['a', 'b', 'c']));
  });
  it('rejects bad groups and stale publications after a successful preparation', async () => {
    const catalog = await fixture();
    const base = catalog.state;
    await expect(
      prepareRegroup(
        base,
        { sources: ['a'], target: 'new', crs: parseCRS(3857) },
        undefined,
        adapters,
      ),
    ).rejects.toThrow();
    await expect(
      prepareRegroup(base, { sources: ['a', 'a'], target: 'new' }, undefined, adapters),
    ).rejects.toThrow();
    await expect(
      prepareRegroup(base, { sources: ['a'], target: 'new' }, AbortSignal.abort(), adapters),
    ).rejects.toThrow();
    const plan = await prepareRegroup(
      base,
      { sources: ['a'], target: { source: 'b' } },
      undefined,
      adapters,
    );
    const first = base.layers.exact('a', 'west').dataset;
    catalog.publish({
      base,
      origin: 'local',
      sourceIds: ['a'],
      datasets: new Map([[first.id, { dataset: first, changed: ['attributes'] }]]),
    });
    expect(() =>
      catalog.publish({
        base,
        origin: 'local',
        sourceIds: plan.sourceIds,
        datasets: plan.datasets,
      }),
    ).toThrow();
    expect(catalog.state.layers.exact('a', 'west').dataset).toBe(first);
  });
  it('creates a single result with distinct field keys, per-input stable ID lineage and no source mutation', async () => {
    const catalog = await fixture();
    const base = catalog.state;
    const data = await prepareMerge(
      base,
      {
        id: 'merged',
        layers: [
          { sourceId: 'b', dataLayerId: 'east' },
          { sourceId: 'a', dataLayerId: 'west' },
        ],
      },
      undefined,
      adapters,
    );
    expect(data.layers).toHaveLength(1);
    const layer = data.layers[0];
    expect(layer.sourceId).toBe('merged');
    expect(layer.featureIds).toEqual([1, 2]);
    expect(layer.metadata?.lineage).toMatchObject([
      { sourceId: 'b', dataLayerId: 'east', featureIds: ['common'], outputStart: 0 },
      { sourceId: 'a', dataLayerId: 'west', featureIds: ['common'], outputStart: 1 },
    ]);
    expect(layer.data?.getRecords()).toEqual([
      { label: 'east', amount: 12.5 },
      { label: 'west', amount_2: '1.000000000011' },
    ]);
    expect(layer.metadata?.featureIdHighWater).toBe(2);
    expect(catalog.state).toBe(base);
    expect(catalog.state.layers.exact('a', 'west').layer.data?.getRecordAt(0)).toEqual({
      label: 'west',
      amount: '1.000000000011',
    });
    await expect(
      prepareMerge(
        base,
        {
          id: 'm',
          layers: [
            { sourceId: 'a', dataLayerId: 'marks' },
            { sourceId: 'c', dataLayerId: 'line' },
          ],
        },
        undefined,
        adapters,
      ),
    ).rejects.toThrow();
  });
});
