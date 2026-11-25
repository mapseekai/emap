import type { Bounds } from '../../../domain/geo/bounds';

export interface ProjectionContract {
  setCRS(crs: string): void;
  reproject(targetCrs: string): Promise<void>;
  /** @internal */
  _applyReprojectedView(crs: string, extent: Bounds): void;
}
