import { EventDispatcher } from '../../core/events';
import type { SelectionDiff, SelectMode } from '../../map/selection';
import { type FeatureRef, type HighlightStyle, type QueriedFeature } from '../../map/types';
import type { DocumentContract as WorkspaceDocument } from '../../../runtime/services/contracts/document';
import type { RenderSignalsContract as RenderSignals } from '../../../runtime/services/contracts/signals';
import { isLayerUuid } from '../../../domain/source/layer-utils';

interface Dependencies {
  document: Pick<WorkspaceDocument, '_highlightManager' | '_selection' | 'layers'>;
  events: EventDispatcher;
  signals: RenderSignals;
}

export class SelectionServiceImpl {
  public setHighlightedFeatures(
    features: Array<QueriedFeature | FeatureRef>,
    style?: HighlightStyle,
  ): void {
    this.deps.document._highlightManager.setHighlightedFeatures(
      features.map((feature) => this._canonicalRef(feature)),
      style,
    );
    this.deps.signals.requestOverlay();
  }

  public clearHighlightedFeatures(): void {
    if (this.deps.document._highlightManager.clearHighlightedFeatures()) {
      this.deps.signals.requestOverlay();
    }
  }

  public setHighlightStyle(style: HighlightStyle): void {
    if (this.deps.document._highlightManager.setHighlightStyle(style)) {
      this.deps.signals.requestOverlay();
    }
  }

  public select(features: ReadonlyArray<FeatureRef>, options?: { mode?: SelectMode }): void {
    const mode = options?.mode ?? 'replace';
    const diff = this.deps.document._selection.apply(
      features.map((feature) => this._canonicalRef(feature)),
      mode,
    );
    this._fireSelectionChange(diff);
  }

  public deselect(features: ReadonlyArray<FeatureRef>): void {
    const diff = this.deps.document._selection.remove(
      features.map((feature) => this._canonicalRef(feature)),
    );
    this._fireSelectionChange(diff);
  }

  public clearSelection(): void {
    const diff = this.deps.document._selection.clear();
    this._fireSelectionChange(diff);
  }

  public getSelection(): FeatureRef[] {
    return this.deps.document._selection.getAll();
  }

  public isSelected(feature: FeatureRef): boolean {
    return this.deps.document._selection.has(this._canonicalRef(feature));
  }

  private _canonicalRef<T extends FeatureRef>(feature: T): T {
    const id = isLayerUuid(feature.layer)
      ? feature.layer.toLowerCase()
      : this.deps.document.layers.resolve(feature.source, feature.layer)?.id;
    return isLayerUuid(id) && id !== feature.layer ? { ...feature, layer: id } : feature;
  }

  _fireSelectionChange(diff: SelectionDiff): void {
    if (!diff.changed) return;
    this.deps.events.fire('selectionchange', {
      selected: this.deps.document._selection.getAll(),
      added: diff.added,
      removed: diff.removed,
    });
  }

  _clearHighlightsForLayer(sourceId: string, layerKeys: readonly string[]): void {
    let removed = false;
    for (const key of layerKeys)
      removed = this.deps.document._highlightManager.removeLayer(sourceId, key) || removed;
    if (removed) this.deps.signals.requestOverlay();
  }

  constructor(private readonly deps: Dependencies) {}
}
