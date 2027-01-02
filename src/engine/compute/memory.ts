import type { VectorDataset } from '../../domain/data/dataset';
import { EmapError } from '../../shared/emap-error';
import { storedBytes } from '../data/size';

export type MemoryOwner =
  | 'source'
  | 'history'
  | 'index'
  | 'geometry'
  | 'message'
  | 'worker'
  | 'device';

interface Pin {
  counts: Map<MemoryOwner, number>;
  bytes: number;
}

/** Accounts each physical allocation once. A queued consumer never creates a working copy. */
export class ComputeMemory {
  private readonly pins = new Map<object, Pin>();
  private readonly queue = new Set<() => void>();
  private readonly owners: Record<MemoryOwner, number> = {
    source: 0,
    history: 0,
    index: 0,
    geometry: 0,
    message: 0,
    worker: 0,
    device: 0,
  };
  private used = 0;
  private previews = 0;
  private idleHits = 0;
  private idleBytes = 0;
  private idleMs = 0;
  private spare?: {
    inputs: WeakRef<Float64Array>[];
    columns: Float64Array[];
    release: () => void;
    ticket: symbol;
  };
  private highWater = 0;
  private readonly peaks = { ...this.owners };
  constructor(readonly limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new RangeError('Expected a positive byte budget');
  }
  get stats() {
    return {
      used: this.used,
      peak: this.highWater,
      owners: { ...this.owners },
      peaks: { ...this.peaks },
      reservations: this.queue.size,
      pins: this.pins.size,
      idleHits: this.idleHits,
      idleBytes: this.idleBytes,
      idleMs: this.idleMs,
    };
  }

  private add(owner: MemoryOwner, bytes: number) {
    this.used += bytes;
    this.owners[owner] += bytes;
    this.peaks[owner] = Math.max(this.peaks[owner], this.owners[owner]);
    this.highWater = Math.max(this.used, this.highWater);
  }
  private notify() {
    for (const pending of this.queue) pending();
  }

  private makeRoom(bytes: number) {
    if (!this.spare || bytes <= this.limit - this.used) return;
    const spare = this.spare;
    this.spare = undefined;
    spare.release();
  }

  beginPreview() {
    ++this.previews;
    return () => {
      --this.previews;
    };
  }

  /** At most one discardable edit copy, made only while all workspace previews are idle. */
  warm(inputs: readonly Float64Array[]) {
    if (this.spare || this.previews || this.queue.size) return;
    const bytes = inputs.reduce((n, column) => n + column.byteLength, 0);
    if (bytes < 1024 ** 2 || bytes > Math.min(32 * 1024 ** 2, (this.limit - this.used) / 8)) return;
    const ticket = Symbol();
    const start = performance.now();
    const allocation = this.copyColumns(inputs);
    this.idleMs += performance.now() - start;
    this.idleBytes += bytes;
    this.spare = { ...allocation, ticket, inputs: inputs.map((col) => new WeakRef(col)) };
    return () => {
      if (this.spare?.ticket === ticket) this.makeRoom(this.limit);
    };
  }

  copyColumns(inputs: readonly Float64Array[]) {
    const spare = this.spare;
    if (
      spare &&
      spare.inputs.length === inputs.length &&
      spare.inputs.every((ref, i) => ref.deref() === inputs[i])
    ) {
      this.spare = undefined;
      this.idleHits++;
      return spare;
    }
    const bytes = inputs.reduce((n, col) => n + col.byteLength, 0);
    this.makeRoom(bytes);
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.limit - this.used)
      throw new EmapError('RESOURCE_LIMIT', 'Cannot reserve private columns');
    const buffer = new ArrayBuffer(bytes);
    let offset = 0;
    const columns = inputs.map((input) => {
      const column = new Float64Array(buffer, offset, input.length);
      column.set(input);
      offset += input.byteLength;
      return column;
    });
    return { columns, release: this.pin('message', columns) };
  }

  hold(owner: MemoryOwner, bytes: number) {
    this.makeRoom(bytes);
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.limit - this.used)
      throw new RangeError('Compute budget exceeded by retained allocation');
    this.add(owner, bytes);
    return () => {
      if (!bytes) return;
      this.add(owner, -bytes);
      bytes = 0;
      this.notify();
    };
  }

  claim(owner: MemoryOwner, bytes: number) {
    this.makeRoom(bytes);
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.limit - this.used)
      throw new EmapError('RESOURCE_LIMIT', 'Not enough workspace memory', {
        owner,
        requested: bytes,
        used: this.used,
        limit: this.limit,
      });
    return this.hold(owner, bytes);
  }

  pin(owner: MemoryOwner, views: readonly ArrayBufferView[]) {
    const blocks = new Map<object, number>();
    for (const view of views) blocks.set(view.buffer, view.buffer.byteLength);
    return this.pinBlocks(owner, blocks);
  }

  pinDatasets(owner: MemoryOwner, datasets: Iterable<Pick<VectorDataset, 'layers' | 'arcs'>>) {
    const blocks = new Map<object, number>();
    for (const dataset of datasets) {
      for (const view of datasetColumns(dataset)) blocks.set(view.buffer, view.buffer.byteLength);
      for (const layer of dataset.layers) {
        if (!ArrayBuffer.isView(layer.featureIds))
          blocks.set(layer.featureIds, layer.featureIds.length * 8);
        if (layer.data) {
          const rows = layer.data.getRecords();
          if (!blocks.has(rows)) blocks.set(rows, this.pins.get(rows)?.bytes ?? storedBytes(rows));
        }
      }
    }
    return this.pinBlocks(owner, blocks);
  }

  private pinBlocks(owner: MemoryOwner, blocks: Map<object, number>) {
    let required = 0;
    for (const [block, bytes] of blocks) if (!this.pins.has(block)) required += bytes;
    this.makeRoom(required);
    if (this.used + required > this.limit)
      throw new RangeError('Compute budget exceeded by retained columns');
    for (const [block, bytes] of blocks) {
      const existing = this.pins.get(block);
      if (existing) {
        existing.counts.set(owner, (existing.counts.get(owner) ?? 0) + 1);
      } else {
        this.pins.set(block, { counts: new Map([[owner, 1]]), bytes });
        this.add(owner, bytes);
      }
    }
    return () => {
      for (const block of blocks.keys()) {
        const { counts, bytes } = this.pins.get(block)!;
        const count = counts.get(owner)!;
        if (count > 1) {
          counts.set(owner, count - 1);
          continue;
        }
        const primary = counts.keys().next().value;
        counts.delete(owner);
        if (!counts.size) this.pins.delete(block);
        if (primary === owner) {
          this.add(owner, -bytes);
          const next = counts.keys().next().value;
          if (next) this.add(next, bytes);
        }
      }
      blocks.clear();
      this.notify();
    };
  }

  async reserve<T>(
    owner: MemoryOwner,
    bytes: number,
    signal: AbortSignal,
    run: () => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.limit)
      throw new RangeError('Compute task exceeds byte budget');
    this.makeRoom(bytes);
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        this.queue.delete(admit);
        reject(signal.reason);
        this.notify();
      };
      const admit = () => {
        if (this.queue.values().next().value !== admit) return;
        // A running worker can yield its grant. This request's input stays pinned while it waits.
        if (owner === 'worker' && this.used - this.owners.worker + bytes > this.limit) {
          this.queue.delete(admit);
          signal.removeEventListener('abort', abort);
          reject(new RangeError('Insufficient compute preparation budget'));
          return;
        }
        if (this.used + bytes > this.limit) return;
        this.queue.delete(admit);
        signal.removeEventListener('abort', abort);
        this.add(owner, bytes);
        resolve();
      };
      this.queue.add(admit);
      signal.addEventListener('abort', abort, { once: true });
      admit();
    });
    try {
      signal.throwIfAborted();
      const result = await run();
      signal.throwIfAborted();
      return result;
    } finally {
      this.add(owner, -bytes);
      this.notify();
    }
  }
}

/** Shared topology, column views, selection and history may alias the same backing allocation. */
export function datasetColumns(dataset: Pick<VectorDataset, 'layers' | 'arcs'>): ArrayBufferView[] {
  const views: ArrayBufferView[] = [];
  if (dataset.arcs)
    for (const column of Object.values(dataset.arcs))
      if (ArrayBuffer.isView(column)) views.push(column);
  for (const layer of dataset.layers) {
    if (ArrayBuffer.isView(layer.featureIds)) views.push(layer.featureIds);
    if (layer.shapes)
      for (const column of Object.values(layer.shapes))
        if (ArrayBuffer.isView(column)) views.push(column);
  }
  return views;
}
