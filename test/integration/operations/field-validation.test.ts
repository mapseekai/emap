import { it, expect, vi, onTestFinished } from 'vitest';
import { createWorkspace } from '../../../src';
import { analysisPreset } from '../../../src/runtime/plugins/analysis';
import { historyPlugin } from '../../../src/runtime/plugins/editing/mutation';

async function setup() {
  const w = await createWorkspace({ preset: analysisPreset, plugins: [historyPlugin] });
  onTestFinished(() => w.dispose());
  const geometry = {
    type: 'Polygon',
    coordinates: [
      [
        [0, 0],
        [0, 2],
        [2, 2],
        [2, 0],
        [0, 0],
      ],
    ],
  };
  await w.addSource('blocks', {
    type: 'vector',
    data: {
      type: 'Feature',
      id: 1,
      geometry,
      properties: { district: 'north', 'C,D': 'mixed', '*': 'literal' },
    },
  });
  const layer = { sourceId: 'blocks', dataLayerId: w.getSource('blocks')!.getLayers()[0].id };
  await w.history.clear();
  const commit = vi.fn();
  w.on('commit', commit);
  return { w, layer, commit };
}
it.each([
  [],
  { key: 'group' },
  null,
  1,
  false,
  undefined,
  '',
  ' ',
  'missing',
  'district=west',
  'district,other',
  ['district'],
  ['district', null],
])(
  'rejects invalid fields for analysis and attribute writes before any publication %#',
  async (field) => {
    const { w, layer, commit } = await setup();
    const before = w.features.describe(layer);
    for (const op of ['features.sort', 'features.unique', 'layers.split']) {
      await expect(w.operations.runDynamic(op, { layer, field })).rejects.toThrow();
    }
    await expect(
      w.operations.runDynamic('geometry.dissolve', {
        input: { type: 'layer', ref: layer },
        options: { field },
      }),
    ).rejects.toThrow();
    expect(commit).not.toHaveBeenCalled();
    expect(w.features.describe(layer)).toEqual(before);
    expect(w.history.canUndo()).toBe(false);
    expect(w.getProperties({ ...layer, featureId: 1 })).toEqual({
      district: 'north',
      'C,D': 'mixed',
      '*': 'literal',
    });
  },
);

it.each(['*', 'C,D', 'district'])(
  'uses the literal field %s when splitting rows without parsing command arguments',
  async (field) => {
    const { w, layer, commit } = await setup();
    const copy = await w.operations.run('layers.split', { layer, field });
    expect(copy.layers).toHaveLength(1);
    expect(w.features.page(copy.layers[0]).items[0].properties).toEqual({
      district: 'north',
      'C,D': 'mixed',
      '*': 'literal',
    });
    expect(commit).toHaveBeenCalledOnce();
    expect(w.features.describe(layer).count).toBe(1);
    expect(await w.history.undoAsync()).toBe(true);
    expect(w.getSource(copy.sourceId)).toBeUndefined();
  },
);

it.each(['district', 'C,D', '*'] as const)(
  'runs native dissolve for a literal %s field through a private analysis output',
  async (field) => {
    const { w, layer, commit } = await setup();
    const output = await w.operations.run('geometry.dissolve', {
      input: { type: 'layer', ref: layer },
      options: { field },
    });
    expect(w.features.describe(output.layer)).toMatchObject({ count: 1, geometryType: 'polygon' });
    expect(w.features.page(output.layer).items[0].properties).toEqual({
      [field]: w.getProperties({ ...layer, featureId: 1 })[field],
    });
    expect(commit).toHaveBeenCalledOnce();
    expect(w.features.describe(layer).fields).toHaveLength(3);
  },
);
