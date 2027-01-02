import type { RebuildInput, RebuildOutput } from '../../../domain/data/spatial-rebuild';
import { rebuildInput } from './rebuild';
import type { ComputeMemory } from '../../compute/memory';
import type { DataLayer, VectorDataset } from '../../../domain/data/dataset';
import { arcIndex } from '../../../domain/data/arcs';
import { usageBytes } from '../../../domain/data/arc-usage';
import { currentUsage, trackTopology, type EndpointOwners } from './incidence';
import { ArcGroups, intersectsArc } from './arc-groups';
import { type Box, featureBox, hitFeature, type SpatialHit } from './columns';
import { FeatureTree, intersects } from './feature-tree';
import { FeaturePartition } from './partition';
export type { Box, SpatialHit } from './columns';

export type SpatialRebuild = (
  input: RebuildInput,
  workingBytes: number,
  signal: AbortSignal,
) => Promise<RebuildOutput>;

// Bound temporary owner lists by references visited, even for a single multipart feature.
const MAX_LOCAL_REFERENCES = 4096;

/** Each control disables one stage without modifying the dataset or its history. */
export interface SpatialOptions {
  grouped?: boolean;
  incremental?: boolean;
  spatial?: boolean;
  localUploads?: boolean;
}

export interface SpatialChanges {
  arcs?: readonly number[];
  rows?: ReadonlyMap<string, readonly number[]>;
  /** Vertex edits resolve all owners before authorization, including non-displayed layers. */
  completeOwners?: boolean;
}

export interface PreparedMove {
  readonly layout: FeaturePartition;
  readonly adopt: (
    index: DatasetSpatialIndex,
    indexBefore: VectorDataset,
    dataset: VectorDataset,
    changes: SpatialChanges,
    rows: readonly number[],
  ) => boolean;
}

type Listener = (changes?: SpatialChanges) => void;

export class DatasetSpatialIndex {
  private groups?: ArcGroups;
  private readonly features = new Map<string, FeatureTree>();
  private readonly partitions = new Map<string, Map<boolean, FeaturePartition>>();
  private readonly listeners = new Set<Listener>();
  private current?: VectorDataset;
  private generation = 0;
  private builds = 0;
  private candidates = 0;
  private scans = 0;
  private queries = 0;
  private detachTopology?: () => void;
  private cancelRebuild?: () => void;
  private scheduled?: ReturnType<typeof setTimeout>;
  private readonly leases = new Map<ArcGroups | FeatureTree | FeaturePartition, () => void>();
  constructor(
    dataset: VectorDataset,
    readonly options: SpatialOptions & { memory?: ComputeMemory; rebuild?: SpatialRebuild } = {},
  ) {
    this.current = dataset;
    this.detachTopology = trackTopology(dataset, options.memory);
  }
  private allocate<T extends ArcGroups | FeatureTree | FeaturePartition>(
    peak: number,
    build: () => T,
  ): T {
    const { memory } = this.options;
    if (!memory) return build();
    const release = memory.hold('index', peak);
    let value: T;
    try {
      value = build();
    } finally {
      release();
    }
    const bytes = value.bytes + (value instanceof FeaturePartition ? value.queryBytes : 0);
    this.leases.set(value, memory.hold('index', bytes));
    return value;
  }

  private release(value: ArcGroups | FeatureTree | FeaturePartition | undefined) {
    if (!value) return;
    this.leases.get(value)?.();
    this.leases.delete(value);
  }

  private forgetLayouts(id: string) {
    const layouts = this.partitions.get(id);
    if (layouts) for (const layout of layouts.values()) this.release(layout);
    this.partitions.delete(id);
  }

  private buildFeatures(layer: DataLayer, dataset: VectorDataset) {
    return this.allocate(
      256 + 56 * layer.featureIds.length,
      () => new FeatureTree(layer, dataset.arcs),
    );
  }

  private buildGroups(arcs: NonNullable<VectorDataset['arcs']>) {
    return this.allocate(8192 + 56 * arcs.nn.length, () => new ArcGroups(arcs));
  }

  get dataset(): VectorDataset {
    if (!this.current) throw new Error('Spatial index has been disposed');
    return this.current;
  }
  get revision(): number {
    return this.generation;
  }
  ownsPartition(id: string, layout: FeaturePartition): boolean {
    return this.partitions.get(id)?.get(layout.ordered) === layout;
  }
  partition(layer: DataLayer, ordered = true, grid = false): FeaturePartition {
    let layouts = this.partitions.get(layer.id);
    if (!layouts) {
      layouts = new Map();
      this.partitions.set(layer.id, layouts);
    }
    let layout = layouts.get(ordered);
    if (!layout) {
      const spatial = !grid && this.options.spatial !== false;
      let groups: ArcGroups | undefined;
      if (
        spatial &&
        !ordered &&
        layer.geometry_type === 'polyline' &&
        this.dataset.arcs &&
        this.options.grouped !== false
      ) {
        groups = this.arcGroups(this.dataset.arcs);
      }
      const scratch = groups ? 4 * (this.dataset.arcs?.nn.length ?? 0) : 0;
      layout = this.allocate(
        8192 + scratch + 192 * layer.featureIds.length,
        () => new FeaturePartition(this.dataset, layer, ordered, spatial, groups),
      );
      layouts.set(ordered, layout);
    }
    return layout;
  }
  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private scanRows(layer: DataLayer, query: Box): number[] {
    this.scans++;
    const rows: number[] = [];
    for (let row = 0; row < layer.featureIds.length; row++)
      if (intersects(featureBox(layer, this.dataset.arcs, row), query)) rows.push(row);
    this.candidates += rows.length;
    return rows;
  }

  search(layer: DataLayer, box?: Box): number[] {
    const { arcs } = this.dataset;
    if (!layer.shapes) return [];
    const query = box ?? [-Infinity, -Infinity, Infinity, Infinity];
    this.queries++;
    if (this.options.spatial === false) return this.scanRows(layer, query);
    let tree = this.features.get(layer.id);
    if (!tree) {
      const layouts = this.partitions.get(layer.id);
      const layout = layouts?.get(true) ?? layouts?.get(false);
      if (layout && box) {
        const rows = layout.search(this.dataset, layer, box);
        this.candidates += rows.length;
        return rows;
      }
      tree = this.ensureFeatures(layer);
      if (!tree) {
        try {
          const grid = this.partition(layer, false, true);
          const rows = grid.search(this.dataset, layer, query);
          this.candidates += rows.length;
          return rows;
        } catch (failure) {
          if (!(failure instanceof RangeError)) throw failure;
          return this.scanRows(layer, query);
        }
      }
    }
    const rows = tree.search(layer, arcs, query);
    this.candidates += rows.length;
    return rows;
  }
  private ensureFeatures(layer: DataLayer) {
    try {
      const tree = this.buildFeatures(layer, this.dataset);
      this.features.set(layer.id, tree);
      this.builds++;
      return tree;
    } catch (error) {
      if (error instanceof RangeError) return;
      throw error;
    }
  }
  private arcGroups(arcs: NonNullable<VectorDataset['arcs']>) {
    if (!this.groups) {
      try {
        this.groups = this.buildGroups(arcs);
      } catch (error) {
        if (error instanceof RangeError) return;
        throw error;
      }
      this.builds++;
    }
    return this.groups;
  }
  private scanArcs(box: Box): number[] {
    const { arcs } = this.dataset;
    if (!arcs) return [];
    this.scans++;
    const ids: number[] = [];
    for (let id = 0; id < arcs.nn.length; id++) if (intersectsArc(arcs, id, box)) ids.push(id);
    return ids;
  }
  searchArcs(box: Box): number[] {
    const { arcs } = this.dataset;
    if (!arcs) return [];
    if (this.options.grouped === false) return this.scanArcs(box);
    return this.arcGroups(arcs)?.search(arcs, box) ?? this.scanArcs(box);
  }
  endpointCandidates(x: number, y: number): number[] | EndpointOwners {
    const { arcs, layers } = this.dataset;
    if (!arcs) return [];
    const box: Box = [x, y, x, y];
    const fallback = () => this.groups?.search(arcs, box) ?? this.scanArcs(box);
    if (this.groups && usageBytes(this.dataset)) return fallback();
    const owners: EndpointOwners = new Map();
    let count = 0;
    for (const layer of layers) {
      if (layer.geometry_type !== 'polygon' && layer.geometry_type !== 'polyline') continue;
      if (!this.features.has(layer.id) && !this.partitions.has(layer.id)) return fallback();
      const { featureOffsets, partOffsets, arcIds } = layer.shapes;
      if (this.groups && arcIds.length > MAX_LOCAL_REFERENCES * layer.featureIds.length)
        return fallback();
      for (const row of this.search(layer, box)) {
        const start = partOffsets[featureOffsets[row]];
        const end = partOffsets[featureOffsets[row + 1]];
        count += end - start;
        if (count > MAX_LOCAL_REFERENCES) return fallback();
        for (let i = start; i < end; i++) {
          const id = arcIndex(arcIds[i]);
          if (!intersectsArc(arcs, id, box)) continue;
          const rows = owners.get(id);
          if (rows) rows.push({ layer, row });
          else owners.set(id, [{ layer, row }]);
        }
      }
    }
    return owners;
  }
  pick(
    layer: DataLayer,
    x: number,
    y: number,
    tolerance: number,
    accept?: (row: number) => boolean,
    units: readonly [number, number] = [1, 1],
    omitted?: Uint8Array,
  ): SpatialHit[] {
    const hits: SpatialHit[] = [];
    const { arcs } = this.dataset;
    for (const row of this.search(layer, [
      x - tolerance * units[0],
      y - tolerance * units[1],
      x + tolerance * units[0],
      y + tolerance * units[1],
    ])) {
      if (accept && !accept(row)) continue;
      const hit = hitFeature(layer, arcs, row, x, y, units, true, omitted);
      if (hit.distance <= tolerance) hits.push(hit);
    }
    return hits.sort((a, b) => a.distance - b.distance || b.row - a.row);
  }
  private expand(dataset: VectorDataset, changes: SpatialChanges): SpatialChanges {
    if (!changes.arcs?.length) return changes;
    const rows = new Map(changes.rows);
    const affected = changes.completeOwners ? undefined : new Map<string, Set<number>>();
    for (const layer of dataset.layers) {
      if (layer.geometry_type !== 'polyline' && layer.geometry_type !== 'polygon') continue;
      const owners = rows.get(layer.id) ?? [];
      if (affected) affected.set(layer.id, new Set(owners));
      else if (owners.length <= 32 && owners.every((row, i) => owners.indexOf(row) === i))
        rows.set(layer.id, owners.slice());
      else rows.set(layer.id, Array.from(new Set(owners)));
    }
    if (affected) {
      const usage = currentUsage(dataset);
      for (const arc of changes.arcs)
        usage.forEachFeature(arc, (layer, row) => {
          affected.get(layer.id)?.add(row);
        });
      for (const [id, features] of affected) rows.set(id, Array.from(features));
    }
    return { arcs: changes.arcs, rows };
  }
  prepareMove(dataset: VectorDataset, changes?: SpatialChanges): PreparedMove | undefined {
    const arcs = dataset.arcs;
    if (
      !arcs ||
      !changes?.completeOwners ||
      !changes.arcs?.length ||
      changes.arcs.length > 32 ||
      changes.rows?.size !== 1 ||
      this.options.incremental === false
    )
      return;
    const previous = this.dataset;
    const revision = this.generation;
    if (dataset.layers !== previous.layers) return;
    for (const layer of dataset.layers) {
      const rows = changes.rows.get(layer.id);
      if (!rows) continue;
      const layout = this.partitions.get(layer.id)?.get(true);
      if (!layout || layout.order.length !== layer.featureIds.length) return;
      const apply = layout.prepareMove(dataset, layer, rows);
      if (!apply) return;
      // Later previews reuse the same coordinate and arc bounds columns.
      const owners = rows.slice();
      const ids = changes.arcs.slice();
      const boxes = ids.map((id) => arcs.bb.slice(id * 4, id * 4 + 4));
      return {
        layout,
        adopt: (index, indexBefore, target, actual, affected) => {
          if (
            index !== this ||
            this.generation !== revision + 1 ||
            previous !== indexBefore ||
            dataset !== target ||
            target.arcs !== arcs ||
            actual !== changes ||
            !changes.completeOwners ||
            affected.length !== owners.length ||
            owners.some((row, i) => row !== affected[i]) ||
            changes.arcs?.length !== ids.length
          )
            return false;
          for (let i = 0; i < ids.length; i++) {
            const id = ids[i];
            if (id !== changes.arcs[i]) return false;
            for (let k = 0; k < 4; k++) if (boxes[i][k] !== arcs.bb[id * 4 + k]) return false;
          }
          return apply();
        },
      };
    }
  }
  update(dataset: VectorDataset, changes?: SpatialChanges, prepared?: PreparedMove): void {
    const previous = this.dataset;
    this.generation++;
    this.cancelRebuild?.();
    if (dataset !== previous) {
      const detach = trackTopology(dataset, this.options.memory);
      this.detachTopology?.();
      this.detachTopology = detach;
    }
    this.current = dataset;
    if (
      dataset.id !== previous.id ||
      this.options.incremental === false ||
      previous.arcs?.nn.length !== dataset.arcs?.nn.length
    )
      changes = undefined;
    if (!changes) {
      this.reset();
    } else {
      const original = changes;
      changes = this.expand(dataset, changes);
      if (this.groups && changes.arcs) {
        for (const id of changes.arcs) this.groups.changed.add(id);
        if (this.groups.changed.size > Math.max(128, this.groups.order.length / 10))
          this.scheduleRebuild();
      }
      const single = dataset.layers.length === 1 ? dataset.layers[0] : undefined;
      const byId = single ? undefined : new Map(dataset.layers.map((layer) => [layer.id, layer]));
      for (const [id, layouts] of this.partitions) {
        const layer = single?.id === id ? single : byId?.get(id);
        const rows = changes.rows?.get(id);
        if (!layer || (changes.arcs?.length && layer.geometry_type !== 'point' && !rows)) {
          this.forgetLayouts(id);
          continue;
        }
        for (const layout of layouts.values()) {
          if (layout.order.length !== layer.featureIds.length) {
            this.forgetLayouts(id);
            break;
          }
          if (
            rows?.length &&
            !(
              prepared?.layout === layout && prepared.adopt(this, previous, dataset, original, rows)
            )
          )
            layout.update(dataset, layer, rows);
        }
      }
      for (const [id, tree] of this.features) {
        const layer = single?.id === id ? single : byId?.get(id);
        const rows = changes.rows?.get(id);
        if (
          !layer ||
          layer.featureIds.length !== tree.count ||
          (changes.arcs?.length && layer.geometry_type !== 'point' && !rows)
        ) {
          this.release(tree);
          this.features.delete(id);
          continue;
        }
        if (rows) for (const row of rows) tree.changed.add(row);
        if (tree.changed.size > Math.max(128, tree.count / 10)) this.scheduleRebuild();
      }
    }
    for (const listener of this.listeners) listener(changes);
  }
  prebuild(layer: DataLayer, arcs = false) {
    const dataset = this.dataset;
    if (this.options.spatial !== false && !this.features.has(layer.id)) {
      this.ensureFeatures(layer);
    }
    if (arcs && dataset.arcs && this.options.grouped !== false) this.arcGroups(dataset.arcs);
  }
  private reset() {
    if (this.scheduled !== undefined) clearTimeout(this.scheduled);
    this.scheduled = undefined;
    this.cancelRebuild?.();
    for (const release of this.leases.values()) release();
    this.leases.clear();
    this.groups = undefined;
    this.features.clear();
    this.partitions.clear();
  }
  clear() {
    this.reset();
    this.detachTopology?.();
    this.detachTopology = this.current && trackTopology(this.current, this.options.memory);
    for (const listener of this.listeners) listener();
  }

  private scheduleRebuild(background = true) {
    if (this.scheduled !== undefined || this.cancelRebuild) return;
    this.scheduled = setTimeout(() => {
      this.scheduled = undefined;
      const job = this.prepareRebuild(background ? this.options.rebuild : undefined);
      const publish = () => {
        if (this.cancelRebuild !== job.cancel) return;
        this.scheduled = setTimeout(() => {
          this.scheduled = undefined;
          if (!job.publish() && this.current) this.scheduleRebuild();
        }, 0);
      };
      if (job.ready) {
        void job.ready.then(publish, () => {
          if (this.cancelRebuild !== job.cancel) return;
          job.cancel();
          this.scheduleRebuild(false);
        });
      } else publish();
    }, 0);
  }

  prepareRebuild(rebuild?: SpatialRebuild) {
    this.cancelRebuild?.();
    const revision = this.generation;
    const dataset = this.dataset;
    const features = new Map<string, FeatureTree>();
    let groups: ArcGroups | undefined;
    const controller = new AbortController();
    let ready: Promise<void> | undefined;
    const cancel = () => {
      if (this.cancelRebuild !== cancel) return;
      this.cancelRebuild = undefined;
      controller.abort();
      this.release(groups);
      groups = undefined;
      for (const tree of features.values()) this.release(tree);
      features.clear();
    };
    this.cancelRebuild = cancel;
    const adopt = (output: RebuildOutput) => {
      if (this.cancelRebuild !== cancel || this.generation !== revision) return;
      if (output.groups) {
        const value = new ArcGroups(output.groups);
        groups = this.allocate(value.bytes, () => value);
      }
      for (const [id, packed] of output.features) {
        const value = new FeatureTree(packed);
        features.set(
          id,
          this.allocate(value.bytes, () => value),
        );
      }
    };
    try {
      if (rebuild) {
        const { input, working, bytes } = rebuildInput(dataset, this.features, !!this.groups);
        const release = this.options.memory?.hold('index', bytes + 2 * working);
        ready = Promise.resolve()
          .then(() => rebuild(input, working, controller.signal))
          .finally(() => release?.())
          .then(adopt);
      } else {
        if (this.groups && dataset.arcs) groups = this.buildGroups(dataset.arcs);
        for (const layer of dataset.layers)
          if (this.features.has(layer.id))
            features.set(layer.id, this.buildFeatures(layer, dataset));
      }
    } catch (error) {
      cancel();
      if (!(error instanceof RangeError)) throw error;
    }
    return {
      ready,
      publish: () => {
        if (this.cancelRebuild !== cancel) return false;
        if (this.generation !== revision) {
          cancel();
          return false;
        }
        this.cancelRebuild = undefined;
        if (groups) {
          this.release(this.groups);
          this.groups = groups;
        }
        for (const [id, tree] of features) {
          this.release(this.features.get(id));
          this.features.set(id, tree);
        }
        this.builds += features.size + Number(Boolean(groups));
        features.clear();
        groups = undefined;
        return true;
      },
      cancel,
    };
  }
  stats() {
    let featureBytes = 0,
      changedRows = 0;
    for (const tree of this.features.values()) {
      featureBytes += tree.bytes;
      changedRows += tree.changed.size;
    }
    const arcBytes = this.groups?.bytes ?? 0;
    let layoutBytes = 0,
      chunks = 0;
    for (const layouts of this.partitions.values())
      for (const layout of layouts.values()) {
        layoutBytes += layout.bytes;
        featureBytes += layout.queryBytes;
        chunks += layout.versions.length;
      }
    return {
      revision: this.generation,
      builds: this.builds,
      queries: this.queries,
      scans: this.scans,
      candidates: this.candidates,
      bytes: featureBytes + arcBytes + layoutBytes,
      featureBytes,
      arcBytes,
      layoutBytes,
      chunks,
      groups: this.groups?.count ?? 0,
      groupsVisited: this.groups?.groupsVisited ?? 0,
      arcsTested: this.groups?.candidates ?? 0,
      changedArcs: this.groups?.changed.size ?? 0,
      changedRows,
    };
  }
  dispose(): void {
    if (!this.current) return;
    this.generation++;
    this.current = undefined;
    this.clear();
    this.listeners.clear();
  }
}
