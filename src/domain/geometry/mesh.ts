export interface GeometryBuffer {
  kind: 'fill' | 'line' | 'point' | 'path';
  compactStroke?: boolean;
  compactStrokeXY?: boolean;
  solidPath?: 'xy' | 'high-low';
  segmentCount?: number;
  polygon?: { triangles: number; segments: number };
  pathRanges?: PathRangeData;
  memberRanges?: Uint32Array;
  fillRanges?: FillRangeData;
  vertices: Float32Array;
  indices?: Uint16Array | Uint32Array;
  count: number;
  screenView?: readonly [number, number, number, number];
}
export type Rgba = [number, number, number, number];
export type Rect = readonly [number, number, number, number];
export interface MeshPaint {
  screenSpace?: boolean;
  screenView?: readonly [number, number, number, number];
  icon?: {
    size: readonly [number, number];
    anchor: readonly [number, number];
    offset: readonly [number, number];
    angle: number;
    tint: boolean;
    textureSize: readonly [number, number];
  };
  color: Rgba;
  width?: number;
  radius?: number;
  filled?: boolean;
  marker?: readonly number[];
  markerStroke?: Rgba;
  polygonFill?: Rgba;
  dash?: readonly number[];
  arrow?: { spacing: number; size: number };
}

export interface PathRangeData {
  uncullable?: Uint8Array;
  envelopeHalfWidths?: number;
  blockSize: number;
  bounds: Float64Array;
  segments: Uint32Array;
}
export interface PathDrawRange {
  firstInstance: number;
  count: number;
}

export interface FillRangeData {
  blockSize: number;
  bounds: Float64Array;
}
export interface FillDrawRange {
  firstIndex: number;
  indexCount: number;
}

export interface DatasetGeometryPacket {
  coordinates: Float64Array;
  offsets: Uint32Array;
  features: Uint32Array;
  point: boolean;
  fill: boolean;
  stroke: boolean;
  interleave: boolean;
  measured: boolean;
  track: boolean;
}

export interface PackedDatasetGeometry {
  geometry: GeometryBuffer[];
  members: { offsets?: Uint32Array };
}
