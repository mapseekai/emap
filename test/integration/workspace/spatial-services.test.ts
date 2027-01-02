import { expect, it, onTestFinished } from 'vitest';
import { indexPlugin, createWorkspace, editorPreset, type WorkspaceOptions } from '../../../src';
import { attachWorkspace } from '../../../src/runtime/sdk/workspace';

const polygon = (id: string, coordinates: number[][][]) => ({
  type: 'Feature',
  id,
  geometry: { type: 'Polygon', coordinates },
  properties: { name: id, extra: id.toUpperCase() },
});
const outer = [
  [0, 0],
  [0, 10],
  [10, 10],
  [10, 0],
  [0, 0],
];
const inner = [
  [2, 2],
  [8, 2],
  [8, 8],
  [2, 8],
  [2, 2],
];
async function setup(options: WorkspaceOptions = {}) {
  const w = await createWorkspace({ preset: editorPreset, plugins: [indexPlugin], ...options });
  onTestFinished(() => w.dispose());
  await w.addSources([
    {
      id: 'areas',
      type: 'vector',
      data: {
        type: 'FeatureCollection',
        features: [
          polygon('ring', [outer, inner]),
          polygon('center', [
            [
              [4, 4],
              [4, 6],
              [6, 6],
              [6, 4],
              [4, 4],
            ],
          ]),
          polygon('triangle', [
            [
              [11, 1],
              [11, 9],
              [19, 1],
              [11, 1],
            ],
          ]),
        ],
      },
    },
    {
      id: 'lines',
      type: 'vector',
      data: {
        type: 'Feature',
        id: 2,
        geometry: {
          type: 'LineString',
          coordinates: [
            [-1, 5],
            [12, 5],
          ],
        },
        properties: { name: 'crossing' },
      },
    },
  ]);
  const layer = (sourceId: string) => ({
    sourceId,
    dataLayerId: w.getSource(sourceId)!.getLayers()[0].id,
  });
  return { w, areas: layer('areas'), lines: layer('lines') };
}

it.each([false, true])(
  'checks the native geometry independently of any visible map (index %s)',
  async (spatial) => {
    const { w, areas, lines } = await setup({ spatial: { spatial } });
    const query = w.query;
    expect(
      query.features(areas, { bounds: [3, 3, 7, 7] }).items.map((item) => item.feature.featureId),
    ).toEqual(['center']);
    expect(query.features(areas, { bounds: [3, 3, 7, 7], relation: 'bounds' }).count).toBe(2);
    expect(query.features(areas, { bounds: [17, 7, 18, 8] }).count).toBe(0);
    expect(query.features(areas, { bounds: [1, 1, 1, 1] }).count).toBe(1);
    expect(query.features(areas, { bounds: [2, 2, 2, 2] }).count).toBe(1);
    expect(query.features(lines, { bounds: [3, 3, 7, 7] }).count).toBe(1);
    expect(query.features(lines, { bounds: [3, 3, 7, 7], relation: 'within' }).count).toBe(0);
    expect(query.features(areas, { bounds: [0, 0, 10, 10], relation: 'within' }).count).toBe(2);
    const options = { bounds: [0, 0, 13, 6] as const, limit: 1, fields: ['name'], geometry: true };
    const first = query.features(areas, options);
    expect(first).toMatchObject({
      offset: 0,
      count: 3,
      nextOffset: 1,
      items: [{ row: 0, properties: { name: 'ring' }, geometry: { type: 'Polygon' } }],
    });
    expect(first.items[0].properties).toEqual({ name: 'ring' });
    const second = query.features(areas, {
      ...options,
      snapshot: first.snapshot,
      offset: first.nextOffset,
    });
    expect(second.items[0].feature.featureId).toBe('center');
    await w.mutation.apply({
      base: [first.snapshot],
      changes: [{ type: 'attribute.update', target: first.items[0].feature, set: { name: 'new' } }],
    });
    expect(() => query.features(areas, { ...options, snapshot: first.snapshot })).toThrow(
      expect.objectContaining({ code: 'STALE_REFERENCE' }),
    );
    expect(first.items[0].properties).toEqual({ name: 'ring' });
    expect(() => query.features(areas, { ...options, signal: AbortSignal.abort() })).toThrow(
      expect.objectContaining({ code: 'CANCELLED' }),
    );
    for (const bounds of [
      [1, 0, 0, 0],
      [1, 1, 2, NaN],
      [1, 1, 2, Infinity],
    ] as const)
      expect(() => query.features(areas, { bounds })).toThrow(
        expect.objectContaining({ code: 'INVALID_INPUT' }),
      );
  },
);

it('prebuilds and clears shared indexes without an edit or stale results, including a late rebuild', async () => {
  const { w, areas } = await setup();
  const base = w.features.snapshot(areas);
  const stats = w.indexes.prebuild(areas, { arcs: true, topology: true });
  expect(stats.featureBytes).toBeGreaterThan(0);
  expect(stats.arcBytes).toBeGreaterThan(0);
  expect(stats.nodeBytes).toBeGreaterThan(0);
  expect(stats.usageBytes).toBeGreaterThan(0);
  const { catalog } = w.ctx.workspaceData;
  const pending = catalog.index(catalog.state.layers.resolve('areas').dataset).prepareRebuild();
  await w.indexes.clear(areas);
  expect(pending.publish()).toBe(false);
  expect(w.indexes.stats(areas)).toMatchObject({
    featureBytes: 0,
    arcBytes: 0,
    nodeBytes: 0,
    usageBytes: 0,
  });
  expect(w.features.snapshot(areas)).toEqual(base);
  expect(w.query.features(areas, { bounds: [0, 0, 10, 10] }).count).toBe(2);
  expect(w.indexes.stats(areas).featureBytes).toBeGreaterThan(0);
  expect(w.indexes.stats(areas).arcBytes).toBe(0);
});

it('withholds aggregate index statistics and clearing from callers with partial dataset access', async () => {
  const { w, areas, lines } = await setup({
    authorize: ({ instanceId, sourceIds }) =>
      instanceId !== 'limited' || !sourceIds?.includes('lines'),
  });
  const binding = attachWorkspace(w, 'limited', true, false);
  await binding.caller.refresh(binding.data.catalog.accessIds());
  try {
    const { services } = binding.view;
    expect(services.require('query').features(areas, { bounds: [3, 3, 7, 7] }).count).toBe(1);
    expect(() => services.require('query').features(lines, { bounds: [3, 3, 7, 7] })).toThrow(
      expect.objectContaining({ code: 'ACCESS_DENIED' }),
    );
    const indexes = services.require('indexes');
    expect(() => indexes.stats(areas)).toThrow(expect.objectContaining({ code: 'ACCESS_DENIED' }));
    expect(() => indexes.prebuild(areas, { topology: true })).toThrow(
      expect.objectContaining({ code: 'ACCESS_DENIED' }),
    );
    await expect(indexes.clear(areas)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  } finally {
    binding.caller.close();
  }
});
