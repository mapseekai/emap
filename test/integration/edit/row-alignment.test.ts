import { createWorkspace, editorPreset } from '../../../src';
import { it, expect, onTestFinished } from 'vitest';

it.each(['polygon', 'point', 'polyline'] as const)(
  'restores sparse %s attribute slots and feature order through several deletes, undo and redo',
  async (type) => {
    const w = await createWorkspace({ preset: editorPreset });
    onTestFinished(() => w.dispose());
    const properties = [{ name: 'first' }, { name: null }, {}, { name: 'last' }];
    const geometry = (index: number) =>
      type === 'point'
        ? { type: 'Point', coordinates: [index, 0] }
        : type === 'polyline'
          ? {
              type: 'LineString',
              coordinates: [
                [index, 0],
                [index, 1],
              ],
            }
          : {
              type: 'Polygon',
              coordinates: [
                [
                  [index * 2, 0],
                  [index * 2, 1],
                  [index * 2 + 1, 1],
                  [index * 2 + 1, 0],
                  [index * 2, 0],
                ],
              ],
            };
    await w.addSource('native', {
      type: 'vector',
      data: {
        type: 'FeatureCollection',
        features: properties.map((values, index) => ({
          type: 'Feature',
          geometry: geometry(index),
          id: index,
          properties: values,
        })),
      },
    });
    const ref = { sourceId: 'native', dataLayerId: w.getSource('native')!.getLayers()[0].id };
    const records = () =>
      w.features.page(ref, { geometry: true }).items.map(({ properties, feature, geometry }) => ({
        id: feature.featureId,
        properties,
        geometry,
      }));
    const before = records();
    await w.history.clear();
    for (const featureId of [1, 2, 0]) {
      await w.mutation.apply({
        base: [w.mutation.snapshot(ref)],
        changes: [{ type: 'feature.delete', target: { ...ref, featureId } }],
      });
      expect(w.getProperties({ ...ref, featureId: 3 })).toEqual({ name: 'last' });
    }
    expect(records()).toEqual([before[3]]);
    for (const ids of [
      [0, 3],
      [0, 2, 3],
      [0, 1, 2, 3],
    ]) {
      expect(await w.history.undoAsync()).toBe(true);
      expect(records()).toStrictEqual(ids.map((i) => before[i]));
    }
    for (const ids of [[0, 2, 3], [0, 3], [3]]) {
      expect(await w.history.redoAsync()).toBe(true);
      expect(records()).toStrictEqual(ids.map((i) => before[i]));
    }
  },
);
