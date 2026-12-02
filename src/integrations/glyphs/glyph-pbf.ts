import { PbfReader } from 'pbf';

const RANGE_SIZE = 256;
const SDF_BORDER = 3;
const MAX_GLYPH_DIMENSION = 256;
const MAX_GLYPH_METRIC = 1024;
const MAX_FONT_STACKS = 32;
const MAX_GLYPH_RECORDS = 1024;
const EMPTY_BITMAP = new Uint8Array();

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

/** The decoded records for one 256-code-point range and their retained bitmap bytes. */
export interface DecodedGlyphRange {
  readonly glyphs: ReadonlyMap<number, Glyph>;
  readonly bytes: number;
}

/** Returns the range start for a Unicode scalar value. */
export function glyphRangeStart(codePoint: number): number | undefined {
  if (
    !Number.isInteger(codePoint) ||
    codePoint < 0 ||
    codePoint > 0x10ffff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff)
  ) {
    return undefined;
  }
  return Math.floor(codePoint / RANGE_SIZE) * RANGE_SIZE;
}

/** Formats a MapLibre glyph range for the endpoint URL and the recorded range. */
export function glyphRangeName(start: number): string {
  return `${start}-${start + RANGE_SIZE - 1}`;
}

function readTag(pbf: PbfReader): number {
  const tag = pbf.readVarint();
  if (!Number.isInteger(tag) || tag < 8 || tag > 0xffffffff || pbf.pos > pbf.length) {
    throw new Error('Glyph PBF contains an invalid field tag');
  }
  return tag;
}

function expectWireType(tag: number, wireType: number): void {
  if ((tag & 7) !== wireType) throw new Error('Glyph PBF contains an invalid field type');
}

function readBytes(pbf: PbfReader): Uint8Array {
  const bytes = pbf.readBytes();
  if (pbf.pos > pbf.length) throw new Error('Glyph PBF contains a truncated field');
  return bytes;
}

function skipField(pbf: PbfReader, tag: number, depth = 0): void {
  switch (tag & 7) {
    case 0:
      pbf.readVarint();
      break;
    case 3: {
      if (depth >= 32) throw new Error('Glyph PBF contains too many nested groups');
      while (pbf.pos < pbf.length) {
        const child = readTag(pbf);
        if ((child & 7) === 4) {
          if (child >>> 3 !== tag >>> 3) break;
          return;
        }
        skipField(pbf, child, depth + 1);
      }
      throw new Error('Glyph PBF contains an unterminated group');
    }
    case 1:
    case 2:
    case 5:
      pbf.skip(tag);
      break;
    default:
      throw new Error('Glyph PBF contains an invalid field type');
  }
  if (pbf.pos > pbf.length) throw new Error('Glyph PBF contains a truncated field');
}

function decodeGlyph(pbf: PbfReader, start: number): Glyph {
  let id: number | undefined;
  let bitmap: Uint8Array | undefined;
  let width: number | undefined;
  let height: number | undefined;
  let left: number | undefined;
  let top: number | undefined;
  let advance: number | undefined;
  while (pbf.pos < pbf.length) {
    const tag = readTag(pbf);
    const field = tag >>> 3;
    if (field > 7) {
      skipField(pbf, tag);
      continue;
    }
    expectWireType(tag, field === 2 ? 2 : 0);
    switch (field) {
      case 1:
        id = pbf.readVarint();
        break;
      case 2:
        bitmap = readBytes(pbf);
        break;
      case 3:
        width = pbf.readVarint();
        break;
      case 4:
        height = pbf.readVarint();
        break;
      case 5:
        left = pbf.readSVarint();
        break;
      case 6:
        top = pbf.readSVarint();
        break;
      case 7:
        advance = pbf.readVarint();
        break;
      default:
        break;
    }
    if (pbf.pos > pbf.length) throw new Error('Glyph PBF contains a truncated glyph');
  }
  if (
    id === undefined ||
    width === undefined ||
    height === undefined ||
    left === undefined ||
    top === undefined ||
    advance === undefined
  ) {
    throw new Error('Glyph PBF record is missing required metrics');
  }
  if (glyphRangeStart(id) !== start)
    throw new Error('Glyph PBF record is outside the requested range');
  if (
    width > MAX_GLYPH_DIMENSION ||
    height > MAX_GLYPH_DIMENSION ||
    Math.abs(left) > MAX_GLYPH_METRIC ||
    Math.abs(top) > MAX_GLYPH_METRIC ||
    advance > MAX_GLYPH_METRIC
  ) {
    throw new Error('Glyph PBF record exceeds the metric limits');
  }
  const paddedArea = (width + 2 * SDF_BORDER) * (height + 2 * SDF_BORDER);
  const bitmapSize = bitmap?.byteLength ?? 0;
  if (bitmapSize !== paddedArea && (bitmapSize !== 0 || (width !== 0 && height !== 0))) {
    throw new Error('Glyph PBF bitmap has an invalid size');
  }
  return {
    id,
    width,
    height,
    left,
    top,
    advance,
    bitmap: bitmapSize === 0 ? EMPTY_BITMAP : new Uint8Array(bitmap ?? EMPTY_BITMAP),
  };
}

/** Validates the complete range before returning any glyphs. Later records win on duplicate IDs. */
export function decodeGlyphPbf(data: Uint8Array, start: number): DecodedGlyphRange {
  const pbf = new PbfReader(data);
  const glyphs = new Map<number, Glyph>();
  const expectedRange = new TextEncoder().encode(glyphRangeName(start));
  let stackCount = 0;
  let glyphCount = 0;
  while (pbf.pos < pbf.length) {
    const tag = readTag(pbf);
    if (tag >>> 3 !== 1) {
      skipField(pbf, tag);
      continue;
    }
    expectWireType(tag, 2);
    if (++stackCount > MAX_FONT_STACKS) throw new Error('Glyph PBF exceeds the font stack limit');
    // Give each message its own read boundary so a truncated field cannot read into its neighbor.
    const stack = new PbfReader(readBytes(pbf));
    let hasName = false;
    let declaredRange: Uint8Array | undefined;
    while (stack.pos < stack.length) {
      const field = readTag(stack);
      switch (field >>> 3) {
        case 1:
          expectWireType(field, 2);
          readBytes(stack);
          hasName = true;
          break;
        case 2:
          expectWireType(field, 2);
          declaredRange = readBytes(stack);
          break;
        case 3: {
          expectWireType(field, 2);
          if (++glyphCount > MAX_GLYPH_RECORDS) {
            throw new Error('Glyph PBF exceeds the glyph record limit');
          }
          const glyph = decodeGlyph(new PbfReader(readBytes(stack)), start);
          glyphs.set(glyph.id, glyph);
          break;
        }
        default:
          skipField(stack, field);
      }
    }
    if (!hasName || !declaredRange)
      throw new Error('Glyph PBF font stack is missing required fields');
    if (
      declaredRange.length !== expectedRange.length ||
      !declaredRange.every((byte, index) => byte === expectedRange[index])
    ) {
      throw new Error('Glyph PBF font stack declares a different range');
    }
  }
  let bytes = 0;
  for (const glyph of glyphs.values()) bytes += glyph.bitmap.byteLength;
  return { glyphs, bytes };
}
