import createBidi from 'bidi-js';
import type { Glyph } from '../../../integrations/glyphs/glyph-store';

const bidi = createBidi();
const complexText =
  /[\p{Mark}\p{Join_Control}\p{Emoji_Modifier}\p{Surrogate}\u{e0020}-\u{e007f}]|\p{Regional_Indicator}{2}/u;
const joiningLetters =
  /(?:(?=\p{Letter})(?:\p{Script=Arabic}|\p{Script=Syriac}|\p{Script=Mongolian}|\p{Script=Nko}|\p{Script=Adlam}|\p{Script=Mandaic}|\p{Script=Manichaean}|\p{Script=Psalter_Pahlavi}|\p{Script=Sogdian}|\p{Script=Old_Uyghur})){2}/u;
const ignored = /\p{Default_Ignorable_Code_Point}/u;
const commonLtr = /^[\x20-\x7e\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af]*$/u;

// bidi-js indexes UTF-16. A BMP character of the same bidi class keeps each scalar atomic.
const bidiRepresentatives: Readonly<Record<string, string>> = {
  L: 'A',
  R: 'א',
  AL: 'ر',
  AN: '١',
  EN: '0',
  ON: '!',
  NSM: '\u0300',
  BN: '\u00ad',
  ET: '$',
};

function visualCodePoints(line: string): number[] {
  const scalars = Array.from(line);
  if (commonLtr.test(line)) return scalars.map((char) => char.codePointAt(0)!);

  const input = scalars
    .map((char) => (char.length === 1 ? char : bidiRepresentatives[bidi.getBidiCharTypeName(char)]))
    .join('');
  const embedding = bidi.getEmbeddingLevels(input);
  const order = scalars.map((_, i) => i);
  for (const [first, last] of bidi.getReorderSegments(input, embedding)) {
    for (let start = first, end = last; start < end; start++, end--) {
      [order[start], order[end]] = [order[end], order[start]];
    }
  }
  const result: number[] = [];
  for (const index of order) {
    const char = scalars[index];
    if (ignored.test(char)) continue;
    const mirror = embedding.levels[index] & 1 ? bidi.getMirroredCharacter(char) : null;
    result.push((mirror ?? char).codePointAt(0)!);
  }
  return result;
}

export function labelCodePointLines(text: string): readonly number[][] | null {
  const lines = text.split(/\r\n?|\n|\u2028|\u2029/u);
  if (
    lines.length > 4 ||
    text.length > 1024 ||
    [...text].length > 256 ||
    complexText.test(text) ||
    joiningLetters.test(text)
  )
    return null;
  return lines.map(visualCodePoints);
}

export type GlyphMetrics = Omit<Glyph, 'bitmap'>;

type QuadPosition = readonly [number, number, number, number];
interface PositionedGlyph<G> {
  glyph: G;
  plane: QuadPosition;
}

type Layout<G> =
  | {
      status: 'ready';
      width: number;
      height: number;
      glyphs: PositionedGlyph<G>[];
    }
  | { status: 'missing' | 'pending' | 'empty' };

const EM = 24;
const LINE_HEIGHT = EM * 1.25;
export const GLYPH_BORDER = 3;
/** MapLibre samples one zero texel beyond the PBF bitmap on every side. */
export const GLYPH_ATLAS_PADDING = 1;
const QUAD_BORDER = GLYPH_BORDER + GLYPH_ATLAS_PADDING;
export const SDF_RANGE = 8;

export function layoutGlyphs<G extends GlyphMetrics>(
  lines: readonly number[][],
  readGlyph: (codePoint: number) => G | null | undefined,
  size: number,
  haloWidth: number,
): Layout<G> {
  const scale = size / EM;
  const blockOffset = ((lines.length - 1) * LINE_HEIGHT) / 2;
  let halfWidth = 0;
  let halfHeight = blockOffset + EM / 2;
  const glyphs: PositionedGlyph<G>[] = [];
  for (let i = 0; i < lines.length; i++) {
    let advance = 0;
    const line: { glyph: G; x: number }[] = [];
    for (const codePoint of lines[i]) {
      const glyph = readGlyph(codePoint);
      if (glyph === undefined) return { status: 'pending' };
      if (glyph === null) return { status: 'missing' };
      if (glyph.width && glyph.height) line.push({ glyph, x: advance });
      advance += glyph.advance;
    }

    halfWidth = Math.max(halfWidth, advance / 2);
    // PBF bearings use MapLibre's horizontal baseline at -17 within the centered em.
    const baseline = i * LINE_HEIGHT - blockOffset - 17;
    for (const { glyph, x } of line) {
      const left = x + glyph.left - advance / 2;
      const top = baseline - glyph.top;
      halfWidth = Math.max(halfWidth, -left, left + glyph.width);
      halfHeight = Math.max(halfHeight, -top, top + glyph.height);
      glyphs.push({
        glyph,
        plane: [
          (left + glyph.width / 2) * scale,
          (top + glyph.height / 2) * scale,
          (glyph.width + 2 * QUAD_BORDER) * scale,
          (glyph.height + 2 * QUAD_BORDER) * scale,
        ],
      });
    }
  }

  if (!glyphs.length) return { status: 'empty' };
  return {
    status: 'ready',
    width: 2 * (halfWidth * scale + haloWidth),
    height: 2 * (halfHeight * scale + haloWidth),
    glyphs,
  };
}
