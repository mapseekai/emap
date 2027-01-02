import type { DataLayer } from '../../../domain/data/dataset';
import { disposeResources } from '../../../shared/settle-disposals';
import type { DatasetSpatialIndex, FeaturePartition } from '../geometry/dataset-painter';
import {
  datasetGeometry,
  geometryJobBytes,
  pathEncoding,
  type MeshStyle,
  type ChunkMembers,
} from './dataset-geometry';
import { selectGeometryJobs, packGeometryJob, type DatasetPackWorker } from './geometry-jobs';
import { rowPatches } from './chunk-updates';
import type { ComputeMemory } from '../../compute/memory';
import type { GeometryBuffer, Rect } from '../../../domain/geometry/mesh';
import { PathRangeIndex } from './path-ranges';
import { FillRangeIndex } from './fill-ranges';

interface MeshHandle {
  readonly bytes: number;
}

const FRAME_JOB_BYTES = 2 * 1024 ** 2;
function deviceBytes(buffer: GeometryBuffer) {
  return buffer.vertices.byteLength + Math.ceil((buffer.indices?.byteLength ?? 0) / 4) * 4;
}

export type DatasetMesh<M> = M & {
  pathIndex?: PathRangeIndex;
  fillIndex?: FillRangeIndex;
};

interface Resident<M> {
  members: ChunkMembers;
  dirty?: Set<number>;
  unpin?: () => void;
  pointLodKey?: symbol;
  version: number;
  frame: number;
  geometry: GeometryBuffer[];
  meshes: DatasetMesh<M>[];
  bytes: number;
}

interface LayerCache<M> {
  frame: number;
  layout: FeaturePartition;
  layerId: string;
  entries: Map<number, Resident<M>>;
}

interface DatasetCache<M> {
  layers: Map<string, LayerCache<M>>;
  unsubscribe: () => void;
}

interface DeviceMeshes<M> {
  createMesh(geometry: GeometryBuffer): M | null;
  destroyMesh(mesh: M): void;
  updateMesh(
    mesh: M,
    previous: GeometryBuffer,
    next: GeometryBuffer,
    vertexOffset?: number,
    indexOffset?: number,
  ): number | undefined;
}

function columns(geometry: GeometryBuffer[], members: ChunkMembers) {
  const views: ArrayBufferView[] = [];
  if (members.offsets) views.push(members.offsets);
  for (const g of geometry) {
    views.push(g.vertices);
    if (g.indices) views.push(g.indices);
    if (g.memberRanges) views.push(g.memberRanges);
    if (g.fillRanges) views.push(g.fillRanges.bounds);
    if (g.pathRanges) views.push(g.pathRanges.bounds, g.pathRanges.segments);
    if (g.pathRanges?.uncullable) views.push(g.pathRanges.uncullable);
  }
  return views;
}

interface Preparation<M> {
  cache: LayerCache<M>;
  bounds: Rect;
  controller: AbortController;
  chunk?: number;
  requestedFrame?: number;
  ready?: {
    uploaded: M[];
    geometry: GeometryBuffer[];
    members: ChunkMembers;
    bytes: number;
    uploadBytes: number;
    unpin?: () => void;
  };
}

function geometryKey(layerId: string, ordered: boolean, style: MeshStyle): string {
  return [
    style.threshold ?? 0,
    style.geometryGeneration ?? 0,
    style.fill === 'none',
    style.stroke === 'none' || (style.strokeWidth ?? 1) <= 0,
    pathEncoding(style),
    Boolean(style.interleave),
    ordered,
    layerId,
  ].join('/');
}

export class DatasetMeshes<M extends MeshHandle> {
  private readonly datasets = new Map<DatasetSpatialIndex, DatasetCache<M>>();
  private readonly retiring: M[] = [];
  private readonly lru = new Map<Resident<M>, Map<number, Resident<M>>>();
  private frame = 0;
  private active = false;
  private bytes = 0;
  private peak = 0;
  private builds = 0;
  private hits = 0;
  private evictions = 0;
  private writes = 0;
  private rewritten = 0;
  private replacements = 0;
  private readonly reasons = {
    newSlot: 0,
    layout: 0,
    inFlight: 0,
    disabled: 0,
    transient: 0,
    writeFailed: 0,
  };
  private uploads = 0;
  private aborted = 0;
  private preparation?: Preparation<M>;
  private preparedHits = 0;
  private cancelledJobs = 0;
  private rebuiltRows = 0;
  private readonly deviceLeases = new Map<M, () => void>();
  private deadline = Infinity;
  private submittedAtStart = 0;
  private foregroundFallbacks = 0;
  private largestScheduledUpload = 0;
  constructor(
    private readonly gpu: DeviceMeshes<M>,
    private readonly budget = 128 * 1024 * 1024,
    private readonly memory?: ComputeMemory,
    private readonly worker?: DatasetPackWorker,
  ) {}
  begin(): void {
    this.active = true;
    this.frame++;
    this.deadline = performance.now() + 4;
    this.submittedAtStart = this.uploads + this.rewritten;
  }
  private release(resident: Resident<M>): void {
    if (!this.lru.delete(resident)) return;
    this.bytes -= resident.bytes;
    resident.unpin?.();
    this.retiring.push(...resident.meshes);
  }
  private drain(): void {
    if (!this.retiring.length) return;
    const meshes = this.retiring.splice(0);
    disposeResources(
      meshes.map((mesh) => () => {
        try {
          this.gpu.destroyMesh(mesh);
        } finally {
          this.deviceLeases.get(mesh)?.();
          this.deviceLeases.delete(mesh);
        }
      }),
    );
  }
  private releaseLayer(cache: LayerCache<M>): void {
    if (this.preparation?.cache === cache) this.cancelPreparation();
    for (const resident of cache.entries.values()) this.release(resident);
    cache.entries.clear();
  }
  private clear(index: DatasetSpatialIndex): void {
    const dataset = this.datasets.get(index);
    if (!dataset) return;
    dataset.unsubscribe();
    this.datasets.delete(index);
    for (const cache of dataset.layers.values()) this.releaseLayer(cache);
  }
  private layer(
    index: DatasetSpatialIndex,
    layer: DataLayer,
    layout: FeaturePartition,
    style: MeshStyle,
  ): LayerCache<M> {
    let dataset = this.datasets.get(index);
    if (!dataset) {
      const unsubscribe = index.subscribe((changes) => {
        if (!changes) this.clear(index);
        else {
          const caches = this.datasets.get(index)?.layers;
          if (!caches) return;
          for (const [id, cache] of caches) {
            if (!index.ownsPartition(cache.layerId, cache.layout)) {
              this.releaseLayer(cache);
              caches.delete(id);
            } else {
              for (const row of changes.rows?.get(cache.layerId) ?? []) {
                const work = this.preparation;
                if (
                  work?.cache === cache &&
                  (work.chunk === undefined || work.chunk === cache.layout.chunkForRow[row])
                )
                  this.cancelPreparation();
                const entry = cache.entries.get(cache.layout.chunkForRow[row]);
                if (entry?.members.offsets) (entry.dirty ??= new Set()).add(row);
              }
            }
          }
        }
        if (!this.active) this.drain();
      });
      dataset = { layers: new Map(), unsubscribe };
      this.datasets.set(index, dataset);
    }
    const key = geometryKey(layer.id, layout.ordered, style);
    let cache = dataset.layers.get(key);
    if (!cache || cache.layout !== layout) {
      if (cache) this.releaseLayer(cache);
      cache = { layout, layerId: layer.id, entries: new Map(), frame: this.frame };
      dataset.layers.set(key, cache);
    }
    cache.frame = this.frame;
    return cache;
  }
  private cancelPreparation() {
    const work = this.preparation;
    if (!work) return;
    this.preparation = undefined;
    work.controller.abort();
    work.ready?.unpin?.();
    if (work.ready?.uploaded.length) this.retiring.push(...work.ready.uploaded);
    this.cancelledJobs++;
  }
  /** One speculative CPU chunk per device. Only a visible draw can issue an upload. */
  async prefetch(
    index: DatasetSpatialIndex,
    layer: DataLayer,
    layout: FeaturePartition,
    bounds: Rect,
    style: MeshStyle,
    demand?: number,
  ) {
    if (demand === undefined && this.preparation?.requestedFrame === this.frame) return;
    if (
      demand === undefined &&
      this.active &&
      (performance.now() > this.deadline ||
        this.uploads + this.rewritten - this.submittedAtStart >= FRAME_JOB_BYTES)
    ) {
      this.foregroundFallbacks++;
      return;
    }
    if (
      style.filter ||
      style.rows ||
      style.pointParts ||
      style.omitted ||
      (demand === undefined && this.bytes >= this.budget)
    )
      return;
    const cache = this.layer(index, layer, layout, style);
    if (
      demand === undefined &&
      this.preparation?.cache === cache &&
      this.preparation.bounds.every((v, i) => v === bounds[i])
    )
      return;
    if (
      this.preparation &&
      this.preparation.cache.frame === this.frame &&
      this.preparation.cache !== cache &&
      demand === undefined
    )
      return;
    this.cancelPreparation();
    const controller = new AbortController();
    const work: Preparation<M> = {
      cache,
      controller,
      bounds,
      chunk: demand,
      requestedFrame: demand === undefined ? undefined : this.frame,
    };
    this.preparation = work;
    const { signal } = controller;
    const input = { dataset: index.dataset, layer, bounds, style, members: {} };
    try {
      const jobs = await selectGeometryJobs(input, layout, signal);
      const job = jobs.find((candidate) =>
        demand === undefined ? !cache.entries.has(candidate.chunk) : candidate.chunk === demand,
      );
      if (!job || signal.aborted) return;
      work.chunk = job.chunk;
      const limit =
        demand === undefined ? Math.min(8 * 1024 ** 2, this.budget - this.bytes) : this.budget;
      const estimate = geometryJobBytes(input.dataset, layer, layout, job.chunk, style);
      if (estimate > limit) return;
      if (this.memory && estimate > this.memory.limit - this.memory.stats.used) return;
      const memory = this.memory;
      const reserve = memory
        ? () =>
            estimate <= memory.limit - memory.stats.used
              ? memory.hold('geometry', estimate)
              : undefined
        : undefined;
      const geometry = await packGeometryJob(
        { ...input, reserve, worker: this.worker, bytes: estimate },
        job,
        signal,
      );
      if (
        !geometry.length ||
        signal.aborted ||
        cache.entries.has(job.chunk) ||
        layout.versions[job.chunk] !== job.version
      )
        return;
      const views = columns(geometry, input.members);
      const buffers = new Set(views.map((view) => view.buffer));
      let bytes = 0;
      for (const buffer of buffers) bytes += buffer.byteLength;
      if (bytes > limit) return;
      const uploadBytes = geometry.reduce((n, g) => n + deviceBytes(g), 0);
      if (uploadBytes > FRAME_JOB_BYTES && demand === undefined) return;
      work.ready = {
        uploaded: [],
        geometry,
        members: input.members,
        bytes,
        uploadBytes,
        unpin: this.memory?.pin('geometry', views),
      };
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      if (this.preparation === work && !work.ready) this.preparation = undefined;
    }
  }
  private upload(buffer: GeometryBuffer) {
    const release = this.memory?.hold('device', deviceBytes(buffer));
    try {
      const uploaded = this.gpu.createMesh(buffer);
      if (!uploaded) throw new Error('Device unavailable during dataset upload');
      if (release) this.deviceLeases.set(uploaded, release);
      this.uploads += uploaded.bytes;
      return uploaded;
    } catch (error) {
      release?.();
      throw error;
    }
  }
  /** A missing return value asks the caller to paint the current revision on Canvas. */
  visible(
    index: DatasetSpatialIndex,
    layer: DataLayer,
    layout: FeaturePartition,
    id: number,
    style: MeshStyle,
    bounds: Rect,
    invalidate: () => void,
    report: (error: Error) => void,
  ): readonly DatasetMesh<M>[] | undefined {
    const cache = this.layer(index, layer, layout, style);
    const previous = cache.entries.get(id);
    if (previous || style.filter || style.rows || style.pointParts || style.omitted)
      return this.get(index, layer, layout, id, style);
    const used = () => this.uploads + this.rewritten - this.submittedAtStart;
    const work = this.preparation;
    if (work?.cache === cache && work.chunk === id) {
      work.requestedFrame = this.frame;
      const prepared = work.ready;
      if (!prepared) return;
      try {
        while (prepared.uploaded.length < prepared.geometry.length) {
          const buffer = prepared.geometry[prepared.uploaded.length];
          if (
            used() + deviceBytes(buffer) > FRAME_JOB_BYTES ||
            (used() > 0 && performance.now() >= this.deadline)
          ) {
            this.foregroundFallbacks++;
            invalidate();
            return;
          }
          prepared.uploaded.push(this.upload(buffer));
          this.largestScheduledUpload = Math.max(this.largestScheduledUpload, used());
        }
        return this.get(index, layer, layout, id, style);
      } catch (error) {
        this.cancelPreparation();
        throw error;
      }
    }
    const estimate = geometryJobBytes(index.dataset, layer, layout, id, style);
    // Tiny uncachable layers cannot make progress through prefetch. Keep their combined
    // upload bounded even on frames where compiling the first pipeline took the deadline.
    const transient = estimate > this.budget && used() + estimate <= 16 * 1024;
    if (
      used() + estimate <= FRAME_JOB_BYTES &&
      (used() === 0 || performance.now() < this.deadline || transient)
    )
      return this.get(index, layer, layout, id, style);
    this.foregroundFallbacks++;
    if (work?.requestedFrame === this.frame) return;
    if (
      estimate > this.budget ||
      (this.memory && estimate > this.memory.limit - this.memory.stats.used)
    )
      return;
    void this.prefetch(index, layer, layout, bounds, style, id)
      .then(() => {
        if (
          this.preparation?.ready &&
          this.preparation.cache === cache &&
          this.preparation.chunk === id
        )
          invalidate();
      })
      .catch((error: unknown) => report(error instanceof Error ? error : new Error(String(error))));
    return;
  }
  get(
    index: DatasetSpatialIndex,
    layer: DataLayer,
    layout: FeaturePartition,
    id: number,
    style: MeshStyle,
  ): readonly DatasetMesh<M>[] {
    const cache = this.layer(index, layer, layout, style);
    const previous = cache.entries.get(id);
    const version = layout.versions[id];
    const transient = Boolean(style.filter || (style.rows && !style.pointLodKey));
    if (
      previous &&
      previous.version === version &&
      previous.pointLodKey === style.pointLodKey &&
      !transient
    ) {
      previous.frame = this.frame;
      this.lru.delete(previous);
      this.lru.set(previous, cache.entries);
      this.hits++;
      return previous.meshes;
    }
    const revision = index.revision;
    this.builds++;
    const reuse =
      previous &&
      previous.frame !== this.frame &&
      index.options.localUploads !== false &&
      !transient;
    if (this.preparation && this.memory && this.preparation.chunk !== id) {
      const available = this.memory.limit - this.memory.stats.used;
      if (
        this.preparation.ready &&
        geometryJobBytes(index.dataset, layer, layout, id, style) > available
      )
        this.cancelPreparation();
    }
    if (reuse && previous.members.offsets && previous.dirty && !style.pointLodKey) {
      const release = this.memory?.hold(
        'geometry',
        geometryJobBytes(index.dataset, layer, layout, id, {
          ...style,
          rows: Array.from(previous.dirty),
        }),
      );
      try {
        const patches = rowPatches(
          index.dataset,
          layer,
          layout,
          id,
          style,
          previous.geometry,
          previous.members.offsets,
          previous.dirty,
        );
        if (patches?.length) {
          let complete = true;
          try {
            for (const { slot, before, after, vertex, index: offset } of patches) {
              const bytes = this.gpu.updateMesh(
                previous.meshes[slot],
                before,
                after,
                vertex,
                offset,
              );
              if (bytes === undefined) {
                complete = false;
                break;
              }
              this.rewritten += bytes;
              if (bytes) this.writes++;
              before.vertices.set(after.vertices);
              if (after.indices) before.indices!.set(after.indices);
            }
            if (complete) {
              this.rebuiltRows += previous.dirty.size;
              previous.dirty = undefined;
              previous.version = version;
              previous.frame = this.frame;
              this.lru.delete(previous);
              this.lru.set(previous, cache.entries);
              return previous.meshes;
            }
          } catch (error) {
            // A partial write cannot be diffed against the last CPU image. Retire the whole slot.
            this.release(previous);
            cache.entries.delete(id);
            release?.();
            try {
              return this.get(index, layer, layout, id, style);
            } catch (retry) {
              throw new AggregateError([error, retry], 'Both feature and chunk uploads failed');
            }
          }
        }
      } finally {
        release?.();
      }
    }
    const work = this.preparation;
    const prepared =
      work?.cache === cache && work.chunk === id && !transient && !style.pointLodKey
        ? work.ready
        : undefined;
    if (prepared) {
      if (!prepared.uploaded.length)
        this.largestScheduledUpload = Math.max(this.largestScheduledUpload, prepared.uploadBytes);
      this.preparation = undefined;
      this.preparedHits++;
    } else if (work?.cache === cache && work.chunk === id) this.cancelPreparation();
    const members = prepared?.members ?? {};
    let geometry = prepared?.geometry;
    if (!geometry) {
      const release = this.memory?.hold(
        'geometry',
        geometryJobBytes(index.dataset, layer, layout, id, style),
      );
      try {
        geometry = datasetGeometry(index.dataset, layer, layout, id, style, members);
      } finally {
        release?.();
      }
    }
    if (revision !== index.revision) {
      prepared?.unpin?.();
      this.aborted++;
      return [];
    }
    const meshes: DatasetMesh<M>[] = [];
    const unpin = prepared?.unpin ?? this.memory?.pin('geometry', columns(geometry, members));
    try {
      for (const [slot, buffer] of geometry.entries()) {
        const staged = prepared?.uploaded[slot];
        if (staged) {
          meshes.push(staged);
          continue;
        }
        const mesh = previous?.meshes[slot];
        let failed: { error: unknown } | undefined;
        if (reuse && mesh) {
          try {
            const bytes = this.gpu.updateMesh(mesh, previous.geometry[slot], buffer);
            if (bytes !== undefined) {
              this.rewritten += bytes;
              if (bytes) this.writes++;
              meshes.push(mesh);
              continue;
            }
          } catch (error) {
            failed = { error };
          }
        }
        let uploaded: M;
        try {
          uploaded = this.upload(buffer);
        } catch (error) {
          if (failed)
            throw new AggregateError(
              [failed.error, error],
              'Both incremental and full mesh uploads failed',
            );
          throw error;
        }
        if (previous) {
          this.replacements++;
          if (failed) this.reasons.writeFailed++;
          else if (!mesh) this.reasons.newSlot++;
          else if (transient) this.reasons.transient++;
          else if (previous.frame === this.frame) this.reasons.inFlight++;
          else if (index.options.localUploads === false) this.reasons.disabled++;
          else this.reasons.layout++;
        }
        meshes.push(uploaded);
      }
      for (const [slot, mesh] of meshes.entries()) {
        const { pathRanges, fillRanges, count } = geometry[slot];
        if (pathRanges && count > pathRanges.blockSize * 4)
          mesh.pathIndex = new PathRangeIndex(pathRanges, count);
        else if (mesh.pathIndex) mesh.pathIndex = undefined;
        if (fillRanges) mesh.fillIndex = new FillRangeIndex(fillRanges, count);
        else if (mesh.fillIndex) mesh.fillIndex = undefined;
      }
    } catch (error) {
      unpin?.();
      if (previous) {
        this.release(previous);
        cache.entries.delete(id);
      }
      for (const mesh of meshes) if (!previous?.meshes.includes(mesh)) this.retiring.push(mesh);
      throw error;
    }
    if (previous) {
      previous.meshes = previous.meshes.filter((mesh) => !meshes.includes(mesh));
      this.release(previous);
    }
    if (transient) {
      unpin?.();
      cache.entries.delete(id);
      this.retiring.push(...meshes);
      return meshes;
    }
    const bytes = meshes.reduce((total, mesh) => total + mesh.bytes, 0);
    const resident = {
      members,
      unpin,
      version,
      frame: this.frame,
      geometry,
      meshes,
      bytes,
      pointLodKey: style.pointLodKey,
    };
    cache.entries.set(id, resident);
    this.lru.set(resident, cache.entries);
    this.bytes += bytes;
    this.peak = Math.max(this.peak, this.bytes);
    return meshes;
  }
  end(): void {
    this.active = false;
    for (const [index, dataset] of this.datasets) {
      for (const [id, cache] of dataset.layers)
        if (cache.frame !== this.frame) {
          this.releaseLayer(cache);
          dataset.layers.delete(id);
        }
      if (!dataset.layers.size) this.clear(index);
    }
    while (this.bytes > this.budget && this.lru.size) {
      const oldest = this.lru.entries().next().value;
      if (!oldest) break;
      const [resident, entries] = oldest;
      for (const [id, entry] of entries)
        if (entry === resident) {
          entries.delete(id);
          break;
        }
      this.release(resident);
      this.evictions++;
    }
    const work = this.preparation;
    if (work?.requestedFrame !== undefined) {
      if (work.requestedFrame !== this.frame) this.cancelPreparation();
    } else if ((work?.ready?.bytes ?? 0) + this.bytes > this.budget) this.cancelPreparation();
    this.drain();
  }
  stats() {
    return {
      residentBytes: this.bytes,
      peakResidentBytes: this.peak,
      chunks: this.lru.size,
      builds: this.builds,
      hits: this.hits,
      evictions: this.evictions,
      rangeWrites: this.writes,
      rangeBytes: this.rewritten,
      reallocations: this.replacements,
      reallocationReasons: { ...this.reasons },
      initialBytes: this.uploads,
      discarded: this.aborted,
      rebuiltRows: this.rebuiltRows,
      preparedHits: this.preparedHits,
      largestScheduledUpload: this.largestScheduledUpload,
      foregroundFallbacks: this.foregroundFallbacks,
      geometryPending: this.preparation?.requestedFrame === this.frame,
      cancelledJobs: this.cancelledJobs,
      preparedBytes: this.preparation?.ready?.bytes ?? 0,
    };
  }
  dispose(): void {
    this.cancelPreparation();
    this.active = false;
    for (const index of this.datasets.keys()) this.clear(index);
    this.end();
  }
}
