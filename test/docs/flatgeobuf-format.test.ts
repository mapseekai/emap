import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readFlatGeobuf, writeFlatGeobuf } from '../../packages/examples/src/flatgeobuf-format';

const FIXTURE = resolve(process.cwd(), 'packages/examples/public/fixtures/example-flatgeobuf.fgb');

describe('FlatGeobuf example interchange', () => {
  it('round-trips all decoded file rows and the declared EPSG header', async () => {
    const file = new File([new Uint8Array(readFileSync(FIXTURE))], 'input.fgb');
    const input = await readFlatGeobuf(file);
    expect(input.data.features).toHaveLength(3);
    expect(input.crs).toBe('EPSG:4326');
    const encoded = writeFlatGeobuf(input.data, input.crs);
    const result = await readFlatGeobuf(new File([new Uint8Array(encoded)], 'result.fgb'));
    expect(result.crs).toBe(input.crs);
    expect(result.data.features.map((f) => f.geometry)).toEqual(
      input.data.features.map((f) => f.geometry),
    );
    expect(result.data.features.map((f) => f.properties)).toEqual(
      input.data.features.map((f) => f.properties),
    );
  });

  it('rejects unknown coordinates when serializing a declared CRS', () => {
    expect(() => writeFlatGeobuf({ type: 'FeatureCollection', features: [] }, 'custom')).toThrow(
      'EPSG',
    );
  });
  it('rejects an invalid header before attaching a display layer', async () => {
    await expect(readFlatGeobuf(new File(['broken'], 'bad.fgb'))).rejects.toThrow();
  });
});
