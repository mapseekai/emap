import { readVector, layerToGeoJSON } from '../../../src/runtime/plugins/data/io';
import { tableToIPC } from 'apache-arrow';
import { describe, expect, it, vi } from 'vitest';
import { toArrowTable } from '../../../src/integrations/arrow/dataset-to-table';
import { detectGeometryColumn } from '../../../src/integrations/arrow/geometry-column';
import { crsStringToProjjson } from '../../../src/integrations/arrow/geoparquet-metadata';

describe('Arrow import CRS', () => {
  it.each(['geo', 'extension'])(
    'keeps a projected CRS with no authority unknown from %s metadata',
    async (metadata) => {
      const coordinates = [[[222638.98, 111325.14]]];
      const table = toArrowTable(
        {
          info: { crs_string: 'EPSG:3857' },
          layers: [{ geometry_type: 'point', shapes: coordinates }],
        },
        { encoding: 'wkb' },
      );
      const knownCrs = crsStringToProjjson('EPSG:3857');
      if (!knownCrs || typeof knownCrs !== 'object' || !('id' in knownCrs)) {
        throw new Error('Expected EPSG:3857 PROJJSON');
      }
      const { id: _authority, ...crs } = knownCrs;
      if (metadata === 'geo') {
        table.schema.metadata.set(
          'geo',
          JSON.stringify({
            primary_column: 'geometry',
            columns: { geometry: { encoding: 'WKB', crs } },
          }),
        );
      } else {
        table.schema.metadata.delete('geo');
        table.schema.fields[0]?.metadata.set('ARROW:extension:metadata', JSON.stringify({ crs }));
      }

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(detectGeometryColumn(table)).toMatchObject({ crsString: null, crsUnknown: true });
        const source = await readVector(tableToIPC(table, 'file'), { id: 'projected' });
        expect(source.info.crs?.type).toBe('unknown');
        expect(layerToGeoJSON(source.layers[0], source.arcs).features[0].geometry).toEqual({
          type: 'Point',
          coordinates: coordinates[0][0],
        });
      } finally {
        warn.mockRestore();
      }
    },
  );
});
