import type { CRS } from '../geo/crs/crs';
import type { LayerSpecification } from '../style/specification';
import type { ReadOptions } from '../data/references';

/** Center in display CRS and CSS pixels per map unit. */
export interface CameraState {
  center: [number, number];
  scale: number;
}

/** A single map's display state. Data has a separate persistence lifetime. */
export interface MapSnapshot {
  readonly version: number;
  readonly extensions?: Readonly<Record<string, import('./workspace').JsonData>>;
  readonly crs: CRS;
  readonly layers: readonly LayerSpecification[];
  readonly camera?: CameraState;
}

export interface MapSnapshotService {
  capture(options?: ReadOptions): Promise<MapSnapshot>;
  restore(snapshot: MapSnapshot, options?: ReadOptions): Promise<void>;
}
