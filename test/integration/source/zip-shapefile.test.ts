import {
  resolveZipLimits,
  assertCompressedZipSize,
} from '../../../src/domain/source/shapefile-archive';
import { describe, expect, it } from 'vitest';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { readVector, writeVector, layerToGeoJSON } from '../../../src/runtime/plugins/data/io';
import { projectVectorDataset } from '../../../src/engine/data/project';
import { defaultDataAdapters } from '../../../src/runtime/plugins/data/adapters';
import { parseCRS } from '../../../src/domain/geo/crs/crs';
import { createWorkspace } from '../../../src/runtime/presets/headless';

const ESRI_WEB_MERCATOR_WKT1 = `PROJCS["WGS_1984_Web_Mercator_Auxiliary_Sphere",
  GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],
    PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]],
  PROJECTION["Mercator_Auxiliary_Sphere"],PARAMETER["False_Easting",0.0],
  PARAMETER["False_Northing",0.0],PARAMETER["Central_Meridian",0.0],
  PARAMETER["Standard_Parallel_1",0.0],PARAMETER["Auxiliary_Sphere_Type",0.0],UNIT["Meter",1.0]]`;

const WEB_MERCATOR_WKT2 = `PROJCRS["WGS 84 / Pseudo-Mercator",
    BASEGEOGCRS["WGS 84",
        ENSEMBLE["World Geodetic System 1984 ensemble",
            MEMBER["World Geodetic System 1984 (Transit)"],
            MEMBER["World Geodetic System 1984 (G730)"],
            MEMBER["World Geodetic System 1984 (G873)"],
            MEMBER["World Geodetic System 1984 (G1150)"],
            MEMBER["World Geodetic System 1984 (G1674)"],
            MEMBER["World Geodetic System 1984 (G1762)"],
            MEMBER["World Geodetic System 1984 (G2139)"],
            MEMBER["World Geodetic System 1984 (G2296)"],
            ELLIPSOID["WGS 84",6378137,298.257223563,
                LENGTHUNIT["metre",1]],
            ENSEMBLEACCURACY[2.0]],
        PRIMEM["Greenwich",0,
            ANGLEUNIT["degree",0.0174532925199433]],
        ID["EPSG",4326]],
    CONVERSION["Popular Visualisation Pseudo-Mercator",
        METHOD["Popular Visualisation Pseudo Mercator",
            ID["EPSG",1024]],
        PARAMETER["Latitude of natural origin",0,
            ANGLEUNIT["degree",0.0174532925199433],
            ID["EPSG",8801]],
        PARAMETER["Longitude of natural origin",0,
            ANGLEUNIT["degree",0.0174532925199433],
            ID["EPSG",8802]],
        PARAMETER["False easting",0,
            LENGTHUNIT["metre",1],
            ID["EPSG",8806]],
        PARAMETER["False northing",0,
            LENGTHUNIT["metre",1],
            ID["EPSG",8807]]],
    CS[Cartesian,2],
        AXIS["easting (X)",east,
            ORDER[1],
            LENGTHUNIT["metre",1]],
        AXIS["northing (Y)",north,
            ORDER[2],
            LENGTHUNIT["metre",1]],
    USAGE[
        SCOPE["Web mapping and visualisation."],
        AREA["World between 85.06°S and 85.06°N."],
        BBOX[-85.06,-180,85.06,180]],
    ID["EPSG",3857]]`;

async function shapefile(
  name: string,
  x: number,
  crs?: string,
): Promise<Record<string, Uint8Array>> {
  const data = await readVector(
    {
      type: 'Feature',
      properties: { label: name },
      geometry: {
        type: 'LineString',
        coordinates: [
          [x, 0],
          [x + 1, 1],
        ],
      },
    },
    { id: name, name },
  );
  const projected = crs
    ? await projectVectorDataset(data, parseCRS(crs), undefined, defaultDataAdapters)
    : data;
  const [file] = await writeVector(projected, { format: 'shapefile' });
  return unzipSync(file.content);
}
function archive(entries: Record<string, Uint8Array>) {
  return new File([new Uint8Array(zipSync(entries))], 'layers.zip');
}
const read = (entries: Record<string, Uint8Array>) => readVector(archive(entries), { id: 'zip' });
describe('ZIP shapefiles', () => {
  it.each([false, true])(
    'keeps independent names, attributes and arcs in one dataset (array %s)',
    async (array) => {
      const file = archive({
        ...(await shapefile('roads', 0)),
        ...(await shapefile('rivers', 10)),
      });
      const data = await readVector(array ? [file] : file, { id: 'zip' });
      expect(data.layers.map((layer) => layer.name)).toEqual(['roads', 'rivers']);
      expect(data.layers.map((layer) => layer.data?.getRecords())).toEqual([
        [{ label: 'roads' }],
        [{ label: 'rivers' }],
      ]);
      expect(data.arcs?.nn).toEqual(Uint32Array.of(2, 2));
      expect(
        data.layers.map((layer) => layerToGeoJSON(layer, data.arcs).features[0].geometry),
      ).toEqual([
        {
          type: 'LineString',
          coordinates: [
            [0, 0],
            [1, 1],
          ],
        },
        {
          type: 'LineString',
          coordinates: [
            [10, 0],
            [11, 1],
          ],
        },
      ]);
    },
  );
  it.each([true, false])(
    'applies equivalent declared CRS to missing PRJs (first missing %s)',
    async (missing) => {
      const first = await shapefile('roads', 0);
      const second = await shapefile('rivers', 10);
      const third = await shapefile('rails', 20);
      if (missing) delete first['roads.prj'];
      third['rails.prj'] = strToU8(strFromU8(third['rails.prj']).replaceAll(',', ', '));
      const data = await read({ ...first, ...second, ...third });
      expect(data.layers).toHaveLength(3);
      expect(data.info.crs?.coordinateSystem).toBe('EPSG:4326');
    },
  );
  it.each([false, true])(
    'rejects conflicting .prj before replacing a source (reversed %s)',
    async (reversed) => {
      const first = await shapefile('roads', 2, 'EPSG:3857');
      const second = await shapefile('rivers', 4);
      const w = await createWorkspace();
      try {
        await w.addSource('roads', { type: 'vector', data: archive(second) });
        const before = await w.sources.exportSource('roads');
        await expect(
          w.addSource('mixed', {
            type: 'vector',
            data: archive(reversed ? { ...second, ...first } : { ...first, ...second }),
          }),
        ).rejects.toThrow(/conflicting CRS/i);
        expect(w.getSource('mixed')).toBeUndefined();
        expect(await w.sources.exportSource('roads')).toEqual(before);
      } finally {
        await w.dispose();
      }
    },
  );
  it.each(['native', 'ESRI WKT1'])(
    'compares %s and WKT2 projections and checks parameters',
    async (format) => {
      const roads = await shapefile('roads', 2, 'EPSG:3857');
      const rivers = await shapefile('rivers', 4, 'EPSG:3857');
      if (format === 'ESRI WKT1') rivers['rivers.prj'] = strToU8(ESRI_WEB_MERCATOR_WKT1);
      roads['roads.prj'] = strToU8(WEB_MERCATOR_WKT2);
      const data = await read({ ...roads, ...rivers });
      expect(data.info.crs?.coordinateSystem).toBe('EPSG:3857');
      expect(data.layers).toHaveLength(2);
      expect(data.arcs?.xx[0]).toBeCloseTo(222638.98, 2);
      rivers['rivers.prj'] = strToU8(
        WEB_MERCATOR_WKT2.replace('PARAMETER["False easting",0', 'PARAMETER["False easting",1234'),
      );
      await expect(read({ ...roads, ...rivers })).rejects.toThrow(
        /conflicting CRS|projection|invalid/i,
      );
    },
  );
  it.each([
    ['axis', 'east,', 'west,'],
    ['axis order', 'ORDER[2]', 'ORDER[1]'],
    ['unit', 'LENGTHUNIT["metre",1]', 'LENGTHUNIT["foot",0.3048]'],
    ['meridian', 'PRIMEM["Greenwich",0', 'PRIMEM["Paris",2.33'],
    ['datum', '6378137', '6370000'],
    ['projection', 'Popular Visualisation Pseudo Mercator', 'Transverse Mercator'],
    ['parameter', '"False northing",0', '"False northing",123'],
    ['authority', 'ID["EPSG",3857]', 'ID["EPSG",1234]'],
  ])(
    'rejects the same EPSG label with a different %s or conflicting authority',
    async (_case, before, after) => {
      const roads = await shapefile('roads', 2, 'EPSG:3857');
      const rivers = await shapefile('rivers', 4, 'EPSG:3857');
      const content = WEB_MERCATOR_WKT2.replace(before, after);
      expect(content).not.toBe(WEB_MERCATOR_WKT2);
      rivers['rivers.prj'] = strToU8(content);
      await expect(read({ ...roads, ...rivers })).rejects.toThrow(/conflicting CRS/i);
    },
  );
  it('preserves a private projection definition carrying a misleading EPSG label', async () => {
    const roads = await shapefile('roads', 2, 'EPSG:3857');
    const custom = WEB_MERCATOR_WKT2.replace('"False northing",0', '"False northing",123');
    roads['roads.prj'] = strToU8(custom);
    expect((await read(roads)).info.crs).toEqual(parseCRS(custom));
  });
  it('reports the invalid sidecar by name even when the first layer has a valid CRS', async () => {
    await expect(
      read({
        ...(await shapefile('roads', 0)),
        ...(await shapefile('rivers', 10)),
        'rivers.prj': strToU8('invalid projection'),
      }),
    ).rejects.toThrow(/invalid.*rivers\.prj/i);
  });
  it('skips unrelated entries and rejects archives without SHP data', async () => {
    const data = await read({
      ...(await shapefile('roads', 0)),
      'a/x.json': strToU8('bad'),
      'b/x.json': strToU8('bad'),
    });
    expect(data.layers.map((layer) => layer.name)).toEqual(['roads']);
    await expect(
      read({ 'data.geojson': strToU8('{"type":"Point","coordinates":[0,0]}') }),
    ).rejects.toThrow(/No primary input file/i);
  });
  it.each([true, false])(
    'pairs PRJs case-insensitively or preserves an undeclared CRS (has PRJ %s)',
    async (hasPrj) => {
      const first = await shapefile('roads', 0);
      const second = await shapefile('rivers', 10);
      const prj = first['roads.prj'];
      delete first['roads.prj'];
      delete second['rivers.prj'];
      const data = await read(
        hasPrj
          ? { 'rivers.PRJ': prj, ...first, ...second, 'roads.PRJ': prj }
          : { ...first, ...second },
      );
      expect(data.layers.map((layer) => layer.name)).toEqual(['roads', 'rivers']);
      expect(data.info.crs?.coordinateSystem).toBe(hasPrj ? 'EPSG:4326' : undefined);
    },
  );
});

it('checks compressed, expanded and entry limits independently, with exact boundaries allowed', async () => {
  const archiveParts = await shapefile('roads', 0);
  const file = archive(archiveParts);
  const maxBytes = Object.values(archiveParts).reduce((total, data) => total + data.byteLength, 0);
  const limits = {
    maxCompressedBytes: file.size,
    maxBytes,
    maxEntries: Object.keys(archiveParts).length,
    maxRatio: Infinity,
  };
  expect((await readVector(file, { id: 'accepted', zipLimits: limits })).layers).toHaveLength(1);
  for (const [key, value] of Object.entries({ ...limits, maxRatio: 0.5 })) {
    const rejected = { ...limits, [key]: key === 'maxRatio' ? value : value - 1 };
    await expect(readVector(file, { id: 'rejected', zipLimits: rejected }), key).rejects.toThrow(
      /limit|ratio|bytes|entries/i,
    );
  }
  const relaxed = { ...limits, maxEntries: limits.maxEntries * 2 };
  expect((await readVector([file], { id: 'accepted', zipLimits: relaxed })).layers).toHaveLength(1);
});

it.each(['roads.shp', 'roads.prj', 'roads.dbf', 'roads.shx'])(
  'detects ambiguous companion basename %s across directories',
  async (name) => {
    const contents = await shapefile('roads', 0);
    expect(contents[name]).toBeDefined();
    const duplicate = { ['sub/' + name]: contents[name] };
    await expect(read({ ...contents, ...duplicate })).rejects.toThrow(/duplicate.*basename/i);
  },
);

it('joins distinct archives with loose inputs and rejects repeated base files during staging', async () => {
  const roads = archive(await shapefile('roads', 0)),
    rivers = archive(await shapefile('rivers', 10));
  const text = new File([JSON.stringify({ type: 'Point', coordinates: [4, 1] })], 'other.geojson');
  const data = await readVector([roads, rivers, text], { id: 'all' });
  expect(data.layers.map((layer) => layer.name)).toEqual(['roads', 'rivers', 'other']);
  expect(new Set(data.layers.map((layer) => layer.id)).size).toBe(3);
  expect(data.arcs?.nn).toHaveLength(2);
  await expect(readVector([roads, roads], { id: 'dup' })).rejects.toThrow(/duplicate/i);
});

it.each(['truncated', 'corrupt header', 'empty', 'invalid ratio'])(
  'reports a malformed %s archive without replacing live geometry',
  async (mode) => {
    const roads = await shapefile('roads', 1);
    const good = archive(roads);
    const bytes = new Uint8Array(await good.arrayBuffer());
    const before = await readVector(good, { id: 'original' });
    const original = structuredClone(before.arcs);
    if (mode === 'corrupt header') bytes[0] = 2;
    const file =
      mode === 'empty'
        ? archive({})
        : mode === 'truncated'
          ? new File([bytes.slice(0, 20)], 'short.zip')
          : mode === 'corrupt header'
            ? new File([bytes.slice(8)], 'broken.zip')
            : good;
    await expect(
      readVector(file, {
        id: 'new',
        zipLimits: mode === 'invalid ratio' ? { maxRatio: -1 } : undefined,
      }),
    ).rejects.toThrow();
    expect(before.arcs).toStrictEqual(original);
    expect(before.layers[0].data?.getRecordAt(0)).toEqual({ label: 'roads' });
  },
);

it('observes input cancellation before decompression and reports no partially loaded dataset', async () => {
  const roads = archive(await shapefile('roads', 0));
  const cancelled = AbortSignal.abort(new Error('interrupted'));
  await expect(readVector(roads, { id: 'import', signal: cancelled })).rejects.toBe(
    cancelled.reason,
  );
  const parts = await shapefile('rivers', 2);
  const next = archive(parts);
  const data = await readVector(next, { id: 'good' });
  expect(data.layers.map((layer) => layer.name)).toEqual(['rivers']);
});

it.each(['zero', 'negative', 'fractional', 'NaN'] as const)(
  'rejects a %s input budget before allocating companion bytes',
  async (kind) => {
    const value = { zero: 0, negative: -1, fractional: 0.25, NaN: Number.NaN }[kind];
    const zip = archive(await shapefile('valid', 0));
    await expect(
      readVector(zip, { id: 'roads', zipLimits: { maxCompressedBytes: value } }),
    ).rejects.toThrow();
  },
);

it('accepts the default 2 GiB compressed budget only at the boundary, without allocating an oversized payload', async () => {
  const settings = resolveZipLimits(undefined);
  expect(settings.maxCompressedBytes).toBe(2 * 1024 ** 3);
  expect(() => assertCompressedZipSize(settings.maxCompressedBytes, settings)).not.toThrow();
  expect(() => assertCompressedZipSize(settings.maxCompressedBytes + 1, settings)).toThrow();
});
