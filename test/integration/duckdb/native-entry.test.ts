import { describe, it, expect } from 'vitest';
import { readVector } from '@mapseekai/emap/data';
import * as duckdb from '@mapseekai/emap/duckdb';

describe('native-only DuckDB entry', () => {
  it('discovers each tool once and keeps the Mapshaper runners internal', () => {
    const ids = duckdb.duckDbToolbox.tools.map((tool) => tool.id);
    expect(duckdb.duckDbToolIds).toEqual(ids);
    expect(new Set(ids)).toHaveLength(ids.length);
    expect(duckdb).not.toHaveProperty('append');
    expect(duckdb).not.toHaveProperty('queryGeoParquetWithDuckDb');
  });
  it('accepts a detached data file with one logical identifier, without mutating the original coordinates', async () => {
    const input = { type: 'Point', coordinates: [1, 2] };
    const data = await readVector(input, { id: 'roads', crs: 'EPSG:3857' });
    input.coordinates[0] = 4;
    expect(data.layers[0]).toMatchObject({
      sourceId: 'roads',
      name: 'roads',
      geometry_type: 'point',
    });
    expect(data.info.crs?.coordinateSystem).toBe('EPSG:3857');
    const layer = data.layers[0];
    if (layer.geometry_type !== 'point') throw new Error('expected point');
    expect(layer.shapes.xx[0]).toBe(1);
    expect(
      duckdb.duckDbToolbox.validate('buffer', {
        inputs: { input: data },
        params: { distance: 25 },
      }),
    ).toMatchObject({ distance: 25 });
  });
});
