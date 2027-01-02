import type { ArcCollection, PathShapes, PointShapes } from './dataset';

export type ArcBounds = Pick<ArcCollection, 'nn' | 'bb'>;
export type LayerBounds = { id: string } & (
  | { geometry_type: 'point'; shapes: PointShapes }
  | { geometry_type: 'polygon' | 'polyline'; shapes: PathShapes }
  | { geometry_type: 'table'; shapes: null }
);

export interface RebuildInput {
  arcs?: ArcBounds;
  grouped: boolean;
  layers: LayerBounds[];
}

export interface PackedFeatures {
  count: number;
  rows?: Uint32Array;
  tree?: ArrayBufferLike;
}

export interface PackedGroups {
  order: Uint32Array;
  regular: number;
  tree?: ArrayBufferLike;
}

export interface RebuildOutput {
  groups?: PackedGroups;
  features: [string, PackedFeatures][];
}
