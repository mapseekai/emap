import type { DataAdapters } from '../../domain/data/adapters';
import type { DataLayer, VectorDataset } from '../../domain/data/dataset';
import type {
  DataRevision,
  FeatureRef,
  LayerRevision,
  Lease,
  MapLayerRef,
  SnapshotRef,
} from '../../domain/data/references';
import type { ChangeKind, CommitResult, DatasetImpact } from '../../domain/edit/changes';
import { type CRS, equalsCRS } from '../../domain/geo/crs/crs';
import type { RasterLeasePool } from '../../domain/raster/dataset';
import type { SourceSnapshot } from '../../domain/snapshots/workspace';
import { EmapError } from '../../shared/emap-error';
import { EventDispatcher } from '../../shared/events';
import { ComputeMemory } from '../compute/memory';
import { ResourceScheduler } from './resource-scheduler';
import type { ResourceLease } from '../connections/pool';
import {
  DatasetSpatialIndex,
  type PreparedMove,
  type SpatialChanges,
  type SpatialOptions,
  type SpatialRebuild,
} from '../query/spatial/dataset-index';
import type { TargetDirectory } from './import/targets';
import { retainTopology } from '../query/spatial/incidence';
import { extentOf } from './bounds';
import { LayerRegistry } from './layers';

export interface SourceRecord {
  readonly importer?: symbol;
  readonly snapshot: SourceSnapshot;
  readonly generation: string;
  readonly contentRevision?: number;
  readonly saved?: { readonly requestId: string; readonly version: SnapshotRef };
  readonly resources?: ResourceLease;
  readonly rasterDatasetId?: string;
  readonly raster?: RasterLeasePool;
  readonly rasterInput?: unknown;
}
export interface DatasetState extends DataRevision {
  readonly dataset: VectorDataset;
  readonly isDefault: boolean;
  readonly layers: ReadonlyMap<string, LayerRevision>;
}
export interface CatalogState {
  readonly crs?: CRS;
  readonly directoryRevision: number;
  readonly sources: ReadonlyMap<string, SourceRecord>;
  readonly datasets: ReadonlyMap<string, DatasetState>;
  readonly layers: LayerRegistry;
}
export interface DatasetWrite {
  readonly dataset: VectorDataset;
  readonly isDefault?: boolean;
  readonly replace?: boolean;
  readonly changed: readonly ChangeKind[];
  readonly layers?: ReadonlyMap<string, readonly ChangeKind[]>;
  readonly spatial?: SpatialChanges;
}
export interface Publication {
  readonly base: CatalogState;
  readonly initiator?: symbol;
  readonly origin: CommitResult['origin'];
  readonly transactionId?: string;
  readonly runId?: string;
  readonly sourceIds: readonly string[];
  readonly features?: readonly FeatureRef[];
  readonly reads?: readonly string[];
  readonly sources?: ReadonlyMap<string, SourceRecord | undefined>;
  readonly datasets: ReadonlyMap<string, DatasetWrite | undefined>;
  readonly crs?: CRS | null;
  readonly detach?: readonly MapLayerRef[];
  readonly contentChanged?: boolean;
  readonly dirtySourceIds?: readonly string[];
  readonly captureHistory?: boolean;
  readonly changeId?: string;
  readonly author?: string;
}
export interface CatalogCommit {
  readonly before: CatalogState;
  readonly after: CatalogState;
  readonly receipt: CommitResult;
  readonly publication: Publication;
}

type PrepareCommit = (change: CatalogCommit) => (() => void) | undefined;
type Pin = { kind: 'task' | 'history' | 'read'; id: string };
interface BlockerOptions {
  readonly instanceId?: string;
  readonly ignoreHistory?: boolean;
  readonly includeDisplays?: boolean;
}

export interface DisplayBinding {
  references(sourceId: string, dataLayerId?: string): readonly MapLayerRef[];
  detach(layers: readonly MapLayerRef[]): void;
}

function increment(current: number, changed: boolean) {
  if (!changed) return current;
  if (!Number.isSafeInteger(current + 1))
    throw new EmapError('RESOURCE_LIMIT', 'Revision space exhausted');
  return current + 1;
}
type RetiredLayers = WeakMap<DataLayer, { generation: string; revision: LayerRevision }>;
function nextDataset(
  write: DatasetWrite,
  old: DatasetState | undefined,
  retired: RetiredLayers,
): DatasetState {
  const previous = write.replace ? undefined : old;
  const { dataset, changed } = write;
  const topology = changed.includes('topology');
  const layers = new Map<string, LayerRevision>();
  for (const layer of dataset.layers) {
    const prior = retired.get(layer);
    const last =
      previous?.layers.get(layer.id) ??
      (prior && prior.generation === previous?.generation ? prior.revision : undefined);
    const local = write.layers ? (write.layers.get(layer.id) ?? []) : changed;
    layers.set(
      layer.id,
      last
        ? {
            rowRevision: increment(last.rowRevision, local.includes('rows')),
            attributeRevision: increment(
              last.attributeRevision,
              local.includes('attributes') || local.includes('schema'),
            ),
            schemaRevision: increment(last.schemaRevision, local.includes('schema')),
          }
        : { rowRevision: 0, attributeRevision: 0, schemaRevision: 0 },
    );
  }
  return {
    dataset,
    datasetId: dataset.id,
    layers,
    isDefault: write.isDefault ?? previous?.isDefault ?? false,
    generation: previous?.generation ?? crypto.randomUUID(),
    revision: increment(previous?.revision ?? 0, true),
    geometryRevision: increment(
      previous?.geometryRevision ?? 0,
      topology || changed.includes('geometry'),
    ),
    topologyRevision: increment(previous?.topologyRevision ?? 0, topology),
  };
}

export function snapshotRef({ datasetId, generation, revision }: SnapshotRef): SnapshotRef {
  return { datasetId, generation, revision };
}

export function conflict(): never {
  throw new EmapError('VERSION_CONFLICT', 'The workspace changed while the request was in flight');
}

function validateDirectory(
  sources: ReadonlyMap<string, SourceRecord>,
  datasets: ReadonlyMap<string, DatasetState>,
  layers: LayerRegistry,
) {
  const defaults: CRS[] = [];
  for (const [id, slot] of datasets) {
    if (slot.dataset.id !== id || !slot.dataset.layers.length)
      throw new EmapError('INVALID_INPUT', 'Invalid dataset registration');
    for (const layer of slot.dataset.layers) {
      const type = sources.get(layer.sourceId)?.snapshot.type;
      if (type !== 'vector' && !(type === 'table' && layer.geometry_type === 'table'))
        throw new EmapError('INVALID_INPUT', 'Layer has no matching native source');
    }
    if (slot.isDefault) {
      const crs = slot.dataset.info.crs;
      if (!crs || crs.type === 'unknown' || defaults.some((candidate) => equalsCRS(crs, candidate)))
        throw new EmapError('CRS_CONFLICT', 'Expected one default target per known CRS');
      defaults.push(crs);
    }
  }
  for (const [id, source] of sources) {
    const { type } = source.snapshot;
    if (
      source.snapshot.id !== id ||
      ((type === 'vector' || type === 'table') && !layers.list(id).length)
    )
      throw new EmapError('INVALID_INPUT', 'Incomplete source registration');
  }
}

function spatialImpact(
  id: string,
  left: DatasetState | undefined,
  right: DatasetState | undefined,
  write: DatasetWrite | undefined,
  affected: ReadonlySet<string>,
): DatasetImpact {
  const spatial =
    !left ||
    !right ||
    write?.replace ||
    write?.changed.some((kind) => kind === 'geometry' || kind === 'topology' || kind === 'rows');
  if (!spatial) return { datasetId: id };
  const rows = write?.spatial?.rows;
  let fullRefresh = false;
  function describe(slot?: DatasetState) {
    if (!slot) return;
    const { dataset, generation } = slot;
    const layers = dataset.layers
      .filter((layer) => affected.has(layer.id) && layer.shapes)
      .map((layer) => ({ layer, dataset }));
    if (!layers.length) return;
    const crs = dataset.info.crs;
    const bounds = extentOf(layers, rows?.size ? rows : undefined);
    if (!crs || crs.type === 'unknown' || !bounds) {
      fullRefresh = true;
      return;
    }
    return { generation, crs: structuredClone(crs), bounds };
  }
  const before = describe(left);
  const after = describe(right);
  return {
    datasetId: id,
    ...(before && { before }),
    ...(after && { after }),
    ...(fullRefresh ? { fullRefresh: true } : {}),
  };
}

function receipt(plan: Publication, before: CatalogState, after: CatalogState): CommitResult {
  const previous: SnapshotRef[] = [];
  const next: SnapshotRef[] = [];
  const datasets: DatasetImpact[] = [];
  const changed = new Set<ChangeKind>();
  const layerIds = new Set<string>();
  for (const [id, write] of plan.datasets) {
    const left = before.datasets.get(id);
    const right = after.datasets.get(id);
    if (left) previous.push(snapshotRef(left));
    if (right) next.push(snapshotRef(right));
    for (const kind of write?.changed ?? ['metadata', 'rows', 'geometry']) changed.add(kind);
    const affected = new Set(
      write?.layers?.keys() ?? [...(left?.layers.keys() ?? []), ...(right?.layers.keys() ?? [])],
    );
    for (const layer of affected) layerIds.add(layer);
    datasets.push(spatialImpact(id, left, right, write, affected));
  }
  if (plan.sources) changed.add('metadata');
  return {
    commitId: crypto.randomUUID(),
    transactionId: plan.transactionId,
    runId: plan.runId,
    origin: plan.origin,
    before: previous,
    after: next,
    impact: {
      sourceIds: [...new Set(plan.sourceIds)],
      dataLayerIds: [...layerIds],
      features: plan.features ?? 'all-in-affected-layers',
      changed: [...changed],
      datasets,
    },
  };
}

export class Catalog extends EventDispatcher {
  readonly resources: ResourceScheduler;
  #state: CatalogState;
  #closed = false;
  #publishing = false;
  #prepareCommit?: PrepareCommit;
  #previewVertex?: (commit: CatalogCommit) => void;
  #validateCommit?: (commit: CatalogCommit) => void;
  readonly #moves = new WeakMap<CatalogCommit, PreparedMove>();
  readonly #indices = new Map<string, DatasetSpatialIndex>();
  readonly #highWater = new Map<string, Map<string, number>>();
  readonly #retired: RetiredLayers = new WeakMap();
  readonly #historyPins = new Map<string, Set<Pin>>();
  readonly #pins = new Map<string, Set<Pin>>();
  readonly #columnLeases = new Map<string, () => void>();
  readonly #displays = new Set<DisplayBinding>();
  #notifying?: CatalogCommit;
  constructor(
    crs?: CRS,
    private readonly spatial?: SpatialOptions & { rebuild?: SpatialRebuild },
    readonly adapters?: DataAdapters,
    readonly memory = new ComputeMemory(512 * 1024 ** 2),
  ) {
    super();
    this.resources = new ResourceScheduler(memory.limit);
    this.#state = {
      crs,
      directoryRevision: 0,
      sources: new Map(),
      datasets: new Map(),
      layers: new LayerRegistry([]),
    };
  }
  get state() {
    if (this.#closed) throw new EmapError('SERVICE_DISPOSED', 'Catalog closed');
    return this.#state;
  }
  withFeatureFloor(dataset: VectorDataset): VectorDataset {
    if (!this.#highWater.size) return dataset;
    let changed = false;
    const layers = dataset.layers.map((layer) => {
      const minimum = this.#highWater.get(layer.sourceId)?.get(layer.id);
      const high = layer.metadata?.featureIdHighWater;
      if (minimum === undefined || (typeof high === 'number' && high >= minimum)) return layer;
      changed = true;
      return { ...layer, metadata: { ...layer.metadata, featureIdHighWater: minimum } };
    });
    return changed ? { ...dataset, layers } : dataset;
  }
  directory(state = this.state): TargetDirectory {
    return {
      crs: state.crs,
      reserved: new Set(state.sources.keys()),
      datasets: [...state.datasets.values()].map(({ dataset, isDefault }) => ({
        id: dataset.id,
        crs: dataset.info.crs,
        isDefault,
        sourceIds: [...new Set(dataset.layers.map((layer) => layer.sourceId))],
      })),
    };
  }
  index(dataset: VectorDataset) {
    if (this.state.datasets.get(dataset.id)?.dataset !== dataset) conflict();
    let value = this.#indices.get(dataset.id);
    if (!value) {
      value = new DatasetSpatialIndex(dataset, { ...this.spatial, memory: this.memory });
      this.#indices.set(dataset.id, value);
    }
    return value;
  }
  registerJournal(prepare: PrepareCommit, previewVertex?: (commit: CatalogCommit) => void) {
    if (this.#prepareCommit) throw new EmapError('RESOURCE_IN_USE', 'A journal is already active');
    this.#prepareCommit = prepare;
    this.#previewVertex = previewVertex;
    return () => {
      if (this.#prepareCommit !== prepare) return;
      this.#prepareCommit = undefined;
      this.#previewVertex = undefined;
    };
  }
  registerValidation(validate: (commit: CatalogCommit) => void) {
    if (this.#validateCommit)
      throw new EmapError('RESOURCE_IN_USE', 'Validation is already installed');
    this.#validateCommit = validate;
    return () => {
      if (this.#validateCommit === validate) this.#validateCommit = undefined;
    };
  }
  pin(ids: readonly string[], reason: string, kind: 'read' | 'task' = 'read'): Lease<CatalogState> {
    const value = this.state;
    const release = this.memory.pinDatasets(
      'source',
      ids.flatMap((id) => value.layers.list(id).map((item) => item.dataset)),
    );
    const drop = this.hold(this.#pins, ids, { kind, id: reason });
    return {
      value,
      release() {
        drop();
        release();
      },
    };
  }
  retain(ids: readonly string[], reason: string, kind: 'read' | 'task' = 'task') {
    return this.hold(this.#pins, ids, { kind, id: reason });
  }
  notifying(commitId: string) {
    if (!this.#notifying || this.#notifying.receipt.commitId !== commitId)
      throw new EmapError('STALE_REFERENCE', 'The commit notification has ended');
    return this.#notifying;
  }
  retainHistory(ids: readonly string[], id: string) {
    return this.hold(this.#historyPins, ids, { kind: 'history', id });
  }
  accessIds() {
    return [...new Set([...this.state.sources.keys(), ...this.#historyPins.keys()])];
  }
  private pruneFloors(id: string) {
    if (this.#historyPins.has(id)) return;
    const floor = this.#highWater.get(id);
    if (!floor) return;
    for (const layer of floor.keys()) if (!this.#state.layers.owns(id, layer)) floor.delete(layer);
    if (!floor.size) this.#highWater.delete(id);
  }
  private hold(store: Map<string, Set<Pin>>, ids: readonly string[], ticket: Pin) {
    if (this.#closed) throw new EmapError('SERVICE_DISPOSED', 'Catalog closed');
    const unique = new Set(ids);
    for (const id of unique) {
      let tickets = store.get(id);
      if (!tickets) store.set(id, (tickets = new Set()));
      tickets.add(ticket);
    }
    return () => {
      for (const id of unique) {
        const pins = store.get(id);
        if (pins?.delete(ticket) && !pins.size) {
          store.delete(id);
          if (store === this.#historyPins) this.pruneFloors(id);
        }
      }
    };
  }
  blockers(id: string, options: BlockerOptions = {}) {
    const maps = this.references(id).map((ref) =>
      options.instanceId && ref.instanceId !== options.instanceId
        ? { kind: 'map' }
        : { kind: 'map', ...ref },
    );
    const history = options.ignoreHistory ? [] : (this.#historyPins.get(id) ?? []);
    const pins = [...history, ...(this.#pins.get(id) ?? [])];
    return [...maps, ...pins.map((pin) => (options.instanceId ? { kind: pin.kind } : { ...pin }))];
  }
  assertUnused(id: string, options: BlockerOptions = {}) {
    if (
      !options.includeDisplays &&
      !this.#pins.has(id) &&
      (options.ignoreHistory || !this.#historyPins.has(id))
    )
      return;
    const blockers = this.blockers(id, options);
    if (blockers.length)
      throw new EmapError('RESOURCE_IN_USE', 'Source still has active references', {
        sourceId: id,
        blockers,
      });
  }
  bind(display: DisplayBinding) {
    this.#displays.add(display);
    return () => {
      this.#displays.delete(display);
    };
  }
  get hasDisplays() {
    return this.#displays.size > 0;
  }
  references(id: string, dataLayerId?: string): MapLayerRef[] {
    return [...this.#displays].flatMap((display) => display.references(id, dataLayerId));
  }

  // Derive only the next immutable state. Display checks, policy hooks and history
  // must run against the live workspace during publication.
  prepare(plan: Publication): CatalogCommit {
    const before = this.state;
    const sources = new Map(before.sources);
    for (const [id, source] of plan.sources ?? []) {
      if (source) sources.set(id, source);
      else sources.delete(id);
    }
    const business = plan.origin !== 'system' && plan.origin !== 'restore';
    if (business || plan.contentChanged) {
      for (const id of new Set(plan.dirtySourceIds ?? plan.sourceIds)) {
        const source = sources.get(id);
        if (!source) continue;
        const snapshot = business
          ? { ...source.snapshot, pendingWriteBack: true }
          : source.snapshot;
        sources.set(id, {
          ...source,
          snapshot,
          contentRevision: increment(source.contentRevision ?? 0, true),
        });
      }
    }
    const datasets = new Map(before.datasets);
    for (const [id, update] of plan.datasets) {
      if (update) {
        this.adapters?.tables?.install(update.dataset.layers);
        datasets.set(id, nextDataset(update, datasets.get(id), this.#retired));
      } else datasets.delete(id);
    }
    const layers = new LayerRegistry([...datasets.values()].map((slot) => slot.dataset));
    validateDirectory(sources, datasets, layers);
    const after: CatalogState = {
      crs:
        plan.crs === null
          ? undefined
          : plan.origin === 'restore'
            ? plan.crs
            : (plan.crs ?? before.crs),
      directoryRevision: increment(
        before.directoryRevision,
        !!plan.sources || plan.crs !== undefined,
      ),
      sources,
      datasets,
      layers,
    };
    const result = receipt(plan, before, after);
    return { before, after, publication: plan, receipt: result };
  }

  prepareVertexMove(commit: CatalogCommit, id: string) {
    if (commit.before !== this.#state) return;
    this.#previewVertex?.(commit);
    const index = this.#indices.get(id);
    const write = commit.publication.datasets.get(id);
    if (
      !index ||
      !write ||
      write.replace ||
      commit.before.datasets.get(id)?.dataset !== index.dataset
    )
      return;
    const patch = index.prepareMove(write.dataset, write.spatial);
    if (patch) this.#moves.set(commit, patch);
  }
  publish(plan: Publication, ready?: CatalogCommit): CommitResult {
    const before = this.state;
    if (this.#publishing) conflict();
    if (plan.sources && before.directoryRevision !== plan.base.directoryRevision) conflict();
    for (const id of [...plan.datasets.keys(), ...(plan.reads ?? [])]) {
      if (plan.base.datasets.get(id) !== before.datasets.get(id)) conflict();
    }
    for (const id of plan.sourceIds) {
      if (plan.base.sources.get(id) !== before.sources.get(id)) conflict();
    }
    const commit =
      ready?.before === before && ready.publication === plan ? ready : this.prepare(plan);
    const { after, receipt: result } = commit;
    const { layers } = after;
    if (this.hasDisplays)
      for (const id of plan.datasets.keys()) {
        for (const layer of before.datasets.get(id)?.dataset.layers ?? []) {
          if (layers.owns(layer.sourceId, layer.id)) continue;
          const bound = this.references(layer.sourceId, layer.id);
          if (
            bound.some(
              (ref) =>
                !plan.detach?.some(
                  (other) => ref.instanceId === other.instanceId && ref.layerId === other.layerId,
                ),
            )
          ) {
            throw new EmapError('RESOURCE_IN_USE', 'A display still refers to the native layer');
          }
        }
      }
    if (this.#validateCommit) {
      this.#publishing = true;
      try {
        this.#validateCommit(commit);
      } finally {
        this.#publishing = false;
      }
    }
    const nextLeases = new Map<string, () => void>();
    let committed: (() => void) | undefined;
    try {
      for (const [id, write] of plan.datasets) {
        if (!write) continue;
        nextLeases.set(id, this.memory.pinDatasets('source', [write.dataset]));
        const old = before.datasets.get(id);
        if (old && !write.replace && old.generation === after.datasets.get(id)?.generation)
          retainTopology(old.dataset, write.dataset, write.changed.includes('topology'));
      }
      committed = this.#prepareCommit?.(commit);
    } catch (error) {
      for (const release of nextLeases.values()) release();
      if (error instanceof RangeError)
        throw new EmapError('RESOURCE_LIMIT', 'Workspace generations exceed the memory budget');
      throw error;
    }
    if (plan.origin === 'restore') this.#highWater.clear();
    for (const [id, write] of plan.datasets) {
      const old = before.datasets.get(id);
      if (old && after.datasets.get(id)?.generation === old.generation) {
        for (const layer of old.dataset.layers) {
          const revision = old.layers.get(layer.id);
          if (revision && !layers.owns(layer.sourceId, layer.id))
            this.#retired.set(layer, { generation: old.generation, revision });
        }
      }
      for (const layer of write?.dataset.layers ?? []) {
        const high = layer.metadata?.featureIdHighWater;
        if (typeof high !== 'number') continue;
        let floor = this.#highWater.get(layer.sourceId);
        if (!floor) this.#highWater.set(layer.sourceId, (floor = new Map<string, number>()));
        if (high > (floor.get(layer.id) ?? 0)) floor.set(layer.id, high);
      }
    }
    this.#publishing = true;
    this.#state = after;
    try {
      committed?.();
      for (const id of plan.datasets.keys()) {
        this.#columnLeases.get(id)?.();
        const release = nextLeases.get(id);
        if (release) this.#columnLeases.set(id, release);
        else this.#columnLeases.delete(id);
      }
      if (plan.sources) for (const id of plan.sources.keys()) this.pruneFloors(id);
      for (const [id, write] of plan.datasets) {
        const index = this.#indices.get(id);
        if (!index) continue;
        try {
          if (!write || write.replace) {
            this.#indices.delete(id);
            index.dispose();
          } else {
            const patch = ready === commit ? this.#moves.get(commit) : undefined;
            if (patch) this.#moves.delete(commit);
            const spatial =
              write.spatial ??
              (write.changed.every((kind) => kind === 'attributes' || kind === 'schema')
                ? {}
                : undefined);
            index.update(write.dataset, spatial, patch);
          }
        } catch (error) {
          this.#indices.delete(id);
          index.dispose();
          this.fire('error', { error });
        }
      }
      if (plan.detach)
        for (const display of this.#displays) {
          try {
            display.detach(plan.detach);
          } catch (error) {
            this.fire('error', { error });
          }
        }
      this.#notifying = commit;
      this.fire<CatalogCommit>('commit', commit);
    } finally {
      this.#notifying = undefined;
      this.#publishing = false;
    }
    return result;
  }

  dispose() {
    if (this.#closed) return;
    this.#closed = true;
    this.#validateCommit = undefined;
    this.#previewVertex = undefined;
    this.#prepareCommit = undefined;
    for (const index of this.#indices.values()) index.dispose();
    this.#indices.clear();
    for (const release of this.#columnLeases.values()) release();
    this.#columnLeases.clear();
    this.#highWater.clear();
    this.#pins.clear();
    this.#historyPins.clear();
    this.#displays.clear();
    this.#state = {
      directoryRevision: 0,
      sources: new Map(),
      datasets: new Map(),
      layers: new LayerRegistry([]),
    };
  }
}
