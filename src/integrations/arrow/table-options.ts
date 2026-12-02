import type { CrsProjjsonLookup } from './geoparquet-metadata';

/** Options for converting a Mapshaper dataset layer to an Arrow table. */
export interface ToArrowTableOptions {
  /** Geometry encoding: GeoArrow native nested arrays or WKB binary. */
  encoding?: 'native' | 'wkb';
  /** Layer to export (index or name); defaults to layer 0. */
  layer?: number | string;
  /** Geometry column name; defaults to 'geometry'. */
  geometryColumn?: string;
  /** Optional GeoParquet 1.1 covering bbox struct column name. */
  bboxColumn?: string | false;
  /** Reproject Web Mercator coordinates to GeoParquet's default OGC:CRS84 lon/lat output. */
  reprojectToWgs84?: boolean;
  /** Optional authority lookup for writing full CRS PROJJSON objects. */
  crsProjjsonLookup?: CrsProjjsonLookup;
  /** Pre-resolved GeoParquet PROJJSON CRS override. */
  projjsonCrs?: unknown;
}
