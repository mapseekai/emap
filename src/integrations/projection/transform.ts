import mproj from 'mproj';
import type { CRS } from '../../domain/geo/crs/crs';
import { CRSError } from '../../domain/geo/crs/crs';
import { EPSG_PROJ4_TABLE } from '../../domain/geo/epsg-proj4-data';
import { lookupEpsgTsv } from '../../domain/geo/epsg-table';

export type XYTransform = (xx: Float64Array, yy: Float64Array, signal?: AbortSignal) => void;

interface ProjectionApi {
  pj_init(definition: string): object;
  pj_transform_point(source: object, target: object, point: [number, number]): void;
  internal: {
    wkt_to_proj4(input: string): string;
    wkt2_to_proj4(input: string): string;
    projjson_to_proj4(input: Record<string, unknown>): string;
  };
}
const backend = mproj as ProjectionApi;

export function projectionDefinition(crs: CRS): string {
  switch (crs.type) {
    case 'epsg': {
      if (crs.coordinateSystem === 'EPSG:4326') return '+proj=longlat +datum=WGS84 +no_defs';
      if (crs.coordinateSystem === 'EPSG:3857')
        return '+proj=merc +a=6378137 +b=6378137 +units=m +nadgrids=@null +no_defs';
      const value = lookupEpsgTsv(EPSG_PROJ4_TABLE, crs.coordinateSystem.slice(5));
      if (!value)
        throw new CRSError('UNSUPPORTED_CRS', `Missing projection: ${crs.coordinateSystem}`);
      return value;
    }
    case 'wkt1':
    case 'esri-wkt':
      return backend.internal.wkt_to_proj4(crs.coordinateSystem);
    case 'wkt2':
      return backend.internal.wkt2_to_proj4(crs.coordinateSystem);
    case 'projjson':
      return backend.internal.projjson_to_proj4(crs.coordinateSystem);
    case 'proj4':
      return crs.coordinateSystem;
    case 'unknown':
      throw new CRSError('UNKNOWN_CRS', 'Cannot reproject unknown CRS');
    default:
      throw new CRSError('UNSUPPORTED_CRS', 'Unsupported projection');
  }
}

export function createXYTransform(source: CRS, target: CRS): XYTransform {
  const from = backend.pj_init(projectionDefinition(source));
  const to = backend.pj_init(projectionDefinition(target));
  return (xx, yy, signal) => {
    const xy: [number, number] = [0, 0];
    for (let i = 0; i < xx.length; i++) {
      if ((i & 16383) === 0) signal?.throwIfAborted();
      xy[0] = xx[i];
      xy[1] = yy[i];
      backend.pj_transform_point(from, to, xy);
      if (!Number.isFinite(xy[0]) || !Number.isFinite(xy[1]))
        throw new RangeError('Projection outside valid domain');
      xx[i] = xy[0];
      yy[i] = xy[1];
    }
  };
}
