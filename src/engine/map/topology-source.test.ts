import { runInNewContext } from 'node:vm';
import { asMutableTopologySource } from '../../domain/source/source';
import { createTestAdapter } from '../../../test/utils/fixtures';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import mapshaper from 'mapshaper';
import { unzipSync, strFromU8, zipSync } from 'fflate';
import * as fflate from 'fflate';
import { TopologySource } from './topology-source';
import {
  getDefaultMapshaperAdapter,
  type MapshaperAdapter,
} from '../../integrations/mapshaper/adapter';
import type { MapshaperDataset, ReadonlyArcCollection } from '../../shared/types/mapshaper-types';
import { FormatRegistry, registerFormat } from '../../domain/source/format-registry';

vi.mock('fflate', async (importOriginal) => {
  const original = await importOriginal<typeof fflate>();
  return { ...original, unzip: vi.fn(original.unzip) };
});

function setPrivate(target: object, key: string, value: unknown): void {
  Reflect.set(target, key, value);
}

const TWO_GIB = 2 * 1024 * 1024 * 1024;

const FAKE_DATASET: MapshaperDataset = {
  layers: [{ name: 'lyr', geometry_type: 'polygon', shapes: [[[0]]] }],
  arcs: undefined,
  info: {},
};

function arcPoints(arcs: ReadonlyArcCollection, id = 0): number[][] {
  const iter = arcs.getArcIter(id);
  const points = [];
  while (iter.hasNext()) points.push([iter.x, iter.y]);
  return points;
}

function lineDataset(): MapshaperDataset {
  const adapter = getDefaultMapshaperAdapter();
  const arcs = adapter.createArcCollection([
    { xx: Float64Array.of(0, 1, 2), yy: Float64Array.of(0, 1, 0) },
  ]);
  arcs.setThresholds!(Float64Array.of(Infinity, 1, Infinity));
  arcs.setRetainedInterval!(2);
  return {
    arcs,
    layers: [
      {
        name: 'line',
        geometry_type: 'polyline',
        shapes: [[[0]]],
        data: adapter.createDataTable([{ values: ['original'] }]),
      },
    ],
    info: { input_files: ['original.geojson'], crs_string: 'EPSG:4326' },
  };
}

describe('TopologySource.export', () => {
  const originalExport = Reflect.get(mapshaper.internal as object, 'exportFileContent');

  beforeEach(() => {
    Reflect.set(mapshaper.internal as object, 'exportFileContent', vi.fn());
  });

  afterEach(() => {
    Reflect.set(mapshaper.internal as object, 'exportFileContent', originalExport);
  });

  it('rejects when no dataset is loaded', async () => {
    const source = new TopologySource('test');
    await expect(source.export({ format: 'geojson' })).rejects.toThrow(/no dataset/);
  });

  it('forwards the format string verbatim to mapshaper', async () => {
    const exportSpy = vi.fn(() => [
      { filename: 'lyr.json', content: '{"type":"FeatureCollection","features":[]}' },
    ]);
    Reflect.set(mapshaper.internal as object, 'exportFileContent', exportSpy);

    const source = new TopologySource('test');
    setPrivate(source, '_dataset', FAKE_DATASET);

    await source.export({ format: 'geojson' });

    expect(exportSpy).toHaveBeenCalledTimes(1);
    const callArgs = exportSpy.mock.calls[0] as unknown[];
    expect(callArgs[1]).toMatchObject({ format: 'geojson' });
  });

  it('returns a single Blob for GeoJSON output', async () => {
    const payload = '{"type":"FeatureCollection","features":[]}';
    Reflect.set(
      mapshaper.internal as object,
      'exportFileContent',
      vi.fn(() => [{ filename: 'lyr.json', content: payload }]),
    );

    const source = new TopologySource('test');
    setPrivate(source, '_dataset', FAKE_DATASET);

    const blob = await source.export({ format: 'geojson' });
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe('application/geo+json');
    const text = await blob.text();
    expect(text).toBe(payload);
  });

  it('returns a single Blob for TopoJSON output', async () => {
    const payload = '{"type":"Topology","arcs":[],"objects":{}}';
    Reflect.set(
      mapshaper.internal as object,
      'exportFileContent',
      vi.fn(() => [{ filename: 'lyr.topojson', content: payload }]),
    );

    const source = new TopologySource('test');
    setPrivate(source, '_dataset', FAKE_DATASET);

    const blob = await source.export({ format: 'topojson' });
    expect(blob.type).toBe('application/json');
    expect(await blob.text()).toBe(payload);
  });

  it('zips multi-file shapefile output into one application/zip Blob', async () => {
    const shp = new Uint8Array([1, 2, 3, 4]);
    const shx = new Uint8Array([5, 6]);
    const dbf = new Uint8Array([7, 8, 9]);
    const prj = 'GEOGCS["WGS 84",...]';
    Reflect.set(
      mapshaper.internal as object,
      'exportFileContent',
      vi.fn(() => [
        { filename: 'lyr.shp', content: shp },
        { filename: 'lyr.shx', content: shx },
        { filename: 'lyr.dbf', content: dbf },
        { filename: 'lyr.prj', content: prj },
      ]),
    );

    const source = new TopologySource('test');
    setPrivate(source, '_dataset', FAKE_DATASET);

    const blob = await source.export({ format: 'shapefile' });
    expect(blob.type).toBe('application/zip');

    const buf = new Uint8Array(await blob.arrayBuffer());
    const entries = unzipSync(buf);
    expect(Object.keys(entries).sort()).toEqual(['lyr.dbf', 'lyr.prj', 'lyr.shp', 'lyr.shx']);
    expect(entries['lyr.shp']).toEqual(shp);
    expect(entries['lyr.shx']).toEqual(shx);
    expect(entries['lyr.dbf']).toEqual(dbf);
    expect(strFromU8(entries['lyr.prj'])).toBe(prj);
  });

  it('keeps live geometry simplified when the built-in exporter throws', async () => {
    const dataset = lineDataset();
    Reflect.set(
      mapshaper.internal as object,
      'exportFileContent',
      vi.fn((snapshot: MapshaperDataset) => {
        expect(arcPoints(dataset.arcs!)).toEqual([
          [0, 0],
          [2, 0],
        ]);
        expect(arcPoints(snapshot.arcs!)).toEqual([
          [0, 0],
          [1, 1],
          [2, 0],
        ]);
        throw new Error('boom');
      }),
    );
    const source = new TopologySource('test');
    source.setDataset(dataset);

    await expect(source.export({ format: 'geojson' })).rejects.toThrow(/boom/);
    expect(dataset.arcs!.getRetainedInterval!()).toBe(2);
  });

  it('produces byte-equal Blobs across repeated export calls', async () => {
    Reflect.set(
      mapshaper.internal as object,
      'exportFileContent',
      vi.fn(() => [{ filename: 'lyr.json', content: '{"a":1}' }]),
    );

    const source = new TopologySource('test');
    setPrivate(source, '_dataset', FAKE_DATASET);

    const a = await source.export({ format: 'geojson' });
    const b = await source.export({ format: 'geojson' });
    expect(await a.text()).toBe(await b.text());
  });

  it('routes msx through exportPackedDatasets (not exportFileContent)', async () => {
    const exportFileContent = vi.fn();
    const exportPackedDatasets = vi.fn(async () => [
      { filename: 'mapshaper_snapshot.msx', content: new Uint8Array([0xff, 0xfe, 0xfd]) },
    ]);
    Reflect.set(mapshaper.internal as object, 'exportFileContent', exportFileContent);
    const originalPack = Reflect.get(mapshaper.internal as object, 'exportPackedDatasets');
    Reflect.set(mapshaper.internal as object, 'exportPackedDatasets', exportPackedDatasets);

    try {
      const source = new TopologySource('test');
      setPrivate(source, '_dataset', FAKE_DATASET);
      const blob = await source.export({ format: 'msx' });

      expect(exportFileContent).not.toHaveBeenCalled();
      expect(exportPackedDatasets).toHaveBeenCalledTimes(1);
      const args = exportPackedDatasets.mock.calls[0] as unknown[];
      expect(args[0]).toEqual([FAKE_DATASET]);
      expect(args[1]).toMatchObject({ compact: true });
      expect(blob.type).toBe('application/octet-stream');
      const buf = new Uint8Array(await blob.arrayBuffer());
      expect(Array.from(buf)).toEqual([0xff, 0xfe, 0xfd]);
    } finally {
      Reflect.set(mapshaper.internal as object, 'exportPackedDatasets', originalPack);
    }
  });

  it('msx export serializes a compacted copy, leaving the live dataset untouched', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const source = new TopologySource('msx-orphan');
    await source.setData({
      filename: 'a.geojson',
      content: new TextEncoder().encode(
        JSON.stringify({
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              properties: {},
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
          ],
        }),
      ),
    });
    const live = asMutableTopologySource(source).getDataset()!;
    const liveArcCount = live.arcs!.size();
    adapter.appendArc(live.arcs!, [
      [5, 5],
      [6, 6],
    ]);
    expect(live.arcs!.size()).toBe(liveArcCount + 1);

    const seen: number[] = [];
    const spy = vi
      .spyOn(adapter, 'exportPackedDatasets')
      .mockImplementation(async (datasets: MapshaperDataset[]) => {
        const dataset = datasets[0]!;
        seen.push(dataset.arcs!.size());
        expect(dataset).not.toBe(live);
        return [{ filename: 'a.msx', content: new Uint8Array([0]) }];
      });
    try {
      await source.export({ format: 'msx' });
    } finally {
      spy.mockRestore();
    }
    expect(seen).toEqual([liveArcCount]);
    expect(live.arcs!.size()).toBe(liveArcCount + 1);
  });
});

describe('TopologySource.setData', () => {
  it.each([
    ['roads.shp', 'roads.shp', 'first.zip', 'second.zip'],
    ['roads.shp', 'ROADS.SHP', 'first.zip', 'second.zip'],
    ['roads.shp', 'ROADS.SHP', 'first.zip', undefined],
    ['ROADS.SHP', 'roads.shp', undefined, 'second.zip'],
    ['nested/roads.shp', 'roads.shp', undefined, 'second.zip'],
    ['roads.geojson', 'ROADS.GEOJSON', undefined, undefined],
  ] as const)('rejects conflicting input basenames %s / %s from %s / %s without replacing live data', async (firstName, secondName, firstArchive, secondArchive) => {
    const source = new TopologySource('t');
    const firstContent = new TextEncoder().encode('{"type":"Point","coordinates":[1,2]}');
    const secondContent = new TextEncoder().encode('{"type":"Point","coordinates":[3,4]}');
    await source.setData({ filename: 'original.geojson', content: firstContent });
    const original = source.getDataset();
    const onData = vi.fn();
    source.on('data', onData);

    const load = source.setData([
      {
        filename: firstArchive ?? firstName,
        content: firstArchive ? zipSync({ [firstName]: firstContent }) : firstContent,
      },
      {
        filename: secondArchive ?? secondName,
        content: secondArchive ? zipSync({ [secondName]: secondContent }) : secondContent,
      },
    ]);

    await expect(load).rejects.toThrow(/duplicate basename/i);
    await expect(load).rejects.toThrow(firstArchive ?? firstName);
    await expect(load).rejects.toThrow(secondArchive ?? secondName);
    expect(source.getDataset()).toBe(original);
    expect(onData).not.toHaveBeenCalled();
  });

  it('imports distinct files from multiple archives and a loose input', async () => {
    const source = new TopologySource('t');
    const bytes = new TextEncoder().encode('{"type":"Point","coordinates":[1,2]}');
    const archives: Uint8Array[] = [];
    for (const name of ['roads', 'districts']) {
      const input = new TopologySource(name);
      await input.setData({ filename: `${name}.geojson`, content: bytes });
      archives.push(
        new Uint8Array(await (await input.export({ format: 'shapefile' })).arrayBuffer()),
      );
    }

    await source.setData([
      { filename: 'first.zip', content: archives[0] },
      { filename: 'second.zip', content: archives[1] },
      { filename: 'places.geojson', content: bytes },
    ]);

    expect(source.getLayers().map((layer) => layer.name)).toEqual(['roads', 'districts', 'places']);
    expect(source.getLayers().map((layer) => layer.shapes?.length)).toEqual([1, 1, 1]);
  });

  it('rejects conflicting auxiliary files even when archive primary files differ', async () => {
    const source = new TopologySource('t');
    const bytes = new TextEncoder().encode('{"type":"Point","coordinates":[1,2]}');
    const load = source.setData([
      {
        filename: 'first.zip',
        content: zipSync({ 'roads.shp': bytes, 'shared.dbf': new Uint8Array([1]) }),
      },
      {
        filename: 'second.zip',
        content: zipSync({ 'districts.shp': bytes, 'SHARED.DBF': new Uint8Array([2]) }),
      },
    ]);

    await expect(load).rejects.toThrow(/duplicate basename.*SHARED\.DBF/i);
    await expect(load).rejects.toThrow('first.zip/shared.dbf');
    await expect(load).rejects.toThrow('second.zip/SHARED.DBF');
    expect(source.getDataset()).toBeUndefined();
  });

  it('imports every shapefile in one zip', async () => {
    const runImport = vi.fn<MapshaperAdapter['runImport']>(async () => FAKE_DATASET);
    const splitSelfIntersectingPolygonRings = vi.fn();
    const adapter = {
      runImport,
      splitSelfIntersectingPolygonRings,
    } as unknown as MapshaperAdapter;
    const source = new TopologySource('t', { adapter });
    const content = zipSync({
      'roads.shp': new Uint8Array([1]),
      'roads.dbf': new Uint8Array([2]),
      'districts.SHP': new Uint8Array([3]),
      'districts.DBF': new Uint8Array([4]),
    });

    await source.setData({ filename: 'multiple.zip', content });

    expect(runImport).toHaveBeenCalledTimes(1);
    expect(runImport.mock.calls[0][0]).toBe('-i "roads.shp" "districts.SHP"');
    expect(Object.keys(runImport.mock.calls[0][1]).sort()).toEqual([
      'districts.DBF',
      'districts.SHP',
      'roads.dbf',
      'roads.shp',
    ]);
  });

  it('splits self-touching polygon rings after importing a zipped Shapefile', async () => {
    const runImport = vi.fn<MapshaperAdapter['runImport']>(async () => FAKE_DATASET);
    const splitSelfIntersectingPolygonRings = vi.fn();
    const adapter = {
      runImport,
      splitSelfIntersectingPolygonRings,
    } as unknown as MapshaperAdapter;
    const source = new TopologySource('t', { adapter });
    const content = zipSync({
      'land.shp': new Uint8Array([1]),
      'land.dbf': new Uint8Array([2]),
    });

    await source.setData({ filename: 'land.zip', content });

    expect(splitSelfIntersectingPolygonRings).toHaveBeenCalledOnce();
    expect(splitSelfIntersectingPolygonRings).toHaveBeenCalledWith(FAKE_DATASET);
  });

  it('splits self-touching rings after importing TopoJSON through a .json file', async () => {
    const dataset = {
      ...FAKE_DATASET,
      info: { input_files: ['land.json'], input_formats: ['topojson'] },
    };
    const runImport = vi.fn<MapshaperAdapter['runImport']>(async () => dataset);
    const splitSelfIntersectingPolygonRings = vi.fn();
    const adapter = {
      runImport,
      splitSelfIntersectingPolygonRings,
    } as unknown as MapshaperAdapter;
    const source = new TopologySource('t', { adapter });

    await source.setData({
      filename: 'land.json',
      content: new TextEncoder().encode('{\"type\":\"Topology\"}'),
    });

    expect(splitSelfIntersectingPolygonRings).toHaveBeenCalledOnce();
    expect(splitSelfIntersectingPolygonRings).toHaveBeenCalledWith(dataset);
  });

  it('does not normalize non-Shapefile layers in a mixed import', async () => {
    const runImport = vi.fn<MapshaperAdapter['runImport']>(async () => FAKE_DATASET);
    const splitSelfIntersectingPolygonRings = vi.fn();
    const adapter = {
      runImport,
      splitSelfIntersectingPolygonRings,
    } as unknown as MapshaperAdapter;
    const source = new TopologySource('t', { adapter });

    await source.setData([
      { filename: 'land.shp', content: new Uint8Array([1]) },
      { filename: 'overlay.geojson', content: new Uint8Array([123, 125]) },
    ]);

    expect(splitSelfIntersectingPolygonRings).not.toHaveBeenCalled();
  });

  it('rejects Shapefile imports when the adapter lacks ring normalization', async () => {
    const adapter = {
      runImport: vi.fn(async () => FAKE_DATASET),
    } as unknown as MapshaperAdapter;
    const source = new TopologySource('t', { adapter });

    await expect(
      source.setData({ filename: 'land.shp', content: new Uint8Array([1]) }),
    ).rejects.toThrow(/splitSelfIntersectingPolygonRings/);
  });

  it('derives filenames from root-relative URLs before import', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'application/geo+json' }),
      arrayBuffer: async () => new Uint8Array([123, 125]).buffer,
    } as Response);
    const runImport = vi.fn<MapshaperAdapter['runImport']>(async () => FAKE_DATASET);

    try {
      const source = new TopologySource('roads', {
        adapter: createTestAdapter({ runImport }),
      });

      await source.setData('/data/roads.geojson');

      expect(fetchSpy).toHaveBeenCalledWith('/data/roads.geojson', expect.any(Object));
      expect(runImport).toHaveBeenCalledTimes(1);
      expect(runImport.mock.calls[0][0]).toBe('-i "roads.geojson"');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('rejects oversized URL imports from Content-Length before buffering the body', async () => {
    const arrayBuffer = vi.fn(async () => new Uint8Array(5).buffer);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({
        'Content-Type': 'application/geo+json',
        'Content-Length': '5',
      }),
      arrayBuffer,
    } as unknown as Response);
    const source = new TopologySource('roads', { resourceLimits: { maxInputBytes: 4 } });

    try {
      await expect(source.setData('/data/roads.geojson')).rejects.toThrow(/input byte limit/i);
      expect(arrayBuffer).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('rejects streamed URL imports that exceed the byte limit without Content-Length', async () => {
    const response = new Response(new Uint8Array([1, 2, 3, 4, 5]), {
      headers: { 'Content-Type': 'application/geo+json' },
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
    const source = new TopologySource('roads', { resourceLimits: { maxInputBytes: 4 } });

    try {
      await expect(source.setData('/data/roads.geojson')).rejects.toThrow(/input byte limit/i);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('applies the input byte limit to the total size of multi-file imports', async () => {
    const runImport = vi.fn<MapshaperAdapter['runImport']>(async () => FAKE_DATASET);
    const source = new TopologySource('roads', {
      adapter: createTestAdapter({ runImport }),
      resourceLimits: { maxInputBytes: 4 },
    });

    await expect(
      source.setData([
        { filename: 'a.geojson', content: new Uint8Array(3) },
        { filename: 'b.geojson', content: new Uint8Array(2) },
      ]),
    ).rejects.toThrow(/input byte limit/i);
    expect(runImport).not.toHaveBeenCalled();
  });

  it('marks GeoJSON imports as EPSG:4326 when mapshaper provides no CRS metadata', async () => {
    // RFC 7946 fixes GeoJSON to WGS84 lon/lat; without this the CRS stays
    // "unknown" and GeoParquet exports write `crs: null`.
    const runImport = vi.fn<MapshaperAdapter['runImport']>(async () => ({
      ...FAKE_DATASET,
      info: {},
    }));
    const source = new TopologySource('t', { adapter: createTestAdapter({ runImport }) });

    await source.setData({ filename: 'a.geojson', content: new Uint8Array([123, 125]) });

    expect(source.getDataset()?.info?.crs_string).toBe('EPSG:4326');
  });

  it('does not mark shapefile imports as EPSG:4326 without CRS metadata', async () => {
    const runImport = vi.fn<MapshaperAdapter['runImport']>(async () => ({
      ...FAKE_DATASET,
      info: {},
    }));
    const splitSelfIntersectingPolygonRings = vi.fn();
    const adapter = {
      runImport,
      splitSelfIntersectingPolygonRings,
    } as unknown as MapshaperAdapter;
    const source = new TopologySource('t', { adapter });

    await source.setData({ filename: 'a.shp', content: new Uint8Array([0]) });

    expect(source.getDataset()?.info?.crs_string).toBeUndefined();
  });

  it('does not override CRS metadata already carried by the imported dataset', async () => {
    const runImport = vi.fn<MapshaperAdapter['runImport']>(async () => ({
      ...FAKE_DATASET,
      info: { prj: 'PROJCS["X",AUTHORITY["EPSG","3857"]]' },
    }));
    const source = new TopologySource('t', { adapter: createTestAdapter({ runImport }) });

    await source.setData({ filename: 'a.geojson', content: new Uint8Array([123, 125]) });

    expect(source.getDataset()?.info?.crs_string).toBeUndefined();
    expect(source.getCRS()).toBe('EPSG:3857');
  });

  it('normalizes imported data before committing or firing data', async () => {
    const imported = { ...FAKE_DATASET, info: { crs_string: 'EPSG:4326' } };
    const normalized = { ...FAKE_DATASET, info: { crs_string: 'EPSG:3857' } };
    const source = new TopologySource('managed', {
      adapter: createTestAdapter({ runImport: vi.fn(async () => imported) }),
    });
    const normalize = vi.fn(async () => normalized);
    const observed: unknown[] = [];
    source.setDatasetNormalizer(normalize);
    source.on('data', () => observed.push(source.getDataset()));

    await source.setData({ filename: 'a.geojson', content: new Uint8Array([1]) });

    expect(normalize).toHaveBeenCalledWith(imported);
    expect(source.getDataset()).toBe(normalized);
    expect(observed).toEqual([normalized]);
  });

  it('keeps the previous dataset when normalization fails', async () => {
    const previous = { ...FAKE_DATASET, info: { crs_string: 'EPSG:3857' } };
    const source = new TopologySource('managed', {
      adapter: createTestAdapter({
        runImport: vi.fn(async () => ({
          ...FAKE_DATASET,
          info: { crs_string: 'EPSG:4326' },
        })),
      }),
    });
    source.setDataset(previous);
    source.setDatasetNormalizer(async () => {
      throw new Error('projection failed');
    });
    const dataEvents = vi.fn();
    source.on('data', dataEvents);

    await expect(
      source.setData({ filename: 'a.geojson', content: new Uint8Array([1]) }),
    ).rejects.toThrow('projection failed');

    expect(source.getDataset()).toBe(previous);
    expect(dataEvents).not.toHaveBeenCalled();
  });

  it('runs the normalizer commit assertion before committing normalized data', async () => {
    const imported = { ...FAKE_DATASET, info: { crs_string: 'EPSG:4326' } };
    const normalized = { ...FAKE_DATASET, info: { crs_string: 'EPSG:3857' } };
    const source = new TopologySource('managed', {
      adapter: createTestAdapter({ runImport: vi.fn(async () => imported) }),
    });
    const assertCommittable = vi.fn();
    source.setDatasetNormalizer(async () => ({ dataset: normalized, assertCommittable }));

    await source.setData({ filename: 'a.geojson', content: new Uint8Array([1]) });

    expect(assertCommittable).toHaveBeenCalledTimes(1);
    expect(source.getDataset()).toBe(normalized);
  });

  it('keeps the previous dataset when the normalizer commit assertion fails', async () => {
    const previous = { ...FAKE_DATASET, info: { crs_string: 'EPSG:3857' } };
    const source = new TopologySource('managed', {
      adapter: createTestAdapter({
        runImport: vi.fn(async () => ({
          ...FAKE_DATASET,
          info: { crs_string: 'EPSG:4326' },
        })),
      }),
    });
    source.setDataset(previous);
    source.setDatasetNormalizer(async () => ({
      dataset: { ...FAKE_DATASET, info: { crs_string: 'EPSG:4490' } },
      assertCommittable: () => {
        throw new Error('Map CRS changed during source normalization for "managed"');
      },
    }));
    const dataEvents = vi.fn();
    source.on('data', dataEvents);

    await expect(
      source.setData({ filename: 'a.geojson', content: new Uint8Array([1]) }),
    ).rejects.toThrow('Map CRS changed during source normalization');

    expect(source.getDataset()).toBe(previous);
    expect(dataEvents).not.toHaveBeenCalled();
  });

  it('passes direct text formats to the importer as strings', async () => {
    const runImport = vi.fn<MapshaperAdapter['runImport']>(async () => FAKE_DATASET);
    const adapter = {
      runImport,
      splitSelfIntersectingPolygonRings: vi.fn(),
    } as unknown as MapshaperAdapter;
    const source = new TopologySource('t', { adapter });

    await source.setData({
      filename: 'data.kml',
      content: new TextEncoder().encode('<kml/>'),
    });

    expect(typeof runImport.mock.calls[0][1]['data.kml']).toBe('string');
  });

  it('passes array-input KML to the importer as a string', async () => {
    const runImport = vi.fn<MapshaperAdapter['runImport']>(async () => FAKE_DATASET);
    const adapter = {
      runImport,
      splitSelfIntersectingPolygonRings: vi.fn(),
    } as unknown as MapshaperAdapter;
    const source = new TopologySource('t', { adapter });

    await source.setData([{ filename: 'a.kml', content: new TextEncoder().encode('<kml/>') }]);

    expect(typeof runImport.mock.calls[0][1]['a.kml']).toBe('string');
  });
  it('imports KML bytes with polygon Placemarks (real mapshaper)', async () => {
    const kml = `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2"><Document>
<Placemark><name>box</name><Polygon><outerBoundaryIs><LinearRing>
<coordinates>0,0 1,0 1,1 0,1 0,0</coordinates>
</LinearRing></outerBoundaryIs></Polygon></Placemark>
</Document></kml>`;
    const source = new TopologySource('kml');

    await source.setData({ filename: 'data.kml', content: new TextEncoder().encode(kml) });

    const layers = source.getLayers();
    expect(layers.map((layer) => layer.geometry_type)).toEqual(['polygon']);
    expect(layers[0].shapes?.length).toBe(1);
    expect(source.getExtent().width).toBeGreaterThan(0);
  });
});

describe('TopologySource.reproject', () => {
  it('preserves degree-minute-second quotes when reprojecting to another prime meridian', async () => {
    const utm = '+proj=utm +zone=33 +datum=WGS84 +units=m';
    const target = `${utm} +pm=2d20'15"E`;
    const source = new TopologySource('meridian');
    await source.replaceDataset({
      info: { crs_string: `${utm} +pm=paris` },
      layers: [{ name: 'points', geometry_type: 'point', shapes: [[[501100, 5000]]] }],
    });

    await source.reproject(target);

    expect(source.getCRS()).toBe(target);
    expect(source.getExtent().xmin).toBeCloseTo(501069.86304, 5);
    expect(source.getExtent().ymin).toBeCloseTo(4999.999996, 5);
  });

  it('rejects a blank target CRS without changing the source', async () => {
    const crs = '+proj=utm +zone=33 +datum=WGS84 +units=m +pm=paris';
    const source = new TopologySource('blank-target');
    const dataset: MapshaperDataset = {
      info: { crs_string: crs },
      layers: [{ name: 'points', geometry_type: 'point', shapes: [[[501100, 5000]]] }],
    };
    await source.replaceDataset(dataset);
    const onData = vi.fn();
    source.on('data', onData);

    await expect(source.reproject('   ')).rejects.toThrow();

    expect(source.getDataset()).toBe(dataset);
    expect(source.getCRS()).toBe(crs);
    expect(source.getLayers()[0].shapes).toEqual([[[501100, 5000]]]);
    expect(onData).not.toHaveBeenCalled();
  });

  it('keeps the source CRS available while real mapshaper projects GeoJSON coordinates', async () => {
    const source = new TopologySource('test');
    const content = new TextEncoder().encode(
      JSON.stringify({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: {},
            geometry: { type: 'Point', coordinates: [-122.405, 37.7819] },
          },
          {
            type: 'Feature',
            properties: {},
            geometry: { type: 'Point', coordinates: [-122.395, 37.7919] },
          },
        ],
      }),
    );

    await source.setData({ filename: 'points.geojson', content });
    await source.reproject('EPSG:3857');

    const extent = source.getExtent();
    expect(source.getCRS()).toBe('EPSG:3857');
    expect(extent.xmin).toBeLessThan(-10_000_000);
    expect(extent.ymin).toBeGreaterThan(4_000_000);
  });

  it('reprojects projected coordinates whose CRS is represented only by crs_string', async () => {
    const source = new TopologySource('test');
    const content = new TextEncoder().encode(
      JSON.stringify({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: {},
            geometry: { type: 'Point', coordinates: [-7_000_000, 5_500_000] },
          },
        ],
      }),
    );

    await source.setData({ filename: 'point.geojson', content });
    const dataset = source.getDataset()!;
    setPrivate(source, '_dataset', {
      ...dataset,
      info: { crs_string: 'EPSG:3857' },
    });

    await source.reproject('EPSG:4326');

    const extent = source.getExtent();
    expect(source.getCRS()).toBe('EPSG:4326');
    expect(extent.xmin).toBeGreaterThan(-70);
    expect(extent.xmin).toBeLessThan(-50);
    expect(extent.ymin).toBeGreaterThan(30);
    expect(extent.ymin).toBeLessThan(50);
  });

  it('resolves EPSG targets before calling mapshaper directly', async () => {
    const source = new TopologySource('test');
    const dataset = { ...FAKE_DATASET, info: {} };
    const resultDataset = { ...FAKE_DATASET, info: {} };

    setPrivate(source, '_dataset', dataset);

    const adapter = getDefaultMapshaperAdapter();
    const runOnDatasetSpy = vi
      .spyOn(adapter, 'runOnDatasetParsed')
      .mockResolvedValue(resultDataset);

    try {
      await source.reproject('EPSG:4490');

      expect(runOnDatasetSpy).toHaveBeenCalledTimes(1);
      const commands = runOnDatasetSpy.mock.calls[0][0];
      expect(commands).toHaveLength(1);
      expect(commands[0].name).toBe('proj');
      expect(commands[0].options.crs).toContain('+ellps=GRS80');
      expect(commands[0].options.crs).not.toContain('EPSG:4490');
      expect(source.getDataset()?.info?.crs_string).toBe('EPSG:4490');
    } finally {
      runOnDatasetSpy.mockRestore();
    }
  });
  it('blocks independent CRS changes while the source is managed by a map', async () => {
    const dataset = {
      ...FAKE_DATASET,
      info: { crs_string: 'EPSG:3857' },
    };
    const runOnDatasetParsed = vi.fn(async () => dataset);
    const source = new TopologySource('managed', {
      adapter: createTestAdapter({ runOnDatasetParsed }),
    });
    source.setDataset(dataset);
    source.setManagedCRS(() => 'EPSG:3857');

    await expect(source.reproject('EPSG:4326')).rejects.toThrow(
      'use map.reproject() to change its CRS',
    );
    expect(runOnDatasetParsed).not.toHaveBeenCalled();
  });

  it('reprojects a managed source to the current map CRS', async () => {
    const dataset = { ...FAKE_DATASET, info: { crs_string: 'EPSG:3857' } };
    const projected = { ...FAKE_DATASET, info: {} };
    const runOnDatasetParsed = vi.fn(async () => projected);
    const source = new TopologySource('managed', {
      adapter: createTestAdapter({
        copyDataset: (value: MapshaperDataset) => ({ ...value }),
        runOnDatasetParsed,
      }),
    });
    source.setDataset(dataset);
    source.setManagedCRS(() => 'EPSG:3857');

    await source.reproject('EPSG:3857');

    expect(runOnDatasetParsed).toHaveBeenCalledTimes(1);
    expect(source.getDataset()).toBe(projected);
    expect(source.getDataset()?.info?.crs_string).toBe('EPSG:3857');
  });

  it('rejects a managed reprojection when the owning map CRS changes mid-flight', async () => {
    const dataset = { ...FAKE_DATASET, info: { crs_string: 'EPSG:3857' } };
    const { promise, resolve } = Promise.withResolvers<MapshaperDataset>();
    const runOnDatasetParsed = vi.fn(() => promise);
    const source = new TopologySource('managed', {
      adapter: createTestAdapter({
        copyDataset: (value: MapshaperDataset) => ({ ...value }),
        runOnDatasetParsed,
      }),
    });
    source.setDataset(dataset);
    let managedCrs = 'EPSG:3857';
    source.setManagedCRS(() => managedCrs);

    const reprojection = source.reproject('EPSG:3857');
    await vi.waitFor(() => expect(runOnDatasetParsed).toHaveBeenCalled());
    managedCrs = 'EPSG:4490';
    resolve({ ...FAKE_DATASET, info: {} });

    await expect(reprojection).rejects.toThrow('Map CRS changed during reprojection');
    expect(source.getDataset()).toBe(dataset);
  });

  it('rejects a managed reprojection when the dataset is replaced mid-flight', async () => {
    const dataset = { ...FAKE_DATASET, info: { crs_string: 'EPSG:3857' } };
    const { promise, resolve } = Promise.withResolvers<MapshaperDataset>();
    const runOnDatasetParsed = vi.fn(() => promise);
    const source = new TopologySource('managed', {
      adapter: createTestAdapter({
        copyDataset: (value: MapshaperDataset) => ({ ...value }),
        runOnDatasetParsed,
      }),
    });
    source.setDataset(dataset);
    source.setManagedCRS(() => 'EPSG:3857');

    const reprojection = source.reproject('EPSG:3857');
    await vi.waitFor(() => expect(runOnDatasetParsed).toHaveBeenCalled());
    source.setDataset({ ...FAKE_DATASET, info: { crs_string: 'EPSG:3857' } }, false);
    resolve({ ...FAKE_DATASET, info: {} });

    await expect(reprojection).rejects.toThrow('changed during reprojection');
  });

  it('uses caller-provided CRS metadata when the projection input is already resolved', async () => {
    const source = new TopologySource('test');
    const dataset = { ...FAKE_DATASET, info: { crs_string: 'EPSG:4326' } };
    const resultDataset = { ...FAKE_DATASET, info: { crs_string: 'EPSG:4326' } };
    setPrivate(source, '_dataset', dataset);

    const adapter = getDefaultMapshaperAdapter();
    const runOnDatasetSpy = vi
      .spyOn(adapter, 'runOnDatasetParsed')
      .mockImplementation(async (_cmd, input) => {
        expect(input.info?.crs_string).toBe('EPSG:4326');
        return resultDataset;
      });

    try {
      await source.reproject('+proj=longlat +ellps=GRS80 +no_defs +type=crs', 'EPSG:4490');

      expect(source.getDataset()?.info?.crs_string).toBe('EPSG:4490');
      expect(source.getDataset()?.info?.prj).toBeUndefined();
      expect(source.getDataset()?.info?.wkt1).toBeUndefined();
    } finally {
      runOnDatasetSpy.mockRestore();
    }
  });
});

describe('TopologySource snapshot round-trip (real mapshaper)', () => {
  const TINY_GEOJSON = JSON.stringify({
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: { name: 'box', score: 7 },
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
    ],
  });

  function importGeoJSON(filename: string, contentString: string): Promise<TopologySource> {
    return new Promise((resolve, reject) => {
      const source = new TopologySource('rt');
      source.on('data', () => resolve(source));
      source.on('error', (e: any) => reject(e?.error ?? e));
      void source.setData({ filename, content: new TextEncoder().encode(contentString) });
    });
  }

  function summarize(source: TopologySource) {
    const ds = source.getDataset()!;
    return {
      layerNames: ds.layers.map((l: any) => l.name),
      geoms: ds.layers.map((l: any) => l.geometry_type),
      shapeCounts: ds.layers.map((l: any) => l.shapes?.length ?? 0),
      arcCount: ds.arcs ? ((ds.arcs as any).size?.() ?? null) : null,
    };
  }

  it('round-trips layer names, geometry types, shape counts, and arc count via .msx', async () => {
    const original = await importGeoJSON('box.geojson', TINY_GEOJSON);
    const before = summarize(original);

    const blob = await original.export({ format: 'msx' });
    expect(blob.type).toBe('application/octet-stream');
    const bytes = new Uint8Array(await blob.arrayBuffer());

    await new Promise<void>((resolve, reject) => {
      const fresh = new TopologySource('rt2');
      fresh.on('data', () => {
        const after = summarize(fresh);
        try {
          expect(after.layerNames).toEqual(before.layerNames);
          expect(after.geoms).toEqual(before.geoms);
          expect(after.shapeCounts).toEqual(before.shapeCounts);
          expect(after.arcCount).toEqual(before.arcCount);
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      fresh.on('error', (e: any) => reject(e?.error ?? e));
      void fresh.setData({ filename: 'roundtrip.msx', content: bytes });
    });
  });

  it.each([
    ['geojson', 'line.geojson'],
    ['topojson', 'line.topojson'],
    ['shapefile', 'line.zip'],
    ['msx', 'line.msx'],
  ] as const)('exports full coordinates from an active LOD as %s', async (format, filename) => {
    const dataset = lineDataset();
    const source = new TopologySource('line');
    source.setDataset(dataset);
    const pending = source.export({ format });
    const liveWhilePending = arcPoints(dataset.arcs!);
    const blob = await pending;
    expect(liveWhilePending).toEqual([
      [0, 0],
      [2, 0],
    ]);

    const imported = new TopologySource('imported');
    await imported.setData({ filename, content: new Uint8Array(await blob.arrayBuffer()) });
    expect(arcPoints(imported.getArcs()!)).toEqual([
      [0, 0],
      [1, 1],
      [2, 0],
    ]);
    expect(dataset.arcs!.getRetainedInterval!()).toBe(2);
  });

  it.each([
    'native',
    'structural',
    'cross-realm',
  ])('keeps a %s DBF byte-for-byte after exporting its attributes to GeoJSON', async (kind) => {
    const source = new TopologySource('line');
    const dataset = lineDataset();
    dataset.layers[0].data = getDefaultMapshaperAdapter().createDataTable([{ name: 'Road' }]);
    source.setDataset(dataset);
    const blob = await source.export({ format: 'shapefile' });
    const files = unzipSync(new Uint8Array(await blob.arrayBuffer()));
    const originalDbf = files['line.dbf'];
    originalDbf[1] = (originalDbf[1] + 1) % 256;

    const imported = new TopologySource('imported');
    await imported.setData({ filename: 'line.zip', content: zipSync(files) });
    if (kind !== 'native') {
      const layer = asMutableTopologySource(imported).getDataset()!.layers[0];
      const dbf = layer.data!;
      const structural = {
        ...dbf,
        getRecordAt: dbf.getRecordAt!.bind(dbf),
        ...(kind === 'cross-realm'
          ? {
              exportAsDbf: () =>
                runInNewContext('Uint8Array.from(bytes).buffer', {
                  bytes: originalDbf,
                }) as ArrayBuffer,
            }
          : {}),
      };
      imported.setDataset({ ...lineDataset(), layers: [{ ...layer, data: structural }] });
    }
    const geojson = await imported.export({ format: 'geojson' });
    expect(JSON.parse(await geojson.text()).features[0].properties).toEqual({ name: 'Road' });
    const reexported = await imported.export({ format: 'shapefile' });
    const result = unzipSync(new Uint8Array(await reexported.arrayBuffer()));
    expect(result['line.dbf']).toEqual(originalDbf);
  });

  it('adds the required shapefile FID only to the exported rows', async () => {
    const dataset = lineDataset();
    dataset.layers[0].data = getDefaultMapshaperAdapter().createDataTable([{}]);
    const source = new TopologySource('line');
    source.setDataset(dataset);
    const blob = await source.export({ format: 'shapefile' });
    const imported = new TopologySource('imported');
    await imported.setData({
      filename: 'line.zip',
      content: new Uint8Array(await blob.arrayBuffer()),
    });
    expect(imported.getLayers()[0].data?.getRecordAt?.(0)).toEqual({ FID: 0 });
    expect(source.getLayers()[0].data?.getRecordAt?.(0)).toEqual({});
  });
});

describe('TopologySource.setData multi-file', () => {
  const originalParseCommands = Reflect.get(mapshaper.internal as object, 'parseCommands');
  const originalRunParsedCommands = Reflect.get(mapshaper.internal as object, 'runParsedCommands');

  let parseCommandsSpy: ReturnType<typeof vi.fn>;
  let runParsedCommandsSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    parseCommandsSpy = vi.fn((_cmd: string) => [{ name: 'i', options: {} }]) as ReturnType<
      typeof vi.fn
    >;
    runParsedCommandsSpy = vi.fn((commands: any[], _job: any, cb: any) => {
      cb(null, {
        catalog: {
          getDefaultTargets: () => [
            {
              dataset: { layers: [], info: { _injected: commands[0]?.options?.input } },
            },
          ],
        },
      });
    }) as ReturnType<typeof vi.fn>;
    Reflect.set(mapshaper.internal as object, 'parseCommands', parseCommandsSpy);
    Reflect.set(mapshaper.internal as object, 'runParsedCommands', runParsedCommandsSpy);
  });

  afterEach(() => {
    Reflect.set(mapshaper.internal as object, 'parseCommands', originalParseCommands);
    Reflect.set(mapshaper.internal as object, 'runParsedCommands', originalRunParsedCommands);
    vi.unstubAllGlobals();
  });

  it('fromUrl resolves after loading a URL-backed dataset', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      headers: { get: () => 'application/geo+json' },
      arrayBuffer: async () => bytes.buffer,
    }));
    vi.stubGlobal('fetch', fetchSpy);

    const source = await TopologySource.fromUrl('url-source', 'https://example.test/data.geojson');

    expect(source.id).toBe('url-source');
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://example.test/data.geojson',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(parseCommandsSpy.mock.calls[0][0]).toBe('-i "data.geojson"');
    expect(Reflect.get(source.getDataset()?.info ?? {}, '_injected')['data.geojson']).toEqual(
      bytes,
    );
  });

  it('rejects an oversized URL ZIP before buffering the response body', async () => {
    const arrayBuffer = vi.fn(async () => new ArrayBuffer(0));
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-length' ? '2048' : 'application/zip',
      },
      arrayBuffer,
    }));
    vi.stubGlobal('fetch', fetchSpy);

    const source = new TopologySource('zip-source', {
      zipLimits: { maxCompressedBytes: 1024 },
    });

    await expect(source.setData('https://example.test/data.zip')).rejects.toThrow(
      /maxCompressedBytes/,
    );
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(parseCommandsSpy).not.toHaveBeenCalled();
  });

  it('rejects a URL ZIP above the default 2 GiB compressed limit before buffering', async () => {
    const arrayBuffer = vi.fn(async () => new ArrayBuffer(0));
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-length' ? String(TWO_GIB + 1) : 'application/zip',
      },
      arrayBuffer,
    }));
    vi.stubGlobal('fetch', fetchSpy);

    const source = new TopologySource('zip-source');

    await expect(source.setData('https://example.test/data.zip')).rejects.toThrow(
      `maxCompressedBytes ${TWO_GIB}`,
    );
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(parseCommandsSpy).not.toHaveBeenCalled();
  });

  it('accepts a URL ZIP at the default 2 GiB compressed boundary', async () => {
    const zip = zipSync({ 'a.shp': new Uint8Array([1, 2, 3]) });
    const arrayBuffer = vi.fn(async () =>
      zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.byteLength),
    );
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-length' ? String(TWO_GIB) : 'application/zip',
      },
      arrayBuffer,
    }));
    vi.stubGlobal('fetch', fetchSpy);

    const source = new TopologySource('zip-source');

    await expect(source.setData('https://example.test/data.zip')).resolves.toBe(source);
    expect(arrayBuffer).toHaveBeenCalledOnce();
    expect(parseCommandsSpy).toHaveBeenCalledOnce();
  });

  it('fromBytes resolves after loading an in-memory dataset', async () => {
    const content = new Uint8Array([9, 8, 7]);

    const source = await TopologySource.fromBytes('bytes-source', content, {
      filename: 'upload.topojson',
    });

    expect(source.id).toBe('bytes-source');
    expect(parseCommandsSpy.mock.calls[0][0]).toBe('-i "upload.topojson"');
    expect(Reflect.get(source.getDataset()?.info ?? {}, '_injected')['upload.topojson']).toEqual(
      content,
    );
  });

  it('fromBytes defaults to a geojson filename based on the source id', async () => {
    await TopologySource.fromBytes('local-layer', new ArrayBuffer(4));

    expect(parseCommandsSpy.mock.calls[0][0]).toBe('-i "local-layer.geojson"');
    const passedCommands = runParsedCommandsSpy.mock.calls[0][0] as any[];
    expect(passedCommands[0].options.input['local-layer.geojson']).toBeInstanceOf(Uint8Array);
  });

  it('emits one -i command listing every primary file when given an array', async () => {
    const source = new TopologySource('test');
    void source.setData([
      { filename: 'a.geojson', content: new Uint8Array([1]) },
      { filename: 'b.geojson', content: new Uint8Array([2]) },
    ]);
    await new Promise((r) => setTimeout(r, 0));
    expect(parseCommandsSpy).toHaveBeenCalled();
    const cmd = parseCommandsSpy.mock.calls[0][0] as string;
    expect(cmd).toBe('-i "a.geojson" "b.geojson"');
  });

  it('passes every file to mapshaper as inputFiles', async () => {
    const source = new TopologySource('test');
    const errs: unknown[] = [];
    source.on('error', (e: unknown) => errs.push(e));
    void source.setData([
      { filename: 'a.geojson', content: new Uint8Array([1, 2, 3]) },
      { filename: 'b.geojson', content: new Uint8Array([4, 5]) },
    ]);
    await new Promise((r) => setTimeout(r, 0));
    expect(errs).toEqual([]);
    const passedCommands = runParsedCommandsSpy.mock.calls[0][0] as any[];
    const inputFiles = passedCommands[0].options.input;
    expect(inputFiles['a.geojson']).toEqual(new Uint8Array([1, 2, 3]));
    expect(inputFiles['b.geojson']).toEqual(new Uint8Array([4, 5]));
  });

  it('still works for a single-file (non-array) input', async () => {
    const source = new TopologySource('test');
    void source.setData({ filename: 'single.geojson', content: new Uint8Array([7]) });
    await new Promise((r) => setTimeout(r, 0));
    const cmd = parseCommandsSpy.mock.calls[0][0] as string;
    expect(cmd).toBe('-i "single.geojson"');
  });

  it('quotes filenames containing embedded double quotes', async () => {
    const source = new TopologySource('test');
    void source.setData([{ filename: 'we"ird.geojson', content: new Uint8Array([1]) }]);
    await new Promise((r) => setTimeout(r, 0));
    const cmd = parseCommandsSpy.mock.calls[0][0] as string;
    expect(cmd).toBe('-i "we\\"ird.geojson"');
  });

  it('empty array fires error and runs no command', async () => {
    const source = new TopologySource('test');
    const errs: any[] = [];
    source.on('error', (e: any) => errs.push(e));
    void source.setData([]);
    await new Promise((r) => setTimeout(r, 0));
    expect(parseCommandsSpy).not.toHaveBeenCalled();
    expect(errs).toHaveLength(1);
    expect(String(errs[0].error)).toMatch(/empty array/i);
  });
});

describe('TopologySource._extractZip — resource limits', () => {
  function callExtract(
    source: TopologySource,
    data: Uint8Array,
  ): Promise<Record<string, Uint8Array | string>> {
    return Reflect.get(source, '_extractZip').call(source, data);
  }

  function withDeclaredUncompressedSize(data: Uint8Array, byteLength: number): Uint8Array {
    const patched = data.slice();
    const view = new DataView(patched.buffer, patched.byteOffset, patched.byteLength);
    for (let offset = 0; offset + 4 <= patched.byteLength; offset++) {
      const signature = view.getUint32(offset, true);
      if (signature === 0x04034b50) view.setUint32(offset + 22, byteLength, true);
      if (signature === 0x02014b50) view.setUint32(offset + 24, byteLength, true);
    }
    return patched;
  }

  it('accepts a normal multi-file shapefile zip with default limits', async () => {
    const buf = zipSync({
      'a.shp': new Uint8Array([1, 2, 3]),
      'a.dbf': new Uint8Array([4, 5]),
      'a.prj': new TextEncoder().encode(
        'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]',
      ),
    });
    const source = new TopologySource('t');
    const out = await callExtract(source, buf);
    expect(Object.keys(out).sort()).toEqual(['a.dbf', 'a.prj', 'a.shp']);
  });

  it('rejects duplicate basenames from different ZIP directories', async () => {
    const buf = zipSync({
      'a/roads.shp': new Uint8Array([1]),
      'b/ROADS.SHP': new Uint8Array([2]),
    });
    const source = new TopologySource('t');

    await expect(callExtract(source, buf)).rejects.toThrow(/duplicate basename.*roads\.shp/i);
  });

  it('rejects a ZIP whose compressed input exceeds maxCompressedBytes', async () => {
    const buf = zipSync({ 'a.shp': new Uint8Array([1, 2, 3]) });
    const source = new TopologySource('t', {
      zipLimits: { maxCompressedBytes: buf.byteLength - 1 },
    });

    await expect(callExtract(source, buf)).rejects.toThrow(/maxCompressedBytes/);
  });

  it('accepts a ZIP at the configured compressed-input boundary', async () => {
    const buf = zipSync({ 'a.shp': new Uint8Array([1, 2, 3]) });
    const source = new TopologySource('t', {
      zipLimits: { maxCompressedBytes: buf.byteLength },
    });

    await expect(callExtract(source, buf)).resolves.toHaveProperty('a.shp');
  });

  it('accepts a 201 MiB archive with the default maxBytes limit', async () => {
    const buf = zipSync({ 'large.shp': new Uint8Array(201 * 1024 * 1024) });
    const source = new TopologySource('t', {
      zipLimits: { maxRatio: Number.POSITIVE_INFINITY },
    });
    await expect(callExtract(source, buf)).resolves.toHaveProperty('large.shp');
  }, 15_000);

  it('throws when entry count exceeds maxEntries', async () => {
    const entries: Record<string, Uint8Array> = {};
    for (let i = 0; i < 12; i++) entries[`f${i}.shp`] = new Uint8Array([i]);
    const buf = zipSync(entries);
    const source = new TopologySource('t', { zipLimits: { maxEntries: 5 } });
    await expect(callExtract(source, buf)).rejects.toThrow(/maxEntries/);
  });

  it('rejects a declared uncompressed total above the default 2 GiB maxBytes', async () => {
    const buf = withDeclaredUncompressedSize(
      zipSync({ 'large.shp': new Uint8Array([1]) }),
      TWO_GIB + 1,
    );
    const source = new TopologySource('t', {
      zipLimits: { maxRatio: Number.POSITIVE_INFINITY },
    });

    await expect(callExtract(source, buf)).rejects.toThrow(`maxBytes ${TWO_GIB}`);
  });

  it('throws when uncompressed total exceeds maxBytes', async () => {
    const buf = zipSync({ 'big.shp': new Uint8Array(2048) });
    const source = new TopologySource('t', { zipLimits: { maxBytes: 1024 } });
    await expect(callExtract(source, buf)).rejects.toThrow(/maxBytes/);
  });

  it('checks the actual output returned by the decoder before using it', async () => {
    const input = zipSync({ 'roads.shp': new Uint8Array([1, 2]) });
    const source = new TopologySource('roads', { zipLimits: { maxBytes: 2 } });
    vi.mocked(fflate.unzip).mockImplementationOnce(
      (
        _data,
        options: fflate.AsyncUnzipOptions | fflate.UnzipCallback,
        done?: fflate.UnzipCallback,
      ) => {
        const complete = typeof options === 'function' ? options : done!;
        complete(null, { 'roads.shp': new Uint8Array(3) });
        return () => {};
      },
    );
    await expect(callExtract(source, input)).rejects.toThrow(/maxBytes 2/);
  });

  it('throws when compression ratio exceeds maxRatio', async () => {
    const buf = zipSync({ 'zeros.shp': new Uint8Array(100 * 1024) });
    const source = new TopologySource('t', { zipLimits: { maxRatio: 5 } });
    await expect(callExtract(source, buf)).rejects.toThrow(/maxRatio/);
  });

  it('user-supplied higher limits permit previously-rejected payloads', async () => {
    const entries: Record<string, Uint8Array> = {};
    for (let i = 0; i < 12; i++) entries[`f${i}.shp`] = new Uint8Array([i]);
    const buf = zipSync(entries);
    const source = new TopologySource('t', {
      zipLimits: { maxEntries: 100, maxRatio: 1000 },
    });
    const out = await callExtract(source, buf);
    expect(Object.keys(out)).toHaveLength(12);
  });
});

describe('TopologySource.setData — race versioning', () => {
  const originalParseCommands = Reflect.get(mapshaper.internal as object, 'parseCommands');
  const originalRunParsedCommands = Reflect.get(mapshaper.internal as object, 'runParsedCommands');

  afterEach(() => {
    Reflect.set(mapshaper.internal as object, 'parseCommands', originalParseCommands);
    Reflect.set(mapshaper.internal as object, 'runParsedCommands', originalRunParsedCommands);
  });

  it('superseded setData chain swallows its own data event', async () => {
    const pendingImport: { resolve?: (dataset: unknown) => void } = {};
    Reflect.set(
      mapshaper.internal as object,
      'parseCommands',
      vi.fn(() => [{ name: 'i', options: {} }]),
    );
    Reflect.set(
      mapshaper.internal as object,
      'runParsedCommands',
      vi.fn((_cmds: any[], _job: any, cb: any) => {
        if (!pendingImport.resolve) {
          pendingImport.resolve = (dataset) =>
            cb(null, {
              catalog: { getDefaultTargets: () => [{ dataset }] },
            });
        } else {
          cb(null, {
            catalog: {
              getDefaultTargets: () => [{ dataset: { layers: [], info: { winner: 'B' } } }],
            },
          });
        }
      }),
    );

    const source = new TopologySource('t');
    const events: string[] = [];
    source.on('data', () =>
      events.push(`data:${Reflect.get(source.getDataset()?.info ?? {}, 'winner') ?? '?'}`),
    );
    source.on('error', () => events.push('error'));

    void source.setData({ filename: 'a.geojson', content: new Uint8Array([1]) });
    void source.setData({ filename: 'b.geojson', content: new Uint8Array([2]) });

    await new Promise((r) => setTimeout(r, 0));
    pendingImport.resolve?.({ layers: [], info: { winner: 'A' } });
    await new Promise((r) => setTimeout(r, 0));

    expect(events).toEqual(['data:B']);
    expect(Reflect.get(source.getDataset()?.info ?? {}, 'winner')).toBe('B');
  });

  it('aborts the previous URL fetch when superseded', () => {
    const signals: AbortSignal[] = [];
    const fetchSpy = vi.fn((_url: string, opts: any) => {
      signals.push(opts.signal);
      return new Promise(() => {});
    });
    const originalFetch = (globalThis as any).fetch;
    (globalThis as any).fetch = fetchSpy;
    try {
      const source = new TopologySource('t');
      void source.setData('http://example.com/a.json');
      void source.setData('http://example.com/b.json');

      expect(signals).toHaveLength(2);
      expect(signals[0].aborted).toBe(true);
      expect(signals[1].aborted).toBe(false);
    } finally {
      (globalThis as any).fetch = originalFetch;
    }
  });
});

describe('TopologySource.setData — awaitable', () => {
  const originalParseCommands = Reflect.get(mapshaper.internal as object, 'parseCommands');
  const originalRunParsedCommands = Reflect.get(mapshaper.internal as object, 'runParsedCommands');

  afterEach(() => {
    Reflect.set(mapshaper.internal as object, 'parseCommands', originalParseCommands);
    Reflect.set(mapshaper.internal as object, 'runParsedCommands', originalRunParsedCommands);
  });

  it('resolves to the source only after the import completes', async () => {
    Reflect.set(
      mapshaper.internal as object,
      'parseCommands',
      vi.fn(() => [{ name: 'i', options: {} }]),
    );
    Reflect.set(
      mapshaper.internal as object,
      'runParsedCommands',
      vi.fn((_c: any[], _j: any, cb: any) => {
        cb(null, {
          catalog: {
            getDefaultTargets: () => [{ dataset: { layers: [{ name: 'L' }], info: {} } }],
          },
        });
      }),
    );

    const source = new TopologySource('await-ok');
    const ret = await source.setData({ filename: 'a.geojson', content: new Uint8Array([1]) });

    expect(ret).toBe(source);
    const layers = source.getLayers();
    expect(layers).toHaveLength(1);
    expect(layers[0].name).toBe('L');
  });

  it('rejects when the import fails', async () => {
    Reflect.set(
      mapshaper.internal as object,
      'parseCommands',
      vi.fn(() => [{ name: 'i', options: {} }]),
    );
    Reflect.set(
      mapshaper.internal as object,
      'runParsedCommands',
      vi.fn((_c: any[], _j: any, cb: any) => {
        cb(new Error('boom'));
      }),
    );

    const source = new TopologySource('await-fail');
    await expect(
      source.setData({ filename: 'b.geojson', content: new Uint8Array([1]) }),
    ).rejects.toThrow('boom');
  });

  it('superseded call resolves early; the winner owns the loaded data', async () => {
    const pendingImport: { resolve?: (dataset: unknown) => void } = {};
    Reflect.set(
      mapshaper.internal as object,
      'parseCommands',
      vi.fn(() => [{ name: 'i', options: {} }]),
    );
    Reflect.set(
      mapshaper.internal as object,
      'runParsedCommands',
      vi.fn((_c: any[], _j: any, cb: any) => {
        if (!pendingImport.resolve) {
          pendingImport.resolve = (dataset) =>
            cb(null, { catalog: { getDefaultTargets: () => [{ dataset }] } });
        } else {
          cb(null, {
            catalog: {
              getDefaultTargets: () => [{ dataset: { layers: [], info: { winner: 'B' } } }],
            },
          });
        }
      }),
    );

    const source = new TopologySource('await-race');
    const p1 = source.setData({ filename: 'a.geojson', content: new Uint8Array([1]) });
    const p2 = source.setData({ filename: 'b.geojson', content: new Uint8Array([2]) });

    await expect(p1).resolves.toBe(source);
    await expect(p2).resolves.toBe(source);

    pendingImport.resolve?.({ layers: [], info: { winner: 'A' } });
    await new Promise((r) => setTimeout(r, 0));
    expect(Reflect.get(source.getDataset()?.info ?? {}, 'winner')).toBe('B');
  });
});
describe('TopologySource point import', () => {
  it('loads GeoJSON Point data with point geometry, shapes, and finite extent', async () => {
    const geojson = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { name: 'a' },
          geometry: { type: 'Point', coordinates: [120, 30] },
        },
      ],
    };
    const source = new TopologySource('points');

    await source.setData({
      filename: 'points.geojson',
      content: new TextEncoder().encode(JSON.stringify(geojson)),
    });

    const layers = source.getLayers();
    expect(layers).toHaveLength(1);
    expect(layers[0].geometry_type).toBe('point');
    expect(layers[0].shapes?.[0]).toEqual([[120, 30]]);

    const extent = source.getExtent();
    expect(Number.isFinite(extent.xmin)).toBe(true);
    expect(Number.isFinite(extent.ymin)).toBe(true);
    expect(Number.isFinite(extent.xmax)).toBe(true);
    expect(Number.isFinite(extent.ymax)).toBe(true);
  });
});

describe('TopologySource format plugin routing', () => {
  let formats: FormatRegistry;
  beforeEach(() => {
    formats = new FormatRegistry();
  });
  afterEach(() => formats.dispose());
  const PLUGIN_DATASET = {
    layers: [{ name: 'plug', geometry_type: 'point' as const, shapes: [[[1, 2]]] }],
    arcs: undefined,
    info: {},
  };

  function registerTestPlugin() {
    const importBinary = vi.fn(async () => PLUGIN_DATASET);
    const exportHandler = vi.fn(async () => [
      { filename: 'out.parquet', content: new Uint8Array([1, 2, 3]) },
    ]);
    registerFormat(formats, {
      name: 'test-plugin',
      extensions: ['parquet', 'geoparquet', 'arrow', 'arrows', 'feather'],
      importBinary,
      exportFormats: {
        geoparquet: exportHandler,
        geoarrow: exportHandler,
        flatgeobuf: exportHandler,
      },
    });
    return { importBinary, exportHandler };
  }

  it('routes .parquet files to the registered plugin instead of mapshaper', async () => {
    const { importBinary } = registerTestPlugin();
    const source = new TopologySource('p', { formats });
    const content = new Uint8Array([0xde, 0xad]);
    await source.setData({ filename: 'data.parquet', content });
    expect(importBinary).toHaveBeenCalledWith(content, 'data.parquet');
    expect(source.getLayers()[0].name).toBe('plug');
  });

  it('normalizes GeoParquet plugin imports without changing GeoArrow routing', async () => {
    registerTestPlugin();
    const adapter = getDefaultMapshaperAdapter();
    const splitSpy = vi.spyOn(adapter, 'splitSelfIntersectingPolygonRings');
    try {
      const parquet = new TopologySource('parquet', { formats });
      await parquet.setData({
        filename: 'data.parquet',
        content: new Uint8Array([1]),
      });
      expect(splitSpy).toHaveBeenCalledOnce();
      expect(splitSpy).toHaveBeenCalledWith(PLUGIN_DATASET);

      splitSpy.mockClear();
      const arrow = new TopologySource('arrow', { formats });
      await arrow.setData({
        filename: 'data.arrow',
        content: new Uint8Array([1]),
      });
      expect(splitSpy).not.toHaveBeenCalled();
    } finally {
      splitSpy.mockRestore();
    }
  });

  it('throws a registration hint for plugin extensions when unregistered', async () => {
    const source = new TopologySource('p', { formats });
    await expect(
      source.setData({ filename: 'data.parquet', content: new Uint8Array([1]) }),
    ).rejects.toThrow(/@mapseekai\/emap\/arrow/);
  });

  it('rejects mixing plugin files with other inputs', async () => {
    registerTestPlugin();
    const source = new TopologySource('p', { formats });
    await expect(
      source.setData([
        { filename: 'a.parquet', content: new Uint8Array([1]) },
        { filename: 'b.geojson', content: new Uint8Array([1]) },
      ]),
    ).rejects.toThrow(/cannot be combined/);
  });

  it('exports plugin formats through the registered handler with correct MIME', async () => {
    const { exportHandler } = registerTestPlugin();
    const source = new TopologySource('p', { formats });
    setPrivate(source, '_dataset', FAKE_DATASET);
    const blob = await source.export({ format: 'geoparquet', encoding: 'wkb' });
    expect(exportHandler).toHaveBeenCalledWith(
      FAKE_DATASET,
      expect.objectContaining({ format: 'geoparquet', encoding: 'wkb' }),
    );
    expect(blob.type).toBe('application/vnd.apache.parquet');
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('exports FlatGeobuf through the registered handler with its MIME type', async () => {
    const { exportHandler } = registerTestPlugin();
    const source = new TopologySource('p', { formats });
    setPrivate(source, '_dataset', FAKE_DATASET);
    const blob = await source.export({ format: 'flatgeobuf' as never });
    expect(exportHandler).toHaveBeenCalledWith(
      FAKE_DATASET,
      expect.objectContaining({ format: 'flatgeobuf' }),
    );
    expect(blob.type).toBe('application/x-flatgeobuf');
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('captures separate geometry, attributes and metadata for overlapping asynchronous exports', async () => {
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const failure = new Error('formatter rejected');
    const dataset = lineDataset();
    const source = new TopologySource('line', { formats });
    source.setDataset(dataset);

    function read(snapshot: MapshaperDataset) {
      return {
        points: arcPoints(snapshot.arcs!),
        shape: snapshot.layers[0].shapes?.[0],
        values: snapshot.layers[0].data?.getRecordAt?.(0).values,
        inputs: snapshot.info?.input_files,
      };
    }
    let secondResult: ReturnType<typeof read> | undefined;
    registerFormat(formats, {
      name: 'async-formatter',
      extensions: [],
      importBinary: async () => dataset,
      exportFormats: {
        first: async (snapshot) => {
          await first.promise;
          return [{ filename: 'first', content: JSON.stringify(read(snapshot)) }];
        },
        second: async (snapshot) => {
          await second.promise;
          secondResult = structuredClone(read(snapshot));
          (snapshot.layers[0].data!.getRecordAt!(0).values as string[]).push('formatter');
          snapshot.info!.input_files!.push('formatter');
          throw failure;
        },
      },
    });

    const a = source.export({ format: 'first' });
    const pointsWhilePending = arcPoints(dataset.arcs!);
    const layer = dataset.layers[0];
    const values = layer.data!.getRecordAt!(0).values as string[];
    getDefaultMapshaperAdapter().snapVertices([1], [1, 5], dataset.arcs!);
    (layer.shapes![0] as number[][])[0][0] = ~0;
    values[0] = 'second';
    dataset.info!.input_files![0] = 'second.geojson';
    dataset.arcs!.setRetainedInterval!(3);

    const b = source.export({ format: 'second' });
    const settled = Promise.allSettled([a, b]);
    const intervalWhilePending = dataset.arcs!.getRetainedInterval!();
    dataset.arcs!.setRetainedInterval!(4);
    second.resolve();
    await expect(b).rejects.toBe(failure);
    first.resolve();
    await settled;

    expect(dataset.arcs!.getRetainedInterval!()).toBe(4);
    expect(pointsWhilePending).toEqual([
      [0, 0],
      [2, 0],
    ]);
    expect(intervalWhilePending).toBe(3);
    expect(secondResult).toEqual({
      points: [
        [0, 0],
        [1, 5],
        [2, 0],
      ],
      shape: [[~0]],
      values: ['second'],
      inputs: ['second.geojson'],
    });
    expect(JSON.parse(await (await a).text())).toEqual({
      points: [
        [0, 0],
        [1, 1],
        [2, 0],
      ],
      shape: [[0]],
      values: ['original'],
      inputs: ['original.geojson'],
    });
    expect(values).toEqual(['second']);
    expect(dataset.info!.input_files).toEqual(['second.geojson']);
  });

  it('preserves structural arc storage, row access, field order and geometry slots', async () => {
    const native = lineDataset().arcs!;
    const customArcs = {
      size: () => native.size(),
      getArcIter: (id: number) => native.getArcIter(id),
      getVertexData: () => native.getVertexData!(),
      getRetainedInterval: () => native.getRetainedInterval!(),
    };
    const row = {
      date: new Date('2021-11-22T00:00:00Z'),
      binary: Uint8Array.of(5),
      values: [{ count: 2 }],
    };
    const count = row.values[0];
    const customLayer = {
      name: 'custom',
      geometry_type: 'polyline' as const,
      shapes: [null, [[~0]]],
      data: {
        size: () => 2,
        getRecordAt: (id: number) => (id === 1 ? row : null) as Record<string, unknown>,
        getFields: () => ['values', 'binary', 'date'],
      },
      note: new Map([['counts', new Set([count])]]),
    };
    const dataset = { layers: [customLayer], arcs: customArcs };
    const source = new TopologySource('custom', { formats });
    source.setDataset(dataset);
    registerFormat(formats, {
      name: 'custom-formatter',
      extensions: [],
      importBinary: async () => dataset,
      exportFormats: {
        custom: async (snapshot) => {
          const layer = snapshot.layers[0] as typeof customLayer;
          expect(layer.shapes).toEqual([null, [[~0]]]);
          expect(layer.data.getRecordAt(0)).toBeNull();
          expect(layer.data.getFields()).toEqual(['values', 'binary', 'date']);
          const copiedRow = layer.data.getRecordAt(1) as typeof row;
          expect(copiedRow).toEqual(row);
          copiedRow.date.setUTCFullYear(2020);
          copiedRow.binary[0] = 9;
          copiedRow.values[0].count = 7;
          expect(layer.note.get('counts')).toEqual(new Set([{ count: 7 }]));
          layer.note.clear();
          return [{ filename: 'custom', content: JSON.stringify(arcPoints(snapshot.arcs!, ~0)) }];
        },
      },
    });

    const blob = await source.export({ format: 'custom' });
    expect(JSON.parse(await blob.text())).toEqual([
      [2, 0],
      [1, 1],
      [0, 0],
    ]);
    expect(customArcs.getRetainedInterval()).toBe(2);
    expect(customLayer.note.get('counts')).toEqual(new Set([{ count: 2 }]));
    expect(row).toEqual({
      date: new Date('2021-11-22T00:00:00Z'),
      binary: Uint8Array.of(5),
      values: [{ count: 2 }],
    });
  });

  it.each([
    ['shared', new SharedArrayBuffer(8)],
    ['another realm', runInNewContext('new ArrayBuffer(8)') as ArrayBuffer],
  ])('isolates %s memory and keeps overlapping attribute views consistent inside an export', async (_, buffer) => {
    const bytes = new Uint8Array(buffer, 2, 2);
    const view = new DataView(buffer, 2, 2);
    bytes[0] = 7;
    const dataset = lineDataset();
    const bulk = { bytes, view, label: 'bulk' };
    dataset.layers[0].data = {
      getRecords: () => [bulk],
      getRecordAt: () => ({ ...bulk, label: 'indexed' }),
      size: () => 1,
    };
    const source = new TopologySource('views', { formats });
    source.setDataset(dataset);
    registerFormat(formats, {
      name: 'views',
      extensions: [],
      importBinary: async () => dataset,
      exportFormats: {
        views: async (snapshot) => {
          const table = snapshot.layers[0].data!;
          const copy = table.getRecords!()[0] as typeof bulk;
          copy.bytes[0] = 9;
          return [
            {
              filename: 'value',
              content: JSON.stringify([
                copy.view.getUint8(0),
                table.getRecordAt!(0).label,
                copy.label,
              ]),
            },
          ];
        },
      },
    });
    const result = await source.export({ format: 'views' });
    expect(bytes[0]).toBe(7);
    expect(JSON.parse(await result.text())).toEqual([9, 'indexed', 'bulk']);
  });

  it('isolates URLs, query parameters and regular expression state for a formatter', async () => {
    const url = new URL('https://example.org/roads?zoom=4');
    const pattern = /road/g;
    pattern.lastIndex = 1;
    const parameters = new URLSearchParams('a=1&a=2');
    const data = {
      layers: [
        {
          shapes: [null],
          data: getDefaultMapshaperAdapter().createDataTable([
            { parameters: url.searchParams, url, pattern, separate: parameters },
          ]),
        },
      ],
    };
    const source = new TopologySource('metadata', { formats });
    source.setDataset(data);
    registerFormat(formats, {
      name: 'metadata',
      extensions: [],
      importBinary: async () => data,
      exportFormats: {
        metadata: async (work) => {
          await Promise.resolve();
          const row = work.layers[0].data!.getRecordAt!(0) as {
            url: URL;
            pattern: RegExp;
            parameters: URLSearchParams;
            separate: URLSearchParams;
          };
          expect(row.pattern.lastIndex).toBe(1);
          row.url.pathname = '/changed';
          row.pattern.test('road');
          row.parameters.set('zoom', '3');
          expect(row.url.searchParams.get('zoom')).toBe('3');
          row.separate.append('a', '3');
          return [{ filename: 'metadata.txt', content: row.url.pathname }];
        },
      },
    });
    expect(await (await source.export({ format: 'metadata' })).text()).toBe('/changed');
    expect(url.pathname).toBe('/roads');
    expect(pattern.lastIndex).toBe(1);
    expect(parameters.getAll('a')).toEqual(['1', '2']);
  });

  it('declines to publish a live opaque attribute to a formatter', async () => {
    const data = {
      layers: [
        {
          shapes: [null],
          data: getDefaultMapshaperAdapter().createDataTable([{ state: new WeakMap() }]),
        },
      ],
    };
    const source = new TopologySource('opaque', { formats });
    source.setDataset(data);
    const writer = vi.fn(async () => [{ filename: 'opaque.txt', content: 'opaque' }]);
    registerFormat(formats, {
      name: 'opaque',
      extensions: [],
      importBinary: async () => data,
      exportFormats: { opaque: writer },
    });
    await expect(source.export({ format: 'opaque' })).rejects.toThrow(/snapshot.*WeakMap/i);
    expect(writer).not.toHaveBeenCalled();
  });

  it('throws a registration hint for geoparquet export when unregistered', async () => {
    const source = new TopologySource('p', { formats });
    setPrivate(source, '_dataset', FAKE_DATASET);
    await expect(source.export({ format: 'geoparquet' })).rejects.toThrow(
      /@mapseekai\/emap\/arrow/,
    );
  });

  it('throws a FlatGeobuf plugin hint when export is unregistered', async () => {
    const source = new TopologySource('p', { formats });
    setPrivate(source, '_dataset', FAKE_DATASET);
    await expect(source.export({ format: 'flatgeobuf' as never })).rejects.toThrow(
      /FlatGeobuf format plugin/,
    );
  });
});

describe('source registration LOD ownership', () => {
  it('restores each geometry snapshot floor after render intervals and dataset replacement', () => {
    const source = new TopologySource('floor');
    const adapter = getDefaultMapshaperAdapter();
    const makeDataset = (floor: number): MapshaperDataset => {
      const arcs = adapter.createArcCollection([
        { xx: Float64Array.from([0, 1, 2]), yy: Float64Array.from([0, 1, 0]) },
      ]);
      arcs.setThresholds!(Float64Array.from([Infinity, 1, Infinity]));
      arcs.setRetainedInterval!(floor);
      return { arcs, layers: [{ geometry_type: 'polyline', shapes: [[[0]]] }] };
    };
    const original = makeDataset(0);
    const simplified = makeDataset(1);
    source.setDataset(original, false);
    original.arcs!.setRetainedInterval!(2);
    source.setDataset({ ...original }, false);
    expect(source.getSimplifyFloor()).toBe(0);
    source.setDataset(simplified, false);
    expect(source.getSimplifyFloor()).toBe(1);
    simplified.arcs!.setRetainedInterval!(3);
    source.setDataset(original, false);
    expect(source.getSimplifyFloor()).toBe(0);
    source.setDataset(simplified, false);
    expect(source.getSimplifyFloor()).toBe(1);
  });

  it('publishes display readiness separately from data and cancels replaced LOD work', async () => {
    const arcs = getDefaultMapshaperAdapter().createArcCollection([
      { xx: Float64Array.from([0, 1, 2, 3]), yy: Float64Array.from([0, 0, 0, 0]) },
    ]);
    vi.spyOn(arcs, 'getPointCount').mockReturnValue(500_001);
    const dataset: MapshaperDataset = { layers: [], arcs };
    const source = new TopologySource('async-lod'),
      data = vi.fn(),
      display = vi.fn();
    source.on('data', data);
    source.on('display', display);
    source.setDataset(dataset);
    const old = source.getDisplayArcs()!;
    expect(old.hasLOD()).toBe(false);
    old.getScaledArcs(100, 0.5);
    source.setDataset({ layers: [] });
    await old.ready;
    expect(display).not.toHaveBeenCalled();
    source.setDataset(dataset);
    const current = source.getDisplayArcs()!;
    await current.ready;
    expect(display).not.toHaveBeenCalled();
    current.getScaledArcs(100, 0.5);
    await current.ready;
    expect(display).toHaveBeenCalledOnce();
    expect(data).toHaveBeenCalledTimes(3);
  });
  it('reuses LOD only for silent metadata wrappers with unchanged geometry and version', () => {
    const arcs = getDefaultMapshaperAdapter().createArcCollection([
      { xx: Float64Array.from([0, 1, 0]), yy: Float64Array.from([0, 0, 0]) },
    ]);
    const dataset: MapshaperDataset = {
      layers: [{ name: 'a', geometry_type: 'polygon', shapes: [[[0]]] }],
      arcs,
      editVersion: 0,
    };
    const source = new TopologySource('lod');
    source.setDataset(dataset);
    const first = source.getDisplayArcs();
    const metadata = { ...dataset, info: { crs_string: 'EPSG:4326' } };
    source.setDataset(metadata, false);
    expect(source.getDisplayArcs()).toBe(first);
    metadata.editVersion = 1;
    source.setDataset({ ...metadata }, false);
    expect(source.getDisplayArcs()).not.toBe(first);
    const edited = source.getDisplayArcs();
    source.setDataset({ ...metadata });
    expect(source.getDisplayArcs()).not.toBe(edited);
    const replaced = source.getDisplayArcs();
    source.setDataset({ ...metadata, layers: metadata.layers.slice() }, false);
    expect(source.getDisplayArcs()).not.toBe(replaced);
  });
});

describe('TopologySource cooperative projection invalidation', () => {
  it('abandons a prepared result when the source changes while yielding', async () => {
    const source = new TopologySource('sliced');
    const adapter = getDefaultMapshaperAdapter();
    const xx = new Float64Array(100_001),
      yy = new Float64Array(xx.length);
    for (let i = 0; i < xx.length; i++) {
      xx[i] = i * 10;
      yy[i] = i * 5;
    }
    const dataset: MapshaperDataset = {
      info: { crs_string: 'EPSG:3857' },
      arcs: adapter.createArcCollection([{ xx, yy }]),
      layers: [{ geometry_type: 'polyline', shapes: [[[0]]] }],
    };
    setPrivate(source, '_dataset', dataset);
    const pending = source.reproject('EPSG:4326');
    setTimeout(() => {
      dataset.editVersion = 1;
    }, 0);
    await expect(pending).rejects.toThrow('changed during reprojection');
    expect(source.getDataset()).toBe(dataset);
    expect(dataset.info).toEqual({ crs_string: 'EPSG:3857' });
    expect(dataset.arcs!.getVertexData!().xx[100_000]).toBe(1_000_000);
  });
});
