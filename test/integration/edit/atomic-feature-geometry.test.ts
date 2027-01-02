import { createWorkspace, editorPreset } from '../../../src';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { Change } from '../../../src/domain/edit/changes';
import type { XY } from '../../../src/domain/data/dataset';
const point = (coordinates: number[]) => ({ type: 'Point', coordinates });
const ring: XY[] = [
  [0, 0],
  [0, 6],
  [6, 6],
  [6, 0],
  [0, 0],
];
async function setup(data: object) {
  const w = await createWorkspace({ preset: editorPreset });
  onTestFinished(() => w.dispose());
  await w.addSource('edit', { type: 'vector', data });
  const ref = { sourceId: 'edit', dataLayerId: w.getSource('edit')!.getLayers()[0].id };
  const row = (featureId: number) => ({ ...ref, featureId });
  const snapshot = () => w.features.describe(ref);
  const value = () =>
    w.features.page(ref, { geometry: true }).items.map((item) => ({
      id: item.feature.featureId,
      geo: item.geometry,
      row: item.properties,
    }));
  const apply = (...changes: Change[]) =>
    w.mutation.apply({ base: [w.mutation.snapshot(ref)], changes });
  await w.history.clear();
  const commit = vi.fn();
  w.on('commit', commit);
  return { w, ref, row, snapshot, value, apply, commit };
}
const one = (geometry: object) => ({
  type: 'Feature',
  id: 1,
  properties: { label: 'road' },
  geometry,
});
const group = (...geometry: object[]) => ({
  type: 'FeatureCollection',
  features: geometry.map((shape, index) => ({ ...one(shape), id: index + 1 })),
});

it.each([0, 1, 2, 3])(
  'moves the logical shell vertex %i once and keeps both copies of the ring seam closed after undo and redo',
  async (at) => {
    const { w, ref, row, value, apply, commit } = await setup(
      one({ type: 'Polygon', coordinates: [ring] }),
    );
    const before = value();
    const arcs = w.topology.parts(row(1))[0];
    const arc = arcs[0];
    const vertex = w.topology.vertex(arc, at);
    const original = w.topology.inspect(vertex).coordinate;
    const newPoint: XY = [original[0] === 0 ? -1 : 7, original[1] === 0 ? -1 : 7];
    await apply({ type: 'vertex.move', target: vertex, coordinate: newPoint });
    const edited = value();
    expect(w.features.snapshot(ref).revision).toBeGreaterThan(0);
    expect(edited[0].geo).toMatchObject({
      type: 'Polygon',
      coordinates: [expect.arrayContaining([newPoint])],
    });
    if (edited[0].geo?.type !== 'Polygon') throw new Error('Expected polygon');
    const path = edited[0].geo.coordinates[0];
    expect(path).toHaveLength(5);
    expect(path[0]).toEqual(path.at(-1));
    expect(path.some((pair) => pair[0] === original[0] && pair[1] === original[1])).toBe(false);
    expect(edited[0].row).toEqual({ label: 'road' });
    expect(commit).toHaveBeenCalledOnce();
    await w.history.undoAsync();
    expect(value()).toStrictEqual(before);
    await w.history.redoAsync();
    expect(value()).toStrictEqual(edited);
  },
);

it.each(['point', 'polyline', 'polygon'] as const)(
  'keeps other bounds and schema stable through a heterogeneous selection deleting %s rows and replaying it',
  async (geometry) => {
    const dataset = await setup(
      group(
        point([2, 1]),
        {
          type: 'LineString',
          coordinates: [
            [1, 0],
            [5, 0],
          ],
        },
        { type: 'Polygon', coordinates: [ring] },
      ),
    );
    const { w, commit } = dataset;
    const layers = w
      .getSource('edit')!
      .getLayers()
      .map((layer) => ({ sourceId: 'edit', dataLayerId: layer.id }));
    const target = layers.find((layer) => w.features.describe(layer).geometryType === geometry)!;
    const state = () =>
      layers.map((layer) =>
        w.features
          .page(layer, { geometry: true })
          .items.map((row) => [row.feature.featureId, row.geometry, row.properties]),
      );
    const prior = state();
    const before = layers.map((layer) => w.features.describe(layer));
    await w.mutation.apply({
      base: [w.mutation.snapshot(target)],
      changes: [
        {
          type: 'feature.delete',
          target: { ...target, featureId: w.features.ids(target).items[0] },
        },
      ],
    });
    const after = state();
    expect(after).toStrictEqual(prior.map((rows, i) => (layers[i] === target ? [] : rows)));
    for (const [index, layer] of layers.entries()) {
      const changed = w.features.describe(layer);
      expect(changed.fields).toEqual(before[index].fields);
      expect(changed.rowRevision - before[index].rowRevision).toBe(layer === target ? 1 : 0);
      expect(changed.attributeRevision - before[index].attributeRevision).toBe(
        layer === target ? 1 : 0,
      );
    }
    expect(commit).toHaveBeenCalledOnce();
    expect(await w.history.undoAsync()).toBe(true);
    expect(state()).toStrictEqual(prior);
    expect(await w.history.redoAsync()).toBe(true);
    expect(state()).toStrictEqual(after);
  },
);

it.each(['feature.translate', 'advanced', 'point.move'] as const)(
  'round trips repeated non-trivial decimal %s with stable snapshots and exact coordinate restoration',
  async (mode) => {
    const f = await setup(group(point([0.1, 0.2]), point([2, 4])));
    const { w, ref, row, value, apply, commit } = f;
    const start = value();
    const startSnapshot = w.features.snapshot(ref);
    const ids = w.features.ids(ref).items;
    let total = 0;
    for (const step of [0.127, 0.3333, -3.2222, 1.2, 1 / 3]) {
      if (mode === 'feature.translate')
        await apply({ type: mode, target: ref, ids: [1], delta: [step, 0] });
      else if (mode === 'advanced')
        await w.mutation.advanced({
          type: 'moveSelected',
          target: ref,
          featureIds: [1],
          delta: [step, 0],
        });
      else
        await apply({
          type: 'vertex.move',
          target: w.topology.point(row(1), 0),
          coordinate: [total + step + 0.1, 0.2],
        });
      total += step;
      expect(w.features.bounds(row(1))?.[0]).toBeCloseTo(0.1 + total, 12);
      expect(w.features.bounds(row(2))).toEqual([2, 4, 2, 4]);
      expect(w.features.ids(ref).items).toEqual(ids);
    }
    expect(commit).toHaveBeenCalledTimes(5);
    const final = value();
    for (let i = 0; i < 5; i++) expect(await w.history.undoAsync()).toBe(true);
    expect(value()).toStrictEqual(start);
    expect(w.history.canUndo()).toBe(false);
    expect(() => w.features.page(ref, { snapshot: startSnapshot })).toThrow();
    for (let i = 0; i < 5; i++) expect(await w.history.redoAsync()).toBe(true);
    expect(value()).toStrictEqual(final);
    expect(w.history.canRedo()).toBe(false);
  },
);

it.each(['remove', 'insert', 'move'] as const)(
  'publishes vertex %s only after validating a private shape and never mutates the prior vertex record',
  async (action) => {
    const line = {
      type: 'LineString',
      coordinates: [
        [1, 0],
        [2, 1],
        [3, 0],
      ],
    };
    const { w, row, value, apply, commit } = await setup(one(line));
    const target = w.topology.vertex(w.topology.parts(row(1))[0][0], 1);
    const previous = w.topology.inspect(target);
    const initial = value();
    const update: Change =
      action === 'remove'
        ? { type: 'vertex.delete', target }
        : action === 'insert'
          ? { type: 'vertex.insert', target, coordinate: [2.5, 0.1] }
          : { type: 'vertex.move', target, coordinate: [2, 2] };
    await apply(update);
    const expected =
      action === 'remove'
        ? [
            [1, 0],
            [3, 0],
          ]
        : action === 'insert'
          ? [
              [1, 0],
              [2, 1],
              [2.5, 0.1],
              [3, 0],
            ]
          : [
              [1, 0],
              [2, 2],
              [3, 0],
            ];
    expect(value()[0].geo).toEqual({ type: 'LineString', coordinates: expected });
    expect(previous.coordinate).toEqual([2, 1]);
    expect(previous.owners).toEqual([row(1)]);
    expect(commit).toHaveBeenCalledOnce();
    const edited = value();
    expect(await w.history.undoAsync()).toBe(true);
    expect(value()).toStrictEqual(initial);
    expect(await w.history.redoAsync()).toBe(true);
    expect(value()).toStrictEqual(edited);
  },
);

it.each(['insert', 'replace', 'translate', 'add field'] as const)(
  'discards a failed multi-step %s before changing shared references, history or indexes',
  async (action) => {
    const { w, row, ref, snapshot, apply, value, commit } = await setup(
      group(point([1, 1]), point([3, 4])),
    );
    const initial = value();
    const before = snapshot();
    const draft: Record<string, Change> = {
      insert: {
        type: 'feature.insert',
        target: ref,
        geometry: point([2, 5]),
        properties: { label: 'copy' },
      },
      replace: { type: 'feature.replace', target: row(1), geometry: point([7, 8]) },
      translate: { type: 'feature.translate', target: ref, ids: [1, 2], delta: [0.5, 8] },
      'add field': {
        type: 'field.add',
        target: ref,
        field: { type: 'string', name: 'optional', defaultValue: 'test' },
      },
    };
    await expect(
      apply(draft[action], { type: 'feature.delete', target: row(200) }),
    ).rejects.toThrow();
    expect(snapshot()).toStrictEqual(before);
    expect(value()).toStrictEqual(initial);
    expect(commit).not.toHaveBeenCalled();
    expect(w.history.canUndo()).toBe(false);
    expect(w.getSource(ref.sourceId)!.getBounds()).toEqual([1, 1, 3, 4]);
  },
);

it('uses typed defaults for newly inserted points and restores a sparse nullable row after an attribute-only change', async () => {
  const { w, ref, row, apply, value } = await setup(one(point([1, 2])));
  await apply(
    {
      type: 'field.add',
      target: ref,
      field: { name: 'flag', type: 'boolean', nullable: false, defaultValue: false },
    },
    {
      type: 'field.add',
      target: ref,
      field: { name: 'count', type: 'int32', nullable: true, defaultValue: 0 },
    },
  );
  const schema = w.features.describe(ref).fields;
  const before = value();
  await apply({
    type: 'feature.insert',
    target: ref,
    geometry: point([3, 2]),
    properties: { label: 'other' },
  });
  expect(value()[1].row).toStrictEqual({ label: 'other', flag: false, count: 0 });
  await w.attributes.update(row(1), { count: null });
  expect(w.getProperties(row(1))).toStrictEqual({ label: 'road', flag: false, count: null });
  await w.history.undoAsync();
  expect(w.getProperties(row(1))).toStrictEqual(before[0].row);
  await w.history.undoAsync();
  expect(value()).toStrictEqual(before);
  expect(w.features.describe(ref).fields).toStrictEqual(schema);
  await w.history.redoAsync();
  expect(value()[1].row).toEqual({ label: 'other', flag: false, count: 0 });
});
