import { createWorkspace } from '../../../src';
import { it, expect, vi, onTestFinished } from 'vitest';
import { analysisPreset } from '../../../src/runtime/plugins/analysis';
import { historyPlugin } from '../../../src/runtime/plugins/editing/mutation';
import type { WorkspaceOptions } from '../../../src/runtime/sdk/workspace';

const rows = [
  { code: 'A', value: 2, title: 'first' },
  { code: 'B', value: 5, title: 'other' },
  { code: 'A', value: 4, title: 'later' },
  { code: 'C', value: 77, title: 'unused' },
  { code: 'A', value: null, title: 'missing' },
];
async function setup(inline = false, auth?: WorkspaceOptions['authorize']) {
  const w = await createWorkspace({
    preset: analysisPreset,
    plugins: [historyPlugin],
    authorize: auth,
  });
  onTestFinished(() => w.dispose());
  await w.addSource('areas', {
    type: 'vector',
    data: {
      type: 'FeatureCollection',
      features: ['A', 'B', 'B', '?', null].map((group, index) => ({
        type: 'Feature',
        id: 7 + index,
        properties: { group, property: 'town' + index },
        geometry: { type: 'Point', coordinates: [index, 0] },
      })),
    },
  });
  const layer = { sourceId: 'areas', dataLayerId: w.getSource('areas')!.getLayers()[0].id };
  if (!inline)
    await w.addSource('lookup', { type: 'table', data: rows, readOnly: true }, { target: 'new' });
  const from = inline
    ? { rows }
    : { sourceId: 'lookup', dataLayerId: w.getSource('lookup')!.getLayers()[0].id };
  const keys = ['group', 'code'] as const;
  const arg = { layer, from, keys };
  const data = () => w.features.page(layer).items.map((item) => item.properties);
  const commit = vi.fn();
  await w.history.clear();
  w.on('commit', commit);
  return { w, layer, from, arg, data, commit, ops: w.operations };
}
it.each(['layer', 'inline'] as const)(
  'joins a %s table against stable keys in one schema and value edit, reports duplicates and retains target order',
  async (mode) => {
    const { ops, w, layer, arg, data, commit } = await setup(mode === 'inline');
    const options = {
      ...arg,
      prefix: 'joined_',
      where: ['not', ['is-null', ['get', 'value']]] as const,
    };
    const plan = await ops.plan({ id: 'fields.join', input: options });
    expect(plan.effects).toEqual(['read', 'edit']);
    expect(plan.sourceIds).toEqual(mode === 'layer' ? ['areas', 'lookup'] : ['areas']);
    expect(plan.writeSourceIds).toEqual(['areas']);
    expect(plan.writes).toHaveLength(1);
    expect(plan.snapshots).toHaveLength(mode === 'layer' ? 2 : 1);
    expect(plan.reads).toEqual(
      expect.arrayContaining(plan.snapshots!.map((ref) => 'dataset:' + ref.datasetId)),
    );
    const before = data();
    const result = await ops.run('fields.join', options);
    expect(result).toMatchObject({
      matched: 3,
      unmatchedIds: [10, 11],
      unusedRows: [2, 3, 4],
      commit: { changed: true },
    });
    expect(data()).toEqual(
      before.map((props, index) => ({
        ...props,
        joined_value: [2, 5, 5, null, null][index],
        joined_title: ['first', 'other', 'other', null, null][index],
      })),
    );
    expect(w.features.ids(layer).items).toEqual([7, 8, 9, 10, 11]);
    expect(w.features.describe(layer).fields.map((f) => f.name)).toEqual([
      'group',
      'property',
      'joined_value',
      'joined_title',
    ]);
    expect(commit).toHaveBeenCalledOnce();
    await w.history.undoAsync();
    expect(data()).toStrictEqual(before);
    expect(w.history.canUndo()).toBe(false);
    await w.history.redoAsync();
    expect(data()[2]).toMatchObject({ joined_value: 5, joined_title: 'other' });
  },
);

it.each(['count', 'sum', 'mean', 'min', 'max', 'first', 'last'] as const)(
  'aggregates duplicate donor rows with %s while ignoring missing values and protecting source cells',
  async (op) => {
    const { w, arg, ops, from, data } = await setup();
    const aggregate = { total: op === 'count' ? { op } : { op, field: 'value' } };
    const report = await ops.run('fields.join', { ...arg, fields: ['title'], aggregate });
    expect(report.unusedRows).toEqual([3]);
    expect(report.matched).toBe(3);
    expect(report.unmatchedIds).toEqual([10, 11]);
    const amount = { count: 3, sum: 6, mean: 3, min: 2, max: 4, first: 2, last: 4 }[op];
    expect(data().map((record) => record?.total)).toEqual([
      amount,
      op === 'count' ? 1 : 5,
      op === 'count' ? 1 : 5,
      op === 'count' ? 0 : null,
      op === 'count' ? 0 : null,
    ]);
    expect(data().map((record) => record?.title)).toEqual(['first', 'other', 'other', null, null]);
    if (!from.sourceId) throw new Error('Expected a layer ref');
    expect(w.features.page(from).items.map((row) => row.properties)).toEqual(rows);
    expect(await w.history.undoAsync()).toBe(true);
    expect(
      data().every((row) => !Object.hasOwn(row!, 'title') && !Object.hasOwn(row!, 'total')),
    ).toBe(true);
  },
);

it('compares typed join keys without coercion and does not confuse null with an empty string', async () => {
  const { w, ops } = await setup(true);
  const keys = [1, '1', false, '', null, 'constructor'];
  await w.addSource('keys', { type: 'table', data: keys.map((code) => ({ code })) });
  const layer = { sourceId: 'keys', dataLayerId: w.getSource('keys')!.getLayers()[0].id };
  const from = { rows: keys.map((name, id) => ({ name, id })) };
  const report = await ops.run('fields.join', {
    layer,
    from,
    keys: ['code', 'name'],
    fields: ['id'],
  });
  expect(report.matched).toBe(5);
  expect(report.unmatchedIds).toHaveLength(1);
  expect(report.unusedRows).toEqual([4]);
  expect(w.features.page(layer).items.map((item) => item.properties?.id)).toStrictEqual([
    0,
    1,
    2,
    3,
    null,
    5,
  ]);
});

it('presents right-side snapshots to the gate and catches a modification during host approval before writing', async () => {
  const { w, arg, from, data, commit, ops } = await setup(true);
  await w.addSource('left', { type: 'table', data: rows }, { target: 'new' });
  commit.mockClear();
  const key = { sourceId: 'left', dataLayerId: w.getSource('left')!.getLayers()[0].id };
  const observed = data();
  const pending = Promise.withResolvers<void>();
  const done = Promise.withResolvers<boolean>();
  const run = ops.execute(
    { id: 'fields.join', input: { ...arg, from: key } },
    {
      approve: async () => {
        pending.resolve();
        return done.promise;
      },
    },
  );
  const checked = expect(run).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  await pending.promise;
  await w.attributes.update({ ...key, featureId: w.features.ids(key).items[0] }, { title: 'wins' });
  done.resolve(true);
  await checked;
  expect(data()).toStrictEqual(observed);
  expect(commit).toHaveBeenCalledOnce();
  expect(from).toMatchObject({ rows });
});

it('aborts a read-only join companion without partial writes and permits retry under the same registration', async () => {
  let allow = true;
  const { w, arg, data, commit, ops } = await setup(
    false,
    (request) => request.action !== 'read' || !request.sourceIds?.includes('lookup') || allow,
  );
  const original = data();
  allow = false;
  await expect(ops.run('fields.join', arg)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(data()).toEqual(original);
  expect(commit).not.toHaveBeenCalled();
  allow = true;
  const controller = new AbortController();
  await expect(
    ops.execute(
      { id: 'fields.join', input: arg },
      {
        signal: controller.signal,
        approve: async () => {
          controller.abort();
          return true;
        },
      },
    ),
  ).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(data()).toStrictEqual(original);
  expect(commit).not.toHaveBeenCalled();
  expect(w.history.canUndo()).toBe(false);
  expect((await ops.run('fields.join', arg)).matched).toBe(3);
  expect(commit).toHaveBeenCalledOnce();
});

it.each([
  { keys: [] },
  { keys: ['key'] },
  { keys: ['group', 'unknown'] },
  { keys: ['key', 'code'] },
  { keys: ['group', 'code', 'x'] },
  { fields: ['unknown'] },
  { fields: ['title', 'title'] },
  { fields: [] },
  { prefix: 12 },
  { from: { rows: [{ code: 'A', name: { nested: true } }] } },
  { from: { rows: [] } },
  { from: { rows: [{ code: 'A' }], url: 'no' } },
  { aggregate: { quantity: { op: 'count', field: 'code' } } },
  { aggregate: { quantity: { op: 'avg', field: 'value' } } },
  { aggregate: { district: { op: 'sum', field: 'absent' } } },
  { aggregate: { district: { op: 'sum', field: 'title' } } },
  { aggregate: {} },
  { aggregate: { group: { op: 'count' } } },
  { aggregate: { value: { op: 'count' } }, fields: ['value'] },
  { aggregate: { property: { op: 'count' } } },
  { where: 'value > 2' },
  { from: { rows: [{ code: 'A', group: 'collision' }] } },
])(
  'rejects malformed joins and field collisions without publishing a partial key match %#',
  async (args) => {
    const { w, layer, ops, arg, data, commit } = await setup(true);
    const before = data();
    await expect(ops.runDynamic('fields.join', { ...arg, ...args })).rejects.toThrow();
    expect(commit).not.toHaveBeenCalled();
    expect(data()).toStrictEqual(before);
    expect(w.features.describe(layer).fields).toHaveLength(2);
    expect(w.history.canUndo()).toBe(false);
  },
);
