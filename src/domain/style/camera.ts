import type { CancellationSignal } from '../../shared/cancellation-signal';
import type { XY } from '../data/dataset';

export type ScaleCalculationMethod = 'top' | 'center' | 'bottom' | 'average' | 'equator';

/** Animate a destination in the display CRS, a pan of the map content, or an anchored zoom.
 * Pixels are CSS pixels relative to the top left of this map. Duration is in milliseconds.
 * Cancellation freezes the current state. An already aborted request leaves the current flight alone.
 */
export type CameraTransition = {
  readonly duration?: number;
  readonly signal?: CancellationSignal;
} & (
  | {
      readonly center: Readonly<XY>;
      readonly scale?: number;
      readonly offset?: never;
      readonly anchor?: never;
    }
  | {
      readonly offset: Readonly<XY>;
      readonly center?: never;
      readonly scale?: never;
      readonly anchor?: never;
    }
  | {
      readonly scale: number;
      readonly anchor?: Readonly<XY>;
      readonly center?: never;
      readonly offset?: never;
    }
);

export interface ScaleOptions {
  /** CSS pixels per inch for the scale denominator. Defaults to 96. */
  readonly dpi?: number;
  readonly calculationMethod?: ScaleCalculationMethod;
}

/** Ground distance per horizontal CSS pixel. Relative zoom is set for Web Mercator displays only. */
export interface ScaleMetrics {
  readonly metersPerPixel: number;
  readonly scaleDenominator: number;
  readonly calculationMethod: ScaleCalculationMethod;
  readonly zoom?: number;
}
