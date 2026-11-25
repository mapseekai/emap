import type { AffineDelta, RenderAction } from '../../../engine/map/types';

export interface RenderSignalsContract {
  requestRender(
    action?: RenderAction,
    navDelta?: AffineDelta,
    settle?: boolean,
    dirtyBounds?: readonly [number, number, number, number],
  ): void;
  requestOverlay(): void;
}
