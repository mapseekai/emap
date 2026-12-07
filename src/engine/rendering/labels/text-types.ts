import type { LabelOptions } from '../../map/label';

type Rectangle = readonly [number, number, number, number];

export interface SdfAtlasPage {
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly generation: number;
  version: number;
  updates?: readonly { version: number; rect: Rectangle }[];
}

export interface SdfGlyphQuad {
  page: SdfAtlasPage;
  generation: number;
  rect: Rectangle;
  plane: Rectangle;
  rangeCss: number;
}

export interface SdfTextRaster {
  mode: 'sdf';
  width: number;
  height: number;
  glyphs: readonly SdfGlyphQuad[];
  color: readonly [number, number, number, number];
  haloColor: readonly [number, number, number, number];
  haloWidth: number;
}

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
