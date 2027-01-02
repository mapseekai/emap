import type { CancellationSignal } from '../../shared/cancellation-signal';
import type { RasterDataset } from '../data/dataset';
import type { RasterReadRequest, RasterReadResult } from './types';

export interface RasterReadStats {
  readonly reads: number;
  readonly hits: number;
  readonly bytes: number;
  readonly leases: number;
  readonly closed: boolean;
}

/** Reads immutable raster snapshots independently of a map or graphics device. */
export interface RasterService {
  describe(sourceId: string): RasterDataset;
  readWindow(
    sourceId: string,
    request: RasterReadRequest,
    signal?: CancellationSignal,
  ): Promise<RasterReadResult>;
  stats(sourceId: string): RasterReadStats;
}
