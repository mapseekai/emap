import createHarfBuzz from 'harfbuzzjs/hb.js';
import bindHarfBuzz from 'harfbuzzjs/hbjs.js';
import createBidi from 'bidi-js';
import { decodeFont } from './woff';
import { MsdfGenerator } from './generator';
import { fetchBytes } from './resource';
import type {
  FontAsset,
  FontSelection,
  ShapeRequest,
  ShapedText,
  GlyphRequest,
  GeneratedGlyph,
  WorkerStats,
} from './protocol';

type HB = ReturnType<typeof bindHarfBuzz>;

type FallbackWeight = 400 | 700;

interface FontManifest {
  groups: ReadonlyMap<string, readonly FontAsset[]>;
  fallback: Record<FallbackWeight, FontAsset>;
}

function isManifestRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isUnicodeRange(value: unknown): value is [number, number] {
  if (!Array.isArray(value) || value.length !== 2) return false;
  const range: unknown[] = value;
  const [first, last] = range;
  return (
    typeof first === 'number' &&
    typeof last === 'number' &&
    Number.isInteger(first) &&
    Number.isInteger(last) &&
    first >= 0 &&
    last <= 0x10ffff &&
    first <= last
  );
}

async function loadFontManifest(url: URL, readBytes: typeof fetchBytes): Promise<FontManifest> {
  let bytes: ArrayBuffer;
  try {
    bytes = await readBytes(url.href);
  } catch (cause: unknown) {
    throw new Error(`Unable to load MSDF font manifest ${url.href}`, { cause });
  }

  const invalid = (detail: string, cause?: unknown) =>
    new Error(`Invalid MSDF font manifest ${url.href}. ${detail}`, { cause });
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (cause: unknown) {
    throw invalid('Expected UTF-8 JSON.', cause);
  }

  if (!isManifestRecord(raw)) throw invalid('Expected a map of font groups.');
  const groups = new Map<string, FontAsset[]>();
  for (const [group, entries] of Object.entries(raw)) {
    if (!Array.isArray(entries)) throw invalid(`Expected a list of assets for ${group}.`);
    const assets: FontAsset[] = [];
    const rawAssets: unknown[] = entries;
    for (const entry of rawAssets) {
      if (!isManifestRecord(entry) || typeof entry.url !== 'string' || !entry.url.trim()) {
        throw invalid(`Expected a font URL for ${group}.`);
      }

      let fontUrl: URL;
      try {
        fontUrl = new URL(entry.url, url);
      } catch (cause: unknown) {
        throw invalid(`Invalid font URL for ${group}.`, cause);
      }
      if (
        fontUrl.protocol !== url.protocol &&
        fontUrl.protocol !== 'http:' &&
        fontUrl.protocol !== 'https:'
      ) {
        throw invalid(`Unsupported font URL protocol for ${group}.`);
      }

      const { ranges } = entry;
      if (!Array.isArray(ranges) || ranges.length === 0 || !ranges.every(isUnicodeRange)) {
        throw invalid(`Invalid Unicode ranges for ${group}.`);
      }
      assets.push({ url: fontUrl.href, ranges });
    }
    groups.set(group, assets);
  }
  const fallbackFor = (weight: FallbackWeight) => {
    const asset = groups
      .get(`sans-serif:${weight}`)
      ?.find(({ ranges }) => ranges.some(([first, last]) => first <= 65 && last >= 65));
    if (!asset) throw invalid(`Expected a Latin fallback for sans-serif:${weight}.`);
    return asset;
  };
  return { groups, fallback: { 400: fallbackFor(400), 700: fallbackFor(700) } };
}

interface LoadedFont {
  url: string;
  bytes: Uint8Array;
  blob: ReturnType<HB['createBlob']>;
  face: ReturnType<HB['createFace']>;
  font: ReturnType<HB['createFont']>;
  unicodes: Set<number>;
  used: number;
}
function scriptOf(cp: number): string {
  if ((cp >= 0x600 && cp <= 0x8ff) || (cp >= 0xfb50 && cp <= 0xfeff)) return 'Arab';
  if (cp >= 0x590 && cp <= 0x5ff) return 'Hebr';
  if (cp >= 0x900 && cp <= 0x97f) return 'Deva';
  if (cp >= 0xe00 && cp <= 0xe7f) return 'Thai';
  if (cp >= 0x4e00 && cp <= 0x9fff) return 'Hani';
  if (cp >= 0x3040 && cp <= 0x30ff) return 'Kana';
  if (cp >= 0x41 && cp <= 0x2af) return 'Latn';
  if (cp >= 0x370 && cp <= 0x3ff) return 'Grek';
  if (cp >= 0x400 && cp <= 0x52f) return 'Cyrl';
  return /\p{Letter}/u.test(String.fromCodePoint(cp)) ? 'Zzzz' : '';
}

export class MsdfFontEngine {
  private fonts = new Map<string, LoadedFont>();
  private clock = 0;
  private bytes = 0;
  private bidi = createBidi();
  private disposed = false;
  private generated = 0;
  private shaped = 0;
  private generator?: MsdfGenerator;
  private loadingGenerator?: Promise<MsdfGenerator>;
  private constructor(
    private hb: HB,
    private hbModule: { HEAPU8: Uint8Array },
    private manifest: FontManifest,
    private base: string,
    private readBytes: typeof fetchBytes,
  ) {}
  static async create(base: string, readBytes = fetchBytes): Promise<MsdfFontEngine> {
    const [hbBytes, manifest] = await Promise.all([
      readBytes(new URL('hb.wasm', base).href),
      loadFontManifest(new URL('fonts.json', base), readBytes),
    ]);
    const module = await createHarfBuzz({ wasmBinary: hbBytes });
    return new MsdfFontEngine(bindHarfBuzz(module), module, manifest, base, readBytes);
  }
  get stats(): WorkerStats {
    return {
      fontBytes: this.bytes,
      fonts: this.fonts.size,
      glyphsGenerated: this.generated,
      shapedRuns: this.shaped,
      heapBytes: (this.generator?.heapBytes ?? 0) + this.hbModule.HEAPU8.byteLength,
    };
  }
  private async load(url: string, signal: AbortSignal): Promise<LoadedFont> {
    if (this.disposed) throw new Error('MSDF font engine disposed.');
    const previous = this.fonts.get(url);
    if (previous) {
      previous.used = ++this.clock;
      return previous;
    }
    const bytes = decodeFont(new Uint8Array(await this.readBytes(url, signal)));
    signal.throwIfAborted();
    if (this.disposed) throw new Error('MSDF font engine disposed.');
    const blob = this.hb.createBlob(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    );
    const face = this.hb.createFace(blob, 0),
      font = this.hb.createFont(face);
    try {
      if (!face.upem || face.upem > 16384)
        throw new Error('Font has an invalid units-per-em value.');
      const codes = face.collectUnicodes();
      if (codes.length > 131072)
        throw new Error('Font character map exceeds the MSDF memory budget.');
      const unicodes = new Set(codes);
      if (!unicodes.size) throw new Error('Font has no supported Unicode characters.');
      font.setScale(face.upem, face.upem);
      const loaded = { url, bytes, blob, face, font, unicodes, used: ++this.clock };
      this.fonts.set(url, loaded);
      this.bytes += bytes.byteLength;
      return loaded;
    } catch (e) {
      font.destroy();
      face.destroy();
      blob.destroy();
      throw e;
    }
  }
  private trim(): void {
    for (const f of [...this.fonts.values()].sort((a, b) => a.used - b.used)) {
      if (this.bytes <= 32 * 1024 ** 2 && this.fonts.size <= 128) break;
      this.fonts.delete(f.url);
      this.bytes -= f.bytes.length;
      f.font.destroy();
      f.face.destroy();
      f.blob.destroy();
    }
  }
  private async choose(
    cp: number,
    selection: FontSelection,
    signal: AbortSignal,
    previous?: LoadedFont,
  ): Promise<LoadedFont> {
    if (selection.url) {
      const own = await this.load(selection.url, signal);
      if (own.unicodes.has(cp)) return own;
    }
    const family = selection.family.toLowerCase();
    const group =
      family === 'serif' || family.includes('noto serif')
        ? 'serif'
        : family === 'monospace' || family.includes('noto sans mono')
          ? 'monospace'
          : 'sans-serif';
    const familyFile =
      group === 'monospace'
        ? 'noto-sans-mono-'
        : group === 'serif'
          ? 'noto-serif-sc-'
          : 'noto-sans-sc-';
    if (previous?.url.includes(familyFile) && previous.unicodes.has(cp)) return previous;
    const weight = selection.weight >= 600 ? 700 : 400;
    for (const name of group === 'sans-serif' ? [group] : [group, 'sans-serif']) {
      for (const asset of this.manifest.groups.get(`${name}:${weight}`) ?? []) {
        if (!asset.ranges.some(([a, b]) => cp >= a && cp <= b)) continue;
        const font = await this.load(asset.url, signal);
        if (font.unicodes.has(cp)) return font;
      }
    }
    return this.load(this.manifest.fallback[weight].url, signal);
  }
  async shape(request: ShapeRequest, signal: AbortSignal): Promise<ShapedText> {
    try {
      if (request.text.length > 1024 || [...request.text].length > 256)
        throw new Error('MSDF text exceeds label limits.');
      const result: ShapedText = {
        key: request.key,
        glyphs: [],
        left: 0,
        top: -0.8,
        right: 0,
        bottom: 0.2,
        missing: 0,
      };
      const lines = request.text.split('\n');
      if (lines.length > 4) return result;
      for (let lineNo = 0; lineNo < lines.length; lineNo++) {
        const text = lines[lineNo];
        if (!text) continue;
        const embedding = this.bidi.getEmbeddingLevels(text),
          visual = Array.from({ length: text.length }, (_, i) => i);
        for (const [a, b] of this.bidi.getReorderSegments(text, embedding)) {
          const reversed = visual.slice(a, b + 1).reverse();
          visual.splice(a, reversed.length, ...reversed);
        }
        const ranks = new Int32Array(text.length);
        visual.forEach((index, rank) => {
          ranks[index] = rank;
        });
        const runs: {
          text: string;
          font: LoadedFont;
          level: number;
          rank: number;
          script: string;
        }[] = [];
        let offset = 0;
        for (const character of text) {
          signal.throwIfAborted();
          const cp = character.codePointAt(0)!,
            last = runs.at(-1);
          const font = await this.choose(cp, request.font, signal, last?.font);
          const level = embedding.levels[offset],
            script = scriptOf(cp) || last?.script || 'Latn';
          if (last && last.font === font && last.level === level && last.script === script) {
            last.text += character;
            last.rank = Math.min(last.rank, ranks[offset]);
          } else runs.push({ text: character, font, level, rank: ranks[offset], script });
          offset += character.length;
        }
        runs.sort((a, b) => a.rank - b.rank);
        let cursor = 0;
        for (const run of runs) {
          const buffer = this.hb.createBuffer(),
            { font, face, url } = run.font;
          try {
            buffer.addText(run.text);
            buffer.guessSegmentProperties();
            if (run.script !== 'Zzzz') buffer.setScript(run.script);
            buffer.setDirection(run.level % 2 ? 'rtl' : 'ltr');
            this.hb.shape(font, buffer);
            const glyphs = buffer.json(),
              advance = glyphs.reduce((n, g) => n + g.ax / face.upem, 0);
            let x = advance < 0 ? -advance : 0;
            for (const g of glyphs) {
              const gx = cursor + x + g.dx / face.upem,
                gy = lineNo * 1.25 - g.dy / face.upem;
              const e = font.glyphExtents(g.g);
              if (g.g === 0) result.missing++;
              if (e && e.width && e.height) {
                result.glyphs.push({ font: url, id: g.g, x: gx, y: gy });
                result.left = Math.min(result.left, gx + e.xBearing / face.upem);
                result.right = Math.max(result.right, gx + (e.xBearing + e.width) / face.upem);
                result.top = Math.min(result.top, gy - e.yBearing / face.upem);
                result.bottom = Math.max(result.bottom, gy - (e.yBearing + e.height) / face.upem);
              }
              x += g.ax / face.upem;
            }
            cursor += Math.abs(advance);
            this.shaped++;
          } finally {
            buffer.destroy();
          }
        }
        result.right = Math.max(result.right, cursor);
        result.bottom = Math.max(result.bottom, lineNo * 1.25 + 0.2);
      }
      return result;
    } finally {
      this.trim();
    }
  }
  async glyph(request: GlyphRequest, signal: AbortSignal): Promise<GeneratedGlyph> {
    try {
      const f = await this.load(request.font, signal);
      this.loadingGenerator ??= this.readBytes(new URL('msdfgen.wasm', this.base).href)
        .then((wasm) => MsdfGenerator.create(wasm))
        .then((generator) => {
          if (this.disposed) {
            generator.dispose();
            throw new Error('MSDF font engine disposed.');
          }
          return (this.generator = generator);
        })
        .catch((error) => {
          this.loadingGenerator = undefined;
          throw error;
        });
      const generator = await this.loadingGenerator;
      signal.throwIfAborted();
      generator.loadFont(f.url, f.bytes);
      const path = f.font.glyphToPath(request.id);
      if (path.length > 65536) throw new Error('Glyph outline exceeds the MSDF complexity budget.');
      const result = generator.generate(request, path, f.face.upem);
      this.generated++;
      return result;
    } finally {
      this.trim();
    }
  }
  dispose(): void {
    this.disposed = true;
    for (const f of this.fonts.values()) {
      f.font.destroy();
      f.face.destroy();
      f.blob.destroy();
    }
    this.fonts.clear();
    this.bytes = 0;
    this.generator?.dispose();
    this.generator = undefined;
    this.loadingGenerator = undefined;
  }
}
