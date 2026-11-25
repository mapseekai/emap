import type { FormatRegistryContract } from '../../runtime/services/formats';

import type { MutableTopologySource } from '../../domain/source/source';
import type { MapshaperWorkerPool } from '../core/mapshaper-worker-pool';
import type { EditHistory } from '../../domain/edit/edit-history';
import type { TransactionInternal } from '../../domain/edit/transaction';
import type { SelectionDiff } from '../../domain/edit/selection-types';
import type { Selection } from './selection';
import type { LayerRegistry } from './layer-registry';

export interface EmapHostInternal {
  readonly _formats?: FormatRegistryContract;
  readonly _removed: boolean;

  readonly _sources: globalThis.Map<string, MutableTopologySource>;
  readonly _history: EditHistory;
  readonly _selection: Selection;
  _activeTransaction: TransactionInternal | null;
  readonly _workerPool: MapshaperWorkerPool | null;
  readonly _workerMode: boolean | 'auto';
  readonly _workerThreshold: number;
  readonly _workerRouting?: import('./worker-routing').WorkerRoutingFn;

  readonly layers: LayerRegistry;

  _resolveRenderLayerTarget(renderLayerId: string): { sourceId: string; layerId: string } | null;
  _filterMaskForRenderLayer(renderLayerId: string): Uint8Array | null;

  _scheduleRender(): void;
  _fireHistoryChange(): void;
  _fireSelectionChange(diff: SelectionDiff): void;
  _invalidateShapeCachesForSources(sourceIds: Iterable<string>): void;
  _clearSpatialIndexesForSources(sourceIds: Iterable<string>): void;

  _clearHighlightsForLayer?(sourceId: string, layerKeys: readonly string[]): void;
  _allowExpressionEvaluation(values: Array<string | undefined>, operation: string): boolean;

  fire(type: 'error', payload: { error: unknown }): void;
  fire(
    type: 'workerjobstart',
    payload: { id: number; cmd: string; label: string; datasetVertexCount: number },
  ): void;
  fire(
    type: 'workerjobend',
    payload: { id: number; ok: boolean; durationMs: number; errorMessage?: string },
  ): void;
}
