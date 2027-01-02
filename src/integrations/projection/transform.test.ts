import { it, expect } from 'vitest';
import { createCRSService, parseCRS, parseCRSMetadata, crsKey } from '../../domain/geo/crs/crs';
import { createXYTransform } from './transform';

const crs = createCRSService();
const wk1 =
  'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]';
const definitions = [
  parseCRS(4326),
  parseCRS(wk1),
  parseCRS(
    'GEOGCRS["WGS 84",DATUM["World Geodetic System 1984",ELLIPSOID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],CS[ellipsoidal,2],AXIS["Latitude",north],AXIS["Longitude",east],ANGLEUNIT["degree",0.0174532925199433]]',
  ),
  parseCRS(wk1.replace('WGS 84', 'GCS_WGS_1984').replace('DATUM["WGS_1984"', 'DATUM["D_WGS_1984"')),
  parseCRS('+proj=longlat +datum=WGS84 +no_defs'),
  crs.convert(parseCRS(4326), 'projjson'),
];

it('transforms all six WGS84 representations to XY metres and back without rewriting their storage metadata', () => {
  expect(definitions.map((item) => item.type)).toEqual([
    'epsg',
    'wkt1',
    'wkt2',
    'esri-wkt',
    'proj4',
    'projjson',
  ]);
  const mercator = parseCRS('EPSG:3857');
  for (const source of definitions) {
    const serialized = JSON.stringify({ crs: source });
    const restored = parseCRSMetadata(JSON.parse(serialized));
    expect(restored).toEqual(source);
    if (!restored) throw Error('Missing serialized declaration');
    expect(crs.equals(restored, source)).toBe(true);
    expect(crsKey(restored)).toBe(crsKey(source));
    expect(crs.equals(source, parseCRS('OGC:CRS84'))).toBe(false);
    expect(crs.equals(source, parseCRS(4326))).toBe(
      source.type === 'epsg' || source.type === 'projjson',
    );
    const x = Float64Array.of(12.5, -10.25);
    const y = Float64Array.of(39.25, 21.125);
    createXYTransform(source, mercator)(x, y);
    const metres = 6378137;
    expect(x[0]).toBeCloseTo(metres * ((12.5 * Math.PI) / 180), 6);
    expect(y[0]).toBeCloseTo(metres * Math.log(Math.tan(Math.PI / 4 + (39.25 * Math.PI) / 360)), 5);
    createXYTransform(mercator, source)(x, y);
    expect(x[0]).toBeCloseTo(12.5, 8);
    expect(x[1]).toBeCloseTo(-10.25, 8);
    expect(y[0]).toBeCloseTo(39.25, 8);
    expect(y[1]).toBeCloseTo(21.125, 8);
    expect(JSON.stringify({ crs: source })).toBe(serialized);
    if (source.type !== 'epsg' && source.type !== 'projjson')
      expect(() => crs.convert(source, 'epsg')).toThrow();
  }
  expect(() =>
    createXYTransform(parseCRS({ type: 'unknown', coordinateSystem: null }), mercator),
  ).toThrow();
});
