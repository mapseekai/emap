import type { FormatRegistryContract } from '../../../domain/source/format-registry';
import type { ReprojectedView } from '../../../domain/edit/commands/reproject-map';
import type { Viewport } from '../../../domain/geo/viewport';
import type { Projection } from '../../../engine/map/projection';
import type { EditHistory } from '../../../domain/edit/edit-history';
import type { TransactionInternal } from '../../../domain/edit/transaction';
import type { HighlightManager } from '../../../engine/map/highlight-manager';
import type { LayerRegistry } from '../../../engine/map/layer-registry';
import type { Selection } from '../../../engine/map/selection';
import type { MutableTopologySource } from '../../../domain/source/source';
import type { EventListener } from '../../../engine/core/events';
import type { SourceContract } from './source';

/** @internal */
export type SourceDataListener = EventListener<{
  reason?: 'edit' | 'load' | 'replace' | 'reproject';
}>;

/** @internal */
export interface SourceConnection extends Pick<SourceContract, '_sourceListeners'> {
  readonly _connectionSignal: AbortSignal;
  _connectSource(id: string, source: MutableTopologySource): SourceDataListener;
}

export interface DocumentContract {
  /** @internal */
  readonly _sources: globalThis.Map<string, MutableTopologySource>;
  readonly layers: LayerRegistry;
  /** @internal */
  readonly _projection: Projection;
  /** @internal */
  readonly _viewport: Viewport;
  /** @internal */
  readonly _viewSupportsProjection?: boolean;
  /** @internal */
  _assertViewMatchesProjection?(): void;
  /** @internal */
  _crsEstablished: boolean;
  /** @internal */
  _setCRS(crs: string): void;
  /** @internal */
  _applyReprojectedView(view: ReprojectedView): void;
  /** @internal */
  _highlightManager: HighlightManager;
  /** @internal */
  _selection: Selection;
  /** @internal */
  _history: EditHistory;
  /** @internal */
  _activeTransaction: TransactionInternal | null;
  /** @internal */
  _removed: boolean;
  /** @internal */
  _sourceConnection: SourceConnection | null;
  /** @internal Checks whether a newly registered provider is visible to this document. */
  readonly _ownsProvider?: (name: 'source' | 'view', provider: object) => boolean;
  /** @internal */
  _registerSource(id: string, source: MutableTopologySource, formats: FormatRegistryContract): void;
  /** @internal */
  _rebindSourceFormats(
    source: MutableTopologySource,
    formats: FormatRegistryContract,
    reportCleanup: (release: () => void) => void,
  ): void;
  /** @internal */
  _releaseSource(source: MutableTopologySource): void;
  dispose(): void;
}
