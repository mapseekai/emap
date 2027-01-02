import type { LabelOptions } from '../../map/label';

import type { SdfTextRaster } from '../../../domain/style/label-frame';

export interface LabelTextRequest {
  text: string;
  options: LabelOptions;
}

export interface LabelAtlasProvider {
  readonly generation: number;
  readonly bytes: number;
  readonly pageCount: number;
  readonly diagnostics: Readonly<Record<string, number | string>>;
  begin(): void;
  prepare(
    requests: readonly LabelTextRequest[],
    signal: AbortSignal,
    onRangeReady?: () => void,
    onRangeRetryAt?: (retryAt: number) => void,
  ): Promise<void>;
  measure(
    text: string,
    options: LabelOptions,
    dpr: number,
  ): { width: number; height: number } | null;
  get(text: string, options: LabelOptions, dpr: number): SdfTextRaster | null;
  clear(): void;
  dispose(): void;
}
