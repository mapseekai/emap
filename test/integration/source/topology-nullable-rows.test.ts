import { describe, it, expect } from 'vitest';
import { unzipSync } from 'fflate';
import { readVector, writeVector, layerToGeoJSON } from '../../../src/runtime/plugins/data/io';
const rows = [
  { label: 'first', n: 4 },
  { label: null, n: 0 },
  {},
  { n: 9 },
  { label: 'last', n: 1 },
];

async function points(properties: Record<string, unknown>[]) {
  return readVector(
    {
      type: 'FeatureCollection',
      features: properties.map((attributes, id) => ({
        type: 'Feature',
        id,
        properties: attributes,
        geometry: { type: 'Point', coordinates: [id, id + 1] },
      })),
    },
    { id: 'points' },
  );
}
function dbf(bytes: Uint8Array) {
  const parts = unzipSync(bytes);
  const data = Object.entries(parts).find(([name]) => name.endsWith('.dbf'))![1];
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const count = view.getUint32(4, true);
  const header = view.getUint16(8, true);
  const size = view.getUint16(10, true);
  const fields: Array<{ name: string; type: string; length: number }> = [];
  for (let i = 32; i < header - 1; i += 32) {
    const name = new TextDecoder().decode(data.subarray(i, i + 11)).replaceAll('\0', '');
    fields.push({ name, type: String.fromCharCode(data[i + 11]), length: data[i + 16] });
  }
  const records = Array.from({ length: count }, (_, row) => {
    let offset = header + row * size + 1;
    return Object.fromEntries(
      fields.map((field) => {
        const value = new TextDecoder().decode(data.subarray(offset, offset + field.length));
        offset += field.length;
        return [field.name, value.replaceAll('\0', '').trim()];
      }),
    );
  });
  return { count, header, size, fields, records, length: data.length };
}
describe('sparse native row positions', () => {
  it.each(['geojson', 'msx', 'geoarrow', 'geoparquet', 'shapefile', 'csv'] as const)(
    'writes one %s row per feature through sparse attributes without moving late values',
    async (format) => {
      const data = await points(rows);
      const raw = data.layers[0].data!.getRecords();
      const [file] = await writeVector(data, { format });
      if (format === 'csv') {
        const lines = new TextDecoder().decode(file.content).trimEnd().split(/\r?\n/);
        expect(lines).toHaveLength(6);
        expect(lines[0].split(',')).toEqual(['label', 'n']);
        expect(lines.slice(1)).toEqual(['first,4', ',0', ',', ',9', 'last,1']);
      } else {
        const round = await readVector(new File([new Uint8Array(file.content)], file.name), {
          id: 'again',
        });
        const layer = round.layers[0];
        expect(Array.from(layer.featureIds)).toEqual([0, 1, 2, 3, 4]);
        const values = layer.data!.getRecords();
        expect(values).toHaveLength(rows.length);
        expect(values.map((row) => row.label || null)).toEqual(['first', null, null, null, 'last']);
        expect(values.map((row) => row.n ?? null)).toEqual([4, 0, null, 9, 1]);
        expect(layerToGeoJSON(layer, round.arcs).features.map((row) => row.geometry)).toEqual(
          rows.map((_, i) => ({ type: 'Point', coordinates: [i, i + 1] })),
        );
      }
      expect(raw).toStrictEqual(rows);
    },
  );
  it.each(['missing table', 'empty rows', 'all null', 'mixed'])(
    'writes every physical DBF row with %s, and keeps user FID separate from feature IDs',
    async (kind) => {
      const attributes = [{ FID: 14 }, { FID: null }, {}, { FID: 12 }];
      const props =
        kind === 'mixed'
          ? attributes
          : attributes.map(() => (kind === 'all null' ? { FID: null } : {}));
      const data = await points(props);
      const layer = data.layers[0];
      if (kind === 'missing table') delete layer.data;
      const [file] = await writeVector(data, { format: 'shapefile' });
      const summary = dbf(file.content);
      expect(summary.count).toBe(4);
      expect(summary.records).toHaveLength(4);
      expect(summary.length).toBeGreaterThanOrEqual(summary.header + 4 * summary.size);
      expect(summary.fields.some((f) => f.name === 'FID')).toBe(
        ['all null', 'mixed'].includes(kind),
      );
      if (kind === 'mixed')
        expect(summary.records.map((row) => row.FID)).toEqual(['14', '', '', '12']);
      expect(summary.records.map((row) => row.EMAP_ID)).toEqual(
        [0, 1, 2, 3].map((i) => '@emap:2:["EMAP_ID",' + i + ']'),
      );
      if (kind === 'missing table') expect(layer.data).toBeUndefined();
      else expect(layer.data?.getRecords()).toStrictEqual(props);
    },
  );
  it.each([0, 3])(
    'emits typed declared fields for an all-empty table of %i rows',
    async (count) => {
      const data = await points(Array.from({ length: count }, () => ({})));
      const layer = data.layers[0];
      layer.fields = [
        { name: 'road', type: 'string', length: 30 },
        { name: 'value', type: 'int32' },
      ];
      const [file] = await writeVector(data, { format: 'shapefile' });
      const summary = dbf(file.content);
      expect(summary.count).toBe(count);
      expect(summary.fields).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'road', type: 'C' }),
          expect.objectContaining({ name: 'value', type: 'N' }),
        ]),
      );
      expect(summary.records).toEqual(
        Array.from({ length: count }, (_, i) => ({
          road: '',
          value: '',
          EMAP_ID: '@emap:2:["EMAP_ID",' + i + ']',
        })),
      );
      const roundtrip = await readVector(file.content, { id: 'again' });
      expect(roundtrip.layers[0].featureIds).toHaveLength(count);
      expect(roundtrip.layers[0].fields?.map((field) => field.name)).toEqual(['road', 'value']);
      expect(layer.fields.map((field) => field.name)).toEqual(['road', 'value']);
    },
  );
});

it.each([null, undefined, 'missing' as const])(
  'preserves a declared nullable name column across MSX and DBF when all values are %s',
  async (cell) => {
    const props = Array.from({ length: 3 }, () => (cell === 'missing' ? {} : { label: cell }));
    const dataset = await points(props);
    dataset.layers[0].fields = [{ name: 'label', type: 'string', nullable: true }];
    for (const format of ['shapefile', 'msx']) {
      const [file] = await writeVector(dataset, { format });
      const clone = await readVector(file.content, { id: 'restored', format });
      expect(clone.layers[0].featureIds).toEqual([0, 1, 2]);
      expect(clone.layers[0].fields, format).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'label' })]),
      );
      const blank = format === 'shapefile' ? '' : null;
      expect(clone.layers[0].data?.getRecords().map((row) => row.label ?? null)).toEqual([
        blank,
        blank,
        blank,
      ]);
    }
    expect(dataset.layers[0].data?.getRecords()).toStrictEqual(props);
  },
);
