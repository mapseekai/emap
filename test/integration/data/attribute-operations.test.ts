import { it, describe, expect, vi } from 'vitest';
import { createWorkspace, CRSDefinitions } from '../../../src';
import { analysisPreset } from '../../../src/runtime/plugins/analysis';
import { historyPlugin } from '../../../src/runtime/plugins/editing/mutation';
import type { SourceLayerRef } from '../../../src/domain/data/references';

const rows = [
  { group: 'b', value: 5 },
  { group: 'a', value: 1 },
  { group: 'b', value: 1 },
  { group: null, value: 3 },
];
async function fixture() {
  const w = await createWorkspace({
    crs: CRSDefinitions.WebMercator,
    preset: analysisPreset,
    plugins: [historyPlugin],
  });
  await w.addSource('a', {
    type: 'vector',
    crs: CRSDefinitions.WebMercator,
    name: 'Roads',
    data: {
      type: 'FeatureCollection',
      features: rows.map((properties, row) => ({
        type: 'Feature',
        id: row + 77,
        properties,
        geometry: {
          type: 'LineString',
          coordinates: [
            [row, 0],
            [row + 1, 0],
          ],
        },
      })),
    },
  });
  const layer: SourceLayerRef = { sourceId: 'a', dataLayerId: w.getSource('a')!.getLayers()[0].id };
  const listener = vi.fn();
  w.on('commit', listener);
  return { w, layer, listener, ops: w.operations };
}

describe('native metadata and row operations', () => {
  it('publishes one reversible metadata edit and one schema swap, retaining typed row alignment', async () => {
    const { w, layer, ops, listener } = await fixture();
    try {
      const outcome = await ops.run('layers.rename', { layer, name: 'Streets' });
      expect(w.features.describe(layer).name).toEqual('Streets');
      expect(outcome.changed && outcome.result.impact.changed).toEqual(['metadata']);
      expect(listener).toHaveBeenCalledOnce();
      await ops.run('layers.rename', { layer, name: 'Streets' });
      expect(listener).toHaveBeenCalledOnce();
      await expect(
        ops.run('fields.rename', { layer, fields: { value: 'group' } }),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      await ops.run('fields.rename', { layer, fields: { value: 'group', group: 'value' } });
      expect(listener).toHaveBeenCalledTimes(2);
      expect(Object.keys(w.getProperties({ ...layer, featureId: 77 })!)).toEqual([
        'value',
        'group',
      ]);
      expect(w.getProperties({ ...layer, featureId: 77 })).toEqual({ group: 5, value: 'b' });
      expect(w.features.describe(layer).fields.map((f) => f.name)).toEqual(['value', 'group']);
      expect(await w.history.undoAsync()).toBe(true);
      expect(w.getProperties({ ...layer, featureId: 77 })).toEqual(rows[0]);
      expect(await w.history.undoAsync()).toBe(true);
      expect(w.features.describe(layer).name).toBe('Roads');
    } finally {
      await w.dispose();
    }
  });
  it('sorts equal keys stably and retains the first identity of each group through undo', async () => {
    const { w, layer, ops, listener } = await fixture();
    try {
      await ops.run('features.sort', { layer, field: 'value' });
      expect(w.features.ids(layer).items).toEqual([78, 79, 80, 77]);
      expect(w.features.bounds({ ...layer, featureId: 77 })).toEqual([0, 0, 1, 0]);
      await ops.run('features.unique', { layer, field: 'group' });
      expect(w.features.ids(layer).items).toEqual([78, 79, 80]);
      expect(w.getProperties({ ...layer, featureId: 79 })).toEqual(rows[2]);
      expect(listener).toHaveBeenCalledTimes(2);
      expect(await w.history.undoAsync()).toBe(true);
      expect(w.features.ids(layer).items).toEqual([78, 79, 80, 77]);
      expect(await w.history.undoAsync()).toBe(true);
      expect(w.features.ids(layer).items).toEqual([77, 78, 79, 80]);
      expect(await w.history.redoAsync()).toBe(true);
      expect(w.features.ids(layer).items).toEqual([78, 79, 80, 77]);
    } finally {
      await w.dispose();
    }
  });
  it('publishes a split as one source with aligned independent layers and one undo', async () => {
    const { w, layer, ops, listener } = await fixture();
    try {
      const input = { layer, field: 'group' };
      const before = w.features.snapshot(layer);
      const result = await ops.run('layers.split', input);
      expect(listener).toHaveBeenCalledOnce();
      expect(result.receipt.impact.sourceIds).toEqual([result.sourceId]);
      expect(
        w
          .getSource(result.sourceId)
          ?.getLayers()
          .map((l) => l.name),
      ).toEqual(['b', 'a', 'null']);
      expect(result.layers.map((ref) => w.features.ids(ref).items)).toEqual([[77, 79], [78], [80]]);
      expect(w.features.bounds({ ...result.layers[0], featureId: 79 })).toEqual([2, 0, 3, 0]);
      await w.attributes.update({ ...result.layers[0], featureId: 79 }, { value: 42 });
      expect(w.getProperties({ ...layer, featureId: 79 })).toEqual(rows[2]);
      expect(w.features.snapshot(layer)).toEqual(before);
      await w.history.undoAsync();
      await w.history.undoAsync();
      expect(w.hasSource(result.sourceId)).toBe(false);
      expect(await w.history.redoAsync()).toBe(true);
      expect(w.features.ids(result.layers[0]).items).toEqual([77, 79]);
    } finally {
      await w.dispose();
    }
  });
  it('avoids recycling a deleted or undone identity when a sorted layer branches', async () => {
    const { w, layer, ops } = await fixture();
    try {
      await ops.run('features.sort', { layer, field: 'value' });
      const insert = () =>
        w.mutation.apply({
          base: [w.mutation.snapshot(layer)],
          changes: [
            {
              type: 'feature.insert',
              target: layer,
              geometry: {
                type: 'LineString',
                coordinates: [
                  [7, 0],
                  [8, 0],
                ],
              },
              properties: { value: 9, group: 'c' },
            },
          ],
        });
      await insert();
      const first = w.features.ids(layer).items.at(-1);
      expect(first).toBe(81);
      expect(await w.history.undoAsync()).toBe(true);
      await insert();
      expect(w.features.ids(layer).items.at(-1)).toBe(82);
      expect(w.history.canRedo()).toBe(false);
      expect(await w.history.undoAsync()).toBe(true);
      expect(await w.history.undoAsync()).toBe(true);
      expect(w.features.ids(layer).items).toEqual([77, 78, 79, 80]);
    } finally {
      await w.dispose();
    }
  });
  it('rejects wrong owners, absent fields and expressions before editing', async () => {
    const { w, layer, ops, listener } = await fixture();
    try {
      for (const input of [
        { layer, field: 'bad' },
        { layer, field: 'value', expression: 'value * 2' },
        { layer: { ...layer, sourceId: 'other' }, field: 'value' },
      ])
        await expect(ops.runDynamic('features.sort', input)).rejects.toThrow();
      await expect(ops.run('layers.rename', { layer, name: ' ' })).rejects.toThrow();
      expect(listener).not.toHaveBeenCalled();
    } finally {
      await w.dispose();
    }
  });
});
