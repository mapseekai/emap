import { describe, expect, it } from 'vitest';
import {
  createCRSService,
  crsKey,
  CRSDefinitions,
  CRSType,
  equalsCRS,
  parseCRS,
  parseCRSMetadata,
} from './crs';

describe('storage CRS identity', () => {
  it('uses one identity for proven lossless conversions only, preserving the full declaration', () => {
    const service = createCRSService();
    const code = parseCRS(4326);
    const full = service.convert(code, 'projjson');
    const back = service.convert(full, 'epsg');
    for (const a of [code, full, back])
      for (const b of [code, full, back]) {
        expect(service.equals(a, b)).toBe(true);
        expect(crsKey(a)).toBe(crsKey(b));
        expect(parseCRSMetadata({ crs: a, crs_string: b })).toEqual(
          a === full || b === full ? full : code,
        );
      }
    if (full.type !== 'projjson') throw Error();
    const approx = parseCRS({ ...full.coordinateSystem, coordinate_epoch: 2020 });
    for (const other of [approx, parseCRS('OGC:CRS84'), parseCRSMetadata({ crs: null })!]) {
      expect(service.equals(other, code)).toBe(false);
      expect(crsKey(other)).not.toEqual(crsKey(code));
      expect(() => parseCRSMetadata({ crs: full, crs_string: other })).toThrow();
    }
  });
  it.each([
    4326,
    '4326',
    ' epsg:4326 ',
    'urn:ogc:def:crs:EPSG::4326',
    'https://www.opengis.net/def/crs/EPSG/0/4326',
  ])('normalizes an authority definition %s', (input) => {
    expect(parseCRS(input)).toEqual({ type: CRSType.EPSG, coordinateSystem: 'EPSG:4326' });
  });
  it('preserves axis differences, explicit unknown and absent declarations', () => {
    expect(parseCRSMetadata({})).toBeUndefined();
    const unknown = parseCRSMetadata({ crs: null });
    expect(unknown).toEqual({ type: 'unknown', coordinateSystem: null });
    expect(parseCRS(unknown)).toEqual(unknown);
    expect(equalsCRS(parseCRS('OGC:CRS84'), CRSDefinitions.WGS84)).toBe(false);
    expect(() => parseCRSMetadata({ crs_unknown: true, crs_string: 'EPSG:4326' })).toThrow();
    expect(() => parseCRS({ type: 'epsg', coordinateSystem: 'EPSG:4326', value: 4490 })).toThrow();
    expect(parseCRS({ value: 4490 })).toEqual(parseCRS(4490));
  });
  it('isolates duplicate plugin aliases and refuses conflicts before registering any aliases', () => {
    const scope = createCRSService();
    const custom = { ...CRSDefinitions.CGCS2000, aliases: ['  nation   grid  ', 'Nation Grid'] };
    const a = scope.register(custom);
    const b = scope.register(custom);
    a();
    expect(scope.parse('nation Grid').coordinateSystem).toBe('EPSG:4490');
    expect(() =>
      scope.register({ ...CRSDefinitions.WGS84, aliases: ['new', 'Nation Grid'] }),
    ).toThrow();
    expect(scope.resolve('new')).toBeUndefined();
    expect(() => scope.register({ ...CRSDefinitions.WGS84, aliases: ['EPSG:4490'] })).toThrow();
    b();
    expect(scope.resolve('nation grid')).toBeUndefined();
    expect(scope.parse('wgs   84').coordinateSystem).toBe('EPSG:4326');
    expect(scope.parse('EPSG:900913').coordinateSystem).toBe('EPSG:3857');
    expect(scope.parse('ESRI:102100').coordinateSystem).toBe('EPSG:3857');
  });
  it('preserves the declared WKT dialect and rejects invalid nested text and pipelines', () => {
    expect(
      parseCRS('GEOGCS["Foo",DATUM["Test",SPHEROID["E",6378137,298]],UNIT["degree",0.01745]]').type,
    ).toBe('wkt1');
    expect(
      parseCRS(
        'GEOGCS["GCS_Test",DATUM["D_Test",SPHEROID["E",6378137,298]],UNIT["Degree",0.01745]]',
      ).type,
    ).toBe('esri-wkt');
    const wkt =
      'GEOGCRS["WGS 84",DATUM["WGS",ELLIPSOID["WGS 84",6378137,298]],CS[ellipsoidal,2],AXIS["Latitude",north],AXIS["Longitude",east],ANGLEUNIT["degree",0.01745]]';
    expect(parseCRS(wkt)).toEqual({ type: 'wkt2', coordinateSystem: wkt });
    expect(parseCRS('+proj=longlat +datum=WGS84').type).toBe('proj4');
    expect(() => parseCRS({ type: 'wkt1', coordinateSystem: wkt })).toThrow();
    expect(() => parseCRS(wkt + '[]')).toThrow();
    expect(() => parseCRS('+proj=pipeline +step +proj=merc')).toThrow();
    expect(() => parseCRS({ type: 'Feature', geometry: null })).toThrow();
    expect(() => parseCRS('{"type":"Feature"}')).toThrow();
    expect(() =>
      parseCRS({ type: 'unknown', coordinateSystem: null, aliases: ['WGS 84'] }),
    ).toThrow();
  });
  it('requires exact matching for code conversion and keeps registry input isolated', () => {
    const service = createCRSService();
    const json = service.convert(CRSDefinitions.WGS84, 'projjson');
    expect(parseCRS(JSON.stringify(json.coordinateSystem))).toEqual(json);
    expect(service.convert(json, 'epsg')).toEqual(parseCRS(4326));
    expect(() => service.convert(parseCRS('OGC:CRS84'), 'epsg')).toThrow();
    expect(() => service.convert(parseCRS('EPSG:4490'), 'proj4')).toThrow();
  });
});
