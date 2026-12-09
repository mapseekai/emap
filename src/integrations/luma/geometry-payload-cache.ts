import { GEOMETRY_BATCH_BYTES } from '../../engine/rendering/luma/geometry-batch';
import {
  packGeometryJob,
  type GeometryInput,
  type GeometryJob,
  type GeometryPacket,
} from '../../engine/rendering/luma/geometry-jobs';
import type { GeometryResult } from '../../engine/rendering/luma/geometry-packet';
import type { GeometryEntry, GeometryOwner, GeometryRequest } from './geometry-cache-types';
import { hashJob, sameJob } from './geometry-job-key';

interface PackedSource {
  owner: GeometryOwner;
  arcs: GeometryInput['arcs'];
  interval: number;
  packet: GeometryPacket;
  lengths: readonly [number, number, number];
  bytes: number;
}
interface FillResult {
  owner: GeometryOwner;
  partition: string;
  job: GeometryJob;
  result: Pick<GeometryResult, 'geometries' | 'screenSpace'>;
  bytes: number;
}

interface PayloadContext {
  readonly plans: ReadonlyMap<string, unknown>;
  readonly selections: ReadonlyMap<string, { readonly controller: AbortController }>;
  readonly jobHashes: Pick<WeakMap<GeometryJob, number>, 'get'>;
  readonly counters: { packedHits: number; packedMisses: number; fillResultEvictions: number };
  currentRequests(): readonly GeometryRequest[];
  availableBytes(): number;
  ownsEntry(entry: GeometryEntry): boolean;
}

function matchesPackedSource(
  packed: PackedSource,
  input: GeometryInput,
  owner: GeometryOwner,
): boolean {
  return (
    packed.arcs === input.arcs &&
    packed.interval === input.interval &&
    packed.owner.sourceId === owner.sourceId &&
    packed.owner.id === owner.id &&
    packed.owner.revision === owner.revision &&
    packed.owner.content === owner.content
  );
}

export function resultByteLength(result: GeometryResult, job?: GeometryJob): number {
  const buffers = new Set<ArrayBufferLike>();
  for (const g of result.geometries)
    for (const a of [
      g.vertices,
      g.indices,
      g.pathRanges?.bounds,
      g.pathRanges?.segments,
      g.pathRanges?.uncullable,
      g.fillRanges?.bounds,
      g.memberRanges,
    ])
      if (a) buffers.add(a.buffer);
  for (const a of [job?.members, job?.components]) if (a) buffers.add(a.buffer);
  return [...buffers].reduce((n, b) => n + b.byteLength, 0);
}

export class GeometryPayloadCache {
  private readonly packed = new Map<GeometryJob, PackedSource>();
  private readonly fillResults = new Map<string, FillResult>();
  private readonly jobSelections = new WeakMap<GeometryJob, AbortController>();
  private packetBytes = 0;
  private fillBytes = 0;

  constructor(private readonly context: PayloadContext) {}

  get packedCacheBytes(): number {
    return this.packetBytes;
  }

  get packedCacheEntries(): number {
    return this.packed.size;
  }

  get fillResultCacheBytes(): number {
    return this.fillBytes;
  }

  get fillResultCacheEntries(): number {
    return this.fillResults.size;
  }

  rememberSelection(job: GeometryJob, controller: AbortController): void {
    this.jobSelections.set(job, controller);
  }

  trimOverBudget(): void {
    if (this.packetBytes + this.fillBytes > this.context.availableBytes()) this.trim();
  }

  private get packedLimit(): number {
    return Math.max(0, this.context.availableBytes() - this.fillBytes);
  }
  private fillResultKey(request: GeometryRequest, entry: GeometryEntry): string | undefined {
    const input = request.input;
    if (!input.sourceSelection || input.kind !== 'fill' || input.screen || entry.coverage)
      return undefined;
    return JSON.stringify([
      request.owner.sourceId,
      request.owner.id,
      request.plan.vertexEdits ? undefined : request.owner.revision,
      request.owner.content,
      request.plan.key,
      entry.job.chunk,
      this.context.jobHashes.get(entry.job) ?? hashJob(entry.job),
      input.interval,
      input.forward,
      input.spatialOrder,
      input.compactStroke,
    ]);
  }
  getFillResult(request: GeometryRequest, entry: GeometryEntry): GeometryResult | undefined {
    const key = this.fillResultKey(request, entry),
      retained = key === undefined ? undefined : this.fillResults.get(key);
    if (
      !retained ||
      !this.context.ownsEntry(entry) ||
      !this.context.plans.has(retained.partition) ||
      retained.job.vertexRevision !== entry.job.vertexRevision ||
      !sameJob(retained.job, entry.job)
    )
      return undefined;
    this.fillResults.delete(key!);
    this.fillResults.set(key!, retained);
    return retained.result;
  }
  private dropFillResult(key: string): void {
    const result = this.fillResults.get(key);
    if (!result) return;
    this.fillBytes -= result.bytes;
    this.fillResults.delete(key);
    this.context.counters.fillResultEvictions++;
  }
  trim(): void {
    for (const [key, result] of this.fillResults)
      if (!this.context.plans.has(result.partition)) this.dropFillResult(key);
    this.trimPacked();
    const limit = this.context.availableBytes();
    for (const key of this.fillResults.keys()) {
      if (this.fillBytes <= limit) break;
      this.dropFillResult(key);
    }
  }
  retainFillResult(request: GeometryRequest, entry: GeometryEntry, result: GeometryResult): void {
    const key = this.fillResultKey(request, entry);
    if (
      key === undefined ||
      !this.context.ownsEntry(entry) ||
      !this.context.plans.has(entry.partition) ||
      result.screenSpace ||
      result.geometries.some((g) => g.kind !== 'fill')
    )
      return;
    const previous = this.fillResults.get(key);
    if (previous) {
      if (previous.job.vertexRevision === entry.job.vertexRevision) return;
      this.dropFillResult(key);
    }
    this.trimOverBudget();
    const bytes =
      resultByteLength(result, entry.job) +
      512 +
      (key.length +
        entry.partition.length +
        entry.owner.sourceId.length +
        entry.owner.id.length +
        (entry.owner.content?.length ?? 0)) *
        2 +
      result.geometries.length * 512;
    if (this.fillBytes + bytes > this.context.availableBytes()) return;
    for (const job of this.packed.keys()) {
      if (this.packetBytes + this.fillBytes + bytes <= this.context.availableBytes()) break;
      this.dropPacked(job);
    }
    this.fillResults.set(key, {
      owner: { ...entry.owner },
      partition: entry.partition,
      job: entry.job,
      result: { geometries: result.geometries, screenSpace: false },
      bytes,
    });
    this.fillBytes += bytes;
  }
  private dropPacked(job: GeometryJob): void {
    const packet = this.packed.get(job);
    if (packet) this.packetBytes -= packet.bytes;
    this.packed.delete(job);
  }
  private trimPacked(): void {
    const requests = this.context.currentRequests();
    const live = new Set([...this.context.selections.values()].map((s) => s.controller));
    const jobs = requests.every((r) => r.entries !== null || r.error)
      ? new Set(requests.flatMap((r) => (r.entries ?? []).map((e) => e.job)))
      : null;
    for (const [job, packet] of this.packed)
      if (
        (this.jobSelections.has(job)
          ? !live.has(this.jobSelections.get(job)!)
          : jobs && !jobs.has(job)) ||
        !requests.some((request) => matchesPackedSource(packet, request.input, request.owner))
      )
        this.dropPacked(job);
    const limit = this.packedLimit;
    for (const job of this.packed.keys()) {
      if (this.packetBytes <= limit) break;
      this.dropPacked(job);
    }
  }
  async pack(
    request: GeometryRequest,
    entry: GeometryEntry,
    signal: AbortSignal,
  ): Promise<GeometryPacket> {
    signal.throwIfAborted();
    const input =
      request.input.kind === 'fill'
        ? { ...request.input, storageBounds: entry.coverage?.bounds }
        : request.input;
    const reusable = input.sourceSelection && input.kind === 'path' && !!input.screen;
    const old = this.packed.get(entry.job);
    if (
      reusable &&
      old &&
      matchesPackedSource(old, input, request.owner) &&
      old.packet.coordinates.length === old.lengths[0] &&
      old.packet.offsets.length === old.lengths[1] &&
      old.packet.features.length === old.lengths[2]
    ) {
      this.packed.delete(entry.job);
      this.packed.set(entry.job, old);
      this.context.counters.packedHits++;
      old.packet.screen = input.screen;
      old.packet.compactStroke = input.compactStroke;
      old.packet.storageBounds = input.storageBounds;
      return old.packet;
    }
    if (old) this.dropPacked(entry.job);
    const packet = await packGeometryJob(input, entry.job, signal);
    signal.throwIfAborted();
    if (reusable) {
      this.context.counters.packedMisses++;
      const bytes =
        packet.coordinates.byteLength +
        packet.offsets.byteLength +
        packet.features.byteLength +
        entry.job.members.byteLength +
        (entry.job.components?.byteLength ?? 0);
      if (bytes <= GEOMETRY_BATCH_BYTES && this.packetBytes + bytes <= this.packedLimit) {
        packet.recycleInput = true;
        this.packed.set(entry.job, {
          owner: request.owner,
          arcs: input.arcs,
          interval: input.interval,
          bytes,
          packet,
          lengths: [packet.coordinates.length, packet.offsets.length, packet.features.length],
        });
        this.packetBytes += bytes;
      }
    }
    return packet;
  }
  clearFillResults(matches: (owner: GeometryOwner) => boolean): void {
    for (const [key, result] of this.fillResults)
      if (matches(result.owner)) this.dropFillResult(key);
  }

  clear(): void {
    this.packed.clear();
    this.packetBytes = 0;
    this.fillResults.clear();
    this.fillBytes = 0;
  }
}
