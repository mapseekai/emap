import { expect, it, vi, onTestFinished } from 'vitest';
import { createArcCollection } from '../../../src/domain/data/arcs';
import {
  createWorkspace,
  editorPreset,
  type CommitResult,
  type WorkspaceOptions,
  type Workspace,
} from '../../../src/index';

const item = (id: string, line?: number) => ({
  id,
  type: 'vector' as const,
  data: {
    type: 'Feature',
    id: 7,
    properties: { name: id },
    geometry:
      line === undefined
        ? { type: 'Point', coordinates: [1, 1] }
        : {
            type: 'LineString',
            coordinates: [
              [line, 0],
              [line + 1, 0],
            ],
          },
  },
});

async function setup(options: WorkspaceOptions = {}) {
  const w = await createWorkspace({ preset: editorPreset, ...options });
  onTestFinished(() => w.dispose());
  return w;
}

function ref(w: Workspace, sourceId = 'a') {
  return { sourceId, dataLayerId: w.getSource(sourceId)!.getLayers()[0].id, featureId: 7 };
}

it('does not publish changes when staged records, fields, names and coordinates return to the same value', async () => {
  const w = await setup();
  await w.addSource('a', item('a'));
  await w.history.clear();
  const a = ref(w);
  const previous = w.features.describe(a);
  const version = w.sources.getVersion('a');
  const listener = vi.fn();
  w.on('commit', listener);
  const vertex = w.topology.point(a, 0);
  const original = w.getSource('a')!.getLayers()[0].name;
  const result = await w.mutation.transaction(async (tx) => {
    await tx.stage({ type: 'layer.rename', target: a, name: 'renamed' });
    await tx.stage({
      type: 'field.add',
      target: a,
      field: { name: 'extra', type: 'string', defaultValue: 'x' },
    });
    await tx.stage({ type: 'attribute.update', target: a, set: { name: 'next' } });
    await tx.stage({ type: 'vertex.move', target: vertex, coordinate: [3, 4] });
    await tx.stage({ type: 'field.remove', target: a, name: 'extra' });
    await tx.stage({ type: 'vertex.move', target: vertex, coordinate: [1, 1] });
    await tx.stage({ type: 'attribute.update', target: a, set: { name: 'a' } });
    await tx.stage({ type: 'layer.rename', target: a, name: original });
  });
  expect(result.changed).toBe(false);
  expect(w.features.describe(a)).toEqual(previous);
  expect(w.sources.isCurrent(version)).toBe(true);
  expect(w.history.canUndo()).toBe(false);
  expect(listener).not.toHaveBeenCalled();
});

it('keeps caller metadata and mutations out of subsequent commit and history receipts', async () => {
  const w = await setup();
  await w.addSource('a', item('a'));
  const a = ref(w);
  const target = { ...a, internal: { secret: true } };
  const receipts: CommitResult[] = [];
  w.on('commit', (receipt) => {
    receipts.push(receipt);
    if (receipt.origin === 'undo' && typeof receipt.impact.features !== 'string')
      Object.assign(receipt.impact.features[0], { featureId: 42 });
  });
  const outcome = await w.attributes.update(target, { name: 'next' });
  if (!outcome.changed) throw new Error('Missing commit');
  expect(outcome.result.impact.features).toEqual([a]);
  expect(receipts[0].impact.features).toEqual([a]);
  Object.assign(outcome.result.impact.features[0], { featureId: 43 });
  target.featureId = 44;
  await w.history.undoAsync();
  await w.history.redoAsync();
  expect(receipts.map((r) => r.origin)).toEqual(['local', 'undo', 'redo']);
  expect(receipts[0].impact.features).toEqual([a]);
  expect(receipts[2].impact.features).toEqual([a]);
  expect(w.getProperties(a).name).toBe('next');
});

it('counts only net changes in a shared dataset receipt and in independent layer revisions', async () => {
  const w = await setup();
  await w.addSources([item('a'), item('b')]);
  const a = ref(w),
    b = ref(w, 'b');
  const previous = w.features.describe(a);
  const version = w.sources.getVersion('a');
  const first = { type: 'attribute.update' as const, target: a, set: { name: 'draft' } };
  const result = await w.mutation.apply({
    base: [previous.snapshot],
    changes: [
      first,
      { ...first, target: b },
      { ...first, set: { name: 'a' } },
      { ...first, target: b, set: { name: 'B' } },
    ],
  });
  if (!result.changed) throw new Error('Missing commit');
  expect(result.result.impact).toMatchObject({
    sourceIds: ['b'],
    dataLayerIds: [b.dataLayerId],
    features: [b],
    changed: ['attributes'],
  });
  expect(w.features.describe(a).attributeRevision).toBe(previous.attributeRevision);
  expect(w.features.describe(a).snapshot.revision).toBe(previous.snapshot.revision + 1);
  expect(w.sources.isCurrent(version)).toBe(true);
  await w.history.undoAsync();
  expect(w.features.describe(a).attributeRevision).toBe(previous.attributeRevision);
  expect(w.getProperties(b).name).toBe('b');
});
it.each(['feature.translate', 'feature.replace'] as const)(
  'refreshes a warm spatial index on %s, undo and redo',
  async (type) => {
    const w = await setup();
    await w.addSource('a', item('a'));
    const a = ref(w);
    const { catalog } = w.ctx.workspaceData;
    function matches() {
      const { dataset, layer } = catalog.state.layers.exact('a', a.dataLayerId);
      return catalog.index(dataset).search(layer, [10, 0, 12, 2]);
    }
    expect(matches()).toEqual([]);
    await w.mutation.apply({
      base: [w.features.snapshot(a)],
      changes: [
        type === 'feature.translate'
          ? { type, target: a, ids: [7], delta: [10, 0] }
          : { type, target: a, geometry: { type: 'Point', coordinates: [11, 1] } },
      ],
    });
    expect(matches()).toEqual([0]);
    await w.history.undoAsync();
    expect(matches()).toEqual([]);
    await w.history.redoAsync();
    expect(matches()).toEqual([0]);
  },
);

it('moves arc query bounds with translated features', async () => {
  const w = await setup();
  await w.addSource('a', item('a', 0));
  const a = ref(w);
  const { catalog } = w.ctx.workspaceData;
  function matches() {
    const { dataset } = catalog.state.layers.resolve('a');
    return catalog.index(dataset).searchArcs([10, 0, 11, 0]);
  }
  expect(matches()).toEqual([]);
  await w.mutation.apply({
    base: [w.features.snapshot(a)],
    changes: [{ type: 'feature.translate', target: a, ids: [7], delta: [10, 0] }],
  });
  expect(matches()).toEqual([0]);
  await w.history.undoAsync();
  expect(matches()).toEqual([]);
  await w.history.redoAsync();
  expect(matches()).toEqual([0]);
});

it.each([false, true])(
  'checks the new neighbor before merging endpoints with edit permission %s',
  async (allowed) => {
    const w = await setup({
      authorize: ({ action, sourceIds }) =>
        action !== 'edit' || allowed || !sourceIds?.includes('b'),
    });
    await w.addSources([item('a', 0), item('b', 3)]);
    const a = ref(w);
    const target = w.topology.vertex(w.topology.parts(a)[0][0], 1);
    const snapshot = w.features.snapshot(a);
    const result = w.mutation.apply({
      base: [snapshot],
      changes: [{ type: 'vertex.move', target, coordinate: [3, 0] }],
    });
    if (!allowed) {
      await expect(result).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      expect(w.features.snapshot(a)).toEqual(snapshot);
      expect(w.topology.inspect(target).owners).toHaveLength(1);
      return;
    }
    await expect(result).resolves.toMatchObject({ changed: true });
    expect(() => w.topology.inspect(target)).toThrow();
    expect(w.topology.inspect(w.topology.vertex(w.topology.parts(a)[0][0], 1)).owners).toHaveLength(
      2,
    );
  },
);

it('preserves the generation of existing records and releases only closed transactions on undo', async () => {
  const w = await setup({ authorize: () => true });
  await w.addSource('a', item('a'));
  const a = ref(w);
  const transaction = w.mutation.begin();
  await transaction.stage({ type: 'attribute.update', target: a, set: { name: 'draft' } });
  await expect(w.history.undoAsync()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
  transaction.rollback();
  await w.history.undoAsync();
  expect(w.crs).toBeUndefined();
  await w.invalidateAccess();
  expect(w.history.canRedo()).toBe(true);
  await w.history.redoAsync();
  expect(w.getProperties(a).name).toBe('a');
});

it('invalidates arc addresses on renumber, undo and redo without dirtying business data', async () => {
  const w = await setup();
  await w.addSource('a', {
    type: 'vector',
    data: {
      type: 'FeatureCollection',
      features: [item('a', 0).data, { ...item('a', 5).data, id: 8 }],
    },
  });
  await w.history.clear();
  const a = ref(w);
  const b = { ...a, featureId: 8 };
  const read = () => [a, b].map((row) => w.features.get(row, { geometry: true }));
  const original = read();
  const { catalog } = w.ctx.workspaceData;
  const { dataset, layer } = catalog.state.layers.exact(a.sourceId, a.dataLayerId);
  if (!dataset.arcs || layer.geometry_type !== 'polyline') throw new Error('Expected paths');
  const { xx, yy } = dataset.arcs;
  const swap = (axis: Float64Array) => Float64Array.of(axis[2], axis[3], axis[0], axis[1]);
  const arcs = createArcCollection(Uint32Array.of(2, 2), swap(xx), swap(yy));
  const arcIds = layer.shapes.arcIds.map((id) => id ^ 1);
  const layers = [{ ...layer, shapes: { ...layer.shapes, arcIds } }];
  const source = () => catalog.state.sources.get('a')!;
  const clean = source();
  expect(clean.snapshot.pendingWriteBack).toBeFalsy();
  for (const phase of ['apply', 'undo', 'redo']) {
    const { snapshot, ...before } = w.features.describe(a);
    const vertex = w.topology.vertex(w.topology.parts(a)[0][0], 0);
    if (phase === 'apply') {
      catalog.publish({
        base: catalog.state,
        origin: 'local',
        sourceIds: ['a'],
        dirtySourceIds: [],
        datasets: new Map([
          [dataset.id, { dataset: { ...dataset, arcs, layers }, changed: ['topology'] }],
        ]),
      });
    } else if (phase === 'undo') expect(await w.history.undoAsync()).toBe(true);
    else expect(await w.history.redoAsync()).toBe(true);
    expect(w.features.describe(a)).toEqual({
      ...before,
      snapshot: {
        ...snapshot,
        revision: snapshot.revision + 1,
        geometryRevision: snapshot.geometryRevision + 1,
        topologyRevision: snapshot.topologyRevision + 1,
      },
    });
    expect(() => w.topology.inspect(vertex)).toThrow();
    expect(read()).toEqual(
      original.map((row) => ({
        ...row,
        snapshot: { ...row.snapshot, revision: snapshot.revision + 1 },
      })),
    );
    expect(source().contentRevision).toBe(clean.contentRevision);
    expect(source().snapshot.pendingWriteBack).toBeFalsy();
  }
});

it('advances restored layer revisions without rolling back to a retired number', async () => {
  const w = await setup();
  await w.addSource('a', {
    type: 'vector',
    data: {
      type: 'FeatureCollection',
      features: [item('a').data, { ...item('a', 0).data, id: 8 }],
    },
  });
  const a = ref(w);
  await w.attributes.update(a, { name: '1' });
  let revision = w.features.describe(a).attributeRevision;
  await w.mutation.apply({
    base: [w.features.snapshot(a)],
    changes: [{ type: 'layer.delete', target: a }],
  });
  for (let i = 0; i < 3; i++) {
    await w.history.undoAsync();
    expect(w.features.describe(a).attributeRevision).toBeGreaterThan(revision);
    revision = w.features.describe(a).attributeRevision;
    await w.history.redoAsync();
  }
});
