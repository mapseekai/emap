import { expect, it, onTestFinished, vi } from 'vitest';
import { createWorkspace } from '../../../src';
import { analysisPreset } from '../../../src/runtime/plugins/analysis';
import { historyPlugin } from '../../../src/runtime/plugins/editing/mutation';
import type { RowScalar } from '../../../src/domain/operations/attributes';
const square = (x: number, y = 0, width = 1, height = 1) => [
  [x, y],
  [x + width, y],
  [x + width, y + height],
  [x, y + height],
  [x, y],
];
async function fixture(
  labels: readonly RowScalar[],
  options: { weights?: readonly (number | null)[]; rings?: readonly number[][][][] } = {},
) {
  const w = await createWorkspace({ preset: analysisPreset, plugins: [historyPlugin] });
  onTestFinished(() => w.dispose());
  await w.addSource('areas', {
    type: 'vector',
    data: {
      type: 'FeatureCollection',
      features: labels.map((landUse, index) => ({
        type: 'Feature',
        id: 'block-' + index,
        properties: { landUse, weight: options.weights?.[index] ?? 1, row: index },
        geometry: { type: 'Polygon', coordinates: options.rings?.[index] ?? [square(index)] },
      })),
    },
  });
  const layer = { sourceId: 'areas', dataLayerId: w.getSource('areas')!.getLayers()[0].id };
  const read = () => w.features.page(layer, { geometry: true }).items;
  const before = read();
  const values = () => read().map((record) => record.properties?.landUse);
  await w.history.clear();
  const commit = vi.fn();
  w.on('commit', commit);
  return { w, ops: w.operations, layer, values, commit, before, read };
}
it.each(['wetlands', 0, false] as const)(
  'propagates %s across multiple fronts but never through a corner-only neighbor or disconnected ring',
  async (label) => {
    const input = [label, null, null, null, null, null, null];
    const { w, ops, read, before, values, commit, layer } = await fixture(input, {
      rings: [...[0, 1, 2, 3, 4].map((index) => [square(index)]), [square(5, 1)], [square(60, 0)]],
    });
    const snapshot = w.features.describe(layer);
    const original = w.topology
      .parts({ ...layer, featureId: 'block-1' })
      .flat()
      .map((arc) => w.topology.owners(arc));
    const options = { layer, field: 'landUse' };
    const { changed } = await ops.run('fields.fill', options);
    expect(changed).toBe(true);
    expect(values()).toStrictEqual([label, label, label, label, label, null, null]);
    const after = w.features.describe(layer);
    expect(after.attributeRevision).toBe(snapshot.attributeRevision + 1);
    expect(after.rowRevision).toBe(snapshot.rowRevision);
    expect(after.snapshot.geometryRevision).toBe(snapshot.snapshot.geometryRevision);
    expect(after.snapshot.topologyRevision).toBe(snapshot.snapshot.topologyRevision);
    expect(
      w.topology
        .parts({ ...layer, featureId: 'block-1' })
        .flat()
        .map((arc) => w.topology.owners(arc)),
    ).toEqual(original);
    expect(read().map((row) => row.geometry)).toEqual(before.map((row) => row.geometry));
    expect(commit).toHaveBeenCalledOnce();
    expect(await ops.run('fields.fill', options)).toEqual({ changed: false });
    expect(commit).toHaveBeenCalledOnce();
    expect(await w.history.undoAsync()).toBe(true);
    expect(w.history.canUndo()).toBe(false);
    expect(values()).toStrictEqual(input);
    await w.history.redoAsync();
    expect(values()).toStrictEqual([label, label, label, label, label, null, null]);
  },
);

it('picks the longest shared boundary across a multipolygon using full detail and leaves disconnected flags unchanged', async () => {
  const data = await fixture(['north', null, 'west', 'north'], {
    rings: [[square(0, 2, 4, 2)], [square(0, 0, 4, 2)], [square(-1, 0, 1, 2)], [square(10, 0)]],
  });
  const { ops, layer, values, w } = data;
  await ops.run('fields.fill', { layer, field: 'landUse' });
  expect(values()).toEqual(['north', 'north', 'west', 'north']);
  await w.history.undoAsync();
  expect(values()).toEqual(['north', null, 'west', 'north']);
});
it('considers the entire owner of a label before selecting the heaviest island', async () => {
  const { w, layer, ops, values } = await fixture(['a', 'a', 'b', 'b', 'a'], {
    weights: [1, 1, 3, 5, 9],
  });
  await ops.run('fields.fill', {
    layer,
    field: 'landUse',
    contiguous: true,
    weightField: 'weight',
  });
  expect(values()).toEqual(['b', 'b', 'b', 'b', 'a']);
  await w.history.undoAsync();
  expect(values()).toEqual(['a', 'a', 'b', 'b', 'a']);
  await ops.run('fields.fill', { layer, field: 'landUse', contiguous: true });
  expect(values()).toEqual(['a', 'a', 'b', 'b', 'b']);
});

it('uses aggregate geometric area for disconnected regions of the same label and preserves numeric labels', async () => {
  const { ops, layer, values } = await fixture([0, 0, 12, 0], {
    rings: [[square(0)], [square(1)], [square(2)], [square(3, 0, 3)]],
  });
  await ops.run('fields.fill', { layer, field: 'landUse', contiguous: true });
  expect(values()).toEqual([12, 12, 12, 0]);
});
it.each([
  ['A', 'A'],
  [null, null],
  ['', ''],
  [false, false],
  [1, 2, 3],
])('does not fabricate an edit in a settled or seedless component %#', async (...labels) => {
  const { w, ops, layer, values, commit } = await fixture(labels);
  expect(await ops.run('fields.fill', { layer, field: 'landUse' })).toEqual({ changed: false });
  expect(values()).toEqual(labels);
  expect(commit).not.toHaveBeenCalled();
  expect(w.history.canUndo()).toBe(false);
});

it.each([
  { weightField: 'missing' },
  { weightField: 'landUse', contiguous: true },
  { field: 'unknown' },
  { field: ' ' },
  { contiguous: 'yes' },
  { weightField: 7 },
  { weightField: 'weight', contiguous: false },
])('rejects invalid edge-fill constraints without publication %#', async (extra) => {
  const { ops, layer, w, values, commit } = await fixture(['a', null, 'b']);
  await expect(
    ops.runDynamic('fields.fill', { layer, field: 'landUse', ...extra }),
  ).rejects.toThrow();
  expect(values()).toEqual(['a', null, 'b']);
  expect(commit).not.toHaveBeenCalled();
  expect(w.history.canUndo()).toBe(false);
});
it('declines point and table layers at the planning boundary even with a valid field', async () => {
  const { w, ops } = await fixture(['a', 'b']);
  for (const type of ['table', 'vector'] as const) {
    const data =
      type === 'table'
        ? [{ landUse: 'name' }]
        : {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [3, 5] },
            properties: { landUse: 'name' },
          };
    await w.addSource(type, { type, data });
    const layer = { sourceId: type, dataLayerId: w.getSource(type)!.getLayers()[0].id };
    await expect(
      ops.plan({ id: 'fields.fill', input: { layer, field: 'landUse' } }),
    ).rejects.toThrow(/polygon/i);
  }
});
