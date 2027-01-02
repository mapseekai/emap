export type XY = readonly [number, number];
export type Box = [number, number, number, number];

export interface LabelPose {
  x: number;
  y: number;
  angle: number;
}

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

export interface PlacedLabel extends LabelPose {
  ownerId: string;
  featureId: number;
  text: string;
  raster: SdfTextRaster;
  bounds: Box;
  scale?: number;
  minSizeScale?: number;
  pointRadius?: number;
  anchor?: XY;
  screenOffset?: XY;
  priority?: number;
  allowOverlap?: boolean;
  padding?: number;
}
export interface LabelFrame {
  key: string;
  labels: readonly PlacedLabel[];
}
