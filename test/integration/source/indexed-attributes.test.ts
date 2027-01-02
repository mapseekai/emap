import { expect, it } from 'vitest';
import { compileStyleExpression } from '../../../src/engine/map/style-expression';
import { toArrowTable } from '../../../src/integrations/arrow';
import { createWorkspace } from '../../../src';
import { readVector } from '../../../src/runtime/plugins/data/io';

it('aligns sparse properties across page, expression, selected row and Arrow export', async () => {
  const rows = [{ label: 'first' }, {}, {}, { label: 'last' }];
  const vector = await readVector(
    {
      type: 'FeatureCollection',
      features: rows.map((properties, id) => ({
        type: 'Feature',
        id,
        properties,
        geometry: { type: 'Point', coordinates: [id, id] },
      })),
    },
    { id: 'rows' },
  );
  const w = await createWorkspace();
  try {
    await w.addSource('points', { type: 'vector', format: 'native', data: vector });
    const layer = { sourceId: 'points', dataLayerId: w.getSource('points')!.getLayers()[0].id };
    const page = w.features.page(layer, { geometry: true });
    const label = compileStyleExpression(['get', 'label']);
    const visible = compileStyleExpression(['==', ['get', 'label'], 'last']);
    expect(page.items.map((row) => row.properties)).toStrictEqual(rows);
    expect(page.items.map((row) => label(row.properties ?? {}))).toEqual([
      'first',
      null,
      null,
      'last',
    ]);
    expect(page.items.map((row) => visible(row.properties ?? {}))).toEqual([
      false,
      false,
      false,
      true,
    ]);
    const last = page.items.filter((row) => visible(row.properties ?? {}));
    expect(last).toHaveLength(1);
    expect(last[0]).toMatchObject({
      feature: { featureId: 3 },
      geometry: { type: 'Point', coordinates: [3, 3] },
    });
    const table = await toArrowTable(vector);
    expect(table.numRows).toBe(4);
    expect(table.getChild('label')?.toArray()).toEqual(['first', null, null, 'last']);
  } finally {
    await w.dispose();
  }
});
