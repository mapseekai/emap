/** One statement against the registered input, with optional geometry and result layer overrides. */
export interface DuckDbGeoParquetQueryOptions {
  sql: string;
  geometryColumn?: string;
  layerName?: string;
  noTopology?: boolean;
}
