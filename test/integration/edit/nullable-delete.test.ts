import { expect, it } from 'vitest';
import type { TopologySource as ITopologySource } from '../../../src/domain/source/source';
import { TopologySource } from '../../../src/domain/source/topology-source';
import { Emap } from '../../../src/engine/map/map';
import { DefaultMapshaperAdapter } from '../../../src/integrations/mapshaper/adapter';
import type { DataTable, DataTableRow } from '../../../src/shared/types/mapshaper-types';

function rowSlots(records: readonly DataTableRow[]) {
  return Array.from({ length: records.length }, (_, id) => {
    if (!Object.hasOwn(records, id)) return 'hole';
    const row = records[id];
    if (row === null) return 'null';
    if (row === undefined) return 'own undefined';
    return row.name;
  });
}

it.each([
  { ids: [1, 3], compacted: ['first edited', 'hole', 'last edited'] },
  { ids: [0, 2], compacted: ['null', 'own undefined', 'last edited'] },
])('restores sparse table positions and live records when undoing delete %j', async ({
  ids,
  compacted,
}) => {
  const first = { name: 'first' };
  const last = { name: 'last' };
  const data: DataTable<DataTableRow> = new DefaultMapshaperAdapter().createDataTable([
    first,
    {},
    {},
    {},
    last,
  ]);
  const rows = data.getRecords!();
  rows[1] = null;
  Reflect.deleteProperty(rows, '2');
  rows[3] = undefined;

  const source = new TopologySource('nullable');
  await source.replaceDataset({
    info: { crs_string: 'EPSG:4326' },
    layers: [
      {
        name: 'points',
        geometry_type: 'point',
        shapes: Array.from({ length: rows.length }, (_, id) => [[id, id]]),
        data,
      },
    ],
  });
  const view: ITopologySource<DataTableRow> = source;
  const map = await Emap.create({ preset: 'headless' });
  try {
    await map.addSource('nullable', source);
    map.select(ids.map((id) => ({ source: 'nullable', layer: 'points', id })));
    expect(map.deleteSelected()).toBe(true);
    if (!ids.includes(0)) first.name = 'first edited';
    last.name = 'last edited';
    const restored = [first.name, 'null', 'hole', 'own undefined', last.name];

    for (let round = 0; round < 2; round++) {
      expect(rowSlots(rows)).toEqual(compacted);
      expect(rows.at(-1)).toBe(last);
      expect(map.undo()).toBe(true);
      expect(view.getLayers()[0].data!.getRecords!()).toBe(rows);
      expect(rowSlots(rows)).toEqual(restored);
      expect(rows[4]).toBe(last);
      expect(view.getLayers()[0].shapes).toEqual([
        [[0, 0]],
        [[1, 1]],
        [[2, 2]],
        [[3, 3]],
        [[4, 4]],
      ]);
      if (round === 0) expect(map.redo()).toBe(true);
    }
  } finally {
    await map.dispose();
  }
});
