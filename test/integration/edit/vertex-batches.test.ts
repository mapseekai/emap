import { expect, it, onTestFinished, vi } from 'vitest';
import { createWorkspace, editorPreset } from '../../../src';
import type { Change } from '../../../src/domain/edit/changes';
import type { XY } from '../../../src/domain/data/dataset';

const path = (coordinates: XY[]) => ({ type: 'LineString', coordinates });
const line: XY[] = [
  [0, 0],
  [1, 1],
  [2, 2],
  [3, 1],
  [4, 0],
];

async function draw(...geometries: object[]) {
  const w = await createWorkspace({ preset: editorPreset });
  onTestFinished(() => w.dispose());
  await w.addSource('sketch', {
    type: 'vector',
    data: {
      type: 'FeatureCollection',
      features: geometries.map((geometry, i) => ({
        type: 'Feature',
        id: i + 1,
        properties: { label: 'before' },
        geometry,
      })),
    },
  });
  await w.history.clear();
  const ref = { sourceId: 'sketch', dataLayerId: w.getSource('sketch')!.getLayers()[0].id };
  const row = (featureId: number) => ({ ...ref, featureId });
  const vertex = (offset: number, id = 1) =>
    w.topology.vertex(w.topology.parts(row(id))[0][0], offset);
  const read = () => w.features.page(ref, { geometry: true }).items.map((item) => item.geometry);
  const apply = (...changes: Change[]) =>
    w.mutation.apply({ base: [w.mutation.snapshot(ref)], changes });
  return { w, row, read, apply, vertex };
}

it('uses original forward offsets across shared, reversed and later arcs in a single publication', async () => {
  const { w, row, read, apply, vertex } = await draw(
    path(line),
    path(line.toReversed()),
    path([
      [7, 0],
      [8, 1],
      [9, 0],
    ]),
  );
  const before = read();
  const stale = vertex(1);
  const result = await apply(
    { type: 'vertex.insert', target: vertex(0), coordinate: [0.5, 1] },
    { type: 'attribute.update', target: row(2), set: { label: 'after' } },
    { type: 'vertex.delete', target: vertex(3, 2) },
    { type: 'vertex.move', target: vertex(3), coordinate: [3, 4] },
    { type: 'vertex.insert', target: vertex(2), coordinate: [2.5, 3] },
    { type: 'vertex.delete', target: vertex(1, 3) },
  );
  expect(result.changed).toBe(true);
  const edited: XY[] = [
    [0, 0],
    [0.5, 1],
    [2, 2],
    [2.5, 3],
    [3, 4],
    [4, 0],
  ];
  expect(read()).toEqual([
    path(edited),
    path(edited.toReversed()),
    path([
      [7, 0],
      [9, 0],
    ]),
  ]);
  expect(w.features.bounds(row(2))).toEqual([0, 0, 4, 4]);
  expect(w.features.bounds(row(3))).toEqual([7, 0, 9, 0]);
  expect(w.getProperties(row(2))).toEqual({ label: 'after' });
  expect(() => w.topology.inspect(stale)).toThrow();
  expect(w.topology.inspect(vertex(3)).owners).toEqual([row(1), row(2)]);
  const after = read();
  expect(await w.history.undoAsync()).toBe(true);
  expect(w.history.canUndo()).toBe(false);
  expect(read()).toEqual(before);
  expect(w.getProperties(row(2))).toEqual({ label: 'before' });
  expect(await w.history.redoAsync()).toBe(true);
  expect(read()).toEqual(after);
});

it('rejects conflicting original addresses and collapsed output without publishing any edits', async () => {
  const { w, read, apply, vertex } = await draw(path(line));
  const before = read();
  const removal = { type: 'vertex.delete', target: vertex(1) } as const;
  await expect(
    apply({ type: 'vertex.move', target: vertex(1), coordinate: [1, 1] }, removal),
  ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  for (const conflict of [
    removal,
    { type: 'vertex.move', target: vertex(1), coordinate: [1, 3] },
    { type: 'vertex.insert', target: vertex(1), coordinate: [1, 3] },
    { type: 'vertex.insert', target: vertex(0), coordinate: [2, 2] },
  ] satisfies Change[]) {
    await expect(apply(removal, conflict)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(read()).toEqual(before);
    expect(w.history.canUndo()).toBe(false);
  }
  const tx = w.mutation.begin();
  await tx.stage(removal);
  await expect(tx.stage({ type: 'vertex.delete', target: vertex(2) })).rejects.toMatchObject({
    code: 'VERSION_CONFLICT',
  });
  expect(read()).toEqual(before);
});

it('omits restored arcs and all their reverse owners from the published impact', async () => {
  const w = await createWorkspace({ preset: editorPreset });
  onTestFinished(() => w.dispose());
  const ids = ['forward', 'reverse', 'changed'];
  const later: XY[] = [
    [7, 0],
    [8, 1],
    [9, 0],
  ];
  await w.addSources(
    [line, line.toReversed(), later].map((coordinates, i) => ({
      id: ids[i],
      type: 'vector',
      data: { type: 'Feature', id: 1, properties: {}, geometry: path(coordinates) },
    })),
  );
  const row = (sourceId: string) => ({
    sourceId,
    dataLayerId: w.getSource(sourceId)!.getLayers()[0].id,
    featureId: 1,
  });
  const vertex = (id: string) =>
    w.topology.vertex(w.topology.parts(row(id))[0][0], id === 'reverse' ? 3 : 1);
  const start = w.topology.inspect(vertex('forward')).coordinate;
  expect(vertex('reverse')).toEqual(vertex('forward'));
  const result = await w.mutation.apply({
    base: [w.mutation.snapshot(row('forward'))],
    changes: [
      { type: 'vertex.move', target: vertex('forward'), coordinate: [1, 4] },
      { type: 'vertex.move', target: vertex('reverse'), coordinate: start },
      { type: 'vertex.move', target: vertex('changed'), coordinate: [8, 3] },
    ],
  });
  expect(result).toMatchObject({
    changed: true,
    result: {
      impact: {
        sourceIds: ['changed'],
        dataLayerIds: [row('changed').dataLayerId],
        features: [row('changed')],
      },
    },
  });
  const packed = await w.mutation.apply({
    base: [w.mutation.snapshot(row('changed'))],
    changes: [
      { type: 'vertex.insert', target: { ...vertex('forward'), offset: 0 }, coordinate: [1, 1] },
      { type: 'vertex.delete', target: vertex('reverse') },
      { type: 'vertex.delete', target: vertex('changed') },
    ],
  });
  expect(packed).toMatchObject({
    changed: true,
    result: { impact: { sourceIds: ['changed'], features: [row('changed')] } },
  });
  expect(w.topology.inspect(vertex('forward')).coordinate).toEqual(start);
});

it('drops restored geometry rows in the same layer while retaining independent property updates', async () => {
  const second: XY[] = [
    [7, 0],
    [8, 1],
    [9, 0],
  ];
  const { w, row, apply, vertex } = await draw(path(line), path(line.toReversed()), path(second));
  const result = await apply(
    { type: 'vertex.move', target: vertex(1), coordinate: [1, 4] },
    { type: 'attribute.update', target: row(1), set: { label: 'kept' } },
    { type: 'vertex.move', target: vertex(1), coordinate: [1, 1] },
    { type: 'vertex.move', target: vertex(1, 3), coordinate: [8, 3] },
  );
  expect(result).toMatchObject({
    changed: true,
    result: { impact: { features: [row(1), row(3)] } },
  });
  expect(w.getProperties(row(1))).toEqual({ label: 'kept' });
  expect(w.features.bounds(row(3))).toEqual([7, 0, 9, 3]);
});

it('rejects unauthorized edits touching a shared endpoint even when its coordinate would be restored', async () => {
  const w = await createWorkspace({ preset: editorPreset });
  onTestFinished(() => w.dispose());
  await w.addSources([
    { id: 'a', type: 'vector', data: path(line) },
    {
      id: 'b',
      type: 'vector',
      readOnly: true,
      data: path([
        [4, 0],
        [7, 1],
      ]),
    },
  ]);
  const a = { sourceId: 'a', dataLayerId: w.getSource('a')!.getLayers()[0].id };
  const target = w.topology.inspect(
    w.topology.vertex(w.topology.parts({ ...a, featureId: w.features.ids(a).items[0] })[0][0], 4),
  ).node!;
  const snapshot = w.mutation.snapshot(a);
  await expect(
    w.mutation.apply({
      base: [snapshot],
      changes: [
        { type: 'node.move', target, coordinate: [4, 3] },
        { type: 'node.move', target, coordinate: [4, 0] },
      ],
    }),
  ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(w.mutation.snapshot(a)).toEqual(snapshot);
});

it.each([false, true])(
  'checks final neighbors when a move overlaps a deleted vertex (move first %s)',
  async (moveFirst) => {
    const { w, read, apply, vertex } = await draw(path(line), path(line.toReversed()));
    const remove = { type: 'vertex.delete', target: vertex(2) } as const;
    const move: Change = { type: 'vertex.move', target: vertex(1), coordinate: [2, 2] };
    const before = read();
    const collapse: Change = { ...move, coordinate: [3, 1] };
    await expect(
      apply(...(moveFirst ? [collapse, remove] : [remove, collapse])),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(read()).toEqual(before);
    await apply(...(moveFirst ? [move, remove] : [remove, move]));
    const edited: XY[] = [
      [0, 0],
      [2, 2],
      [3, 1],
      [4, 0],
    ];
    expect(read()).toEqual([path(edited), path(edited.toReversed())]);
    expect(await w.history.undoAsync()).toBe(true);
    expect(read()).toEqual(before);
  },
);

it('validates every moved arc at a shared node, including the neighbor with no resize', async () => {
  const { w, read, apply, vertex } = await draw(
    path(line),
    path([
      [4, 0],
      [5, 2],
      [6, 1],
    ]),
  );
  const node = w.topology.inspect(vertex(4)).node!;
  const before = read();
  await expect(
    apply(
      { type: 'vertex.delete', target: vertex(1) },
      { type: 'node.move', target: node, coordinate: [5, 2] },
    ),
  ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  expect(read()).toEqual(before);
  expect(w.history.canUndo()).toBe(false);
  await apply(
    { type: 'node.move', target: node, coordinate: [3, 1] },
    { type: 'vertex.delete', target: vertex(3) },
  );
  expect(read()).toEqual([
    path([
      [0, 0],
      [1, 1],
      [2, 2],
      [3, 1],
    ]),
    path([
      [3, 1],
      [5, 2],
      [6, 1],
    ]),
  ]);
});

it('validates the final ring and keeps both copies of its seam linked after resizes', async () => {
  const ring: XY[] = [
    [0, 0],
    [0, 4],
    [4, 4],
    [4, 0],
    [0, 0],
  ];
  const { w, read, apply, vertex } = await draw({ type: 'Polygon', coordinates: [ring] });
  const before = read();
  await expect(
    apply(
      { type: 'vertex.delete', target: vertex(1) },
      { type: 'vertex.delete', target: vertex(2) },
    ),
  ).rejects.toThrow();
  expect(read()).toEqual(before);
  await apply(
    { type: 'vertex.insert', target: vertex(1), coordinate: [2, 5] },
    { type: 'vertex.delete', target: vertex(3) },
  );
  await apply({ type: 'vertex.move', target: vertex(0), coordinate: [-1, 0] });
  expect(read()).toEqual([
    {
      type: 'Polygon',
      coordinates: [
        [
          [-1, 0],
          [4, 4],
          [2, 5],
          [0, 4],
          [-1, 0],
        ],
      ],
    },
  ]);
  expect(w.history.canUndo()).toBe(true);
});

it('keeps private repeated writes invisible during staging, cancellation and lost races', async () => {
  const { w, row, read, apply, vertex } = await draw(path(line));
  const before = read();
  const target = vertex(1);
  const draft = w.mutation.begin();
  for (let i = 1; i < 10; i++) {
    await draft.stage({ type: 'vertex.move', target, coordinate: [1, -i] });
    expect(read()).toEqual(before);
    expect(w.features.bounds(row(1))).toEqual([0, 0, 4, 2]);
  }
  draft.rollback();
  expect(w.history.canUndo()).toBe(false);
  const other = w.mutation.begin();
  await other.stage({ type: 'vertex.move', target, coordinate: [1, 5] });
  await other.stage({ type: 'vertex.move', target, coordinate: [1, 6] });
  await apply({ type: 'vertex.move', target, coordinate: [1, -2] });
  await expect(other.commit()).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  expect(w.topology.inspect(target).coordinate).toEqual([1, -2]);
  expect(await w.history.undoAsync()).toBe(true);
  expect(read()).toEqual(before);
  const cancelled = await apply(
    { type: 'vertex.move', target, coordinate: [1, 5] },
    { type: 'vertex.move', target, coordinate: [1, 1] },
  );
  expect(cancelled.changed).toBe(false);
  expect(w.history.canUndo()).toBe(false);
});

it('preserves stale address checks after joining nodes and after geometry-dependent operations', async () => {
  const { w, row, read, apply, vertex } = await draw(
    path(line),
    path([
      [7, 0],
      [9, 0],
    ]),
  );
  const before = read();
  const node = w.topology.inspect(vertex(4)).node!;
  const edit = { type: 'vertex.delete', target: vertex(2) } as const;
  await expect(
    apply(
      { type: 'vertex.insert', target: vertex(1), coordinate: [1.5, 2] },
      { type: 'node.move', target: node, coordinate: [7, 0] },
      edit,
    ),
  ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  await expect(
    apply(
      edit,
      { type: 'feature.translate', target: row(1), ids: [2], delta: [2, 1] },
      { type: 'vertex.move', target: vertex(3), coordinate: [4, 3] },
    ),
  ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  expect(read()).toEqual(before);
  expect(w.history.canUndo()).toBe(false);
});

it('checks every owner of each resized arc before a mixed-source batch can publish', async () => {
  const w = await createWorkspace({ preset: editorPreset });
  onTestFinished(() => w.dispose());
  const paths: XY[][] = [
    line,
    [
      [7, 0],
      [8, 1],
      [9, 0],
    ],
  ];
  await w.addSources([
    {
      id: 'draft',
      type: 'vector',
      data: {
        type: 'FeatureCollection',
        features: paths.map((coordinates, i) => ({
          type: 'Feature',
          id: i + 1,
          properties: {},
          geometry: path(coordinates),
        })),
      },
    },
    { id: 'survey', type: 'vector', readOnly: true, data: path(line.toReversed()) },
  ]);
  await w.history.clear();
  const ref = { sourceId: 'draft', dataLayerId: w.getSource('draft')!.getLayers()[0].id };
  const vertex = (featureId: number) =>
    w.topology.vertex(w.topology.parts({ ...ref, featureId })[0][0], 1);
  const shared = vertex(1);
  expect(
    w.topology
      .inspect(shared)
      .owners.map((owner) => owner.sourceId)
      .sort(),
  ).toEqual(['draft', 'survey']);
  const base = w.mutation.snapshot(ref);
  await expect(
    w.mutation.apply({
      base: [base],
      changes: [
        { type: 'vertex.insert', target: vertex(2), coordinate: [8.5, 3] },
        { type: 'vertex.delete', target: shared },
      ],
    }),
  ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(w.mutation.snapshot(ref)).toEqual(base);
  expect(w.topology.inspect(shared).coordinate).toEqual([1, 1]);
  expect(w.history.canUndo()).toBe(false);
});

it('rolls back a returned failure after successful staging', async () => {
  const { w, row } = await draw(path(line));
  const target = row(1);
  const before = w.features.snapshot(target);
  const commits = vi.fn();
  w.on('commit', commits);
  const error = new Error('failed operation');
  await expect(
    w.mutation.transaction(async (tx) => {
      await tx.stage({ type: 'attribute.update', target, set: { label: 'aborted' } });
      return { ok: false, error };
    }),
  ).rejects.toBe(error);
  expect(w.features.snapshot(target)).toEqual(before);
  expect(w.getProperties(target).label).toBe('before');
  expect(w.history.canUndo()).toBe(false);
  expect(commits).not.toHaveBeenCalled();
});

it.each(['vertex.insert', 'vertex.delete'] as const)(
  'reserves the entire repack before copying %s',
  async (type) => {
    const { w, vertex } = await draw(path(Array.from({ length: 66000 }, (_, i) => [i / 1000, 1])));
    const target = vertex(1);
    const change =
      type === 'vertex.insert' ? { type, target, coordinate: [0.0015, 2] as XY } : { type, target };
    const { memory } = w.ctx.workspaceData.catalog;
    const before = memory.stats.used;
    const release = memory.claim('worker', memory.limit - before - 1024);
    const set = vi.spyOn(Float64Array.prototype, 'set');
    try {
      const tx = w.mutation.begin();
      try {
        await expect(tx.stage(change)).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
        expect(set.mock.calls.some(([input]) => input.length > 60000)).toBe(false);
      } finally {
        tx.rollback();
      }
    } finally {
      set.mockRestore();
      release();
    }
    expect(memory.stats.used).toBe(before);
    const tx = w.mutation.begin();
    await tx.stage(change);
    expect(memory.stats.owners.message).toBe(
      (66000 + (type === 'vertex.insert' ? 1 : -1)) * 16 + 40,
    );
    tx.rollback();
    expect(memory.stats.owners.message).toBe(0);
    expect(w.history.canUndo()).toBe(false);
  },
);
