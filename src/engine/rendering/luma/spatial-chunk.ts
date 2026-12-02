import type { Rect } from '../../../integrations/luma/types';
import type { FeatureShape } from '../../../shared/types/mapshaper-types';
import type { Point } from './geometry';

export interface SpatialChunk {
  id: number;
  layer: number;
  kind: 'point' | 'line' | 'fill';
  bounds: Rect;
  ids: Uint32Array;
  points?: readonly Point[];
  shapes?: readonly (FeatureShape | null)[];
  rawVertices: number;
}
