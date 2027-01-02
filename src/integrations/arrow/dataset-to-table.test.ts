import { describe, expect, it, vi, afterEach } from 'vitest';
import { DataType } from 'apache-arrow';
import { toArrowTable, toCachedArrowTable } from './dataset-to-table';
import { fromArrowTable } from './table-to-dataset';
import { parseGeoMetadata } from './geoparquet-metadata';
import { decodeWkb } from './wkb';
import { datasetFromGeoJSON } from '../../../test/utils/arrow';
import type { PathShape } from '../../shared/types/mapshaper-types';
import { getDefaultMapshaperAdapter } from '../mapshaper/adapter';

const TWO_LAYER_INPUT = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: { id: 7, label: 'x', ok: true, when: null },
      geometry: { type: 'Point', coordinates: [3, 4] },
    },
  ],
};

describe('toArrowTable', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps public conversion results and imported Arrow buffers independent from internal reuse', async () => {
    const dataset = await datasetFromGeoJSON(TWO_LAYER_INPUT);
    dataset.info = { ...dataset.info, crs_string: 'EPSG:4326' };
    const publicTable = toArrowTable(dataset);
    publicTable.getChild('id')!.set(0, 99);
    expect(toCachedArrowTable(dataset).getChild('id')!.get(0)).toBe(7);
    const fresh = toArrowTable(dataset);
    expect(fresh.getChild('id')!.get(0)).toBe(7);
    const parsed = fromArrowTable(fresh);
    fresh.getChild('id')!.set(0, 88);
    const cached = toCachedArrowTable(parsed);
    expect(cached.getChild('id')!.get(0)).toBe(7);
    expect(toCachedArrowTable(parsed)).toBe(cached);
    const publicParsed = toArrowTable(parsed);
    publicParsed.getChild('id')!.set(0, 77);
    expect(toCachedArrowTable(parsed).getChild('id')!.get(0)).toBe(7);
  });

  it('reuses fresh tables across layer aliases and invalidates revisions and option values', async () => {
    const dataset = await datasetFromGeoJSON(TWO_LAYER_INPUT);
    dataset.layers[0].name = 'points';
    dataset.layers[0].id = 'points-id';
    const first = toCachedArrowTable(dataset, { encoding: 'wkb' });
    expect(toCachedArrowTable(dataset, { encoding: 'wkb', layer: 'points' })).toBe(first);
    expect(toCachedArrowTable(dataset, { encoding: 'wkb', layer: 'points-id' })).toBe(first);
    const native = toCachedArrowTable(dataset);
    expect(native).not.toBe(first);
    expect(toCachedArrowTable(dataset, { encoding: 'wkb', layer: 0 })).toBe(first);
    dataset.layers[0].data!.getRecords!()[0].label = 'changed';
    dataset.attributeVersion = 1;
    const edited = toCachedArrowTable(dataset, { encoding: 'wkb' });
    expect(edited).not.toBe(first);
    expect(edited.getChild('label')!.get(0)).toBe('changed');
    dataset.editVersion = 1;
    expect(toCachedArrowTable(dataset, { encoding: 'wkb' })).not.toBe(edited);
    const beforeCrs = toCachedArrowTable(dataset);
    dataset.info = { ...dataset.info, crs_string: 'EPSG:3857' };
    expect(toCachedArrowTable(dataset)).not.toBe(beforeCrs);
    const projected = toCachedArrowTable(dataset, { reprojectToWgs84: true });
    expect(toCachedArrowTable(dataset, { reprojectToWgs84: true })).toBe(projected);
    expect(toCachedArrowTable(dataset, { geometryColumn: 'geom' }).getChild('geom')).not.toBeNull();
    expect(toCachedArrowTable(dataset, { bboxColumn: 'bbox' }).getChild('bbox')).not.toBeNull();
    const crs = { name: 'first' };
    const explicit = toCachedArrowTable(dataset, { projjsonCrs: crs });
    crs.name = 'second';
    expect(toCachedArrowTable(dataset, { projjsonCrs: crs })).not.toBe(explicit);
  });

  it('invalidates point edits, undo and redo while retaining unchanged option reuse', async () => {
    const dataset = await datasetFromGeoJSON(TWO_LAYER_INPUT);
    const coordinates = dataset.layers[0].shapes![0] as number[][];
    for (const [revision, x] of [
      [0, 3],
      [1, 9],
      [2, 3],
      [3, 9],
    ]) {
      coordinates[0][0] = x;
      dataset.editVersion = revision;
      const table = toCachedArrowTable(dataset, { encoding: 'wkb' });
      expect(decodeWkb(table.getChild('geometry')!.get(0) as Uint8Array)).toEqual({
        type: 'point',
        points: [[x, 4]],
      });
      expect(toCachedArrowTable(dataset, { encoding: 'wkb' })).toBe(table);
    }
  });

  it('distinguishes omitted CRS metadata from an explicit unknown CRS override', async () => {
    const dataset = await datasetFromGeoJSON(TWO_LAYER_INPUT);
    dataset.info = { ...dataset.info, crs_string: 'EPSG:4326' };
    const defaultCrs = toCachedArrowTable(dataset);
    const unknownCrs = toCachedArrowTable(dataset, { projjsonCrs: null });
    expect(parseGeoMetadata(unknownCrs.schema.metadata)!.columns.geometry.crs).toBeNull();
    expect(parseGeoMetadata(defaultCrs.schema.metadata)!.columns.geometry).not.toHaveProperty(
      'crs',
    );
  });

  it('releases old representations and never reuses a replaced layer or dataset', async () => {
    const dataset = await datasetFromGeoJSON(TWO_LAYER_INPUT);
    const first = toCachedArrowTable(dataset);
    toCachedArrowTable(dataset, { encoding: 'wkb' });
    toCachedArrowTable(dataset, { geometryColumn: 'alternate' });
    expect(toCachedArrowTable(dataset)).not.toBe(first);
    const current = toCachedArrowTable(dataset);
    dataset.layers[0] = { ...dataset.layers[0] };
    expect(toCachedArrowTable(dataset)).not.toBe(current);
    expect(toCachedArrowTable({ ...dataset })).not.toBe(toCachedArrowTable(dataset));
  });

  it.each(['native', 'wkb'] as const)(
    'reuses compatible parsed %s tables and preserves export metadata',
    async (encoding) => {
      const dataset = await datasetFromGeoJSON(TWO_LAYER_INPUT);
      dataset.info = { ...dataset.info, crs_string: 'EPSG:4326' };
      const original = toCachedArrowTable(dataset, { encoding });
      const parsed = fromArrowTable(original, { layerName: 'parsed' });
      const cached = toCachedArrowTable(parsed, { encoding, layer: 'parsed' });
      expect(cached).not.toBe(original);
      expect(toCachedArrowTable(parsed, { encoding, layer: 'parsed' })).toBe(cached);
      expect(toCachedArrowTable(parsed, { encoding, bboxColumn: 'bbox' })).not.toBe(original);
      expect(toCachedArrowTable(parsed, { encoding, geometryColumn: 'geom' })).not.toBe(original);
    },
  );

  it('always converts full detail and restores the retained interval even on failure', async () => {
    const dataset = await datasetFromGeoJSON({
      type: 'LineString',
      coordinates: [
        [0, 0],
        [1, 1],
        [2, 0],
      ],
    });
    const arcs = dataset.arcs!;
    arcs.setThresholds!(Float64Array.from([Infinity, 1, Infinity]));
    arcs.setRetainedInterval!(2);
    const table = toCachedArrowTable(dataset, { encoding: 'wkb' });
    expect(decodeWkb(table.getChild('geometry')!.get(0) as Uint8Array)).toEqual({
      type: 'polyline',
      paths: [
        [
          [0, 0],
          [1, 1],
          [2, 0],
        ],
      ],
    });
    expect(arcs.getRetainedInterval!()).toBe(2);
    dataset.editVersion = 1;
    vi.spyOn(getDefaultMapshaperAdapter(), 'exportPathData').mockImplementation(() => {
      throw new Error('conversion failed');
    });
    expect(() => toCachedArrowTable(dataset)).toThrow('conversion failed');
    expect(arcs.getRetainedInterval!()).toBe(2);
  });

  it.each(['native', 'wkb'] as const)(
    'keeps null, empty and zero-area polygon semantics (%s)',
    async (encoding) => {
      const adapter = getDefaultMapshaperAdapter();
      const arcs = adapter.createArcCollection([
        { xx: Float64Array.from([0, 1, 2, 0]), yy: Float64Array.from([0, 0, 0, 0]) },
      ]);
      const table = toArrowTable(
        { layers: [{ name: 'empty', geometry_type: 'polygon', shapes: [null, [], [[0]]] }], arcs },
        { encoding },
      );
      expect(table.numRows).toBe(3);
      const geometry = table.getChild('geometry')!;
      expect([0, 1, 2].map((id) => geometry.isValid(id))).toEqual([false, false, false]);
    },
  );

  it.each(['native', 'wkb'] as const)(
    'rejects orphan rings instead of silently dropping geometry (%s)',
    async (encoding) => {
      const dataset = await datasetFromGeoJSON({
        type: 'MultiPolygon',
        coordinates: [
          [
            [
              [0, 0],
              [4, 0],
              [4, 4],
              [0, 4],
              [0, 0],
            ],
          ],
          [
            [
              [10, 0],
              [14, 0],
              [14, 4],
              [10, 4],
              [10, 0],
            ],
          ],
        ],
      });
      const layer = dataset.layers[0]!;
      layer.name = 'bad-mask';
      const shape = layer.shapes![0] as PathShape;
      const original = structuredClone(shape);
      const reverse = (ring: number[]) =>
        ring
          .slice()
          .reverse()
          .map((id) => ~id);
      for (const count of [2, 1]) {
        layer.shapes![0] = original.map((ring, index) => (index < count ? reverse(ring) : ring));
        expect(() => toArrowTable(dataset, { encoding })).toThrow(/bad-mask.*feature 0.*ring/i);
        expect(layer.shapes![0]).toEqual(
          original.map((ring, index) => (index < count ? reverse(ring) : ring)),
        );
      }
    },
  );

  it('builds nullable attribute columns with inferred types', async () => {
    const dataset = await datasetFromGeoJSON(TWO_LAYER_INPUT);
    const table = toArrowTable(dataset);
    expect(table.numRows).toBe(1);
    const names = table.schema.fields.map((f) => f.name);
    expect(names).toEqual(['id', 'label', 'ok', 'when', 'geometry']);
    const row = table.get(0)!;
    expect(row.id).toBe(7);
    expect(row.label).toBe('x');
    expect(row.ok).toBe(true);
    expect(row.when).toBeNull();
  });

  it('marks null shapes as Arrow nulls', async () => {
    const dataset = await datasetFromGeoJSON({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { id: 1 },
          geometry: { type: 'Point', coordinates: [0, 0] },
        },
        { type: 'Feature', properties: { id: 2 }, geometry: null },
      ],
    });
    for (const encoding of ['native', 'wkb'] as const) {
      const table = toArrowTable(dataset, { encoding });
      const geomVector = table.getChild('geometry')!;
      expect(geomVector.isValid(0)).toBe(true);
      expect(geomVector.isValid(1)).toBe(false);
    }
  });

  it('selects layers by name and rejects unknown selectors', async () => {
    const dataset = await datasetFromGeoJSON(TWO_LAYER_INPUT);
    dataset.layers[0].name = 'mylayer';
    expect(toArrowTable(dataset, { layer: 'mylayer' }).numRows).toBe(1);
    expect(() => toArrowTable(dataset, { layer: 'nope' })).toThrow(/not found/);
    expect(() => toArrowTable(dataset, { layer: 3 })).toThrow(/out of range/);
  });

  it('selects UUID-shaped names in raw datasets and keeps native IDs strict', async () => {
    const dataset = await datasetFromGeoJSON(TWO_LAYER_INPUT);
    const name = 'deadbeef-1234-4e01-8ace-0123456789ab';
    const [pointLayer] = dataset.layers;
    pointLayer.name = name;
    expect(pointLayer.id).toBeUndefined();
    expect(toArrowTable(dataset, { layer: name }).numRows).toBe(1);
    expect(toArrowTable(dataset, { layer: 0 }).numRows).toBe(1);

    const otherLayer = { ...pointLayer, shapes: [] };
    dataset.layers.push(otherLayer);
    expect(() => toArrowTable(dataset, { layer: name })).toThrow(/ambiguous/i);

    otherLayer.id = 'deadbeef-1234-4e01-8ace-0123456789ac';
    expect(() => toArrowTable(dataset, { layer: name })).toThrow(/not found/);
    expect(toArrowTable(dataset, { layer: otherLayer.id }).numRows).toBe(0);
    otherLayer.id = name;
    expect(toArrowTable(dataset, { layer: name }).numRows).toBe(0);
  });

  it('warns when exporting layer 0 of a multi-layer dataset', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dataset = await datasetFromGeoJSON(TWO_LAYER_INPUT);
    dataset.layers.push({ ...dataset.layers[0], name: 'copy' });
    toArrowTable(dataset);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('2 layers'));
  });

  it('rejects attribute-only layers', async () => {
    const dataset = await datasetFromGeoJSON(TWO_LAYER_INPUT);
    dataset.layers[0].geometry_type = undefined;
    expect(() => toArrowTable(dataset)).toThrow(/no geometry/i);
  });

  it('uses a custom geometry column name', async () => {
    const dataset = await datasetFromGeoJSON(TWO_LAYER_INPUT);
    const table = toArrowTable(dataset, { geometryColumn: 'geom' });
    expect(table.schema.fields.at(-1)!.name).toBe('geom');
    const meta = JSON.parse(table.schema.metadata.get('geo')!);
    expect(meta.primary_column).toBe('geom');
  });

  it('exports CRS resolved from dataset metadata, not only crs_string', async () => {
    const dataset = await datasetFromGeoJSON(TWO_LAYER_INPUT);
    dataset.info = {
      ...dataset.info,
      prj: 'PROJCS["Web Mercator",AUTHORITY["EPSG","3857"]]',
    };

    const table = toArrowTable(dataset, { encoding: 'wkb' });
    const crs = parseGeoMetadata(table.schema.metadata)?.columns.geometry.crs as {
      id: { authority: string; code: number };
    };
    expect(crs.id).toEqual({ authority: 'EPSG', code: 3857 });

    const extMeta = JSON.parse(
      table.schema.fields.at(-1)!.metadata.get('ARROW:extension:metadata')!,
    );
    expect(extMeta.crs.id).toEqual({ authority: 'EPSG', code: 3857 });
  });

  it('writes crs:null for unknown CRS labels instead of implying CRS84', async () => {
    const dataset = await datasetFromGeoJSON(TWO_LAYER_INPUT);
    dataset.info = { ...dataset.info, crs_string: '+proj=utm +zone=10' };

    const table = toArrowTable(dataset, { encoding: 'wkb' });
    const column = parseGeoMetadata(table.schema.metadata)?.columns.geometry;
    expect(column?.crs).toBeNull();
    expect(
      JSON.parse(table.schema.fields.at(-1)!.metadata.get('ARROW:extension:metadata')!),
    ).toEqual({ crs: null });
  });

  it('writes crs:null when source data has no explicit CRS metadata', async () => {
    const dataset = await datasetFromGeoJSON(TWO_LAYER_INPUT);
    delete dataset.info?.crs_string;
    delete dataset.info?.prj;
    delete dataset.info?.wkt1;
    delete dataset.info?.crs;

    const table = toArrowTable(dataset, { encoding: 'wkb' });
    const column = parseGeoMetadata(table.schema.metadata)?.columns.geometry;
    expect(column?.crs).toBeNull();
  });

  it('omits CRS for GeoParquet default WGS84 lon/lat data', async () => {
    const dataset = await datasetFromGeoJSON(TWO_LAYER_INPUT);
    dataset.info = { ...dataset.info, crs_string: 'EPSG:4326' };

    const table = toArrowTable(dataset, { encoding: 'wkb' });
    const column = parseGeoMetadata(table.schema.metadata)?.columns.geometry;
    expect(column).not.toHaveProperty('crs');
  });

  it('uses a unique bbox covering column name when attributes already contain bbox', async () => {
    const dataset = await datasetFromGeoJSON({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { bbox: 'kept', id: 1 },
          geometry: { type: 'Point', coordinates: [3, 4] },
        },
      ],
    });

    const table = toArrowTable(dataset, { bboxColumn: 'bbox' });
    const names = table.schema.fields.map((field) => field.name);
    expect(names).toContain('bbox');
    expect(names).toContain('bbox_1');
    expect(table.getChild('bbox')!.get(0)).toBe('kept');
    expect(table.getChild('bbox_1')!.get(0)?.toJSON()).toEqual({
      xmin: 3,
      ymin: 4,
      xmax: 3,
      ymax: 4,
    });

    const column = parseGeoMetadata(table.schema.metadata)?.columns.geometry;
    expect(column?.covering?.bbox).toEqual({
      xmin: ['bbox_1', 'xmin'],
      ymin: ['bbox_1', 'ymin'],
      xmax: ['bbox_1', 'xmax'],
      ymax: ['bbox_1', 'ymax'],
    });
  });

  it('omits bbox covering metadata when bboxColumn is false', async () => {
    const dataset = await datasetFromGeoJSON(TWO_LAYER_INPUT);
    const table = toArrowTable(dataset, { bboxColumn: false });
    const names = table.schema.fields.map((field) => field.name);
    expect(names).not.toContain('bbox');
    const column = parseGeoMetadata(table.schema.metadata)?.columns.geometry;
    expect(column?.covering).toBeUndefined();
  });

  it('writes null bbox struct rows for null geometries', async () => {
    const dataset = await datasetFromGeoJSON({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { id: 1 },
          geometry: { type: 'Point', coordinates: [1, 2] },
        },
        { type: 'Feature', properties: { id: 2 }, geometry: null },
      ],
    });

    const table = toArrowTable(dataset, { bboxColumn: 'bbox' });
    const bbox = table.getChild('bbox')!;
    expect(bbox.isValid(0)).toBe(true);
    expect(bbox.isValid(1)).toBe(false);
  });

  it('writes complete EPSG:3857 PROJJSON metadata without datum ensembles', async () => {
    const dataset = await datasetFromGeoJSON(TWO_LAYER_INPUT);
    dataset.info = { ...dataset.info, crs_string: 'EPSG:3857' };

    const table = toArrowTable(dataset, { encoding: 'wkb' });
    const column = parseGeoMetadata(table.schema.metadata)?.columns.geometry;
    const crs = column?.crs;
    const crsJson = JSON.stringify(crs);

    expect(crs).toMatchObject({
      $schema: 'https://proj.org/schemas/v0.7/projjson.schema.json',
      type: 'ProjectedCRS',
      id: { authority: 'EPSG', code: 3857 },
    });
    expect(crsJson).not.toContain('datum_ensemble');
    expect(crs).toHaveProperty('base_crs.datum.name', 'World Geodetic System 1984');
    expect(crs).toHaveProperty('coordinate_system.axis', [
      expect.objectContaining({ abbreviation: 'X', direction: 'east', unit: 'metre' }),
      expect.objectContaining({ abbreviation: 'Y', direction: 'north', unit: 'metre' }),
    ]);
  });

  it('includes every observed polygon geometry type in metadata', async () => {
    const dataset = await datasetFromGeoJSON({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { id: 1 },
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [0, 0],
                [1, 0],
                [1, 1],
                [0, 1],
                [0, 0],
              ],
            ],
          },
        },
        {
          type: 'Feature',
          properties: { id: 2 },
          geometry: {
            type: 'MultiPolygon',
            coordinates: [
              [
                [
                  [2, 2],
                  [3, 2],
                  [3, 3],
                  [2, 3],
                  [2, 2],
                ],
              ],
              [
                [
                  [4, 4],
                  [5, 4],
                  [5, 5],
                  [4, 5],
                  [4, 4],
                ],
              ],
            ],
          },
        },
      ],
    });

    const table = toArrowTable(dataset, { encoding: 'wkb' });
    const column = parseGeoMetadata(table.schema.metadata)?.columns.geometry;

    expect(column?.geometry_types).toEqual(['Polygon', 'MultiPolygon']);
  });

  it('writes optional GeoParquet bbox covering metadata and values', async () => {
    const dataset = await datasetFromGeoJSON({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { id: 1 },
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [2, -1],
                [4, -1],
                [4, 3],
                [2, 3],
                [2, -1],
              ],
            ],
          },
        },
        { type: 'Feature', properties: { id: 2 }, geometry: null },
      ],
    });

    const table = toArrowTable(dataset, { encoding: 'wkb', bboxColumn: 'bbox' });
    const column = parseGeoMetadata(table.schema.metadata)?.columns.geometry;
    expect(column?.covering?.bbox).toEqual({
      xmin: ['bbox', 'xmin'],
      ymin: ['bbox', 'ymin'],
      xmax: ['bbox', 'xmax'],
      ymax: ['bbox', 'ymax'],
    });
    expect(table.schema.fields.map((field) => field.name)).toEqual(['id', 'bbox', 'geometry']);
    expect(table.getChild('bbox')!.isValid(0)).toBe(true);
    expect(table.getChild('bbox')!.isValid(1)).toBe(false);
    expect(table.getChild('bbox')!.get(0)?.toJSON()).toEqual({
      xmin: 2,
      ymin: -1,
      xmax: 4,
      ymax: 3,
    });
  });

  it.each(['EPSG:3857', 'EPSG:900913'])(
    'can reproject %s output to GeoParquet default WGS84 lon/lat',
    async (crs) => {
      const lon = 120;
      const lat = 30;
      const radius = 6378137;
      const x = radius * ((lon * Math.PI) / 180);
      const y = radius * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 180 / 2));
      const dataset = await datasetFromGeoJSON({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: { id: 1 },
            geometry: { type: 'Point', coordinates: [x, y] },
          },
        ],
      });
      dataset.info = { ...dataset.info, crs_string: crs };

      const table = toArrowTable(dataset, {
        encoding: 'wkb',
        bboxColumn: 'bbox',
        reprojectToWgs84: true,
      });
      expect(parseGeoMetadata(table.schema.metadata)?.columns.geometry).not.toHaveProperty('crs');

      const decoded = decodeWkb(table.getChild('geometry')!.get(0) as Uint8Array);
      expect(decoded?.type).toBe('point');
      const point = decoded?.type === 'point' ? decoded.points[0] : null;
      expect(point?.[0]).toBeCloseTo(lon, 8);
      expect(point?.[1]).toBeCloseTo(lat, 8);
      const bbox = table.getChild('bbox')!.get(0)?.toJSON() as Record<string, number>;
      expect(bbox.xmin).toBeCloseTo(lon, 8);
      expect(bbox.ymin).toBeCloseTo(lat, 8);
      expect(bbox.xmax).toBeCloseTo(lon, 8);
      expect(bbox.ymax).toBeCloseTo(lat, 8);

      const back = fromArrowTable(table);
      expect(back.info?.crs_string).toBe('EPSG:4326');
      const importedPoint = back.layers[0].shapes?.[0]?.[0];
      if (!Array.isArray(importedPoint)) throw new Error('Expected imported point coordinates');
      expect(importedPoint?.[0]).toBeCloseTo(lon, 8);
      expect(importedPoint?.[1]).toBeCloseTo(lat, 8);
    },
  );

  it('degrades mixed-type attribute columns to strings', async () => {
    const dataset = await datasetFromGeoJSON({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { v: 1 },
          geometry: { type: 'Point', coordinates: [0, 0] },
        },
        {
          type: 'Feature',
          properties: { v: 'two' },
          geometry: { type: 'Point', coordinates: [1, 1] },
        },
      ],
    });
    const table = toArrowTable(dataset);
    expect(table.getChild('v')!.get(0)).toBe('1');
    expect(table.getChild('v')!.get(1)).toBe('two');
  });

  it.each([false, true])(
    'exports mixed columns independently of row order (reversed: %s)',
    async (reversed) => {
      const dataset = await datasetFromGeoJSON({
        type: 'MultiPoint',
        coordinates: [
          [0, 0],
          [1, 1],
          [2, 2],
        ],
      });
      const date = new Date('2024-01-02T03:04:05.000Z');
      const records = [
        {
          mixedNumber: 1,
          mixedBoolean: false,
          mixedDate: date,
          count: 1,
          active: false,
          recordedAt: date,
        },
        {
          mixedNumber: { id: 2 },
          mixedBoolean: 'disabled',
          mixedDate: 'unavailable',
          count: 2,
          active: true,
          recordedAt: date,
        },
        {},
      ];
      const layer = dataset.layers[0];
      layer.shapes = [[[0, 0]], [[1, 1]], [[2, 2]]];
      layer.data = getDefaultMapshaperAdapter().createDataTable(
        reversed ? [...records].reverse() : records,
      );

      const table = toArrowTable(dataset);
      const expected = (values: unknown[]) => (reversed ? values.reverse() : values);
      expect(table.schema.fields.map((field) => field.name)).toEqual([
        'mixedNumber',
        'mixedBoolean',
        'mixedDate',
        'count',
        'active',
        'recordedAt',
        'geometry',
      ]);
      for (const [column, values] of Object.entries({
        mixedNumber: ['1', '{"id":2}', null],
        mixedBoolean: ['false', 'disabled', null],
        mixedDate: ['"2024-01-02T03:04:05.000Z"', 'unavailable', null],
      })) {
        const vector = table.getChild(column)!;
        expect(DataType.isUtf8(vector.type)).toBe(true);
        expect([...vector]).toEqual(expected(values));
      }
      expect(DataType.isFloat(table.getChild('count')!.type)).toBe(true);
      expect([...table.getChild('count')!]).toEqual(expected([1, 2, null]));
      expect(DataType.isBool(table.getChild('active')!.type)).toBe(true);
      expect([...table.getChild('active')!]).toEqual(expected([false, true, null]));
      expect(DataType.isDate(table.getChild('recordedAt')!.type)).toBe(true);
      expect([...table.getChild('recordedAt')!]).toEqual(
        expected([date.getTime(), date.getTime(), null]),
      );
    },
  );

  it('treats a missing attribute as null even if its name exists on the record prototype', async () => {
    const dataset = await datasetFromGeoJSON(TWO_LAYER_INPUT);
    const layer = dataset.layers[0];
    layer.shapes = [[[0, 0]], [[1, 1]]];
    layer.data = getDefaultMapshaperAdapter().createDataTable([{ toString: 'surveyed' }, {}]);

    const table = toArrowTable(dataset);
    expect(table.schema.fields.map((field) => field.name)).toEqual(['toString', 'geometry']);
    expect([...table.getChild('toString')!]).toEqual(['surveyed', null]);
  });
});
