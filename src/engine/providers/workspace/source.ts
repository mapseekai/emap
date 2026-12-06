import type { FormatRegistryContract } from '../../../runtime/services/formats';
import type {
  FactoryTopologySource,
  SourceFactoryContract,
} from '../../../runtime/services/source-factory';
import { EventDispatcher, type EventListener } from '../../core/events';
import { suspendSourcePreviews } from '../../../domain/edit/edit-previews';
import {
  normalizeProjectCrsMetadata,
  resolveDatasetCRSMetadata,
  resolveProjectCrsDefinition,
} from '../../../integrations/mapshaper/adapter';
import { setDatasetCrsMetadata } from '../../../domain/geo/crs-resolver';
import type { UnpackedSnapshot } from '../../map/snapshot';
import { type LayerSpecification } from '../../map/layer';
import {
  acquireSource,
  consumeReadySourceLoadPlan,
  createReadySourceLoadPlan,
  createSourceLoadDraft,
  datasetRevision,
  getSourceLoadDraftState,
  matchesDatasetRevision,
  SourceLoadError,
  sourceRegistration,
  type DatasetRevision,
  type PreparedDatasetCommit,
  type ReadySourceLoadPlan,
  type ReadySourceLoadState,
  type SourceLoadAnswers,
  type SourceLoadDiagnostic,
  type SourceLoadDraft,
  type SourceLoadRequest,
  type SourceLoadState,
  type SourcePreflightResult,
} from '../../map/source-loading';
import type { CreateLayerOptions } from '../../../domain/source/create-layer';
import {
  isMutableTopologySource,
  type MutableTopologySource,
  type TopologySource,
} from '../../../domain/source/source';
import { TopologySource as ConcreteTopologySource } from '../../map/topology-source';
import type { MapshaperDataset } from '../../../shared/types/mapshaper-types';
import type { CacheContract as WorkspaceCache } from '../../../runtime/services/contracts/cache';
import type { DocumentContract as WorkspaceDocument } from '../../../runtime/services/contracts/document';
import type { HistoryContract as HistoryServiceImpl } from '../../../runtime/services/contracts/history';
import type { LayerContract as LayerServiceImpl } from '../../../runtime/services/contracts/layers';
import type { SelectionContract as SelectionServiceImpl } from '../../../runtime/services/contracts/selection';
import type { RenderSignalsContract as RenderSignals } from '../../../runtime/services/contracts/signals';
import type { ViewContract as ViewServiceImpl } from '../../../runtime/services/contracts/view';

interface PreparedSourceRegistration {
  readonly token: symbol;
  readonly state: ReadySourceLoadState;
  readonly dataset: MapshaperDataset;
  readonly targetCrs: string;
  readonly expectedMapCrs?: string;
}

type SourceListener = EventListener<{ reason?: 'edit' | 'load' | 'replace' | 'reproject' }>;

interface SourceBinding {
  source: MutableTopologySource;
  listener?: SourceListener;
  releaseFormat?: () => void;
}

function assertRevision(
  id: string,
  source: MutableTopologySource | undefined,
  revision: DatasetRevision,
): void {
  if (!matchesDatasetRevision(revision, source?.getDataset()))
    throw sourceLoadError('source-plan-stale', `Source "${id}" changed during snapshot restore`);
}

function sourceLoadError(code: SourceLoadDiagnostic['code'], message: string): SourceLoadError {
  return new SourceLoadError(code, [{ code, severity: 'error', message }]);
}

function renderedLayersEqual(
  left: readonly LayerSpecification[],
  right: readonly LayerSpecification[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((layer, index) => {
    const candidate = right[index];
    return (
      candidate !== undefined &&
      layer.id === candidate.id &&
      layer.type === candidate.type &&
      layer.source === candidate.source &&
      layer['source-layer'] === candidate['source-layer'] &&
      (layer.layout?.visibility ?? 'visible') === (candidate.layout?.visibility ?? 'visible')
    );
  });
}

interface Dependencies {
  formats: FormatRegistryContract;
  cache: Pick<WorkspaceCache, '_featureQuery' | '_invalidateShapeCachesForSources'>;
  document: Pick<
    WorkspaceDocument,
    | '_activeTransaction'
    | '_crsEstablished'
    | '_history'
    | '_highlightManager'
    | '_removed'
    | '_selection'
    | '_sources'
  >;
  events: EventDispatcher;
  history: Pick<HistoryServiceImpl, '_clearHistory' | '_fireHistoryChange'>;
  layers: Pick<
    LayerServiceImpl,
    | '_defaultLayersDirty'
    | '_filterResolver'
    | '_fireLayerChange'
    | '_layers'
    | '_rebindNamedLayers'
    | 'getRenderedLayers'
  >;
  selection: Pick<SelectionServiceImpl, '_fireSelectionChange'>;
  signal: AbortSignal;
  signals: RenderSignals;
  sourceFactory: SourceFactoryContract<FactoryTopologySource>;
  view: Pick<ViewServiceImpl, '_projection' | '_viewport'>;
}

export class SourceServiceImpl {
  private readonly formatReleases = new Map<string, () => void>();
  _sourceListeners = new globalThis.Map<
    string,
    EventListener<{ reason?: 'edit' | 'load' | 'replace' | 'reproject' }>
  >();

  _pendingSourceCommits = new globalThis.Map<string, symbol>();

  public async preflightSource(request: SourceLoadRequest): Promise<SourcePreflightResult>;

  public async preflightSource(
    draft: SourceLoadDraft,
    answers: SourceLoadAnswers,
  ): Promise<SourcePreflightResult>;

  public async preflightSource(
    requestOrDraft: SourceLoadRequest | SourceLoadDraft,
    answers: SourceLoadAnswers = {},
  ): Promise<SourcePreflightResult> {
    if (this.deps.document._removed || this.deps.signal.aborted) {
      return {
        status: 'rejected',
        diagnostics: [
          {
            code: 'source-load-cancelled',
            severity: 'error',
            message: 'Cannot preflight a source after the map has been removed',
          },
        ],
      };
    }
    let state: SourceLoadState;
    let draft: SourceLoadDraft;
    let suppliedCrs: string | undefined;

    if ('kind' in requestOrDraft) {
      const draftState = getSourceLoadDraftState(this, requestOrDraft);
      if (!draftState) {
        return {
          status: 'rejected',
          diagnostics: [
            {
              code: 'source-plan-invalid',
              severity: 'error',
              message: 'Source load draft is invalid or belongs to another map',
            },
          ],
        };
      }
      state = draftState;
      draft = requestOrDraft;
      suppliedCrs = answers.sourceCrs;
    } else {
      const id = requestOrDraft.id;
      if (this.deps.document._sources.has(id)) {
        return {
          status: 'rejected',
          diagnostics: [
            {
              code: 'source-id-conflict',
              severity: 'error',
              message: `Source "${id}" already exists`,
            },
          ],
        };
      }

      let source: TopologySource;
      if ('source' in requestOrDraft) {
        source = requestOrDraft.source;
      } else {
        try {
          source = await this.deps.sourceFactory.fromInput(
            id,
            requestOrDraft.input,
            requestOrDraft.sourceOptions,
          );
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : 'Source parsing failed';
          return {
            status: 'rejected',
            diagnostics: [{ code: 'source-load-rejected', severity: 'error', message }],
          };
        }
      }

      if (!isMutableTopologySource(source)) {
        return {
          status: 'rejected',
          diagnostics: [
            {
              code: 'source-load-rejected',
              severity: 'error',
              message: `Source "${id}" does not implement the mutable topology contract`,
            },
          ],
        };
      }
      const dataset = source.getDataset();
      if (!dataset) {
        return {
          status: 'rejected',
          diagnostics: [
            {
              code: 'source-load-rejected',
              severity: 'error',
              message: `Source "${id}" has no parsed dataset`,
            },
          ],
        };
      }
      state = this.sourceLoadState(id, source, dataset);
      draft = createSourceLoadDraft(state);
      suppliedCrs = requestOrDraft.sourceCrs;
    }

    const summaryBase = {
      id: state.id,
      layerCount: state.dataset.layers.length,
      metadataCrs: state.metadataCrs,
    };
    const hasSuppliedCrs = suppliedCrs !== undefined;
    const trimmedCrs = suppliedCrs?.trim();
    if (hasSuppliedCrs && !trimmedCrs) {
      return {
        status: 'needs-input',
        draft,
        requirements: [{ code: 'source-crs', field: 'sourceCrs', reason: 'invalid' }],
        summary: summaryBase,
        diagnostics: [
          {
            code: 'source-crs-invalid',
            severity: 'error',
            message: 'Source CRS cannot be empty',
            suppliedCrs: trimmedCrs,
            metadataCrs: state.metadataCrs,
          },
        ],
      };
    }
    const candidateCrs = trimmedCrs ?? state.metadataCrs;
    if (!candidateCrs) {
      return {
        status: 'needs-input',
        draft,
        requirements: [{ code: 'source-crs', field: 'sourceCrs', reason: 'missing' }],
        summary: summaryBase,
        diagnostics: [],
      };
    }

    let resolvedCandidate;
    try {
      resolvedCandidate = await resolveProjectCrsDefinition(candidateCrs);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Source CRS is invalid';
      return {
        status: 'needs-input',
        draft,
        requirements: [{ code: 'source-crs', field: 'sourceCrs', reason: 'invalid' }],
        summary: summaryBase,
        diagnostics: [
          {
            code: 'source-crs-invalid',
            severity: 'error',
            message,
            suppliedCrs: trimmedCrs,
            metadataCrs: state.metadataCrs,
          },
        ],
      };
    }

    const effectiveCrs = normalizeProjectCrsMetadata(candidateCrs) ?? candidateCrs;
    const diagnostics: SourceLoadDiagnostic[] = [];
    if (trimmedCrs && state.metadataCrs) {
      try {
        const resolvedMetadata = await resolveProjectCrsDefinition(state.metadataCrs);
        if (resolvedMetadata.signature !== resolvedCandidate.signature) {
          diagnostics.push({
            code: 'source-crs-overrides-metadata',
            severity: 'warning',
            suppliedCrs: trimmedCrs,
            metadataCrs: state.metadataCrs,
            effectiveCrs,
          });
        }
      } catch {
        diagnostics.push({
          code: 'source-crs-overrides-metadata',
          severity: 'warning',
          suppliedCrs: trimmedCrs,
          metadataCrs: state.metadataCrs,
          effectiveCrs,
        });
      }
    }

    return {
      status: 'ready',
      plan: createReadySourceLoadPlan(state, effectiveCrs),
      summary: { ...summaryBase, sourceCrs: effectiveCrs },
      diagnostics,
    };
  }

  private sourceLoadState(
    id: string,
    source: MutableTopologySource,
    dataset: MapshaperDataset,
  ): SourceLoadState {
    return {
      owner: this,
      id,
      source,
      ...datasetRevision(dataset),
      metadataCrs: resolveDatasetCRSMetadata(dataset),
      mapCrs: this.deps.document._crsEstablished ? this.deps.view._projection.crs : undefined,
    };
  }

  public async addSource(
    id: string,
    source: TopologySource,
    answers: SourceLoadAnswers = {},
  ): Promise<void> {
    const result = await this.preflightSource({ id, source, sourceCrs: answers.sourceCrs });
    await this.confirmSource(this.requireReadyPlan(id, result));
  }

  private requireReadyPlan(id: string, result: SourcePreflightResult): ReadySourceLoadPlan {
    if (result.status === 'ready') return result.plan;
    const diagnostics =
      result.diagnostics.length > 0
        ? result.diagnostics
        : [
            {
              code: 'source-crs-required' as const,
              severity: 'error' as const,
              message: `Source "${id}" requires an explicit CRS`,
            },
          ];
    throw new SourceLoadError(diagnostics[0].code, diagnostics);
  }

  public async createLayer(
    id: string,
    options: CreateLayerOptions,
  ): Promise<ConcreteTopologySource> {
    const source = await this.deps.sourceFactory.create(id, options);
    await this.addSource(id, source);
    return source;
  }

  public async confirmSource(plan: ReadySourceLoadPlan): Promise<void> {
    if (this.deps.document._activeTransaction) {
      throw new Error('Cannot add a source during an active transaction');
    }
    const state = consumeReadySourceLoadPlan(this, plan);
    if (this.deps.document._removed || this.deps.signal.aborted) {
      throw sourceLoadError('source-load-cancelled', 'Cannot confirm a source after map removal');
    }
    const pending = this._pendingSourceCommits;
    if (this.deps.document._sources.has(state.id) || pending.has(state.id)) {
      throw sourceLoadError(
        'source-id-conflict',
        `Source "${state.id}" already exists or is loading`,
      );
    }
    if (
      state.mapCrs !== undefined &&
      (!this.deps.document._crsEstablished || this.deps.view._projection.crs !== state.mapCrs)
    ) {
      throw sourceLoadError(
        'source-plan-stale',
        `Map CRS changed after source "${state.id}" was preflighted`,
      );
    }

    const token = Symbol(state.id);
    pending.set(state.id, token);
    const prepareAndCommit = async (expectedMapCrs: string | undefined) => {
      this._assertSourceLoadState(state, token);
      const targetCrs = expectedMapCrs ?? state.sourceCrs;
      const prepared = await this.prepareDataset(state, targetCrs, () =>
        this._assertSourceLoadState(state, token),
      );
      if (!matchesDatasetRevision(prepared, prepared.dataset))
        throw sourceLoadError(
          'source-plan-stale',
          `Prepared dataset for source "${state.id}" changed before it could be committed`,
        );
      return this._commitPreparedSource({
        token,
        state,
        dataset: prepared.dataset,
        targetCrs,
        expectedMapCrs,
      });
    };
    try {
      const initialCrs = this.deps.document._crsEstablished
        ? this.deps.view._projection.crs
        : undefined;
      if (await prepareAndCommit(initialCrs)) return;
      // A competing first source can establish the CRS while this one is preparing.
      if (
        initialCrs === undefined &&
        this.deps.document._crsEstablished &&
        (await prepareAndCommit(this.deps.view._projection.crs))
      )
        return;
      throw sourceLoadError(
        'source-plan-stale',
        `Map CRS changed while source "${state.id}" was being prepared`,
      );
    } finally {
      if (pending.get(state.id) === token) pending.delete(state.id);
    }
  }

  private async prepareDataset(
    state: ReadySourceLoadState,
    targetCrs: string,
    assertCurrent: () => void,
  ): Promise<DatasetRevision<MapshaperDataset>> {
    let prepared: MapshaperDataset = { ...state.dataset, info: { ...state.dataset.info } };
    setDatasetCrsMetadata(prepared, state.sourceCrs);
    const [sourceCrs, target] = await Promise.all([
      resolveProjectCrsDefinition(state.sourceCrs),
      resolveProjectCrsDefinition(targetCrs),
    ]);
    if (sourceCrs.signature !== target.signature) {
      prepared = await state.source.prepareReprojectDataset(
        prepared,
        targetCrs,
        normalizeProjectCrsMetadata(targetCrs) ?? targetCrs,
      );
    }
    assertCurrent();
    const revision = datasetRevision(prepared);
    const resultCrs = resolveDatasetCRSMetadata(prepared);
    if (
      !resultCrs ||
      (await resolveProjectCrsDefinition(resultCrs)).signature !== target.signature
    ) {
      throw sourceLoadError(
        'source-load-rejected',
        `Prepared dataset for source "${state.id}" does not match map CRS`,
      );
    }
    return revision;
  }

  _commitPreparedSource(registration: PreparedSourceRegistration): boolean {
    const { token, state, dataset, targetCrs, expectedMapCrs } = registration;
    this._assertSourceLoadState(state, token);
    const currentMapCrs = this.deps.document._crsEstablished
      ? this.deps.view._projection.crs
      : undefined;
    if (currentMapCrs !== expectedMapCrs) {
      if (state.mapCrs === undefined) return false;
      throw sourceLoadError(
        'source-plan-stale',
        `Map CRS changed while source "${state.id}" was being prepared`,
      );
    }
    if ((expectedMapCrs ?? state.sourceCrs) !== targetCrs) {
      throw sourceLoadError(
        'source-plan-stale',
        `Source "${state.id}" was prepared for a stale map CRS`,
      );
    }

    const { id, source } = state;
    const previousMapCrs = this.deps.view._projection.crs;
    const previousCrsEstablished = this.deps.document._crsEstablished;
    const previousDefaultLayersDirty = this.deps.layers._defaultLayersDirty;
    const renderedLayersBefore = this.deps.layers.getRenderedLayers();
    const adoptedMapCrs = expectedMapCrs === undefined;
    const binding = this.bindSource(id, source, dataset, state.dataset);
    try {
      if (adoptedMapCrs) {
        this.deps.view._projection.setCRS(targetCrs);
        this.deps.view._viewport.setCRS(targetCrs);
        this.deps.document._crsEstablished = true;
      }
      this.deps.document._sources.set(id, source);
      this.installBinding(id, binding);
      this._pendingSourceCommits.delete(id);
    } catch (error: unknown) {
      this.detach(binding, state.dataset);
      this.formatReleases.delete(id);
      this._sourceListeners.delete(id);
      if (this.deps.document._sources.get(id) === source) this.deps.document._sources.delete(id);
      if (adoptedMapCrs) {
        this.deps.view._projection.setCRS(previousMapCrs);
        this.deps.view._viewport.setCRS(previousMapCrs);
      }
      this.deps.document._crsEstablished = previousCrsEstablished;
      this.deps.layers._defaultLayersDirty = previousDefaultLayersDirty;
      throw error;
    }
    this.reportFailure(() =>
      this._handleSourceData(id, source, { reason: 'load' }, renderedLayersBefore, adoptedMapCrs),
    );
    return true;
  }

  private bindSource(
    id: string,
    source: MutableTopologySource,
    dataset: MapshaperDataset,
    original: MapshaperDataset,
  ) {
    const listener: SourceListener = (event) => {
      if (this.deps.document._sources.get(id) !== source) return;
      if (event.type === 'display') this.deps.signals.requestRender();
      else this._handleSourceData(id, source, event);
    };
    // Acquiring ownership can reject an already-bound source. Leave its existing hooks intact.
    const binding = {
      source,
      listener,
      releaseFormat: acquireSource(source, this.deps.formats),
    };
    try {
      source.setDatasetNormalizer((next) => this._normalizeSourceDataset(id, source, next));
      source.setManagedCRS(() => this.deps.view._projection.crs);
      source.setDataset(dataset, false);
      source.on('data', listener);
      source.on('display', listener);
      return binding;
    } catch (error) {
      this.detach(binding, original);
      throw error;
    }
  }

  private installBinding(id: string, binding: ReturnType<SourceServiceImpl['bindSource']>): void {
    this._sourceListeners.set(id, binding.listener);
    this.formatReleases.set(id, binding.releaseFormat);
  }

  private reportFailure(action: () => void): void {
    try {
      action();
    } catch (error) {
      this.deps.events.fire('error', {
        error: error instanceof Error ? error : new Error(String(error)),
      });
    }
  }

  private detach(
    { source, listener, releaseFormat }: SourceBinding,
    original?: MapshaperDataset,
  ): void {
    if (listener) {
      this.reportFailure(() => source.off('data', listener));
      this.reportFailure(() => source.off('display', listener));
    }
    if (isMutableTopologySource(source)) {
      this.reportFailure(() => source.setDatasetNormalizer(null));
      this.reportFailure(() => source.setManagedCRS(null));
    }
    if (original)
      this.reportFailure(() => {
        if (source.getDataset() !== original) source.setDataset(original, false);
      });
    if (releaseFormat) this.reportFailure(releaseFormat);
  }

  private async prepareSnapshotSources(
    { datasets, resolvedIds }: UnpackedSnapshot,
    targetCrs: string | undefined,
    assertActive: () => void,
    signal: AbortSignal,
  ) {
    const occupied = new Set(this.deps.document._sources.values());
    const prepare = async () => {
      const prepared = [];
      for (const [index, packed] of datasets.entries()) {
        assertActive();
        const id = resolvedIds[index];
        const source = this.deps.sourceFactory.fromDataset(id, packed);
        if (!isMutableTopologySource(source) || occupied.has(source))
          throw sourceLoadError(
            'source-load-rejected',
            `Snapshot source "${id}" must be a detached mutable topology source`,
          );
        occupied.add(source);
        const original = source.getDataset();
        if (!original)
          throw sourceLoadError('source-load-rejected', `Source "${id}" has no parsed dataset`);
        const revision = datasetRevision(original);
        // IDs are already reserved. A detached draft uses the normal CRS admission without a live-ID collision.
        const draft = createSourceLoadDraft(this.sourceLoadState(id, source, original));
        const result = await this.preflightSource(draft, {});
        const state = consumeReadySourceLoadPlan(this, this.requireReadyPlan(id, result));
        targetCrs ??= state.sourceCrs;
        assertActive();
        const preparedRevision = await this.prepareDataset(state, targetCrs, assertActive);
        prepared.push({
          id,
          source,
          original,
          revision,
          dataset: preparedRevision.dataset,
          preparedRevision,
        });
      }
      return { prepared, targetCrs };
    };
    let cancel!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      cancel = () =>
        reject(sourceLoadError('source-load-cancelled', 'Snapshot loading was cancelled'));
    });
    signal.addEventListener('abort', cancel, { once: true });
    this.deps.signal.addEventListener('abort', cancel, { once: true });
    try {
      return await Promise.race([prepare(), cancelled]);
    } finally {
      signal.removeEventListener('abort', cancel);
      this.deps.signal.removeEventListener('abort', cancel);
    }
  }

  async _restoreSnapshot(
    snapshot: UnpackedSnapshot,
    replace: boolean,
    signal: AbortSignal,
  ): Promise<string[]> {
    const { resolvedIds } = snapshot;
    const { document, layers, view } = this.deps;
    const live = () => !signal.aborted && !this.deps.signal.aborted && !document._removed;
    const assertActive = () => {
      if (!live()) throw sourceLoadError('source-load-cancelled', 'Snapshot loading was cancelled');
      if (document._activeTransaction || document._history.isCapturing())
        throw new Error('Cannot load a snapshot during an active transaction');
    };
    assertActive();
    const token = Symbol('snapshot');
    const ids = new Set(resolvedIds);
    if (ids.size !== resolvedIds.length)
      throw sourceLoadError('source-id-conflict', 'loadSnapshot: duplicate source ID');
    for (const id of ids) {
      if (!replace && document._sources.has(id))
        throw sourceLoadError(
          'source-id-conflict',
          `loadSnapshot: source "${id}" already exists (pass { replace: true } to overwrite)`,
        );
      if (this._pendingSourceCommits.has(id))
        throw sourceLoadError('source-id-conflict', `Source "${id}" is already loading`);
    }

    const established = document._crsEstablished;
    const initialCrs = view._projection.crs;
    const bindings = new Map<
      string,
      ReturnType<SourceServiceImpl['bindSource']> & { original: MapshaperDataset }
    >();
    let committed = false;
    let resume: (() => void) | undefined;
    for (const id of ids) this._pendingSourceCommits.set(id, token);
    try {
      const existing = resolvedIds.map((id) => {
        const source = document._sources.get(id);
        const binding = source && {
          source,
          listener: this._sourceListeners.get(id),
          releaseFormat: this.formatReleases.get(id),
        };
        return { id, source, registration: sourceRegistration(source), binding };
      });
      resume = suspendSourcePreviews(existing.flatMap(({ source }) => (source ? [source] : [])));
      const incumbents = existing.map((entry) => ({
        ...entry,
        revision: datasetRevision(entry.source?.getDataset()),
      }));
      const assertCurrent = () => {
        for (const { id, source, registration, revision } of incumbents) {
          assertRevision(id, source, revision);
          if (document._sources.get(id) !== source || sourceRegistration(source) !== registration)
            throw sourceLoadError(
              'source-plan-stale',
              `Source "${id}" changed during snapshot restore`,
            );
        }
        for (const id of ids) {
          if (this._pendingSourceCommits.get(id) !== token)
            throw sourceLoadError('source-load-cancelled', `Source load for "${id}" was cancelled`);
        }
        if (document._crsEstablished !== established || view._projection.crs !== initialCrs)
          throw sourceLoadError('source-plan-stale', 'Map CRS changed during snapshot restore');
        assertActive();
      };
      assertCurrent();
      const { prepared, targetCrs } = await this.prepareSnapshotSources(
        snapshot,
        established ? initialCrs : undefined,
        assertActive,
        signal,
      );
      assertCurrent();
      for (const { id, source, original, revision, dataset } of prepared) {
        assertRevision(id, source, revision);
        bindings.set(id, { ...this.bindSource(id, source, dataset, original), original });
      }
      const renderedBefore = layers.getRenderedLayers();
      const replaced = new Set(incumbents.filter(({ source }) => source).map(({ id }) => id));
      const remainingLayers = layers._layers.filter((layer) => !replaced.has(layer.source));
      for (const entry of prepared) assertRevision(entry.id, entry.source, entry.preparedRevision);
      assertCurrent();

      // No callbacks or awaits between the last freshness check and the complete install.
      document._history.clear();
      const selectionDiff = document._selection.clear();
      for (const [id, binding] of bindings) {
        document._sources.delete(id);
        document._sources.set(id, binding.source);
        this.installBinding(id, binding);
        this._pendingSourceCommits.delete(id);
        document._highlightManager.removeSource(id);
      }
      layers._layers = remainingLayers;
      layers._defaultLayersDirty = true;
      const adoptedCrs = established ? undefined : targetCrs;
      if (adoptedCrs !== undefined) {
        view._projection.setCRS(adoptedCrs);
        view._viewport.setCRS(adoptedCrs);
        document._crsEstablished = true;
      }
      committed = true;

      for (const { binding } of incumbents) if (binding) this.detach(binding);
      if (replaced.size) this.reportFailure(() => layers._filterResolver.clear());
      for (const [id, { source }] of bindings) {
        if (!live() || document._sources.get(id) !== source) continue;
        this.reportFailure(() => this.deps.cache._invalidateShapeCachesForSources([id]));
        this.reportFailure(() => this.deps.cache._featureQuery?.prebuildForRendering(id));
      }
      if (live()) this.reportFailure(() => this.deps.selection._fireSelectionChange(selectionDiff));
      if (live()) this.reportFailure(() => this.deps.history._fireHistoryChange());
      for (const id of replaced) {
        if (live() && document._sources.get(id) === bindings.get(id)?.source)
          this.deps.events.fire('rendercacheclear', { sourceId: id });
      }
      if (live())
        this.reportFailure(() => {
          const after = layers.getRenderedLayers();
          if (!renderedLayersEqual(renderedBefore, after))
            layers._fireLayerChange('effective', undefined, after);
        });
      if (live() && adoptedCrs !== undefined && view._projection.crs === adoptedCrs)
        this.deps.events.fire('crschange');
      for (const [id, { source }] of bindings) {
        if (live() && document._sources.get(id) === source)
          this.deps.events.fire('data', { sourceId: id, reason: 'load' });
      }
      if (live()) this.reportFailure(() => this.deps.signals.requestRender());
      return resolvedIds;
    } finally {
      if (!committed)
        for (const binding of bindings.values()) this.detach(binding, binding.original);
      for (const id of ids)
        if (this._pendingSourceCommits.get(id) === token) this._pendingSourceCommits.delete(id);
      resume?.();
    }
  }

  _assertSourceLoadState(state: ReadySourceLoadState, token: symbol): void {
    if (this.deps.document._removed || this.deps.signal.aborted) {
      throw sourceLoadError('source-load-cancelled', 'Map was removed during source loading');
    }
    if (this.deps.document._activeTransaction) {
      throw new Error('Cannot add a source during an active transaction');
    }
    if (this._pendingSourceCommits.get(state.id) !== token) {
      throw sourceLoadError('source-load-cancelled', `Source load for "${state.id}" was cancelled`);
    }
    if (!matchesDatasetRevision(state, state.source.getDataset())) {
      throw sourceLoadError(
        'source-plan-stale',
        `Source "${state.id}" changed after it was preflighted`,
      );
    }
    if (this.deps.document._sources.has(state.id)) {
      throw sourceLoadError('source-id-conflict', `Source "${state.id}" already exists`);
    }
  }

  _handleSourceData(
    id: string,
    source: MutableTopologySource,
    event: { reason?: 'edit' | 'load' | 'replace' | 'reproject'; origin?: 'external' },
    renderedLayersBefore = this.deps.layers.getRenderedLayers(),
    crsChanged = false,
  ): void {
    if (this.deps.document._sources.get(id) !== source) return;
    this.deps.layers._defaultLayersDirty = true;
    const dataReplaced = event.reason === 'load' || event.origin === 'external';
    this.deps.layers._rebindNamedLayers?.(id, dataReplaced);
    this.reportFailure(() => this.deps.cache._invalidateShapeCachesForSources([id]));
    if (event.reason !== 'edit')
      this.reportFailure(() => this.deps.cache._featureQuery?.prebuildForRendering(id));
    const renderedLayersAfter = this.deps.layers.getRenderedLayers();
    if (!renderedLayersEqual(renderedLayersBefore, renderedLayersAfter)) {
      this.deps.layers._fireLayerChange('effective', undefined, renderedLayersAfter);
    }
    if (dataReplaced) {
      this.deps.history._clearHistory();
      const selected = this.deps.document._selection.getAll().filter((ref) => ref.source === id);
      if (selected.length > 0)
        this.deps.selection._fireSelectionChange(this.deps.document._selection.remove(selected));
      this.deps.document._highlightManager?.removeSource(id);
    }
    if (crsChanged) this.deps.events.fire('crschange');
    this.deps.events.fire('data', {
      sourceId: id,
      reason: event.reason,
      ...(event.origin ? { origin: event.origin } : {}),
    });
    this.deps.signals.requestRender();
  }

  async _normalizeSourceDataset(
    id: string,
    source: MutableTopologySource,
    dataset: MapshaperDataset,
  ): Promise<MapshaperDataset | PreparedDatasetCommit> {
    const targetCrs = this.deps.view._projection.crs;
    this._assertNormalizationCommit(id, source, targetCrs);
    const installed = datasetRevision(source.getDataset());
    const incoming = datasetRevision(dataset);
    const assertCurrent = () => {
      this._assertNormalizationCommit(id, source, targetCrs);
      if (
        !matchesDatasetRevision(installed, source.getDataset()) ||
        !matchesDatasetRevision(incoming, dataset)
      )
        throw new Error(`Source "${id}" changed during source normalization`);
    };
    const sourceCrs = resolveDatasetCRSMetadata(dataset);
    if (!sourceCrs) {
      throw new Error(`Dataset for source "${id}" has no explicit CRS metadata`);
    }

    const [resolvedSource, resolvedTarget] = await Promise.all([
      resolveProjectCrsDefinition(sourceCrs),
      resolveProjectCrsDefinition(targetCrs),
    ]);
    assertCurrent();
    let prepared = dataset;
    if (resolvedSource.signature !== resolvedTarget.signature) {
      const targetMetadata = normalizeProjectCrsMetadata(targetCrs) ?? targetCrs;
      prepared = await source.prepareReprojectDataset(dataset, targetCrs, targetMetadata);
      assertCurrent();
    }
    const candidate = datasetRevision(prepared);
    const commit: PreparedDatasetCommit = {
      dataset: prepared,
      intendedMapCrs: targetCrs,
      assertCommittable: () => {
        assertCurrent();
        if (!matchesDatasetRevision(candidate, commit.dataset))
          throw new Error(`Prepared dataset for source "${id}" changed before replacement`);
      },
    };
    return commit;
  }

  _assertNormalizationCommit(id: string, source: MutableTopologySource, crs: string): void {
    if (this.deps.document._removed || this.deps.signal.aborted)
      throw new Error('Cannot replace data after map removal');
    if (this.deps.document._activeTransaction) {
      throw new Error('Cannot replace external data during an active transaction');
    }
    if (this.deps.document._sources.get(id) !== source) {
      throw new Error(`Source "${id}" is no longer registered`);
    }
    if (this.deps.view._projection.crs !== crs) {
      throw new Error(`Map CRS changed during source normalization for "${id}"`);
    }
  }

  public removeSource(id: string): void {
    if (this.deps.document._activeTransaction) {
      throw new Error('Cannot remove a source during an active transaction');
    }
    this._pendingSourceCommits.delete(id);
    const source = this.deps.document._sources.get(id);
    if (!source) return;
    const registration = sourceRegistration(source);
    const resume = suspendSourcePreviews([source]);
    try {
      if (
        this.deps.document._sources.get(id) !== source ||
        sourceRegistration(source) !== registration
      )
        return;
      if (this.deps.document._activeTransaction)
        throw new Error('Cannot remove a source during an active transaction');
      const renderedLayersBefore = this.deps.layers.getRenderedLayers();

      this.deps.document._sources.delete(id);
      this.releaseBinding(id, source);

      this.deps.layers._layers = this.deps.layers._layers.filter((layer) => layer.source !== id);
      this.deps.layers._filterResolver.clear();
      this.deps.layers._defaultLayersDirty = true;
      this.deps.cache._featureQuery.clear(id);
      this.deps.events.fire('rendercacheclear', { sourceId: id });
      this.deps.cache._invalidateShapeCachesForSources([id]);
      this.deps.document._highlightManager.removeSource(id);
      const renderedLayersAfter = this.deps.layers.getRenderedLayers();
      if (!renderedLayersEqual(renderedLayersBefore, renderedLayersAfter)) {
        this.deps.layers._fireLayerChange('effective', undefined, renderedLayersAfter);
      }

      const selected = this.deps.document._selection.getAll().filter((ref) => ref.source === id);
      if (selected.length > 0) {
        this.deps.selection._fireSelectionChange(this.deps.document._selection.remove(selected));
      }

      this.deps.history._clearHistory();
      this.deps.signals.requestRender();
    } finally {
      resume();
    }
  }

  public getSource(id: string): TopologySource | undefined {
    return this.deps.document._sources.get(id);
  }

  private releaseBinding(id: string, source: MutableTopologySource): void {
    const listener = this._sourceListeners.get(id);
    const releaseFormat = this.formatReleases.get(id);
    this._sourceListeners.delete(id);
    this.formatReleases.delete(id);
    this.detach({ source, listener, releaseFormat });
  }

  dispose(): void {
    for (const [id, source] of this.deps.document._sources) {
      this.reportFailure(() => {
        const resume = suspendSourcePreviews([source]);
        resume();
      });
      this.releaseBinding(id, source);
    }
    for (const release of this.formatReleases.values()) this.reportFailure(release);
    this.formatReleases.clear();
    this._sourceListeners.clear();
    this._pendingSourceCommits.clear();
  }

  constructor(private readonly deps: Dependencies) {}
}
