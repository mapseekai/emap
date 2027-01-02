import type { FeatureId, XY } from '../../domain/data/dataset';
import type { DatasetResolver } from '../../domain/data/replacements';
import type { CancellationSignal } from '../../shared/cancellation-signal';
import { createAbortScope } from '../../shared/abort-scope';
import { awaitWithSignal } from '../../shared/await-with-signal';
import { bindTables } from '../../domain/data/table';
import { validateVectorDataset } from '../../domain/data/validate';
import type { FeatureRef, SnapshotRef, SourceLayerRef } from '../../domain/data/references';
import type { AdvancedEdit } from '../../domain/edit/advanced';
import type {
  Change,
  ChangeKind,
  ChangeSet,
  CommitOutcome,
  MutationService,
  Transaction,
} from '../../domain/edit/changes';
import { EmapError } from '../../shared/emap-error';
import { EditBuffer } from './edit-buffer';
import type { DragSource, VertexChange } from './vertices';
import { detached } from '../data/capture';
import { type Caller, copyCommit } from '../workspace/access';
import {
  type Catalog,
  type CatalogCommit,
  type CatalogState,
  conflict,
  type DatasetState,
  type DatasetWrite,
  type Publication,
  snapshotRef,
} from '../workspace/catalog';
import { LayerRegistry } from '../workspace/layers';
import { applyFeatureChanges, type FeatureChange } from './advanced/features';
import { isTransform } from './advanced/translate';

interface CommitContext {
  readonly lifetime?: AbortSignal;
  readonly resolveDataset?: DatasetResolver;
  readonly author?: string;
  readonly origin?: 'local' | 'remote';
  readonly changeId?: string;
  readonly captureHistory?: boolean;
  readonly signal?: AbortSignal;
  readonly runId?: string;
}

export function requireEditable(state: CatalogState, caller: Caller, ids: Iterable<string>) {
  if (!caller.editing)
    throw new EmapError('ACCESS_DENIED', 'This client cannot edit the workspace');
  for (const id of ids) {
    caller.assertRead(id);
    const record = state.sources.get(id);
    if (!record) throw new EmapError('NOT_FOUND', 'Edit source unavailable');
    if (record.snapshot.type !== 'vector' && record.snapshot.type !== 'table')
      throw new EmapError('READ_ONLY_DATASET', 'Raster and service sources do not accept edits');
    if (
      record.snapshot.config.readOnly ||
      (record.resources && (!record.resources.available || !record.resources.complete))
    ) {
      throw new EmapError('ACCESS_DENIED', 'A source affected by this edit cannot be modified');
    }
  }
}

function checkBase(actual: DatasetState | undefined, expected: SnapshotRef) {
  if (!actual || expected.generation !== actual.generation || expected.revision !== actual.revision)
    conflict();
}

function layerTarget(base: CatalogState, ref: SourceLayerRef) {
  return base.layers.exact(ref.sourceId, ref.dataLayerId).dataset.id;
}
function datasetOf(base: CatalogState, change: Change): string {
  const target = change.target;
  if ('sourceId' in target) return layerTarget(base, target);
  if ('feature' in target) return layerTarget(base, target.feature);
  return target.datasetId;
}

function checkAddress(entry: DatasetState, change: Pick<Change, 'target'>) {
  const target = change.target;
  if (
    'topologyRevision' in target &&
    (target.generation !== entry.generation || target.topologyRevision !== entry.topologyRevision)
  )
    conflict();
  if ('feature' in target) {
    if (
      target.snapshot.datasetId !== entry.datasetId ||
      target.geometryRevision !== entry.geometryRevision
    )
      conflict();
    checkBase(entry, target.snapshot);
  }
}

function isFeature(change: Change): change is FeatureChange {
  return (
    change.type === 'feature.insert' ||
    change.type === 'feature.delete' ||
    change.type === 'feature.replace' ||
    change.type === 'feature.reorder' ||
    isTransform(change)
  );
}

function affectedFeatures(layers: ReadonlyMap<string, EditBuffer>, refs: readonly FeatureRef[]) {
  const seen = new Map<string, Set<FeatureId>>();
  return refs.filter((ref) => {
    const { dataLayerId, featureId } = ref;
    const buffer = layers.get(dataLayerId);
    if (!buffer || buffer.restored.get(dataLayerId)?.has(featureId)) return false;
    let ids = seen.get(dataLayerId);
    if (!ids) seen.set(dataLayerId, (ids = new Set()));
    if (ids.has(featureId)) return false;
    ids.add(featureId);
    return true;
  });
}

interface OpenEdit {
  readonly cancel: AbortController;
  readonly scope: ReturnType<typeof createAbortScope>;
  readonly catalog: Catalog;
  readonly caller: Caller;
  readonly context: CommitContext;
  readonly base: CatalogState;
  readonly lease: AbortSignal;
}

type Interruption = 'SERVICE_DISPOSED' | 'ACCESS_DENIED' | 'CANCELLED';

function interrupted({ caller, context, lease }: OpenEdit): Interruption | undefined {
  if (!caller.active || context.lifetime?.aborted) return 'SERVICE_DISPOSED';
  if (lease.aborted) return 'ACCESS_DENIED';
  if (context.signal?.aborted) return 'CANCELLED';
}

// Custom handles must stage through their own transaction.
const dragTransactions = new WeakMap<
  Transaction,
  { stage: Transaction['stage']; edit: EditTransaction }
>();

export function prepareVertexMove(
  transaction: Transaction,
  source: DragSource,
  snapshot: SnapshotRef,
) {
  const binding = dragTransactions.get(transaction);
  if (!binding || binding.stage !== transaction.stage) return;
  dragTransactions.delete(transaction);
  return binding.edit.prepareMove(source, snapshot);
}

class EditTransaction implements Transaction {
  readonly id = crypto.randomUUID();
  readonly #buffers = new Map<string, EditBuffer>();
  readonly #features: FeatureRef[] = [];
  #state: OpenEdit | Interruption | 'STALE_REFERENCE';
  readonly #release = new Map<string, () => void>();
  readonly #columns: Array<() => void> = [];
  readonly #expected?: Set<string>;
  #writing = false;
  #publishing = false;
  #prepared?: CatalogCommit;
  #all = false;
  constructor(
    catalog: Catalog,
    caller: Caller,
    context: CommitContext,
    base?: readonly SnapshotRef[],
  ) {
    caller.checkpoint();
    const snapshot = catalog.state;
    if (base) {
      this.#expected = new Set();
      for (const ref of base) {
        checkBase(snapshot.datasets.get(ref.datasetId), ref);
        this.#expected.add(ref.datasetId);
      }
    }
    const lease = caller.signal;
    const cancel = new AbortController();
    const scope = createAbortScope([lease, context.lifetime, context.signal, cancel.signal]);
    this.#state = { catalog, caller, context, base: snapshot, lease, scope, cancel };
    scope.signal.addEventListener('abort', this.rollback, { once: true });
    if (scope.signal.aborted) this.rollback();
  }

  // Keep the public handle outside the service binding's closure so a closed transaction
  // cannot retain its workspace or the host's authorization callback.
  handle(managed: boolean): Transaction {
    const stage = (change: Change) => this.stage(change);
    const handle: Transaction = {
      id: this.id,
      stage,
      getProperties: (ref) => this.getProperties(ref),
      rollback: this.rollback,
      commit: () =>
        managed
          ? Promise.reject(
              new EmapError(
                'INVALID_INPUT',
                'The callback transaction commits on successful return',
              ),
            )
          : this.commit(),
    };
    if (!managed) dragTransactions.set(handle, { stage, edit: this });
    return handle;
  }

  private check(): OpenEdit {
    const state = this.#state;
    if (typeof state === 'string') throw new EmapError(state, 'Transaction closed');
    const reason = interrupted(state);
    if (reason) throw new EmapError(reason, 'Transaction interrupted');
    return state;
  }
  private include(ids: readonly string[]) {
    const { base, caller, catalog } = this.check();
    requireEditable(base, caller, ids);
    for (const id of ids) {
      if (!this.#release.has(id)) {
        this.#release.set(id, catalog.retain([id], 'transaction'));
      }
    }
  }
  private current(id: string): EditBuffer {
    let buffer = this.#buffers.get(id);
    if (!buffer) {
      const slot = this.check().base.datasets.get(id);
      if (!slot || (this.#expected && !this.#expected.has(id))) conflict();
      buffer = new EditBuffer(slot.dataset, (...columns) => {
        const allocation = this.check().catalog.memory.copyColumns(columns);
        this.#columns.push(allocation.release);
        return allocation.columns;
      });
      this.#buffers.set(id, buffer);
    }
    return buffer;
  }
  getProperties(ref: FeatureRef) {
    const { base, caller } = this.check();
    caller.assertRead(ref.sourceId);
    const dataset = this.current(layerTarget(base, ref)).dataset;
    const { layer, row } = new LayerRegistry([dataset]).row(ref);
    return structuredClone(layer.data?.getRecordAt(row) ?? {});
  }
  prepareMove(source: DragSource, snapshot: SnapshotRef) {
    const { base, catalog } = this.check();
    const target = detached(source.target);
    const arcs = source.dataset.arcs;
    if (!arcs || 'feature' in target || 'sourceId' in target || 'endpointId' in target) return;
    const id = snapshot.datasetId;
    const slot = base.datasets.get(id);
    checkBase(slot, snapshot);
    if (!slot || slot.dataset !== source.dataset || target.datasetId !== id) conflict();
    checkAddress(slot, { target });
    const buffer = this.current(id);
    return (coordinate: XY) => {
      this.check();
      if (catalog.state.datasets.get(id) !== slot || buffer.dataset !== slot.dataset) conflict();
      const change = { type: 'vertex.move' as const, target, coordinate };
      this.stageVertex(slot, buffer, change, undefined, source);
      const plan = this.publication(this.#buffers, this.#features);
      if (!plan) return;
      const commit = catalog.prepare(plan);
      catalog.prepareVertexMove(commit, id);
      this.#prepared = commit;
      return commit;
    };
  }

  private stageVertex(
    slot: DatasetState,
    buffer: EditBuffer,
    change: VertexChange,
    batches?: Set<EditBuffer>,
    source?: DragSource,
  ) {
    const { base, caller, catalog } = this.check();
    const { target } = change;
    const { dataset } = buffer;
    if (buffer.changes.has('topology')) conflict();
    if (
      'feature' in target &&
      buffer.replacedPoints.get(target.feature.dataLayerId)?.has(target.feature.featureId)
    )
      conflict();
    if (batches && !batches.has(buffer)) {
      batches.add(buffer);
      buffer.vertices.beginBatch({ memory: catalog.memory, releases: this.#columns });
    }
    const result = buffer.vertices.apply(
      dataset,
      change,
      (features) => {
        requireEditable(
          base,
          caller,
          features.map((feature) => feature.sourceId),
        );
      },
      (x, y) => {
        const nearby = catalog.index(slot.dataset).endpointCandidates(x, y);
        if (dataset === slot.dataset) return nearby;
        const arcs = Array.isArray(nearby) ? nearby : [...nearby.keys()];
        for (const arc of buffer.arcs) arcs.push(arc);
        return arcs;
      },
      source,
    );
    if (!result) return;
    this.include(result.affected.map((feature) => feature.sourceId));
    for (const feature of result.affected) this.#features.push(feature);
    buffer.dataset = result.dataset;
    buffer.record(
      result.affected.map((feature) => feature.dataLayerId),
      result.topology ? ['geometry', 'topology'] : ['geometry'],
      result.spatial,
    );
    return result.affected;
  }

  stage(change: Change) {
    return this.stageAll([change]);
  }
  async stageAll(input: readonly Change[]) {
    const { base, caller, catalog, context, scope } = this.check();
    if (this.#writing)
      throw new EmapError('RESOURCE_IN_USE', 'Await the current transaction step first');
    this.#writing = true;
    try {
      const changes = detached(input);
      const resizing = changes.some(
        (change) => change.type === 'vertex.insert' || change.type === 'vertex.delete',
      );
      const batches = new Set<EditBuffer>();
      for (let i = 0; i < changes.length; i++) {
        const change = changes[i];
        const { target } = change;
        if ('sourceId' in target) requireEditable(base, caller, [target.sourceId]);
        const id = datasetOf(base, change);
        const buffer = this.current(id);
        const slot = base.datasets.get(id);
        if (!slot) conflict();
        checkAddress(slot, change);
        if (
          isFeature(change) ||
          change.type === 'layer.delete' ||
          change.type === 'dataset.replace'
        ) {
          if (batches.delete(buffer)) buffer.finishVertices();
        }
        const { dataset } = buffer;
        if (isFeature(change)) {
          const group = [change];
          while (i + 1 < changes.length) {
            const next = changes[i + 1];
            if (!isFeature(next) || datasetOf(base, next) !== id) break;
            requireEditable(base, caller, [next.target.sourceId]);
            group.push(next);
            i++;
          }
          const staged = catalog.withFeatureFloor(dataset);
          const output = await applyFeatureChanges(staged, group, scope.signal, catalog.adapters);
          this.check();
          if (output.dataset === staged) continue;
          const writes = group.every(isTransform)
            ? output.affected
            : group.map((item) => item.target);
          this.include(writes.map((item) => item.sourceId));
          buffer.dataset = output.dataset;
          for (const feature of output.affected) this.#features.push(feature);
          for (const item of group)
            if (item.type === 'feature.replace') {
              const { dataLayerId, featureId } = item.target;
              let keys = buffer.replacedPoints.get(dataLayerId);
              if (!keys) buffer.replacedPoints.set(dataLayerId, (keys = new Set()));
              keys.add(featureId);
            }
          const touched = writes.map((item) => item.dataLayerId);
          buffer.record(touched, output.changed, undefined, group.length);
          if (output.changed.includes('geometry')) buffer.moved(output.affected);
          continue;
        }
        switch (change.type) {
          case 'vertex.move':
          case 'node.move':
          case 'vertex.insert':
          case 'vertex.delete': {
            this.stageVertex(slot, buffer, change, resizing ? batches : undefined);
            break;
          }
          case 'layer.delete': {
            const { sourceId, dataLayerId } = change.target;
            const registry = new LayerRegistry([dataset]);
            const { layer } = registry.exact(sourceId, dataLayerId);
            if (registry.list(sourceId).length === 1)
              throw new EmapError('INVALID_INPUT', 'Remove the source to delete its last layer');
            this.include([sourceId]);
            this.#all = true;
            buffer.dataset = {
              ...dataset,
              layers: dataset.layers.filter((value) => value !== layer),
            };
            const kinds: ChangeKind[] = ['metadata', 'rows', 'schema'];
            if (layer.shapes) kinds.push('geometry');
            if (layer.geometry_type === 'polygon' || layer.geometry_type === 'polyline')
              kinds.push('topology');
            buffer.record([layer.id], kinds);
            break;
          }
          case 'layer.rename':
          case 'field.add':
          case 'field.remove':
          case 'field.rename':
          case 'attribute.update':
          case 'attribute.column': {
            const { sourceId, dataLayerId } = change.target;
            const { layer } = new LayerRegistry([dataset]).exact(sourceId, dataLayerId);
            const result = buffer.attributes.apply(layer, change);
            if (!result) continue;
            this.include([sourceId]);
            for (const feature of result.features) this.#features.push(feature);
            this.#all ||= result.schema || result.metadata;
            buffer.dataset = {
              ...dataset,
              layers: dataset.layers.map((current) => (current === layer ? result.layer : current)),
            };
            buffer.record(
              [layer.id],
              result.metadata
                ? ['metadata']
                : result.schema
                  ? ['attributes', 'schema']
                  : ['attributes'],
            );
            break;
          }
          case 'dataset.replace': {
            const owners = [...new Set(dataset.layers.map((layer) => layer.sourceId))];
            this.include(owners);
            await awaitWithSignal(caller.require('edit', owners, 'dataset.replace'), scope.signal);
            this.check();
            const { resolveReplacement } = await import('../data/replacements');
            this.check();
            buffer.dataset = await resolveReplacement(
              catalog.withFeatureFloor(dataset),
              change.asset,
              context.resolveDataset,
              scope.signal,
            );
            this.check();
            buffer.replace = true;
            this.#all = true;
            buffer.record(
              dataset.layers.map((layer) => layer.id),
              ['rows', 'attributes', 'schema', 'geometry', 'topology'],
            );
            break;
          }
          default:
            throw new EmapError('INVALID_INPUT', 'Unknown change type');
        }
      }
      for (const buffer of batches) buffer.finishVertices();
    } catch (error) {
      if (scope.signal.aborted) this.check();
      this.rollback();
      throw error;
    } finally {
      this.#writing = false;
    }
  }

  private publication(
    buffers: ReadonlyMap<string, EditBuffer>,
    features: readonly FeatureRef[],
  ): Publication | undefined {
    const { base, context, caller } = this.check();
    const datasets = new Map<string, DatasetWrite>();
    const sources = new Set<string>();
    const layers = new Map<string, EditBuffer>();
    for (const [id, buffer] of buffers) {
      const write = buffer.write();
      if (!write) continue;
      datasets.set(id, write);
      for (const layer of base.datasets.get(id)!.dataset.layers) {
        if (!buffer.layers.has(layer.id)) continue;
        sources.add(layer.sourceId);
        layers.set(layer.id, buffer);
      }
    }
    if (!datasets.size) return;
    const sourceIds = [...sources];
    const { origin = 'local', runId, author, captureHistory, changeId } = context;
    return {
      base,
      sourceIds,
      origin,
      datasets,
      runId,
      author,
      changeId,
      captureHistory,
      transactionId: this.id,
      initiator: caller.initiator,
      features: this.#all ? undefined : affectedFeatures(layers, features),
      reads: [...(this.#expected ?? buffers.keys())],
    };
  }

  async commit(): Promise<CommitOutcome> {
    const { caller, catalog, scope } = this.check();
    if (this.#writing)
      throw new EmapError('RESOURCE_IN_USE', 'The transaction is still preparing changes');
    this.#writing = true;
    try {
      const plan = this.#prepared?.publication ?? this.publication(this.#buffers, this.#features);
      if (!plan) return { changed: false };
      const { sourceIds } = plan;
      if (!this.#prepared && catalog.adapters?.tables) {
        for (const write of plan.datasets.values()) {
          if (
            write &&
            (write.replace ||
              write.changed.includes('attributes') ||
              write.changed.includes('rows'))
          ) {
            await bindTables(write.dataset.layers, catalog.adapters.tables, scope.signal);
            this.check();
          }
        }
      }
      await caller.require('edit', sourceIds, 'mutation.apply', scope.signal);
      this.check();
      requireEditable(catalog.state, caller, sourceIds);
      // Synchronous commit notifications cancel the active tool, including its own drag.
      this.#publishing = true;
      const result = catalog.publish(plan, this.#prepared);
      return { changed: true, result: copyCommit(result) };
    } catch (error) {
      if (scope.signal.aborted) this.check();
      throw error;
    } finally {
      this.#publishing = false;
      this.#writing = false;
      this.rollback();
    }
  }
  readonly rollback = () => {
    if (this.#publishing || typeof this.#state === 'string') return;
    const { scope, cancel } = this.#state;
    this.#state = interrupted(this.#state) ?? (this.#writing ? 'CANCELLED' : 'STALE_REFERENCE');
    this.#prepared = undefined;
    this.#features.length = 0;
    this.#expected?.clear();
    scope.signal.removeEventListener('abort', this.rollback);
    for (const release of this.#release.values()) release();
    this.#release.clear();
    for (const release of this.#columns) release();
    this.#columns.length = 0;
    this.#buffers.clear();
    if (this.#writing && !scope.signal.aborted) cancel.abort();
    scope.dispose();
  };
}

export class MutationCoordinator {
  readonly #lifetime = new AbortController();
  constructor(
    readonly catalog: Catalog,
    private readonly resolveDataset?: DatasetResolver,
  ) {}
  dispose() {
    this.#lifetime.abort();
  }
  private start(caller: Caller, context: CommitContext = {}, base?: readonly SnapshotRef[]) {
    return new EditTransaction(
      this.catalog,
      caller,
      { ...context, lifetime: this.#lifetime.signal, resolveDataset: this.resolveDataset },
      base,
    );
  }
  publish(caller: Caller, plan: Publication, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.#lifetime.signal.aborted)
      throw new EmapError('SERVICE_DISPOSED', 'The mutation plugin was unloaded');
    caller.checkpoint();
    if (plan.origin !== 'local' || !plan.runId)
      throw new EmapError('INVALID_INPUT', 'An analysis publication needs a run identity');
    const edits = plan.sourceIds.filter((id) => plan.base.sources.has(id));
    if (edits.length) requireEditable(this.catalog.state, caller, edits);
    if (plan.sources && caller.options.readOnly)
      throw new EmapError('ACCESS_DENIED', 'Source creation is unavailable');
    for (const value of plan.datasets.values()) if (value) validateVectorDataset(value.dataset);
    return copyCommit(this.catalog.publish({ ...plan, initiator: caller.initiator }));
  }
  bind(caller: Caller): MutationService {
    return {
      snapshot: (ref) => this.snapshot(caller, ref),
      apply: (request) => this.apply(caller, request),
      begin: () => this.start(caller).handle(false),
      transaction: async (work) => {
        const tx = this.start(caller);
        try {
          const outcome = await work(tx.handle(true));
          if (outcome?.ok === false) throw outcome.error;
          return await tx.commit();
        } finally {
          tx.rollback();
        }
      },
      advanced: (input, signal) => this.advanced(caller, input, signal),
    };
  }
  snapshot(caller: Caller, ref: SourceLayerRef) {
    caller.assertRead(ref.sourceId);
    const state = this.catalog.state;
    const entry = state.datasets.get(layerTarget(state, ref));
    if (!entry) conflict();
    return snapshotRef(entry);
  }
  async apply(
    caller: Caller,
    request: ChangeSet,
    context: CommitContext = {},
  ): Promise<CommitOutcome> {
    const tx = this.start(caller, context, request.base);
    try {
      await tx.stageAll(request.changes);
      return await tx.commit();
    } finally {
      tx.rollback();
    }
  }
  async advanced(
    caller: Caller,
    request: AdvancedEdit,
    cancel?: CancellationSignal,
  ): Promise<CommitOutcome> {
    const input = structuredClone(request);
    const { target } = input;
    const state = this.catalog.state;
    const lease = caller.signal;
    requireEditable(state, caller, [target.sourceId]);
    const { dataset, layer } = state.layers.exact(target.sourceId, target.dataLayerId);
    const base = [this.snapshot(caller, target)];
    const scope = createAbortScope([lease, cancel]);
    try {
      const { planAdvancedEdit } = await import('./advanced');
      const changes = await planAdvancedEdit(
        dataset,
        layer,
        input,
        scope.signal,
        this.catalog.adapters,
      );
      caller.checkpoint(lease);
      scope.signal.throwIfAborted();
      return await this.apply(caller, { changes, base }, { signal: scope.signal });
    } finally {
      scope.dispose();
    }
  }
}
