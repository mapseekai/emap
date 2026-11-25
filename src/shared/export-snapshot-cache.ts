import type { MapshaperDataset } from './types/mapshaper-types';

// Core and optional format bundles each compile this module.
export const transferExportSnapshotCache = Symbol.for('@mapseekai/emap/export-snapshot-cache');

export type DatasetWithExportSnapshotCache = MapshaperDataset & {
  [transferExportSnapshotCache]?: (snapshot: MapshaperDataset) => void;
};
