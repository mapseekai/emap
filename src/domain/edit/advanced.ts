import type { FeatureId, XY } from '../data/dataset';
import type { SourceLayerRef } from '../data/references';

/** A sketch or a location in dataset coordinates, applied to a stable selection. */
export type SplitCutter =
  | { type: 'point'; coordinates: XY }
  | { type: 'polyline'; coordinates: XY[] };

/** Advanced edits resolve candidate rows and writes inside one native layer. */
export type AdvancedEdit = { readonly target: SourceLayerRef } & (
  | { readonly type: 'autoCompletePolygon'; readonly line: XY[] }
  | {
      readonly type: 'reshapeSelected';
      readonly line: XY[];
      readonly featureIds: readonly FeatureId[];
    }
  | { readonly type: 'moveSelected'; readonly featureIds: readonly FeatureId[]; readonly delta: XY }
  /** Clockwise degrees about an explicit storage-coordinate anchor. */
  | {
      readonly type: 'rotateSelected';
      readonly featureIds: readonly FeatureId[];
      readonly anchor: XY;
      readonly degrees: number;
    }
  /** Uniform, strictly positive scale about the storage-coordinate anchor. */
  | {
      readonly type: 'scaleSelected';
      readonly featureIds: readonly FeatureId[];
      readonly anchor: XY;
      readonly factor: number;
    }
  | { readonly type: 'addRing'; readonly ring: XY[] }
  | { readonly type: 'deleteRing' | 'fillRing'; readonly point: XY }
  | { readonly type: 'deletePart'; readonly point: XY; readonly tolerance?: number }
  | { readonly type: 'addPart'; readonly featureId: FeatureId; readonly coordinates: XY[] }
  | {
      readonly type: 'splitSelected';
      readonly featureIds: readonly FeatureId[];
      readonly cutter: SplitCutter;
    }
  | {
      readonly type: 'mergeSelected';
      readonly featureIds: readonly FeatureId[];
      readonly attributeSource?: FeatureId;
    }
);
