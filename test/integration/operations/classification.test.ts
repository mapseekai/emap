import { expect, it, onTestFinished, vi } from 'vitest';
import { createWorkspace } from '../../../src';
import { analysisPreset } from '../../../src/runtime/plugins/analysis';
import { historyPlugin } from '../../../src/runtime/plugins/editing/mutation';

async function sample(values: readonly (string | number | boolean | null)[]) {
  const w = await createWorkspace({ preset: analysisPreset, plugins: [historyPlugin] });
  onTestFinished(() => w.dispose());
  await w.addSource('regions', {
    type: 'vector',
    data: {
      type: 'FeatureCollection',
      features: values.map((measure, i) => ({
        type: 'Feature',
        id: 'p' + i,
        properties: { measure },
        geometry: { type: 'Point', coordinates: [i % 20, 0] },
      })),
    },
  });
  const target = { sourceId: 'regions', dataLayerId: w.getSource('regions')!.getLayers()[0].id };
  const observations = () => w.features.page(target).items.map((row) => row.properties);
  await w.history.clear();
  const commit = vi.fn();
  w.on('commit', commit);
  return { w, layer: target, commit, observations, ops: w.operations };
}
it.each(['equal-interval', 'nice', 'quantile'] as const)(
  'uses explicit boundaries in %s, puts equality in the higher bucket and writes an inverted ramp in one edit',
  async (method) => {
    const { w, layer, commit, ops, observations } = await sample([null, 0, 4, 5, 9, 10, 99]);
    const before = observations();
    const colors = ['red', 'blue', 'tan'];
    const breaks = [5, 10];
    const { commit: change, classification } = await ops.run('features.classify', {
      layer,
      field: 'measure',
      method,
      colors,
      breaks,
      saveAs: 'paint',
      nullValue: 'blank',
      invert: true,
    });
    expect(change.changed).toBe(true);
    expect(classification).toEqual({
      kind: 'sequential',
      method,
      colors: ['tan', 'blue', 'red'],
      breaks: [5, 10],
      counts: [2, 2, 2],
      nullColor: 'blank',
      nullCount: 1,
      featureCount: 7,
      saveAs: 'paint',
    });
    expect(observations().map((record) => record?.paint)).toEqual([
      'blank',
      'tan',
      'tan',
      'blue',
      'blue',
      'red',
      'red',
    ]);
    expect(colors).toEqual(['red', 'blue', 'tan']);
    expect(breaks).toEqual([5, 10]);
    colors.fill('changed');
    breaks.fill(23);
    expect(classification.colors).toEqual(['tan', 'blue', 'red']);
    expect(commit).toHaveBeenCalledOnce();
    expect(await w.history.undoAsync()).toBe(true);
    expect(observations()).toStrictEqual(before);
    expect(w.history.canUndo()).toBe(false);
    expect(await w.history.redoAsync()).toBe(true);
    expect(observations()[4]?.paint).toEqual('blue');
  },
);
it.each([
  ['quantile', [1, 2, 3, 4, 5, 6, 7, 8], [2, 4, 6], [1, 2, 2, 3]],
  ['equal-interval', [0, 25, 50, 75, 100], [25, 50, 75], [1, 1, 1, 2]],
  ['nice', [0, 7, 24, 52, 96], [25, 50, 75], [3, 0, 1, 1]],
  ['quantile', [5, 5, 5, 5], [5, 5, 5], [0, 0, 0, 4]],
  ['nice', [7, 7], [7, 7, 7], [0, 0, 0, 2]],
  ['equal-interval', [-3, -1, 0, 1, 5], [-1, 1, 3], [1, 2, 1, 1]],
] as const)(
  'returns usable break data for %s even with ties or constant samples %#',
  async (method, values, expected, counts) => {
    const { ops, layer, observations } = await sample(values);
    const colors = ['one', 'two', 'three', 'four'];
    const { classification: legend } = await ops.run('features.classify', {
      layer,
      field: 'measure',
      method,
      colors,
    });
    expect(legend).toMatchObject({
      kind: 'sequential',
      method,
      breaks: expected,
      colors,
      saveAs: 'fill',
      counts,
    });
    expect(legend.counts.reduce((sum, n) => sum + n, legend.nullCount)).toBe(values.length);
    const actual = observations().map((row) => row?.fill);
    expect(colors.map((color) => actual.filter((cell) => cell === color).length)).toEqual(counts);
  },
);
it('keeps typed categories distinct, tracks missing and unknown separately and reverses the actual applied palette', async () => {
  const { ops, layer, observations } = await sample([0, '0', null, 0, 'other', false, '', false]);
  const { classification: legend } = await ops.run('features.classify', {
    layer,
    field: 'measure',
    method: 'categorical',
    categories: ['0', 0, false, ''],
    colors: ['a', 'b', 'c', 'd'],
    nullValue: 'missing',
    otherColor: 'other',
    invert: true,
  });
  expect(legend).toEqual({
    kind: 'categorical',
    categories: ['0', 0, false, ''],
    colors: ['d', 'c', 'b', 'a'],
    nullColor: 'missing',
    otherColor: 'other',
    counts: [1, 2, 2, 1],
    otherCount: 1,
    nullCount: 1,
    featureCount: 8,
    saveAs: 'fill',
  });
  expect(observations().map((record) => record?.fill)).toStrictEqual([
    'c',
    'd',
    'missing',
    'c',
    'other',
    'b',
    'a',
    'b',
  ]);
});
it('inherits category order from first appearance and uses the configured missing fallback for other values', async () => {
  const { ops, layer, observations } = await sample([null, 'A', 'B', 'B', 'A', 'Z']);
  const { classification } = await ops.run('features.classify', {
    layer,
    field: 'measure',
    method: 'categorical',
    colors: ['1', '2', '3'],
  });
  expect(classification).toMatchObject({
    categories: ['A', 'B', 'Z'],
    counts: [2, 2, 1],
    nullCount: 1,
    otherCount: 0,
  });
  const { classification: again } = await ops.run('features.classify', {
    layer,
    field: 'measure',
    method: 'categorical',
    categories: ['A'],
    colors: ['blue'],
    nullValue: 'grey',
  });
  expect(again).toMatchObject({
    categories: ['A'],
    counts: [2],
    otherColor: 'grey',
    otherCount: 3,
    nullCount: 1,
  });
  expect(observations().map((row) => row?.fill)).toEqual([
    'grey',
    'blue',
    'grey',
    'grey',
    'blue',
    'grey',
  ]);
});
it.each([[], [null, null], ['10', 11], [false, true]])(
  'refuses non-numeric sequential input %#',
  async (...values) => {
    const { layer, ops, commit } = await sample(values);
    await expect(
      ops.run('features.classify', {
        layer,
        field: 'measure',
        method: 'quantile',
        colors: ['a', 'b', 'c', 'd'],
      }),
    ).rejects.toThrow();
    expect(commit).not.toHaveBeenCalled();
  },
);

it.each([
  { colors: [] },
  { method: 'equal' },
  { method: 'categorical', categories: ['a', 'a'] },
  { method: 'categorical', categories: ['a'], classes: 1 },
  { classes: 0 },
  { classes: 1 },
  { classes: 2.5 },
  { classes: 65000 },
  { breaks: [2, 1] },
  { breaks: [0, 0] },
  { breaks: [0, NaN] },
  { breaks: [0, 1, Infinity] },
  { breaks: [2], classes: 4 },
  { breaks: [1, 2, 3, 4] },
  { breaks: '[1,2,3]' },
  { colors: ['a', 'b', 3, 'd'] },
  { field: 'unknown' },
  { method: 'nice', categories: ['a', 'b', 'c', 'd'] },
  { nullValue: 42 },
  { invert: 'yes' },
])('does not commit an invalid legend %#', async (extra) => {
  const { w, ops, layer, commit } = await sample([5, 6, 9]);
  await expect(
    ops.runDynamic('features.classify', {
      layer,
      field: 'measure',
      method: 'quantile',
      colors: ['a', 'b', 'c', 'd'],
      ...extra,
    }),
  ).rejects.toThrow();
  expect(commit).toHaveBeenCalledTimes(0);
  expect(w.history.canUndo()).toBe(false);
  expect(w.features.describe(layer).fields.map((field) => field.name)).toEqual(['measure']);
});
