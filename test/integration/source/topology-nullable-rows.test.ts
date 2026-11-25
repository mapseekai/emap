import { describe, expect, it } from 'vitest';
import { unzipSync } from 'fflate';
import { FormatRegistry, registerFormat } from '../../../src/domain/source/format-registry';
import type { TopologySource as ITopologySource } from '../../../src/domain/source/source';
import { TopologySource } from '../../../src/domain/source/topology-source';
import { Emap } from '../../../src/engine/map/map';
import {
  DefaultMapshaperAdapter,
  parseMapshaperCrs,
} from '../../../src/integrations/mapshaper/adapter';
import type {
  DataTable,
  DataTableRow,
  LayerFieldDefinition,
  MapshaperDataset,
} from '../../../src/shared/types/mapshaper-types';

function pointDataset(
  records: DataTableRow[],
  fields?: readonly LayerFieldDefinition[],
): MapshaperDataset<DataTableRow> {
  return {
    info: { crs_string: 'EPSG:4326' },
    layers: [
      {
        name: 'points',
        geometry_type: 'point',
        shapes: Array.from({ length: records.length }, (_, index) => [[index, index]]),
        fields,
        data: {
          getRecords: () => records,
          getRecordAt: (id) => records[id],
          size: () => records.length,
        },
      },
    ],
  };
}

async function shapefileRoundTrip(source: TopologySource) {
  const archive = await source.export({ format: 'shapefile' });
  return TopologySource.fromBytes('restored', await archive.arrayBuffer(), {
    filename: 'points.zip',
  });
}

describe('nullable TopologySource rows', () => {
  it('preserves nulls, holes, undefined and separate indexed rows in a detached formatter', async () => {
    const denseTables: Record<string, unknown>[][] = [];
    class StrictTableAdapter extends DefaultMapshaperAdapter {
      override createDataTable(records: Record<string, unknown>[]): DataTable {
        for (const row of records) Object.keys(row);
        denseTables.push(records);
        return super.createDataTable(records);
      }
    }

    const record = { label: 'bulk' };
    const records: DataTableRow[] = [null, undefined, undefined, record];
    Reflect.deleteProperty(records, '1');
    const dataset = pointDataset(records);
    dataset.layers.push(...pointDataset([{ label: 'dense' }]).layers);
    dataset.layers[0].data!.getRecordAt = (id) => (id === 3 ? { label: 'indexed' } : records[id]);
    const formats = new FormatRegistry();
    const source = new TopologySource('nullable', { formats, adapter: new StrictTableAdapter() });
    await source.replaceDataset(dataset);
    registerFormat(formats, {
      name: 'positional',
      extensions: [],
      importBinary: async () => ({ layers: [] }),
      exportFormats: {
        positional: async (snapshot: MapshaperDataset<DataTableRow>) => {
          await Promise.resolve();
          const table = snapshot.layers[0].data!;
          const copy = table.getRecords!();
          expect(copy).toStrictEqual(records);
          expect(Object.hasOwn(copy, 1)).toBe(false);
          expect(Object.hasOwn(copy, 2)).toBe(true);
          expect(table.getRecordAt!(0)).toBeNull();
          expect(table.getRecordAt!(1)).toBeUndefined();
          expect(table.getRecordAt!(3)).toEqual({ label: 'indexed' });
          expect(table.size!()).toBe(4);
          if (copy[3]) copy[3].label = 'changed in formatter';
          return [{ filename: 'positions', content: 'ok' }];
        },
      },
    });
    const view: ITopologySource<DataTableRow> = source;
    const live = view.getDataset()!.layers[0].data!;
    expect(live.getRecordAt!(0)).toBeNull();
    expect(view.getLayers()[0].data).toBe(live);
    expect(await (await source.export({ format: 'positional' })).text()).toBe('ok');
    expect(denseTables).toEqual([[{ label: 'dense' }]]);
    expect(record.label).toBe('bulk');
  });

  it.each([
    { vertices: 5, bulk: true },
    { vertices: 5, bulk: false },
    { vertices: 100_001, bulk: true },
    { vertices: 100_001, bulk: false },
  ])('reprojects structural tables with $vertices vertices and bulk reader $bulk', async ({
    vertices: size,
    bulk,
  }) => {
    const record = { label: 'present' };
    const records: DataTableRow[] = [null, undefined, undefined, record];
    Reflect.deleteProperty(records, '1');
    const adapter = new DefaultMapshaperAdapter();
    const dataset = pointDataset(records);
    dataset.info = { crs: parseMapshaperCrs('+proj=merc +a=6378137 +b=6378137 +units=m') };
    dataset.arcs = adapter.createArcCollection([
      { xx: Float64Array.from({ length: size }, (_, i) => i * 10), yy: new Float64Array(size) },
    ]);
    const layer = dataset.layers[0];
    layer.geometry_type = 'polyline';
    layer.shapes = Array.from({ length: records.length }, () => [[0]]);
    if (!bulk) Reflect.deleteProperty(layer.data!, 'getRecords');
    layer.data!.getFields = () => ['unpopulated', 'label'];
    const source = new TopologySource('projection');
    await source.replaceDataset(dataset);
    await source.reproject('+proj=longlat +datum=WGS84');

    const view: ITopologySource<DataTableRow> = source;
    const projected = view.getLayers()[0].data!.getRecords!();
    expect(view.getLayers()[0].data!.getFields!()).toEqual(['unpopulated', 'label']);
    expect(projected).toStrictEqual(bulk ? records : Array.from(records));
    expect(Object.hasOwn(projected, 1)).toBe(!bulk);
    expect(Object.hasOwn(projected, 2)).toBe(true);
    expect(projected[3]).not.toBe(record);
    expect(view.getArcs()?.getVertexData?.().xx[size - 1]).toBeCloseTo(
      ((((size - 1) * 10) / 6378137) * 180) / Math.PI,
    );
  });

  it('keeps null and sparse rows through native field filtering', async () => {
    const adapter = new DefaultMapshaperAdapter();
    const table: DataTable<DataTableRow> = adapter.createDataTable([
      {},
      {},
      {},
      { rank: 4, name: 'fourth' },
    ]);
    const records = table.getRecords!();
    records[0] = null;
    Reflect.deleteProperty(records, '1');
    records[2] = undefined;
    const dataset = pointDataset(records);
    dataset.layers[0].data = table;
    const source = new TopologySource('nullable');
    await source.replaceDataset(dataset);
    const map = await Emap.create({ preset: 'headless' });
    try {
      await map.addSource('nullable', source);
      const result = await map.ops.filterFields({
        source: 'nullable',
        target: 'points',
        fields: ['rank'],
      });
      expect(result.ok).toBe(true);
      const view: ITopologySource<DataTableRow> = source;
      const filtered = view.getLayers()[0].data!.getRecords!();
      expect(filtered[0]).toBeNull();
      expect(Object.hasOwn(filtered, 1)).toBe(false);
      expect(Object.hasOwn(filtered, 2)).toBe(true);
      expect(filtered[2]).toBeUndefined();
      expect(filtered[3]).toEqual({ rank: 4 });
      expect(map.features.get({ source: 'nullable', layer: 'points', id: 0 })?.properties).toEqual(
        {},
      );
      expect(map.undo()).toBe(true);
      expect(view.getLayers()[0].data!.getRecords!()).toBe(records);
    } finally {
      await map.dispose();
    }
  });

  it.each([
    'equal-interval',
    'categorical',
  ] as const)('writes the %s null color for every empty row and restores the slots on undo', async (method) => {
    const rows: DataTableRow[] = [null, undefined, undefined, { n: 4 }, { n: 8 }];
    Reflect.deleteProperty(rows, '1');
    const source = new TopologySource('nullable');
    await source.replaceDataset(pointDataset(rows));
    const map = await Emap.create({ preset: 'headless' });
    try {
      await map.addSource('nullable', source);
      const result = await map.ops.classifyFeatures({
        source: 'nullable',
        target: 'points',
        field: 'n',
        method,
        classes: 2,
        colors: ['#111111', '#888888'],
        nullValue: '#cccccc',
      });
      expect(result).toMatchObject({ ok: true, value: { counts: [1, 1], nullCount: 3 } });
      const view: ITopologySource<DataTableRow> = source;
      expect(view.getLayers()[0].data!.getRecords!().map((row) => row?.fill)).toEqual([
        '#cccccc',
        '#cccccc',
        '#cccccc',
        '#111111',
        '#888888',
      ]);
      expect(map.undo()).toBe(true);
      const restored = view.getLayers()[0].data!.getRecords!();
      expect(restored).toBe(rows);
      expect(Object.hasOwn(restored, 1)).toBe(false);
      expect(Object.hasOwn(restored, 2)).toBe(true);
    } finally {
      await map.dispose();
    }
  });

  it('classifies declared categories even when all row slots are empty', async () => {
    const rows: DataTableRow[] = [null, undefined, undefined];
    Reflect.deleteProperty(rows, '1');
    const dataset = pointDataset(rows);
    dataset.layers[0].data!.getFields = () => ['flag'];
    const source = new TopologySource('empty');
    await source.replaceDataset(dataset);
    const map = await Emap.create({ preset: 'headless' });
    try {
      await map.addSource('empty', source);
      const result = await map.ops.classifyFeatures({
        source: 'empty',
        target: 'points',
        field: 'flag',
        method: 'categorical',
        categories: ['yes', 'no'],
        colors: ['#111111', '#888888'],
        nullValue: '#cccccc',
      });
      expect(result).toMatchObject({ ok: true, value: { counts: [0, 0], nullCount: 3 } });
      const table = source.getLayers()[0].data!;
      expect(table.getFields!()).toEqual(['flag', 'fill']);
      expect(table.getRecords!()).toEqual(Array.from({ length: 3 }, () => ({ fill: '#cccccc' })));
      expect(map.undo()).toBe(true);
      expect(source.getLayers()[0].data!.getRecords!()).toBe(rows);
    } finally {
      await map.dispose();
    }
  });

  it('exports mixed FID rows without shifting attributes or geometry', async () => {
    const records: DataTableRow[] = [null, undefined, undefined, { FID: 17, label: 'fourth' }];
    Reflect.deleteProperty(records, '1');
    const source = new TopologySource('mixed');
    await source.replaceDataset(pointDataset(records));

    const geojson = JSON.parse(await (await source.export({ format: 'geojson' })).text());
    expect(geojson.features).toEqual([
      { type: 'Feature', geometry: { type: 'Point', coordinates: [0, 0] }, properties: null },
      { type: 'Feature', geometry: { type: 'Point', coordinates: [1, 1] }, properties: null },
      { type: 'Feature', geometry: { type: 'Point', coordinates: [2, 2] }, properties: null },
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [3, 3] },
        properties: { label: 'fourth' },
        id: 17,
      },
    ]);

    const topology = JSON.parse(await (await source.export({ format: 'topojson' })).text());
    expect(topology.objects.points.geometries).toEqual([
      { type: 'Point', coordinates: [0, 0], properties: null },
      { type: 'Point', coordinates: [1, 1] },
      { type: 'Point', coordinates: [2, 2] },
      { type: 'Point', coordinates: [3, 3], properties: { label: 'fourth' }, id: 17 },
    ]);

    const restored = (await shapefileRoundTrip(source)).getLayers()[0];
    expect(restored.shapes).toEqual([[[0, 0]], [[1, 1]], [[2, 2]], [[3, 3]]]);
    expect(restored.data?.getRecords?.()).toEqual([
      { FID: null, label: '' },
      { FID: null, label: '' },
      { FID: null, label: '' },
      { FID: 17, label: 'fourth' },
    ]);
    expect(Object.hasOwn(records, 1)).toBe(false);
    expect(records[3]).toEqual({ FID: 17, label: 'fourth' });
  });

  it('keeps every DBF row when a missing table requires generated IDs', async () => {
    const records: DataTableRow[] = [null, undefined, undefined];
    Reflect.deleteProperty(records, '1');
    const source = new TopologySource('missing');
    await source.replaceDataset(pointDataset(records));
    const geojson = JSON.parse(await (await source.export({ format: 'geojson' })).text());
    const topology = JSON.parse(await (await source.export({ format: 'topojson' })).text());
    expect(geojson.geometries).toHaveLength(3);
    expect(topology.objects.points.geometries).toHaveLength(3);

    const restored = (await shapefileRoundTrip(source)).getLayers()[0];
    expect(restored.data?.getRecords?.()).toEqual([{ FID: 0 }, { FID: 1 }, { FID: 2 }]);
    expect(records[0]).toBeNull();
    expect(Object.hasOwn(records, 1)).toBe(false);
  });

  it.each([0, 3])('writes a readable typed DBF header for %i empty feature rows', async (count) => {
    const rows = new Array<DataTableRow>(count);
    if (count) {
      rows[0] = null;
      rows[2] = undefined;
    }
    const fields = [
      { name: 'label', type: 'string' },
      { name: 'flag', type: 'boolean' },
      { name: 'count', type: 'number' },
    ] as const;
    const source = new TopologySource('declared');
    await source.replaceDataset(pointDataset(rows, fields));
    const dbf = new Uint8Array(await (await source.export({ format: 'dbf' })).arrayBuffer());
    const zip = new Uint8Array(await (await source.export({ format: 'shapefile' })).arrayBuffer());
    expect(unzipSync(zip)['points.dbf']).toEqual(dbf);
    const header = new DataView(dbf.buffer, dbf.byteOffset, dbf.byteLength);
    expect(header.getUint32(4, true)).toBe(count);
    expect(header.getUint16(8, true)).toBe(32 + 32 * fields.length + 1);
    const decoder = new TextDecoder();
    let recordWidth = 1;
    for (const [i, field] of fields.entries()) {
      const start = 32 + i * 32;
      expect(decoder.decode(dbf.subarray(start, start + field.name.length))).toBe(field.name);
      expect(String.fromCharCode(dbf[start + 11])).toBe(['C', 'L', 'N'][i]);
      const width = dbf[start + 16];
      expect(width).toBeGreaterThanOrEqual(1);
      recordWidth += width;
    }
    expect(header.getUint16(10, true)).toBe(recordWidth);
  });

  it('retains row positions through MSX and writes one delimited row per feature', async () => {
    const records: DataTableRow[] = [null, undefined, undefined, { a: 4, b: 'four' }];
    Reflect.deleteProperty(records, '1');
    const source = new TopologySource('sparse');
    await source.replaceDataset(pointDataset(records));
    const file = await source.export({ format: 'msx' });
    const opened: ITopologySource<DataTableRow> = await TopologySource.fromBytes(
      'reopened',
      await file.arrayBuffer(),
      { filename: 'sparse.msx' },
    );
    const rows = opened.getLayers()[0].data!.getRecords!();
    expect(rows).toStrictEqual(records);
    expect(Object.hasOwn(rows, 1)).toBe(false);
    expect(Object.hasOwn(rows, 2)).toBe(true);
    expect(await (await source.export({ format: 'dsv' })).text()).toBe('a,b\n,\n,\n,\n4,four');
  });

  it('keeps a declared FID column when every row is null', async () => {
    const source = new TopologySource('declared');
    await source.replaceDataset(pointDataset([null, null], [{ name: 'FID', type: 'number' }]));
    const geojson = JSON.parse(await (await source.export({ format: 'geojson' })).text());
    const topology = JSON.parse(await (await source.export({ format: 'topojson' })).text());
    expect(geojson.features).toEqual([
      { type: 'Feature', geometry: { type: 'Point', coordinates: [0, 0] }, properties: null },
      { type: 'Feature', geometry: { type: 'Point', coordinates: [1, 1] }, properties: null },
    ]);
    expect(topology.objects.points.geometries).toEqual([
      { type: 'Point', coordinates: [0, 0] },
      { type: 'Point', coordinates: [1, 1] },
    ]);

    const restored = (await shapefileRoundTrip(source)).getLayers()[0];
    expect(restored.data?.getRecords?.()).toEqual([{ FID: null }, { FID: null }]);
    const session = await source.export({ format: 'msx' });
    const reopened = await TopologySource.fromBytes('declared', await session.arrayBuffer(), {
      filename: 'declared.msx',
    });
    expect(reopened.getLayers()[0].fields).toEqual([{ name: 'FID', type: 'number' }]);
    expect(reopened.getLayers()[0].data?.getFields?.()).toEqual(['FID']);
  });
});
