import {
  getDefaultMapshaperAdapter,
  isGeographicCrs,
  normalizeProjectCrsMetadata,
  resolveDatasetCRS,
  resolveDatasetCRSMetadata,
  resolveProjectCrs,
} from '../../mapshaper/adapter';
import { setDatasetCrsMetadata } from '../../../domain/geo/crs-resolver';
import type { MapshaperDataset } from '../../../shared/types/mapshaper-types';
import { DuckDbOperationError } from '../errors';

export function assertProjectedCrs(datasets: readonly MapshaperDataset[], message: string): void {
  if (datasets.some((dataset) => !resolveDatasetCRSMetadata(dataset) || isGeographicCrs(dataset))) {
    throw new DuckDbOperationError('validation', message, { field: 'crs' });
  }
}

export async function alignSecondaryDatasetCrs(
  primary: MapshaperDataset,
  secondary: MapshaperDataset,
): Promise<MapshaperDataset> {
  const primaryCrs = resolveDatasetCRS(primary);
  const secondaryCrs = resolveDatasetCRS(secondary);
  if (primaryCrs === 'unknown' || secondaryCrs === 'unknown') {
    throw new DuckDbOperationError(
      'validation',
      'An explicit source CRS is required before aligning datasets.',
      { field: 'crs' },
    );
  }
  const [resolvedPrimary, resolvedSecondary] = await Promise.all([
    resolveProjectCrs(primaryCrs),
    resolveProjectCrs(secondaryCrs),
  ]);
  if (resolvedPrimary === resolvedSecondary) return secondary;

  const adapter = getDefaultMapshaperAdapter();
  const working = adapter.copyDataset(secondary);
  if (secondary.info) {
    working.info = {
      ...secondary.info,
      ...(secondary.info.crs ? { crs: { ...secondary.info.crs } } : {}),
    };
  }
  working.arcs?.setRetainedInterval?.(0);
  const projectedDataset = await adapter.runOnDataset(`-proj ${resolvedPrimary}`, working);
  setDatasetCrsMetadata(projectedDataset, normalizeProjectCrsMetadata(primaryCrs) ?? primaryCrs);
  return projectedDataset;
}

export function inheritPrimaryDatasetCrs(
  result: MapshaperDataset,
  primary: MapshaperDataset,
): MapshaperDataset {
  const primaryCrs = resolveDatasetCRSMetadata(primary);
  if (primaryCrs) {
    setDatasetCrsMetadata(result, normalizeProjectCrsMetadata(primaryCrs) ?? primaryCrs);
  } else if (primary.info?.crs_unknown) {
    setDatasetCrsMetadata(result, null);
  }
  return result;
}
