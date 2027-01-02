/** A 24 px glyph with signed bearings and a padded, single-channel SDF bitmap. */
export interface Glyph {
  readonly id: number;
  readonly width: number;
  readonly height: number;
  readonly left: number;
  readonly top: number;
  readonly advance: number;
  readonly bitmap: Uint8Array;
}

export interface GlyphProvider {
  readonly generation: number;
  /** Undefined means unrequested, null means missing or unavailable. */
  get(fontStack: readonly string[], codePoint: number): Glyph | null | undefined;
  getRangeRetryAt(fontStack: readonly string[], codePoint: number): number | undefined;
  /** A full queue returns undefined. Wait for capacity before retrying. */
  load(
    fontStack: readonly string[],
    codePoint: number,
    signal: AbortSignal,
  ): Promise<void> | undefined;
  waitForCapacity(signal: AbortSignal): Promise<void>;
}
