import { describe, expect, it } from 'vitest';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { TopologySource } from '../../../src/domain/source/topology-source';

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
  const source = new TopologySource(name);
  await source.setData({
    filename: `${name}.geojson`,
    content: strToU8(
      JSON.stringify({
        type: 'Feature',
        properties: { label: name },
        geometry: {
          type: 'LineString',
          coordinates: [
            [x, 0],
            [x + 1, 1],
          ],
        },
      }),
    ),
  });
  if (crs) await source.reproject(crs);
  return unzipSync(
    new Uint8Array(await (await source.export({ format: 'shapefile' })).arrayBuffer()),
  );
}

describe('ZIP Shapefile import', () => {
  it.each([
    false,
    true,
  ])('keeps independent layers in one dataset (array input: %s)', async (arrayInput) => {
    const first = await shapefile('roads', 0);
    const second = await shapefile('rivers', 10);
    const source = new TopologySource('archive');
    const input = { filename: 'layers.zip', content: zipSync({ ...first, ...second }) };
    await source.setData(arrayInput ? [input] : input);
    const dataset = source.getDataset()!;
    expect(dataset.layers.map((layer) => layer.name)).toEqual(['roads', 'rivers']);
    expect(dataset.layers.map((layer) => layer.data?.getRecords?.())).toEqual([
      [{ label: 'roads' }],
      [{ label: 'rivers' }],
    ]);
    expect(dataset.layers.map((layer) => layer.shapes?.length)).toEqual([1, 1]);
    expect(dataset.arcs!.size()).toBe(2);
    const arcs = dataset.arcs;
    if (!arcs) throw new Error('Expected imported path arcs');
    const coordinates = Array.from({ length: arcs.size() }, (_, id) => {
      const iterator = arcs.getArcIter(id),
        points: number[][] = [];
      while (iterator.hasNext()) points.push([iterator.x, iterator.y]);
      return points;
    });
    expect(coordinates).toEqual([
      [
        [0, 0],
        [1, 1],
      ],
      [
        [10, 0],
        [11, 1],
      ],
    ]);
    expect(dataset.layers[0].shapes).not.toEqual(dataset.layers[1].shapes);
  });

  it.each([
    false,
    true,
  ])('accepts agreeing CRS definitions and applies them to missing PRJs (first missing: %s)', async (missingFirst) => {
    const first = await shapefile('roads', 0);
    const second = await shapefile('rivers', 10);
    const third = await shapefile('rails', 20);
    if (missingFirst) delete first['roads.prj'];
    third['rails.prj'] = strToU8(strFromU8(third['rails.prj']).replaceAll(',', ', '));
    const source = new TopologySource('archive');
    await source.setData({
      filename: 'layers.zip',
      content: zipSync({ ...first, ...second, ...third }),
    });
    expect(source.getLayers()).toHaveLength(3);
    expect(source.getCRS()).toBe('EPSG:4326');
  });

  it.each([
    false,
    true,
  ])('rejects conflicting declared CRS before replacing data (reversed: %s)', async (reversed) => {
    const roads = await shapefile('roads', 1);
    const rivers = await shapefile('rivers', 2, 'EPSG:3857');
    const projected = new TopologySource('projected');
    await projected.setData({ filename: 'projected.zip', content: zipSync(rivers) });
    expect(projected.getCRS()).toBe('EPSG:3857');
    const points = projected.getDataset()!.arcs!.getArcIter(0);
    expect(points.hasNext()).toBe(true);
    expect(points.x).toBeCloseTo(222638.98, 2);
    const source = new TopologySource('archive');
    await source.setData({ filename: 'previous.zip', content: zipSync(roads) });
    const previous = source.getDataset();

    await expect(
      source.setData({
        filename: 'mixed-crs.zip',
        content: zipSync(reversed ? { ...rivers, ...roads } : { ...roads, ...rivers }),
      }),
    ).rejects.toThrow(/conflicting CRS/i);
    expect(source.getDataset()).toBe(previous);
  });

  it.each([
    'native',
    'ESRI WKT1',
  ])('accepts equivalent %s and WKT2 sidecars and rejects mismatched projections', async (format) => {
    const roads = await shapefile('roads', 2, 'EPSG:3857');
    const rivers = await shapefile('rivers', 4, 'EPSG:3857');
    if (format === 'ESRI WKT1') {
      rivers['rivers.prj'] = strToU8(ESRI_WEB_MERCATOR_WKT1);
    }
    roads['roads.prj'] = strToU8(WEB_MERCATOR_WKT2);
    const source = new TopologySource('archive');
    await source.setData({ filename: 'projected.zip', content: zipSync({ ...roads, ...rivers }) });

    expect(source.getCRS()).toBe('EPSG:3857');
    expect(source.getLayers()).toHaveLength(2);
    const dataset = source.getDataset();
    const points = dataset?.arcs?.getArcIter(0);
    expect(points?.hasNext()).toBe(true);
    expect(points?.x).toBeCloseTo(222638.98, 2);

    rivers['rivers.prj'] = strToU8(
      WEB_MERCATOR_WKT2.replace('PARAMETER["False easting",0', 'PARAMETER["False easting",1234'),
    );
    await expect(
      source.setData({
        filename: 'mixed.zip',
        content: zipSync({ ...roads, ...rivers }),
      }),
    ).rejects.toThrow(/conflicting CRS/i);
    expect(source.getDataset()).toBe(dataset);
  });

  it('rejects a nonempty invalid PRJ even when another layer has a valid CRS', async () => {
    const first = await shapefile('roads', 0);
    const second = await shapefile('rivers', 10);
    const source = new TopologySource('archive');
    second['rivers.prj'] = strToU8('invalid projection');

    await expect(
      source.setData({
        filename: 'invalid-prj.zip',
        content: zipSync({ ...first, ...second }),
      }),
    ).rejects.toThrow(/invalid.*rivers\.prj/i);
  });

  it('ignores non-Shapefile entries and rejects archives without SHP data', async () => {
    const files = await shapefile('roads', 0);
    const source = new TopologySource('archive');
    const junk = { 'a/info.json': strToU8('invalid'), 'b/info.json': strToU8('invalid') };
    await source.setData({ filename: 'layers.zip', content: zipSync({ ...files, ...junk }) });
    expect(source.getLayers().map((layer) => layer.name)).toEqual(['roads']);
    await expect(
      source.setData({
        filename: 'no-shapes.zip',
        content: zipSync({ 'data.geojson': strToU8('{"type":"Point","coordinates":[0,0]}') }),
      }),
    ).rejects.toThrow(/No .*shapefile/i);
  });

  it('pairs PRJs with their SHPs independently of case and archive order', async () => {
    const first = await shapefile('roads', 0);
    const second = await shapefile('rivers', 10);
    const prj = first['roads.prj'];
    delete first['roads.prj'];
    delete second['rivers.prj'];
    const source = new TopologySource('archive');
    await source.setData({
      filename: 'layers.zip',
      content: zipSync({
        'rivers.PRJ': prj,
        ...first,
        ...second,
        'roads.PRJ': prj,
      }),
    });
    expect(source.getCRS()).toBe('EPSG:4326');
    expect(source.getLayers().map((layer) => layer.name)).toEqual(['roads', 'rivers']);
  });

  it('imports all layers when no PRJ is present', async () => {
    const first = await shapefile('roads', 0);
    const second = await shapefile('rivers', 10);
    delete first['roads.prj'];
    delete second['rivers.prj'];
    const source = new TopologySource('archive');
    await source.setData({ filename: 'layers.zip', content: zipSync({ ...first, ...second }) });
    expect(source.getLayers()).toHaveLength(2);
    expect(source.getDataset()!.info?.prj).toBeUndefined();
  });
});
