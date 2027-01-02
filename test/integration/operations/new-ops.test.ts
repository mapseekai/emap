import { it, expect, onTestFinished, vi } from 'vitest';
import { createWorkspace, CRSDefinitions } from '../../../src';
import { analysisPreset } from '../../../src/runtime/plugins/analysis';

async function fixture() {
  const w = await createWorkspace({ preset: analysisPreset, crs: CRSDefinitions.WebMercator });
  onTestFinished(() => w.dispose());
  const polygon = {
    type: 'Feature',
    properties: { district: 'west' },
    geometry: {
      type: 'Polygon',
      coordinates: [
        [
          [0, 0],
          [0, 10],
          [10, 10],
          [10, 0],
          [0, 0],
        ],
      ],
    },
  };
  await w.addSource('area', { type: 'vector', crs: CRSDefinitions.WebMercator, data: polygon });
  const layer = { sourceId: 'area', dataLayerId: w.getSource('area')!.getLayers()[0].id };
  const input = { type: 'layer' as const, ref: layer };
  const commit = vi.fn();
  w.on('commit', commit);
  return { w, layer, input, commit };
}

it.each(['geometry.clip', 'geometry.erase'] as const)(
  'publishes the actual %s bounding box result without mutating the input',
  async (id) => {
    const { w, input, layer, commit } = await fixture();
    const source = w.features.describe(layer);
    const result = await w.operations.run(id, { input, options: { bbox: [-1, -1, 4, 11] } });
    expect(w.getSource(result.layer.sourceId)?.getBounds()).toEqual(
      id === 'geometry.clip' ? [0, 0, 4, 10] : [4, 0, 10, 10],
    );
    expect(w.features.page(result.layer).items[0].properties).toEqual({ district: 'west' });
    expect(w.features.describe(layer)).toEqual(source);
    expect(w.getSource('area')?.getBounds()).toEqual([0, 0, 10, 10]);
    expect(commit).toHaveBeenCalledOnce();
  },
);

it.each(['geometry.clip', 'geometry.erase'] as const)(
  'rejects ambiguous and inverted masks before %s publication',
  async (id) => {
    const { w, input, layer, commit } = await fixture();
    for (const options of [
      {},
      { bbox: [0, 0, 10, 10], mask: layer },
      { bbox: [4, 0, 4, 1] },
      { bbox: [0, 1, 4, 0] },
      { bbox: [1, 2, 3] },
      { bbox: [1, 2, Infinity, 4] },
      { bbox: '1,2,3,4' },
      { bbox: [1, 2, 3, 4], cleanup: true },
    ]) {
      await expect(w.operations.runDynamic(id, { input, options })).rejects.toThrow();
      expect(commit).not.toHaveBeenCalled();
      expect(w.getSource('area')?.getBounds()).toEqual([0, 0, 10, 10]);
    }
  },
);

it('preserves stable IDs for a same-layer affine and rejects stale selections and restricted publication', async () => {
  const { w, layer, input, commit } = await fixture();
  const item = w.features.page(layer, { limit: 1 }).items[0]!.feature;
  const frozen = { type: 'features' as const, refs: [item], snapshot: w.features.snapshot(layer) };
  const options = { shift: [3, 2] as const };
  const request = {
    id: 'geometry.affine',
    input: { input, options },
    output: { mode: 'replace' as const, target: layer },
  };
  const denied = vi.fn(() => false);
  await expect(w.operations.execute(request, { approve: denied })).rejects.toMatchObject({
    code: 'ACCESS_DENIED',
  });
  expect(denied).toHaveBeenCalledWith(
    expect.objectContaining({
      effects: expect.arrayContaining(['edit']),
      writeSourceIds: ['area'],
    }),
    expect.any(AbortSignal),
  );
  const cancelled = w.operations.submit(request);
  cancelled.cancel();
  await expect(cancelled.result).rejects.toThrow();
  expect(commit).not.toHaveBeenCalled();
  await w.operations.execute(request);
  expect(w.getSource('area')?.getBounds()).toEqual([3, 2, 13, 12]);
  expect(w.features.page(layer, { limit: 1 }).items[0]!.feature).toEqual(item);
  expect(w.getProperties(item)).toEqual({ district: 'west' });
  await expect(w.operations.run('geometry.affine', { input: frozen, options })).rejects.toThrow();
  expect(commit).toHaveBeenCalledOnce();
});

it('supports temporary geometry and source-scoped division without adding a temporary source', async () => {
  const { w, layer, commit } = await fixture();
  const input = {
    type: 'geometry' as const,
    geometry: {
      type: 'LineString',
      coordinates: [
        [-4, 2],
        [12, 2],
      ],
    },
    crs: 'EPSG:3857',
  };
  const args = { input, options: { mask: layer, fields: ['district'] } };
  const plan = await w.operations.plan({ id: 'geometry.divide', input: args });
  expect(plan.sourceIds).toEqual(['area']);
  await expect(
    w.operations.run('geometry.divide', { ...args, options: { mask: layer, fields: ['absent'] } }),
  ).rejects.toThrow();
  await expect(
    w.operations.run('geometry.divide', { ...args, input: { ...input, crs: 'EPSG:4326' } }),
  ).rejects.toMatchObject({ code: 'CRS_CONFLICT' });
  expect(commit).not.toHaveBeenCalled();
  const publication = await w.operations.run('geometry.divide', args);
  expect(
    w.features.page(publication.layer, { limit: 10 }).items.map((row) => row.properties?.district),
  ).toContain('west');
  expect(w.getSources()).toHaveLength(2);
  expect(commit).toHaveBeenCalledOnce();
});

it('publishes a typed empty extent result from a frozen selection, retaining the source schema and coordinates', async () => {
  const { w, layer, commit } = await fixture();
  const [item] = w.features.page(layer, { limit: 1 }).items;
  const frozen = {
    type: 'features' as const,
    refs: [item!.feature],
    snapshot: w.features.snapshot(layer),
  };
  const result = await w.operations.run('geometry.filter-bounds', {
    input: frozen,
    options: { bbox: [100, 100, 101, 101] },
  });
  expect(w.features.describe(result.layer)).toMatchObject({ geometryType: 'polygon', count: 0 });
  expect(w.features.page(result.layer, { limit: 1 }).items).toEqual([]);
  expect(w.getSource(result.layer.sourceId)?.getCRS()).toEqual(CRSDefinitions.WebMercator);
  expect(w.features.describe(layer).count).toBe(1);
  expect(commit).toHaveBeenCalledOnce();
});
