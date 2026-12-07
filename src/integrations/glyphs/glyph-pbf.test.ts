import { PbfWriter } from 'pbf';
import { describe, expect, it } from 'vitest';
import { decodeGlyphPbf, glyphRangeStart } from './glyph-pbf';

interface GlyphRecord {
  readonly id: number;
  readonly width?: number;
  readonly advance?: number;
  readonly bitmap?: Uint8Array;
  readonly omitAdvance?: boolean;
}

const onePixelBitmap = new Uint8Array(49).fill(191);

function writeGlyph(glyph: GlyphRecord, pbf: PbfWriter): void {
  pbf.writeVarintField(1, glyph.id);
  pbf.writeBytesField(2, glyph.bitmap ?? onePixelBitmap);
  pbf.writeVarintField(3, glyph.width ?? 1);
  pbf.writeVarintField(4, 1);
  pbf.writeSVarintField(5, -2);
  pbf.writeSVarintField(6, -11);
  if (!glyph.omitAdvance) pbf.writeVarintField(7, glyph.advance ?? 13);
  pbf.writeFixed32Field(8, 123);
}

function writeStack(pbf: PbfWriter, glyphs: readonly GlyphRecord[], range = '0-255'): void {
  pbf.writeMessage(
    1,
    (rows, stack) => {
      stack.writeStringField(1, 'Stack alias');
      stack.writeStringField(2, range);
      for (const glyph of rows) stack.writeMessage(3, writeGlyph, glyph);
    },
    glyphs,
  );
}

describe('MapLibre PBF decoding', () => {
  it('validates scalar values and locates 256-code-point ranges', () => {
    expect(glyphRangeStart(255)).toBe(0);
    expect(glyphRangeStart(256)).toBe(256);
    expect(glyphRangeStart(0x1f600)).toBe(128512);
    expect(glyphRangeStart(0x10ffff)).toBe(1113856);
    expect(glyphRangeStart(0xd800)).toBeUndefined();
    expect(glyphRangeStart(0xdc00)).toBeUndefined();
    expect(glyphRangeStart(0x110000)).toBeUndefined();
  });

  it('merges repeated fontstacks in wire order and skips unknown fields', () => {
    const pbf = new PbfWriter();
    pbf.writeTag(20, 3);
    pbf.writeVarintField(7, 5);
    pbf.writeTag(20, 4);
    writeStack(pbf, [{ id: 64 }]);
    pbf.writeStringField(30, 'ignored extension');
    writeStack(pbf, [{ id: 64, advance: 20 }, { id: 65 }]);

    const { bytes, glyphs } = decodeGlyphPbf(pbf.finish(), 0);
    expect(glyphs.get(64)).toEqual({
      id: 64,
      width: 1,
      height: 1,
      left: -2,
      top: -11,
      advance: 20,
      bitmap: onePixelBitmap,
    });
    expect(glyphs.get(65)?.advance).toBe(13);
    expect(bytes).toBe(onePixelBitmap.byteLength * 2);
  });

  it.each([
    { description: 'outside the requested range', row: { id: 256 } },
    { description: 'missing required metrics', row: { id: 65, omitAdvance: true } },
    { description: 'exceeds the metric limits', row: { id: 65, width: 257 } },
    { description: 'bitmap has an invalid size', row: { id: 65, bitmap: new Uint8Array(48) } },
  ])('rejects a range containing a glyph that $description', ({ description, row }) => {
    const pbf = new PbfWriter();
    writeStack(pbf, [{ id: 64 }, row]);
    expect(() => decodeGlyphPbf(pbf.finish(), 0)).toThrow(description);
  });

  it('rejects truncated messages, the wrong range, and duplicate records above the cap', () => {
    const pbf = new PbfWriter();
    writeStack(pbf, [{ id: 64 }], '256-511');
    expect(() => decodeGlyphPbf(pbf.finish(), 0)).toThrow('declares a different range');

    writeStack(
      pbf,
      Array.from({ length: 1025 }, () => ({ id: 65 })),
    );
    const records = pbf.finish();
    expect(() => decodeGlyphPbf(records.subarray(0, -1), 0)).toThrow('truncated');
    expect(() => decodeGlyphPbf(records, 0)).toThrow('exceeds the glyph record limit');
  });
});
