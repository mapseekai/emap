import { expect, it, vi, onTestFinished } from 'vitest';
import { createWorkspace, CRSDefinitions } from '../../../src';
import { editorPreset } from '../../../src/runtime/presets/editor';
const point = (x: number, y: number) => ({ type: 'Point', coordinates: [x, y] });
const ring = (x: number, y: number, width = 10) => [
  [x, y],
  [x, y + width],
  [x + width, y + width],
  [x + width, y],
  [x, y],
];
const face = (x = 0, y = 0) => ({ type: 'Polygon', coordinates: [ring(x, y)] });
const path = (x = 0, y = 0) => ({
  type: 'LineString',
  coordinates: [
    [x, y],
    [x + 5, y],
    [x + 10, y],
  ],
});
const pieces = { type: 'MultiPolygon', coordinates: [face().coordinates, face(20, 0).coordinates] };
type Geometry =
  | ReturnType<typeof face>
  | ReturnType<typeof path>
  | ReturnType<typeof point>
  | typeof pieces
  | { type: string; coordinates: number[][][] };
const data = (shapes: readonly Geometry[]) => ({
  type: 'FeatureCollection',
  features: shapes.map((geometry, i) => ({
    id: 'f' + i,
    type: 'Feature',
    geometry,
    properties: { name: i % 2 ? 'east' : 'west', score: 8 + i },
  })),
});

async function editScene(shapes: readonly Geometry[]) {
  const w = await createWorkspace({ preset: editorPreset, crs: CRSDefinitions.WebMercator });
  onTestFinished(() => w.dispose());
  await w.addSource('site', {
    type: 'vector',
    crs: CRSDefinitions.WebMercator,
    data: data(shapes),
  });
  await w.history.clear();
  const target = { sourceId: 'site', dataLayerId: w.getSource('site')!.getLayers()[0].id };
  const feature = (i: number) => ({ ...target, featureId: 'f' + i });
  const read = () =>
    w.features.page(target, { geometry: true }).items.map((item) => ({
      id: item.feature.featureId,
      shape: item.geometry,
      properties: item.properties,
    }));
  const prior = read();
  const version = w.features.snapshot(target);
  const publish = vi.fn();
  w.on('commit', publish);
  async function replay() {
    const after = read();
    expect(after).not.toEqual(prior);
    expect(publish).toHaveBeenCalledOnce();
    expect(w.history.canUndo()).toBe(true);
    expect(w.features.snapshot(target)).not.toEqual(version);
    expect(await w.history.undoAsync()).toBe(true);
    expect(read()).toStrictEqual(prior);
    expect(w.history.canUndo()).toBe(false);
    expect(await w.history.redoAsync()).toBe(true);
    expect(read()).toStrictEqual(after);
    expect(publish).toHaveBeenCalledTimes(3);
  }
  return { w, target, read, prior, version, publish, feature, replay };
}

it.each(['f0', 'f1', undefined])(
  'merges adjacent selected faces into a single address with attributes from %s and a reversible boundary',
  async (attributeSource) => {
    const { w, target, read, replay } = await editScene([face(0, 0), face(10, 0), face(50, 0)]);
    const result = await w.mutation.advanced({
      type: 'mergeSelected',
      target,
      featureIds: ['f0', 'f1'],
      attributeSource,
    });
    expect(result.changed).toBe(true);
    const current = read();
    expect(current).toHaveLength(2);
    expect(current[0].properties?.name).toEqual(attributeSource === 'f1' ? 'east' : 'west');
    expect(current[1]).toMatchObject({ id: 'f2', properties: { name: 'west', score: 10 } });
    expect(w.features.bounds({ ...target, featureId: current[0].id })).toEqual([0, 0, 20, 10]);
    expect(current[0].shape?.type).toBe('Polygon');
    await replay();
  },
);
it.each([['f0'], ['f0', 'missing'], ['f0', 'f0'], []])(
  'rejects an incomplete merge selection %j without silently treating a row index as a stable ID',
  async (...ids: string[]) => {
    const { w, target, publish, prior, read } = await editScene([face(), face(10, 0)]);
    await expect(
      w.mutation.advanced({ type: 'mergeSelected', target, featureIds: ids }),
    ).rejects.toThrow();
    expect(read()).toEqual(prior);
    expect(publish).not.toHaveBeenCalled();
    expect(w.history.canUndo()).toBe(false);
  },
);
it('rejects donor attributes outside the selected IDs even when the row exists', async () => {
  const { w, target, publish, prior, read } = await editScene([face(), face(10, 0), face(20, 0)]);
  await expect(
    w.mutation.advanced({
      type: 'mergeSelected',
      target,
      featureIds: ['f0', 'f1'],
      attributeSource: 'f2',
    }),
  ).rejects.toThrow();
  expect(read()).toEqual(prior);
  expect(publish).not.toHaveBeenCalled();
});

it.each(['point', 'polyline'] as const)(
  'splits a line with a %s cutter using real stable feature IDs and a native part',
  async (type) => {
    const { w, target, read, feature, replay } = await editScene([path(), path(0, 20)]);
    const cutter =
      type === 'point'
        ? { type, coordinates: [3, 0] as [number, number] }
        : {
            type,
            coordinates: [
              [3, -1],
              [3, 1],
            ] as [number, number][],
          };
    await w.mutation.advanced({ type: 'splitSelected', target, featureIds: ['f0'], cutter });
    const parts = read();
    expect(parts).toHaveLength(3);
    expect(parts[0].properties).toEqual(parts[2].properties);
    expect(parts[0].id).toBe('f0');
    expect(parts[1].id).toBe('f1');
    expect(parts[2].id).not.toEqual('f0');
    expect(w.features.bounds(feature(0))).toEqual([3, 0, 10, 0]);
    expect(w.features.bounds({ ...target, featureId: parts[2].id })).toEqual([0, 0, 3, 0]);
    expect(w.features.bounds(feature(1))).toEqual([0, 20, 10, 20]);
    await replay();
  },
);

it.each([1, 5, 9])(
  'splits one parcel along x=%d and leaves neighboring stable references valid',
  async (x) => {
    const { w, target, read, feature, prior, replay } = await editScene([face(), face(20, 0)]);
    await w.mutation.advanced({
      type: 'splitSelected',
      target,
      featureIds: ['f0'],
      cutter: {
        type: 'polyline',
        coordinates: [
          [x, -1],
          [x, 11],
        ],
      },
    });
    const out = read();
    expect(out).toHaveLength(3);
    expect(out[1]).toEqual(prior[1]);
    expect(w.features.bounds(feature(1))).toEqual([20, 0, 30, 10]);
    expect([out[0].id, out[2].id]).toContain('f0');
    expect(out[0].properties).toEqual(out[2].properties);
    const spans = [0, 2].map((i) => w.features.bounds({ ...target, featureId: out[i].id }));
    expect(spans).toEqual(
      expect.arrayContaining([
        [0, 0, x, 10],
        [x, 0, 10, 10],
      ]),
    );
    await replay();
  },
);

it.each(['attribute', 'row', 'shape', 'feature', 'schema', 'append', 'rollback'] as const)(
  'restores %s changes and leaves neighboring layers and point coordinates untouched',
  async (change) => {
    const { w, target, read, feature, replay } = await editScene([point(2, 3), point(6, 9)]);
    const attributes = {
      type: 'attribute.update' as const,
      target: feature(0),
      set: { name: 'pending' },
    };
    const plan = w.mutation.begin();
    if (change === 'rollback') {
      await plan.stage(attributes);
      plan.rollback();
      expect(w.getProperties(feature(0)).name).toBe('west');
      expect(w.history.canUndo()).toBe(false);
      return;
    }
    const dest = {
      attribute: attributes,
      row: { type: 'feature.reorder', target, ids: ['f1', 'f0'] },
      shape: { type: 'feature.replace', target: feature(0), geometry: point(9, 7) },
      feature: { type: 'feature.delete', target: feature(0) },
      schema: { type: 'field.rename', target, fields: { name: 'area' } },
      append: {
        type: 'feature.insert',
        target,
        geometry: point(9, 7),
        properties: { name: 'third', score: 8 },
      },
    } as const;
    await plan.stage(dest[change]);
    await plan.commit();
    expect(w.getSource('site')?.getLayers()[0].featureCount).toBe(
      change === 'feature' ? 1 : change === 'append' ? 3 : 2,
    );
    if (change === 'attribute') expect(read()[0].properties?.name).toBe('pending');
    if (change === 'row') expect(read().map((x) => x.id)).toEqual(['f1', 'f0']);
    if (change === 'shape') expect(w.features.bounds(feature(0))).toEqual([9, 7, 9, 7]);
    if (change === 'schema') expect(read()[1].properties).toEqual({ score: 9, area: 'east' });
    await replay();
  },
);

it.each(['addRing', 'deleteRing', 'fillRing', 'deletePart'] as const)(
  'records %s on native parts and restores every signed arc and feature value',
  async (type) => {
    const area =
      type === 'deletePart'
        ? pieces
        : {
            type: 'Polygon',
            coordinates: type === 'addRing' ? [ring(0, 0)] : [ring(0, 0), ring(2, 2, 4).reverse()],
          };
    const { w, target, read, replay } = await editScene([area]);
    const effect =
      type === 'addRing'
        ? await w.mutation.advanced({
            type,
            target,
            ring: [
              [2, 2],
              [6, 2],
              [6, 6],
              [2, 6],
              [2, 2],
            ],
          })
        : await w.mutation.advanced({
            type,
            target,
            point: type === 'deletePart' ? [23, 3] : [4, 4],
          });
    expect(effect.changed).toBe(true);
    if (type === 'addRing')
      expect(read()[0].shape).toMatchObject({
        type: 'Polygon',
        coordinates: expect.arrayContaining([
          expect.arrayContaining([
            [2, 2],
            [6, 6],
          ]),
        ]),
      });
    if (type === 'deleteRing') expect(read()).toHaveLength(1);
    if (type === 'fillRing') expect(read()).toHaveLength(2);
    if (type === 'deletePart') expect(w.getSource('site')?.getBounds()).toEqual([0, 0, 10, 10]);
    await replay();
  },
);

it.each([0, 1, 2] as const)(
  'moves one feature from a shared-boundary group while preserving side %d of its neighbor',
  async (offset) => {
    const { w, target, read, prior, replay } = await editScene([face(), face(10, 0), face(20, 0)]);
    const delta: [number, number] = [4, 7];
    await w.mutation.advanced({ target, type: 'moveSelected', featureIds: ['f' + offset], delta });
    const current = read();
    for (const [i, row] of current.entries()) {
      if (i !== offset) expect(row).toEqual(prior[i]);
      else
        expect(w.features.bounds({ ...target, featureId: row.id })).toEqual([
          i * 10 + 4,
          7,
          i * 10 + 14,
          17,
        ]);
    }
    await replay();
  },
);

it('preserves the same mutation and generation when a multi-layer transaction aborts on the last write', async () => {
  const { w, target, feature, read, prior, publish } = await editScene([point(1, 2), point(3, 4)]);
  await expect(
    w.mutation.transaction(async (tx) => {
      await tx.stage({ type: 'attribute.update', target: feature(0), set: { name: 'gone' } });
      await tx.stage({ type: 'feature.delete', target: feature(1) });
      await tx.stage({ type: 'attribute.update', target: feature(1), set: { name: 'stale' } });
    }),
  ).rejects.toThrow();
  expect(publish).not.toHaveBeenCalled();
  expect(w.history.canUndo()).toBe(false);
  expect(read()).toEqual(prior);
  expect(w.features.ids(target).items).toEqual(['f0', 'f1']);
});
