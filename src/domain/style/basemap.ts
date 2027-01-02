import type { CRS } from '../geo/crs/crs';
import type { CameraState } from '../snapshots/map';
import type { Extent } from './view';

/** The adapter receives only immutable public display state. */
export interface BasemapView {
  readonly crs: CRS;
  readonly camera: CameraState;
  readonly extent: Extent;
}

/** The caller owns an injected adapter. A factory-created adapter is owned by the map. */
export interface BasemapAdapter {
  setView(view: BasemapView): void;
  resize(width: number, height: number): void;
  setVisible?(visible: boolean): void;
  dispose?(): void;
}

/** Local switch for a registered backdrop. Hiding it never suspends the parent map. */
export interface BasemapVisibility {
  isVisible(): boolean;
  setVisible(visible: boolean): void;
  onChange(listener: () => void): () => void;
}
