import { expect, it } from 'vitest';
import { asMutableTopologySource } from '../../../src/domain/source/source';
import { TopologySource } from '../../../src/domain/source/topology-source';
import { FilterResolver } from '../../../src/engine/map/filter-resolver';
import { StyleResolver } from '../../../src/engine/map/style-resolver';
import { toArrowTableFromSource } from '../../../src/integrations/arrow';
import type { MapshaperDataset } from '../../../src/shared/types/mapshaper-types';

it.each([
  'bulk',
  'indexed',
] as const)('keeps %s attribute rows aligned across styling, filtering and Arrow export', async (reader) => {
  const rows: Record<string, unknown>[] = [{ label: 'first' }, {}, {}, { label: 'last' }];
  Reflect.deleteProperty(rows, '1');
  Reflect.deleteProperty(rows, '2');
  const input: MapshaperDataset = {
    info: { crs_string: 'EPSG:4326' },
    layers: [
      {
        name: 'points',
        geometry_type: 'point',
        shapes: Array.from({ length: rows.length }, (_, index) => [[index, index]]),
        data:
          reader === 'indexed'
            ? { getRecordAt: (id) => rows[id] }
            : {
                getRecords: () => rows,
                getRecordAt() {
                  throw new Error('Expected the bulk reader to take precedence');
                },
              },
      },
    ],
  };
  const source = new TopologySource('positional');
  await source.replaceDataset(input);
  const dataset = asMutableTopologySource(source).getDataset()!;
  const args = { layerId: 'points', dataset, layer: dataset.layers[0] };

  expect
    .soft(
      new StyleResolver().resolveCircle({
        ...args,
        styleSource: undefined,
        paint: {
          'circle-color': [
            'match',
            ['get', 'label'],
            'first',
            '#111111',
            'last',
            '#999999',
            '#777777',
          ],
        },
      }),
    )
    .toMatchObject({
      styles: ['#111111', '#777777', '#999999'],
      buckets: [Uint32Array.of(0), Uint32Array.of(1, 2), Uint32Array.of(3)],
    });
  expect
    .soft(new FilterResolver().mask({ ...args, filter: ['==', ['get', 'label'], 'last'] }))
    .toEqual(Uint8Array.of(0, 0, 0, 1));

  const arrow = toArrowTableFromSource(source);
  expect(arrow.numRows).toBe(4);
  expect(arrow.getChild('label')?.toArray()).toEqual(['first', null, null, 'last']);
});
