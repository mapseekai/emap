import type {
  ScaleCalculator,
  GetScaleMetricsOptions,
  ScaleViewMetrics,
} from '../../../domain/geo/scale-calculator';

export interface ScaleContract {
  /** @internal */
  _scaleCalculator?: ScaleCalculator;
  getScaleMetrics(options?: GetScaleMetricsOptions): Promise<ScaleViewMetrics | null>;
  /** @internal */
  _scaleCalculatorInstance(): ScaleCalculator;
}
