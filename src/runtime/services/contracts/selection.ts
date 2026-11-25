import type { SelectionDiff, SelectMode } from '../../../engine/map/selection';
import type { FeatureRef, HighlightStyle, QueriedFeature } from '../../../engine/map/types';

export interface SelectionContract {
  setHighlightedFeatures(
    features: Array<QueriedFeature | FeatureRef>,
    style?: HighlightStyle,
  ): void;
  clearHighlightedFeatures(): void;
  setHighlightStyle(style: HighlightStyle): void;
  select(
    features: ReadonlyArray<FeatureRef>,
    options?: {
      mode?: SelectMode;
    },
  ): void;
  deselect(features: ReadonlyArray<FeatureRef>): void;
  clearSelection(): void;
  getSelection(): FeatureRef[];
  isSelected(feature: FeatureRef): boolean;
  /** @internal */
  _fireSelectionChange(diff: SelectionDiff): void;
  /** @internal */
  _clearHighlightsForLayer(sourceId: string, layerKeys: readonly string[]): void;
}
