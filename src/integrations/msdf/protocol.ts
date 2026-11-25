export interface FontSelection {
  family: string;
  weight: number;
  url?: string;
}
export interface ShapeRequest {
  key: string;
  text: string;
  font: FontSelection;
}
export interface ShapedGlyph {
  font: string;
  id: number;
  x: number;
  y: number;
}
export interface ShapedText {
  key: string;
  glyphs: ShapedGlyph[];
  left: number;
  top: number;
  right: number;
  bottom: number;
  missing: number;
}
export interface GlyphRequest {
  key: string;
  font: string;
  id: number;
  range: number;
}
export interface GeneratedGlyph {
  key: string;
  width: number;
  height: number;
  data: Uint8Array;
  plane: [number, number, number, number];
  range: number;
  emPixels: number;
  path: string;
  upem: number;
}
export interface FontAsset {
  url: string;
  ranges: [number, number][];
}
export type FontManifest = Record<string, FontAsset[]>;
export interface WorkerStats {
  fontBytes: number;
  fonts: number;
  glyphsGenerated: number;
  shapedRuns: number;
  heapBytes: number;
}
export const MSDF_EM_PIXELS = 48;
export const PACK_HEADER_LIMIT = 2 * 1024 ** 2;
export const GLYPHS_PER_SHARD = 16;
export const GLYPH_RANGES = [32, 64, 128, 256] as const;
export interface GlyphCatalog {
  version: 2;
  assets: string;
  ranges: number[];
  defaultFont?: { face: string; family: string; weight: number };
  faces: Record<string, number>;
}
export function shardPath(assets: string, face: string, range: number, start: number): string {
  return `v2/${assets}/${face}/${range}/${start}-${start + GLYPHS_PER_SHARD - 1}.msdf`;
}
