import { unzipSync } from 'fflate';
import { readFile } from 'node:fs/promises';
import { createWorkspace } from '../../../src/runtime/presets/headless';
import {
  fromArrowTable,
  toArrowTable,
  importGeoArrow,
  exportGeoArrow,
  importGeoParquet,
  exportGeoParquet,
} from '../../../src/integrations/arrow';
import { importGeoPackage, importGeoPackageInWorker } from '../../../src/integrations/geopackage';
import { defaultDataAdapters as adapters } from '../../../src/runtime/plugins/data/adapters';
import { describe, it, expect } from 'vitest';
import { createDataAdapters } from '../../../src/runtime/plugins/data/adapters';
import { readVector, writeVector } from '../../../src/runtime/plugins/data/io';
import {
  fixtureGeoPackage,
  gpkg,
  line as lineBinary,
  testGeoPackageWasmUrl,
} from '../../utils/geopackage';
import { decodeVectorFiles, exportVectorFiles } from '../../../src/engine/data/formats';
import { buildVectorDataset, stageGeoJSON, layerToGeoJSON } from '../../../src/engine/data/vector';
import { parseCRS } from '../../../src/domain/geo/crs/crs';

const opts = { sourceId: 'src', layerId: 'main', name: 'parcels' };
const target = { id: 'set', name: 'test', info: { crs: parseCRS(4326) } };
const line = {
  type: 'Feature',
  properties: { value: 'abc' },
  geometry: {
    type: 'LineString',
    coordinates: [
      [0, 1],
      [2.5, -2.4],
    ],
  },
};
const makeFile = (name: string, data: string | Uint8Array) =>
  new File([typeof data === 'string' ? data : new Uint8Array(data)], name);

describe('file adapters', () => {
  it.each(['geometry-lod', 'symbol-labels'])(
    'imports all spatial layers in the %s example through file and workspace entries',
    async (name) => {
      const text = await readFile('packages/examples/public/fixtures/' + name + '.geojson', 'utf8');
      const expected =
        name === 'geometry-lod' ? ['polyline', 'polygon'] : ['point', 'polyline', 'polygon'];
      const input = await readVector(makeFile(name + '.geojson', text), { ...opts, id: 'example' });
      expect(input.layers.map((layer) => layer.geometry_type)).toEqual(expected);
      expect(new Set(input.layers.map((layer) => layer.id)).size).toBe(expected.length);
      const ids = input.layers.flatMap((layer) => Array.from(layer.featureIds));
      expect(ids).toHaveLength(4);
      expect(new Set(ids).size).toBe(4);
      const reloaded = await readVector(makeFile(name + '.geojson', text), {
        ...opts,
        id: 'example',
      });
      const initial = new Set(ids);
      for (const layer of reloaded.layers)
        for (const id of layer.featureIds) expect(initial.has(id)).toBe(false);
      for (const layer of input.layers) {
        expect(layer.sourceId).toBe(opts.sourceId);
        const features = layerToGeoJSON(layer, input.arcs).features;
        expect(features.every((feature) => feature.geometry !== null)).toBe(true);
      }
      const workspace = await createWorkspace();
      try {
        await workspace.addSource('example', { type: 'vector', data: JSON.parse(text) });
        const layers = workspace.getSource('example')!.getLayers();
        expect(layers.map((layer) => layer.geometry_type)).toEqual(expected);
        expect(layers.reduce((sum, layer) => sum + layer.featureCount, 0)).toBe(4);
        expect(new Set(layers.map((layer) => layer.id)).size).toBe(expected.length);
      } finally {
        await workspace.dispose();
      }
    },
  );

  it('preserves declared coordinates and stable identity across storage codecs', async () => {
    const point = {
      type: 'Feature',
      id: 'p9',
      properties: { name: 'town', EMAP_ID: 'business', FID: 0 },
      geometry: { type: 'Point', coordinates: [1113194.9, 0] },
    };
    const input = {
      type: 'FeatureCollection',
      crs: { type: 'name', properties: { name: 'EPSG:3857' } },
      features: [point],
    };
    const config = { ...opts, id: 'set' };
    const data = await readVector(input, config);
    await expect(readVector(input, { ...config, crs: parseCRS(4326) })).rejects.toThrow(
      'Conflicting',
    );
    for (const value of [
      JSON.stringify(input),
      [makeFile('x.geojson', JSON.stringify(input))],
      input,
    ])
      expect((await readVector(value, config)).info.crs?.coordinateSystem).toBe('EPSG:3857');
    for (const format of [
      'geojson',
      'msx',
      'geoarrow',
      'geoparquet',
      'topojson',
      'shapefile',
      'flatgeobuf',
    ]) {
      const [file] = await writeVector(data, { format });
      if (format === 'shapefile') {
        const archive = unzipSync(file.content);
        const prj = Object.entries(archive).find(([name]) => name.endsWith('.prj'));
        expect(new TextDecoder().decode(prj?.[1])).toContain('AUTHORITY["EPSG","3857"]');
      }
      const other = await readVector(makeFile(file.name, file.content), config);
      const layer = other.layers[0];
      expect(other.info.crs?.coordinateSystem, format).toBe('EPSG:3857');
      expect(layer.featureIds[0], format).toBe('p9');
      expect(layerToGeoJSON(layer, other.arcs).features[0].geometry, format).toEqual(
        point.geometry,
      );
      expect(layer.data?.getRecordAt(0), format).toEqual(point.properties);
    }
    expect(data.layers[0].data?.getRecordAt(0)).toEqual(point.properties);
    const workspace = await createWorkspace();
    try {
      for (const [index, value] of [
        input,
        [makeFile('x.geojson', JSON.stringify(input))],
      ].entries()) {
        const id = 'places' + index;
        await workspace.addSource(id, { type: 'vector', data: value }, { preserveCrs: true });
        expect(workspace.getSource(id)?.getCRS()?.coordinateSystem).toBe('EPSG:3857');
        const exported = await workspace.sources.exportSource(id);
        expect((await readVector(exported, config)).info.crs?.coordinateSystem).toBe('EPSG:3857');
      }
    } finally {
      await workspace.dispose();
    }
  });

  it('recognizes unnamed TopoJSON objects, JSON text, buffers and array views', async () => {
    const vector = await readVector(line, { id: 'routes', crs: 3857 });
    const [file] = await writeVector(vector, { format: 'topojson' });
    const input = new TextDecoder().decode(file.content);
    const object: unknown = JSON.parse(input);
    for (const value of [input, file.content, file.content.slice().buffer, object]) {
      const result = await readVector(value, { id: 'roads' });
      expect(result.info.crs?.coordinateSystem).toBe('EPSG:3857');
      expect(layerToGeoJSON(result.layers[0], result.arcs).features[0].geometry).toEqual(
        line.geometry,
      );
    }
  });

  it('imports independent public datasets from GeoJSON, binary files and in-memory bytes', async () => {
    const ids = { ...opts, id: 'set' };
    const value = { ...line, properties: { nested: { name: 'Roads' } } };
    const pending = readVector(value, ids);
    value.properties.nested.name = 'private edit';
    const dataset = await pending;
    const [file] = await writeVector(dataset, { format: 'geojson' });
    for (const data of [
      file.content,
      makeFile(file.name, file.content),
      [makeFile(file.name, file.content)],
    ]) {
      const imported = await readVector(data, ids);
      expect(imported.layers[0].sourceId).toBe(opts.sourceId);
      expect(imported.info.crs).toEqual(parseCRS(4326));
      const feature = layerToGeoJSON(imported.layers[0], imported.arcs).features[0];
      expect(feature.properties?.nested).toEqual({ name: 'Roads' });
      expect(feature.geometry).toEqual(line.geometry);
    }
    const controller = new AbortController();
    controller.abort();
    await expect(readVector(line, { ...ids, signal: controller.signal })).rejects.toThrow();
  });
  it.each([
    'geojson',
    'topojson',
    'shapefile',
    'msx',
    'kml',
    'geoarrow',
    'geoparquet',
    'flatgeobuf',
  ])('round trips %s coordinates and records', async (format) => {
    const source = await buildVectorDataset({
      adapters,
      ...target,
      staged: [stageGeoJSON(line, opts)],
    });
    const exported = await exportVectorFiles(source, { adapters, format });
    expect(exported.length).toBe(1);
    if (format === 'shapefile') expect(exported[0].name).toMatch(/\.zip$/);
    const staged = await decodeVectorFiles(
      exported.map((file) => makeFile(file.name, file.content)),
      { ...opts, adapters },
    );
    const result = await buildVectorDataset({ adapters, ...target, info: {}, staged });
    const first = layerToGeoJSON(result.layers[0], result.arcs).features[0];
    expect(first.geometry).toEqual(line.geometry);
    expect(first.properties).toMatchObject(line.properties);
    if (['shapefile', 'geoarrow', 'geoparquet', 'flatgeobuf'].includes(format)) {
      const raw = await readVector(exported[0].content, { ...opts, id: 'read' });
      expect(layerToGeoJSON(raw.layers[0], raw.arcs).features[0].geometry).toEqual(line.geometry);
    }
  });
  it('decodes csv with quoted fields, stable IDs, primary names and no paths', async () => {
    const staged = await decodeVectorFiles(
      [
        makeFile('a.csv', 'key,label\nabc,"hello, world"\n'),
        makeFile('b.csv', 'key,label\ndef,b\n'),
      ],
      { adapters, ...opts, idField: 'key' },
    );
    const dataset = await buildVectorDataset({ adapters, ...target, staged });
    expect(dataset.layers.map((layer) => layer.sourceId)).toEqual(['src', 'src']);
    expect(dataset.layers.map((layer) => layer.id)).toEqual(['main', 'main:1']);
    expect(dataset.layers[0].data?.getRecordAt(0)).toEqual({ key: 'abc', label: 'hello, world' });
    expect(dataset.layers[0].featureIds).toEqual(['abc']);
    expect(dataset.arcs).toBeUndefined();
    const csv = await exportVectorFiles(dataset, { adapters, format: 'csv' });
    expect(csv).toHaveLength(2);
    expect(new TextDecoder().decode(csv[0].content)).toContain('"hello, world"');
  });
  it('round-trips the public Arrow table, IPC, and Parquet codecs through the native model', async () => {
    const source = await readVector(
      {
        type: 'FeatureCollection',
        features: [
          { ...line, properties: { code: 'a', amount: 42 } },
          { ...line, properties: { code: 'b', amount: 3 } },
        ],
      },
      { ...opts, id: 'set' },
    );
    const settings = { idField: 'code', sourceId: 'roads', layerId: 'line', layerName: 'paths' };
    const table = await toArrowTable(source, { encoding: 'wkb' });
    const variants = [
      await fromArrowTable(table, settings),
      await importGeoArrow(await exportGeoArrow(source), settings),
      await importGeoParquet(await exportGeoParquet(source), settings),
    ];
    for (const dataset of variants) {
      expect(dataset.kind).toBe('vector');
      expect(dataset.info.crs).toMatchObject({ coordinateSystem: 'EPSG:4326' });
      expect(dataset.id).toBe('roads');
      const layer = dataset.layers[0];
      expect(layer.name).toBe('paths');
      expect(layer.id).toBe('line');
      expect(layer.sourceId).toBe('roads');
      expect(layer.featureIds).toEqual(['a', 'b']);
      expect(layer.data?.getRecordAt(0)).toMatchObject({ code: 'a', amount: 42 });
      expect(layerToGeoJSON(layer, dataset.arcs).features[0].geometry).toEqual(line.geometry);
      expect(dataset.arcs?.nn.length).toBe(1);
    }
    await expect(fromArrowTable(table, { idField: 'missing' })).rejects.toThrow('key');
    expect(source.layers[0].sourceId).toBe(opts.sourceId);
  });

  it('reads a configured SQLite WASM GeoPackage through the same staged source path', async () => {
    const assets = createDataAdapters({ geoPackageWasmUrl: await testGeoPackageWasmUrl() });
    const bytes = await fixtureGeoPackage([
      {
        name: 'roads',
        type: 'LINESTRING',
        rows: [
          {
            geometry: gpkg(
              lineBinary([
                [1, 2],
                [4, 5],
              ]),
            ),
            values: { name: 'bus' },
          },
        ],
      },
    ]);
    const staged = await decodeVectorFiles([makeFile('roads.gpkg', bytes)], {
      ...opts,
      adapters: assets,
    });
    const result = await buildVectorDataset({ ...target, info: {}, staged, adapters: assets });
    const first = layerToGeoJSON(result.layers[0], result.arcs).features[0];
    expect(first.geometry).toEqual({
      type: 'LineString',
      coordinates: [
        [1, 2],
        [4, 5],
      ],
    });
    expect(first.id).toBe(1);
    expect(first.properties).toMatchObject({ name: 'bus', fid: 1 });
    const byName = await importGeoPackage(bytes, {
      wasmUrl: await testGeoPackageWasmUrl(),
      layers: ['roads'],
      idField: 'name',
    });
    expect(byName.layers[0].featureIds).toEqual(['bus']);
    const progress: string[] = [];
    const parsed = await readVector(bytes, {
      geoPackage: { layers: ['roads'], onProgress: ({ phase }) => progress.push(phase) },
      ...opts,
      id: 'set',
      geoPackageWasmUrl: await testGeoPackageWasmUrl(),
    });
    expect(layerToGeoJSON(parsed.layers[0], parsed.arcs).features[0]).toEqual(first);
    expect(parsed.info.metadata?.geopackage).toMatchObject({
      tables: [{ table: 'roads', rows: 1 }],
    });
    expect(progress).toEqual(['scan', 'decode']);
    const native = await importGeoPackage(bytes, {
      wasmUrl: await testGeoPackageWasmUrl(),
      layers: ['roads'],
      sourceId: 'city',
    });
    expect(native.info.metadata.geopackage.tables[0]).toMatchObject({ table: 'roads', rows: 1 });
    expect(native.layers[0].sourceId).toBe('city');
    expect(layerToGeoJSON(native.layers[0], native.arcs).features[0]).toEqual(first);
    const aborted = AbortSignal.abort();
    await expect(
      importGeoPackageInWorker(bytes, { workerUrl: '/gpkg.js', signal: aborted }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(importGeoPackage(bytes, { limits: { maxInputBytes: 8 } })).rejects.toThrow(
      'limit',
    );
  });
  it.each(['geoarrow', 'geoparquet'])('exports each selected %s layer', async (format) => {
    const source = await buildVectorDataset({
      adapters,
      ...target,
      staged: [
        stageGeoJSON(line, opts),
        stageGeoJSON(
          { ...line, properties: { value: 'def' } },
          { ...opts, layerId: 'other', name: 'second' },
        ),
      ],
    });
    const files = await exportVectorFiles(source, { adapters, format });
    expect(files).toHaveLength(2);
    const imported = await decodeVectorFiles(
      files.map((file) => makeFile(file.name, file.content)),
      { ...opts, adapters },
    );
    expect(imported.map((item) => item.layers[0].data?.getRecordAt(0).value)).toEqual([
      'abc',
      'def',
    ]);
  });
  it('enforces input budgets and rejects incomplete companion sets', async () => {
    await expect(
      decodeVectorFiles([makeFile('a.geojson', '123')], {
        adapters,
        ...opts,
        resourceLimits: { maxInputBytes: 2 },
      }),
    ).rejects.toThrow('limit');
    await expect(
      decodeVectorFiles([makeFile('alone.shx', '123')], { ...opts, adapters }),
    ).rejects.toThrow();
    await expect(
      decodeVectorFiles([makeFile('a.csv', '1'), makeFile('A.csv', '2')], { ...opts, adapters }),
    ).rejects.toThrow();
  });
});
