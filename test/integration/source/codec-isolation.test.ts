import { expect, it } from 'vitest';
import { readVector, writeVector, layerToGeoJSON } from '../../../src/runtime/plugins/data/io';
import { unzipSync } from 'fflate';

const features = [0, 5].map((offset) => ({
  type: 'Feature',
  properties: { value: offset },
  geometry: {
    type: 'Polygon',
    coordinates: [
      [
        [offset, 0],
        [offset + 1, 0],
        [offset + 1, 1],
        [offset, 1],
        [offset, 0],
      ],
    ],
  },
}));
const input = () => readVector({ type: 'FeatureCollection', features }, { id: 'areas' });
it.each([undefined, 'key', 'EMAP_ID'])(
  'retains marker-like CSV business columns for idField %s',
  async (idField) => {
    const file = new File(
      ['key,EMAP_ID,label\nA,@emap:1:[12],city\nB,@emap:1:[13],road\n'],
      'business.csv',
    );
    const {
      layers: [layer],
    } = await readVector(file, { id: 'business', format: 'csv', idField });
    const rows = layer.data?.getRecords();
    expect(rows).toEqual([
      { key: 'A', EMAP_ID: '@emap:1:[12]', label: 'city' },
      { key: 'B', EMAP_ID: '@emap:1:[13]', label: 'road' },
    ]);
    if (idField) expect(layer.featureIds).toEqual(rows?.map((record) => record[idField]));
    else expect(layer.featureIds).not.toEqual([12, 13]);
  },
);

it('keeps external TopoJSON properties even when every value resembles an exchange ID', async () => {
  const geometry = [1, 2].map((i) => ({
    type: 'Point',
    id: 'site' + i,
    coordinates: [i, 2],
    properties: { EMAP_ID: '@emap:1:[' + i + ']', EMAP_ID1: '@emap:2:["EMAP_ID1",' + i + ']' },
  }));
  const external = {
    type: 'Topology',
    objects: { sites: { type: 'GeometryCollection', geometries: geometry } },
    arcs: [],
  };
  const [layer] = (await readVector(external, { id: 'sites' })).layers;
  expect(layer.featureIds).not.toEqual([1, 2]);
  expect(layer.data?.getRecordAt(1)).toMatchObject(geometry[1].properties);
});

it('leaves a malformed marker in a user column untouched', async () => {
  const [file] = await writeVector(await input(), { format: 'topojson' });
  const text = new TextDecoder().decode(file.content);
  const changed = text.replaceAll('@emap:1:[', '@emap:1:!');
  expect(changed).not.toBe(text);
  const {
    layers: [layer],
  } = await readVector(new File([changed], file.name), { id: 'business' });
  expect(layer.data?.getRecordAt(0).EMAP_ID).toMatch(/^@emap:1:!/);
});

it.each(['topojson', 'shapefile', 'flatgeobuf', 'msx', 'geoarrow', 'geoparquet'])(
  'keeps sparse, colliding business columns and typed feature IDs in %s',
  async (format) => {
    const properties = [
      { label: 'test', EMAP_ID2: '@emap:1:[1]' },
      { label: 'second', EMAP_ID: 'column', EMAP_ID2: '@emap:1:[2]', late: 42, FID: 'later' },
      { label: 'last', EMAP_ID: null, EMAP_ID2: '@emap:1:[3]', late: 0 },
    ];
    const input = await readVector(
      {
        type: 'FeatureCollection',
        features: properties.map((attributes, i) => ({
          type: 'Feature',
          id: [1, '1', 'last'][i],
          geometry: { type: 'Point', coordinates: [i, 2] },
          properties: attributes,
        })),
      },
      { id: 'sites' },
    );
    const before = structuredClone(input.layers[0].data?.getRecords());
    const [file] = await writeVector(input, { format });
    const [layer] = (
      await readVector(new File([new Uint8Array(file.content)], file.name), { id: 'restored' })
    ).layers;
    expect(layer.featureIds).toEqual([1, '1', 'last']);
    const rows = layer.data!.getRecords();
    expect(rows[1]).toMatchObject(properties[1]);
    expect(rows[2].late).toBe(0);
    expect(rows.map((row) => row.EMAP_ID2)).toEqual(properties.map((row) => row.EMAP_ID2));
    expect(rows[0].EMAP_ID ?? null).toBe(format === 'shapefile' ? '' : null);
    expect(layer.fields?.map((field) => field.name).sort()).toEqual([
      'EMAP_ID',
      'EMAP_ID2',
      'FID',
      'label',
      'late',
    ]);
    expect(input.layers[0].data?.getRecords()).toStrictEqual(before);
  },
);

it.each(['topojson', 'shapefile', 'fgb', 'msx', 'feather', 'parquet'])(
  'preserves business data when the caller explicitly selects a key in %s',
  async (format) => {
    const data = await readVector(
      {
        type: 'FeatureCollection',
        features: [1, 2].map((i) => ({
          type: 'Feature',
          id: 'local' + i,
          properties: { EMAP_ID: '@emap:1:[' + i + ']', FID: 'business' + i, key: 'code' + i },
          geometry: { type: 'Point', coordinates: [i, 2] },
        })),
      },
      { id: 'sites' },
    );
    const [file] = await writeVector(data, { format });
    const [layer] = (
      await readVector(new File([new Uint8Array(file.content)], file.name), {
        id: 'restored',
        idField: 'key',
      })
    ).layers;
    expect(layer.featureIds).toEqual(['code1', 'code2']);
    expect(layer.data?.getRecordAt(0)).toEqual(data.layers[0].data!.getRecordAt(0));
  },
);

it('does not claim repeated exchange IDs or a marker-like column in an undeclared topology', async () => {
  const data = await input();
  data.layers[0].featureIds = [0, 1];
  const [file] = await writeVector(data, { format: 'topojson' });
  const text = new TextDecoder().decode(file.content);
  for (const altered of [
    text.replace('@emap:1:[1]', '@emap:1:[0]'),
    text.replace('"emapIdField"', '"businessField"'),
  ]) {
    expect(altered).not.toBe(text);
    const [layer] = (await readVector(altered, { format: 'topojson', id: 'sites' })).layers;
    expect(layer.data?.getRecordAt(0).EMAP_ID).toMatch(/^@emap:1:/);
    expect(layer.featureIds).not.toEqual([0, 1]);
  }
});

it.each(['geojson', 'topojson', 'msx', 'shapefile', 'csv'] as const)(
  'encodes reproducible and independent private copies for %s',
  async (format) => {
    const data = await input();
    const { arcs, layers } = data;
    const before = structuredClone(arcs);
    const records = structuredClone(layers[0].data?.getRecords());
    const first = await writeVector(data, { format });
    const second = await writeVector(data, { format });
    if (format === 'shapefile')
      expect(unzipSync(first[0].content)).toEqual(unzipSync(second[0].content));
    else if (format === 'msx') {
      const sessions = await Promise.all(
        [first, second].map((files) => readVector(files[0].content, { format, id: 'copy' })),
      );
      expect(layerToGeoJSON(sessions[0].layers[0], sessions[0].arcs)).toStrictEqual(
        layerToGeoJSON(sessions[1].layers[0], sessions[1].arcs),
      );
    } else expect(first).toEqual(second);
    expect(first[0].content.buffer).not.toBe(second[0].content.buffer);
    first[0].content.fill(0);
    expect(second[0].content.some((value) => value !== 0)).toBe(true);
    expect(data.arcs).toStrictEqual(before);
    expect(data.layers[0].data?.getRecords()).toStrictEqual(records);
    expect(data.layers).toBe(layers);
    expect(data.arcs).toBe(arcs);
    if (format === 'msx') {
      const copy = await readVector(second[0].content, { format, id: 'copy' });
      expect(copy.arcs?.nn).toEqual(before?.nn);
      expect(copy.layers[0].featureIds).toEqual(layers[0].featureIds);
      expect(layerToGeoJSON(copy.layers[0], copy.arcs)).toStrictEqual(
        layerToGeoJSON(layers[0], arcs),
      );
    }
  },
);
it('isolates an exporter failure and a cancelled write from live full-detail topology', async () => {
  const data = await input();
  const before = structuredClone(data.arcs);
  const geo = layerToGeoJSON(data.layers[0], data.arcs);
  await expect(writeVector(data, { format: 'unsupported' })).rejects.toThrow();
  await expect(
    writeVector(data, { format: 'topojson', signal: AbortSignal.abort() }),
  ).rejects.toThrow();
  expect(data.arcs).toStrictEqual(before);
  expect(layerToGeoJSON(data.layers[0], data.arcs)).toStrictEqual(geo);
});

it.each(['geojson', 'topojson', 'shapefile'] as const)(
  'rebuilds a self-contacting polygon without losing its two lobes or label for %s',
  async (format) => {
    const shape = {
      type: 'Feature',
      properties: { name: 'two' },
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [0, 0],
            [0, 1],
            [1, 1],
            [1, 2],
            [2, 2],
            [2, 1],
            [1, 1],
            [1, 0],
            [0, 0],
          ],
        ],
      },
    };
    const data = await readVector(shape, { id: 'touching' });
    const [output] = await writeVector(data, { format });
    const copy = await readVector(new File([new Uint8Array(output.content)], output.name), {
      id: 'copy',
    });
    expect(copy.layers[0].data?.getRecordAt(0)).toEqual({ name: 'two' });
    const feature = layerToGeoJSON(copy.layers[0], copy.arcs).features[0];
    if (format === 'geojson')
      expect(feature.geometry).toEqual(
        layerToGeoJSON(data.layers[0], data.arcs).features[0].geometry,
      );
    else
      expect(feature.geometry).toMatchObject({
        type: 'MultiPolygon',
        coordinates: expect.arrayContaining([
          [
            expect.arrayContaining([
              [1, 1],
              [1, 2],
              [2, 2],
              [2, 1],
            ]),
          ],
          [
            expect.arrayContaining([
              [0, 0],
              [0, 1],
              [1, 1],
              [1, 0],
            ]),
          ],
        ]),
      });
  },
);

it('normalizes a named TopoJSON geometry with a touching interior ring and keeps neighboring input formats separate', async () => {
  const ring = [
    [0, 0],
    [0, 4],
    [4, 4],
    [4, 0],
    [0, 0],
    [2, 1],
    [1, 2],
    [0, 0],
  ];
  const topology = {
    type: 'Topology',
    arcs: [ring],
    objects: { area: { type: 'Polygon', properties: { key: 'donut' }, arcs: [[0]] } },
  };
  const raw = {
    type: 'Feature',
    properties: { key: 'geo' },
    geometry: { type: 'Polygon', coordinates: [ring] },
  };
  const value = await readVector(
    [
      new File([JSON.stringify(topology)], 'land.json'),
      new File([JSON.stringify(raw)], 'untouched.geojson'),
    ],
    { id: 'mixed' },
  );
  const [area, plain] = value.layers.map((layer) => layerToGeoJSON(layer, value.arcs).features[0]);
  expect(area.properties).toEqual({ key: 'donut' });
  expect(plain.properties).toEqual({ key: 'geo' });
  expect(area.geometry).toMatchObject({
    type: 'Polygon',
    coordinates: [
      expect.arrayContaining([
        [0, 0],
        [0, 4],
        [4, 4],
        [4, 0],
      ]),
      expect.arrayContaining([
        [0, 0],
        [2, 1],
        [1, 2],
      ]),
    ],
  });
  expect(plain.geometry).toMatchObject({
    type: 'Polygon',
    coordinates: [
      expect.arrayContaining([
        [0, 0],
        [1, 2],
        [0, 4],
        [4, 4],
      ]),
    ],
  });
});

it.each(['flatgeobuf', 'topojson', 'shapefile', 'msx', 'geoarrow'] as const)(
  'keeps identity and business field collisions separate in %s',
  async (format) => {
    const properties = { id: 'real-id', FID: 'source', EMAP_ID: 'column', EMAP_ID1: 9 };
    const data = await readVector(
      { type: 'Feature', id: 'f.1', geometry: { type: 'Point', coordinates: [1, 3] }, properties },
      { id: 'dataset' },
    );
    const [file] = await writeVector(data, { format });
    const result = await readVector(new File([new Uint8Array(file.content)], file.name), {
      id: 'roundtrip',
    });
    expect(result.layers[0].data?.getRecordAt(0)).toStrictEqual(properties);
    expect(result.layers[0].featureIds).toEqual(['f.1']);
    expect(data.layers[0].data?.getRecordAt(0)).toStrictEqual(properties);
  },
);

it.each(['invalid', 'missing', 'unrelated', 'incomplete'])(
  'reports an %s grouped file atomically with a valid earlier vector source still readable',
  async (mode) => {
    const parcel = await input();
    const [file] = await writeVector(parcel, { format: 'geojson' });
    const raw = new Uint8Array(file.content);
    const controller = new AbortController();
    const extra: Record<string, File> = {
      invalid: new File(['{'], 'bad.geojson'),
      missing: new File(['x'], 'missing.prj'),
      unrelated: new File(['!'], 'missing.unknown'),
      incomplete: new File(['x'], 'road.shx'),
    };
    await expect(
      readVector([new File([raw], file.name), extra[mode]], {
        id: 'partial',
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(controller.signal.aborted).toBe(false);
    expect(raw).toStrictEqual(file.content);
    const restored = await readVector(raw, { id: 'good' });
    expect(restored.layers[0].data?.getRecords()).toEqual([{ value: 0 }, { value: 5 }]);
  },
);

it.each(['geojson', 'topojson', 'csv'])(
  'keeps documents with a literal quote and two similar filename stems independent for %s',
  async (format) => {
    const [encoded] = await writeVector(await input(), { format });
    const bytes = () => new Uint8Array(encoded.content);
    const files = [
      new File([bytes()], 'name "one".' + format),
      new File([bytes()], 'name "two".' + format),
    ];
    const vector = await readVector(files, { id: 'quoted' });
    expect(vector.layers.map((layer) => layer.name)).toEqual(
      format === 'topojson' ? ['areas', 'areas'] : ['name "one"', 'name "two"'],
    );
    expect(new Set(vector.layers.map((layer) => layer.id)).size).toBe(2);
    expect(vector.layers.map((layer) => layer.featureIds.length)).toEqual([2, 2]);
    expect(vector.layers.map((layer) => layer.data?.getRecordAt(1).value)).toEqual([5, 5]);
    expect(vector.layers[0].data?.getRecords()).not.toBe(vector.layers[1].data?.getRecords());
  },
);

it.each(['text', 'bytes', 'file'] as const)(
  'projects KML %s as WGS84 linework with exact labels',
  async (kind) => {
    const document =
      '<kml xmlns="http://www.opengis.net/kml/2.2"><Document><Placemark><name>East &amp; West</name><Polygon><outerBoundaryIs><LinearRing><coordinates>0,0 1,0 1,1 0,1 0,0</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark></Document></kml>';
    const bytes = new TextEncoder().encode(document);
    const input =
      kind === 'text' ? document : kind === 'bytes' ? bytes : [new File([bytes], 'survey.kml')];
    const data = await readVector(input, { id: 'kml', format: 'kml' });
    expect(data.info.crs?.coordinateSystem).toBe('EPSG:4326');
    expect(data.layers[0].geometry_type).toBe('polygon');
    expect(data.arcs?.nn).toEqual(Uint32Array.of(5));
    expect(data.layers[0].data?.getRecordAt(0)).toMatchObject({ name: 'East & West' });
  },
);
