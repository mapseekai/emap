import { it, expect, onTestFinished } from 'vitest';
import { createWorkspace, editorPreset } from '../../../src';

import { toArrowTable } from '../../../src/integrations/arrow';
import { readVector } from '../../../src/runtime/plugins/data/io';

it.each([
  [1, 3],
  [0, 2],
  [0, 4],
  [1, 2, 3],
])(
  'keeps shape, stable key, missing field and explicit null aligned through deletion %#',
  async (...ids) => {
    const w = await createWorkspace({ preset: editorPreset });
    onTestFinished(() => w.dispose());
    const properties = [
      { label: 'first' },
      { label: null },
      {},
      { visible: true },
      { label: 'last' },
    ];
    const features = properties.map((properties, id) => ({
      type: 'Feature',
      id,
      properties,
      geometry: { type: 'Point', coordinates: [id, id] },
    }));
    await w.addSource('rows', { type: 'vector', data: { type: 'FeatureCollection', features } });
    const target = { sourceId: 'rows', dataLayerId: w.getSource('rows')!.getLayers()[0].id };
    const ref = (featureId: number) => ({ ...target, featureId });
    const check = async (keep: number[]) => {
      expect(Array.from(w.features.ids(target).items)).toEqual(keep);
      const page = w.features.page(target, { geometry: true });
      expect(page.items.map((item) => item.geometry)).toEqual(
        keep.map((i) => features[i].geometry),
      );
      expect(keep.map((id) => w.getProperties(ref(id)))).toStrictEqual(
        keep.map((i) => properties[i]),
      );
      const exported = await readVector(await w.sources.exportSource('rows'), { id: 'clone' });
      expect(exported.layers[0].data?.getRecords()).toStrictEqual(keep.map((i) => properties[i]));
      const table = await toArrowTable(exported);
      expect(table.numRows).toBe(keep.length);
      if (keep.some((id) => Object.hasOwn(properties[id], 'label')))
        expect(table.getChild('label')?.toArray()).toEqual(
          keep.map((i) => properties[i].label ?? null),
        );
    };
    await check([0, 1, 2, 3, 4]);
    const retained = [0, 1, 2, 3, 4].filter((i) => !ids.includes(i));
    await w.mutation.apply({
      base: [w.features.snapshot(target)],
      changes: ids.map((id) => ({ type: 'feature.delete', target: ref(id) })),
    });
    await check(retained);
    expect(await w.history.undoAsync()).toBe(true);
    await check([0, 1, 2, 3, 4]);
    expect(await w.history.redoAsync()).toBe(true);
    await check(retained);
  },
);
