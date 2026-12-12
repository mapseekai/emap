import { arcVisibilityFilter } from '../../domain/geo/arc-visibility';
import { describe, expect, it, vi } from 'vitest';
import { GeometryChunkCache, type GeometryEntry, type GeometryRequest } from './geometry-cache';
import { buildGeometryPacket } from '../../engine/rendering/luma/geometry-packet';
import { FeatureGeometryCache } from '../../engine/rendering/luma/feature-geometry-cache';
import type { GeometryInput } from '../../engine/rendering/luma/geometry-jobs';
import { GpuRenderer } from './gpu-renderer';
import { getDefaultMapshaperAdapter } from '../mapshaper/adapter';
import type { GeometryBuffer, Rect } from './types';
function fixture(
  cacheBytes = 1024 ** 2,
  partitionCacheBytes?: number,
  retainPresentation?: () => boolean,
  meshPagesEnabled = true,
) {
  const meshByteSize = GpuRenderer.prototype.meshByteSize.bind({ meshPagesEnabled });
  const gpu = {
    meshByteSize,
    createMesh: vi.fn((g: GeometryBuffer) => ({
      kind: g.kind,
      count: g.count,
      bytes: meshByteSize(g),
      ...(g.compactStroke ? { compactStroke: true, compactStrokeXY: g.compactStrokeXY } : {}),
      ...(g.solidPath ? { solidPath: g.solidPath } : {}),
    })),
    destroyMesh: vi.fn(),
  };
  const transport = {
    build: vi.fn(async (packet) => buildGeometryPacket(packet)),
    dispose: vi.fn(),
    stats: {
      messages: 0,
      batchedJobs: 0,
      maxBatchJobs: 0,
      workers: 0,
      jobs: 0,
      workerMs: 0,
      inputBytes: 0,
      peakInputBytes: 0,
      recycledInputBytes: 0,
    },
  };
  const report = vi.fn(),
    invalidate = vi.fn();
  const options = {
    workerUrl: new URL('http://example.test/worker.js'),
    transport,
    report,
    invalidate,
    cacheBytes,
    partitionCacheBytes,
    retainPresentation,
  };
  const cache = new GeometryChunkCache(gpu as unknown as GpuRenderer, options);
  const input: GeometryInput = {
    kind: 'point',
    shapes: [[[1, 1]], [[6, 6]], [[12, 12]]],
    interval: 0,
    bounds: [0, 0, 16, 16],
  };
  const frame = (value: GeometryInput = input, revision = 0) => {
    cache.begin();
    const r = cache.request(value, { id: 'p', sourceId: 's', revision });
    cache.finish();
    return r;
  };
  return { cache, gpu, transport, report, invalidate, input, frame, options };
}
describe('formal asynchronous chunk ownership', () => {
  it('evicts an unpresented intermediate layer when a newer detail replaces it', async () => {
    const f = fixture(352 * 1.05);
    const shapes = [
      Array.from({ length: 14 }, () => [1, 1]),
      Array.from({ length: 7 }, () => [6, 6]),
    ];
    const input = { ...f.input, shapes, wholeLayer: true };
    const frame = (interval: number) => {
      f.cache.begin();
      const requests = [0, 1].map((id) =>
        f.cache.request(
          { ...input, interval, ids: Uint32Array.of(id) },
          {
            id: 'layer',
            sourceId: 'source',
            revision: 0,
            content: String(id),
          },
        ),
      );
      f.cache.finish();
      return requests;
    };
    let release!: () => void;
    try {
      const first = frame(0);
      await vi.waitFor(() => expect(first.every((r) => f.cache.complete(r))).toBe(true));
      const displayed = first.flatMap((r) => f.cache.drawable(r));
      expect(f.cache.stats.bytes).toBe(352);
      f.cache.pin(displayed);
      let calls = 0;
      f.transport.build.mockImplementation(async (packet) => {
        if (++calls === 2)
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        return buildGeometryPacket(packet);
      });
      Reflect.set(f.cache, 'turn', 0);
      const intermediate = frame(1);
      await vi.waitFor(() => expect(typeof release).toBe('function'));
      expect(f.cache.complete(intermediate[0])).toBe(true);
      const unused = intermediate[0].entries![0];
      const latest = frame(2);
      await vi.waitFor(() => expect(latest.every((r) => r.entries !== null)).toBe(true));
      release();
      await vi.waitFor(() => expect(latest.every((r) => f.cache.complete(r))).toBe(true));
      expect(f.cache.isResident(unused)).toBe(false);
      expect(displayed.every((entry) => f.cache.isResident(entry))).toBe(true);
      expect(f.report).not.toHaveBeenCalled();
    } finally {
      release?.();
      f.cache.dispose();
    }
  });
  it('presents a whole layer only after all bounded preparation jobs are ready', async () => {
    const f = fixture();
    const input = {
      ...f.input,
      wholeLayer: true,
      shapes: Array.from({ length: 9000 }, (_, i) => [[i, i]]),
      bounds: [0, 0, 9000, 9000] as const,
    };
    let release!: () => void;
    let count = 0;
    f.transport.build.mockImplementation(async (packet) => {
      if (++count === 2)
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return buildGeometryPacket(packet);
    });
    const request = f.frame(input);
    await vi.waitFor(() => expect(typeof release).toBe('function'));
    expect(f.cache.complete(request)).toBe(false);
    expect(f.cache.drawable(request)).toEqual([]);
    release();
    await vi.waitFor(() => expect(f.cache.complete(request)).toBe(true));
    const previous = f.cache.drawable(request);
    f.cache.pin(previous);
    count = 0;
    const next = f.frame({ ...input, interval: 1 });
    await vi.waitFor(() => expect(count).toBe(2));
    expect(f.cache.drawable(next)).toEqual(previous);
    release();
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(f.cache.drawable(next)).toEqual(next.entries);
    expect(f.cache.drawable(next).some((entry) => previous.includes(entry))).toBe(false);
    f.cache.dispose();
  });
  it('reuses overlapping spatial chunks across navigation and releases all resources on disposal', async () => {
    const f = fixture(),
      first = f.frame();
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true), { timeout: 4000 });
    expect(f.gpu.createMesh).toHaveBeenCalledTimes(3);
    const second = f.frame({ ...f.input, ids: new Uint32Array([0, 1]) });
    await vi.waitFor(() => expect(f.cache.complete(second)).toBe(true));
    expect(f.gpu.createMesh).toHaveBeenCalledTimes(3);
    expect(f.cache.stats.cacheHits).toBe(2);
    f.cache.dispose();
    expect(f.gpu.destroyMesh).toHaveBeenCalledTimes(3);
    expect(f.cache.stats.bytes).toBe(0);
    expect(f.cache.stats.partitionBytes).toBe(0);
    expect(f.transport.dispose).toHaveBeenCalledOnce();
  });
  it('detects in-place selection edits and does not let old requests restore a removed source', async () => {
    const f = fixture(),
      ids = new Uint32Array([0]);
    const first = f.frame({ ...f.input, ids });
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    ids[0] = 1;
    const next = f.frame({ ...f.input, ids });
    expect(next).not.toBe(first);
    f.cache.clear({ sourceId: 's' });
    await new Promise((r) => setTimeout(r, 50));
    expect(f.cache.stats.entries).toBe(0);
    expect(f.cache.stats.pending).toBe(0);
    expect(f.report).not.toHaveBeenCalled();
    f.cache.dispose();
  });
  it('continues bounded preparation during navigation and coalesces progress notifications', async () => {
    const f = fixture();
    f.cache.setInteracting(true);
    const r = f.frame();
    await vi.waitFor(() => expect(f.cache.complete(r)).toBe(true), { timeout: 4000 });
    expect(f.transport.build).toHaveBeenCalledTimes(3);
    expect(f.cache.stats.interacting).toBe(true);
    await vi.waitFor(() => expect(f.invalidate).toHaveBeenCalled());
    expect(f.invalidate.mock.calls.length).toBeLessThanOrEqual(2);
    f.cache.setInteracting(false);
    f.cache.dispose();
  });
  it('enforces a hard working-set bound without dropping source members or entering an eviction loop', async () => {
    const f = fixture(1),
      r = f.frame();
    await vi.waitFor(() => expect(f.cache.failed(r)).toBe(true), { timeout: 4000 });
    const builds = f.transport.build.mock.calls.length;
    await new Promise((r) => setTimeout(r, 30));
    expect(f.transport.build).toHaveBeenCalledTimes(builds);
    expect(f.gpu.createMesh).not.toHaveBeenCalled();
    expect(f.report).toHaveBeenCalledOnce();
    f.cache.dispose();
  });
  it('keeps source and layer invalidation scoped', async () => {
    const f = fixture();
    f.cache.begin();
    const a = f.cache.request(f.input, { id: 'a', sourceId: 'a', revision: 0 }),
      b = f.cache.request(f.input, { id: 'b', sourceId: 'b', revision: 0 });
    f.cache.finish();
    await vi.waitFor(() => expect(f.cache.complete(a) && f.cache.complete(b)).toBe(true), {
      timeout: 4000,
    });
    f.cache.clear({ sourceId: 'a' });
    expect(f.cache.complete(b)).toBe(true);
    expect(f.cache.stats.entries).toBe(3);
    f.cache.dispose();
  });
});

it.each([
  { pages: false, available: 55, bytes: 56 },
  { pages: false, available: 56, bytes: 56 },
  { pages: true, available: 59, bytes: 60 },
  { pages: true, available: 60, bytes: 60 },
])('charges $bytes bytes for a triangle mesh with $available bytes available (pages: $pages)', async ({
  pages,
  available,
  bytes,
}) => {
  const { cache, gpu, transport } = fixture(32, undefined, undefined, pages);
  const arcs = getDefaultMapshaperAdapter().createArcCollection([
    { xx: Float64Array.of(1, 1, 4, 1), yy: Float64Array.of(1, 4, 1, 1) },
  ]);
  transport.build.mockResolvedValueOnce({
    geometries: [
      {
        kind: 'fill',
        vertices: new Float32Array(12),
        indices: Uint16Array.of(0, 1, 2),
        count: 3,
      },
    ],
    screenSpace: false,
  });
  try {
    // A single-member job reserves four bytes within the 64-byte hard limit.
    cache.begin(64 - 4 - available);
    const request = cache.request(
      { kind: 'fill', arcs, shapes: [[[0]]], interval: 0, bounds: [0, 0, 8, 8] },
      { id: 'layer', sourceId: 'source', revision: 0 },
    );
    cache.finish();
    await vi.waitFor(() => expect(cache.complete(request) || cache.failed(request)).toBe(true));
    if (available < bytes) {
      expect(cache.failed(request)).toBe(true);
      expect(gpu.createMesh).not.toHaveBeenCalled();
    } else {
      expect(
        cache.drawable(request).flatMap((entry) => entry.meshes.map((mesh) => mesh.bytes)),
      ).toEqual([bytes]);
      expect(cache.stats.bytes).toBe(4 + bytes);
    }
  } finally {
    cache.dispose();
  }
});

it('recovers a budget-rejected chunk after another owner releases memory, without repeated retries', async () => {
  const f = fixture(30);
  const a = { ...f.input, ids: Uint32Array.from([0]) },
    b = { ...f.input, ids: Uint32Array.from([1]) };
  f.cache.begin();
  const first = f.cache.request(a, { id: 'a', sourceId: 'a', revision: 0 }),
    second = f.cache.request(b, { id: 'b', sourceId: 'b', revision: 0 });
  f.cache.finish();
  await vi.waitFor(() => expect(f.cache.complete(first) && f.cache.complete(second)).toBe(true));
  const c = { ...f.input, ids: Uint32Array.from([2]) };
  f.cache.begin();
  f.cache.request(a, { id: 'a', sourceId: 'a', revision: 0 });
  f.cache.request(b, { id: 'b', sourceId: 'b', revision: 0 });
  const third = f.cache.request(c, { id: 'c', sourceId: 'c', revision: 0 });
  f.cache.finish();
  await vi.waitFor(() => expect(f.cache.failed(third)).toBe(true));
  f.cache.clear({ sourceId: 'a' });
  f.cache.clear({ sourceId: 'b' });
  f.cache.begin();
  const retry = f.cache.request(c, { id: 'c', sourceId: 'c', revision: 0 });
  f.cache.finish();
  await vi.waitFor(() => expect(f.cache.complete(retry)).toBe(true));
  f.cache.dispose();
});

it('does not inherit a budget retry marker when the retry encounters a real Worker failure', async () => {
  const f = fixture(30),
    input = (id: number) => ({ ...f.input, ids: Uint32Array.of(id) });
  try {
    f.cache.begin();
    const first = f.cache.request(input(0), { id: 'a', sourceId: 'a', revision: 0 }),
      second = f.cache.request(input(1), { id: 'b', sourceId: 'b', revision: 0 });
    f.cache.finish();
    await vi.waitFor(() => expect(f.cache.complete(first) && f.cache.complete(second)).toBe(true));
    f.cache.begin();
    f.cache.request(input(0), { id: 'a', sourceId: 'a', revision: 0 });
    f.cache.request(input(1), { id: 'b', sourceId: 'b', revision: 0 });
    const third = f.cache.request(input(2), { id: 'c', sourceId: 'c', revision: 0 });
    f.cache.finish();
    await vi.waitFor(() => expect(f.cache.failed(third)).toBe(true));
    f.cache.finish();
    await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce());
    f.cache.clear({ sourceId: 'a' });
    f.cache.clear({ sourceId: 'b' });
    f.transport.build.mockRejectedValueOnce(new Error('Worker reconstruction failed'));
    f.cache.begin();
    const retry = f.cache.request(input(2), { id: 'c', sourceId: 'c', revision: 0 });
    f.cache.finish();
    await vi.waitFor(() => expect(f.report).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(f.cache.failed(retry)).toBe(true);
    expect(f.transport.build).toHaveBeenCalledTimes(4);
    expect(f.report.mock.lastCall?.[0].message).toBe('Worker reconstruction failed');
  } finally {
    f.cache.dispose();
  }
});

it.each([
  false,
  true,
])('waits for progressive presentation capacity without reporting or rebuilding temporary admission failures (pending plan: %s)', async (delayedPlan) => {
  const f = fixture(104),
    input = {
      ...f.input,
      shapes: [1, 9, 17, 25].map((n) => [
        [n, n],
        [n + 0.1, n + 0.1],
      ]),
      bounds: [0, 0, 32, 32] as const,
    };
  let interval = 0;
  let planning = false;
  let previous: ReturnType<typeof f.cache.drawable> = [];
  let request: ReturnType<typeof f.cache.request>;
  const draw = () => {
    f.cache.begin();
    request = f.cache.request({ ...input, interval }, { id: 'p', sourceId: 's', revision: 0 });
    f.cache.pin(planning ? previous : f.cache.drawable(request), planning);
    f.cache.finish();
    expect(f.cache.stats.bytes).toBeLessThanOrEqual(208);
  };
  f.invalidate.mockImplementation(draw);
  try {
    draw();
    await vi.waitFor(() => expect(f.cache.complete(request)).toBe(true));
    draw();
    expect(f.cache.stats.bytes).toBe(160);
    previous = f.cache.drawable(request!);
    f.transport.build.mockImplementation(async (packet) => {
      const result = buildGeometryPacket(packet);
      result.geometries = result.geometries.map((g) => ({
        ...g,
        vertices: new Float32Array(4),
        count: 1,
      }));
      return result;
    });
    interval = 1;
    planning = delayedPlan;
    draw();
    if (delayedPlan) {
      await vi.waitFor(() => expect(f.transport.build).toHaveBeenCalledTimes(6));
      for (let i = 0; i < 3; i++) draw();
      expect(f.report).not.toHaveBeenCalled();
      expect(f.transport.build).toHaveBeenCalledTimes(6);
      planning = false;
      draw();
    }
    await vi.waitFor(() => expect(f.cache.complete(request)).toBe(true));
    draw();
    expect(f.transport.build).toHaveBeenCalledTimes(8);
    expect(f.cache.stats.bytes).toBe(96);
    expect(f.cache.stats.failedEntries).toBe(0);
    expect(f.report).not.toHaveBeenCalled();
    expect(f.cache.stats.errors).toBe(0);
  } finally {
    f.cache.dispose();
  }
});

it.each([
  'success',
  'same-text worker failure',
] as const)('defers payload admission after an early presentation wake while another owner can retire memory (%s)', async (outcome) => {
  const f = fixture(164),
    input = {
      ...f.input,
      shapes: [1, 9, 17, 25].map((n) => [
        [n, n],
        [n + 0.1, n + 0.1],
      ]),
      bounds: [0, 0, 32, 32] as const,
    },
    holderInput = {
      ...f.input,
      wholeLayer: true,
      ordered: true,
      shapes: [[6, 6.1, 6.2, 6.3].map((n) => [n, n])],
    };
  let interval = 0,
    finishing = false,
    wakeups = 0;
  let previous: GeometryEntry[] = [];
  let request: GeometryRequest, holder: GeometryRequest;
  let release: (() => void) | undefined;
  const draw = () => {
    f.cache.begin();
    request = f.cache.request({ ...input, interval }, { id: 'p', sourceId: 's', revision: 0 });
    holder = f.cache.request(
      { ...holderInput, interval },
      { id: 'holder', sourceId: 's', revision: 0 },
    );
    const waiting = interval && !f.cache.complete(holder);
    if (waiting) wakeups++;
    f.cache.pin([...(waiting ? previous : f.cache.drawable(request)), ...f.cache.drawable(holder)]);
    finishing = true;
    f.cache.finish();
    finishing = false;
    expect(f.cache.stats.bytes).toBeLessThanOrEqual(328);
  };
  f.invalidate.mockImplementation(draw);
  f.report.mockImplementation(() => expect(finishing).toBe(false));
  try {
    draw();
    await vi.waitFor(() =>
      expect(f.cache.complete(request) && f.cache.complete(holder)).toBe(true),
    );
    draw();
    expect(f.cache.stats.bytes).toBe(232);
    previous = f.cache.drawable(request!);
    f.transport.build.mockImplementation(async (packet) => {
      if (packet.coordinates[0] !== 6) return buildGeometryPacket(packet);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      if (outcome === 'same-text worker failure')
        throw new RangeError(
          'Visible GPU geometry exceeds the bounded working-set limit; zoom in or hide layers. Source data was not simplified or truncated.',
        );
      return {
        ...buildGeometryPacket(packet),
        geometries: [{ kind: 'point', vertices: new Float32Array(4), count: 1 }],
      };
    });
    interval = 1;
    draw();
    await vi.waitFor(() => {
      expect(release).toBeTypeOf('function');
      expect(request.entries?.filter((entry) => entry.requiredBytes !== undefined)).toHaveLength(3);
    });
    expect(wakeups).toBeGreaterThan(1);
    expect(f.report).not.toHaveBeenCalled();
    const builds = f.transport.build.mock.calls.length;
    for (let i = 0; i < 3; i++) draw();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(f.transport.build).toHaveBeenCalledTimes(builds);
    expect(f.report).not.toHaveBeenCalled();
    release!();
    if (outcome === 'success') {
      await vi.waitFor(() =>
        expect(f.cache.complete(request) && f.cache.complete(holder)).toBe(true),
      );
      draw();
      expect(f.report).not.toHaveBeenCalled();
      expect(f.cache.stats.errors).toBe(0);
      expect(f.cache.stats.bytes).toBe(184);
      expect(f.transport.build).toHaveBeenCalledTimes(builds + 3);
    } else {
      await vi.waitFor(() => expect(f.report).toHaveBeenCalledTimes(4));
      for (let i = 0; i < 3; i++) draw();
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(f.report).toHaveBeenCalledTimes(4);
      expect(f.transport.build).toHaveBeenCalledTimes(builds);
    }
  } finally {
    release?.();
    f.cache.dispose();
  }
});

it('schedules a cold known-cost owner whose capacity requires unpublished foreign payload rollback', async () => {
  const f = fixture(50),
    owner = (id: string) => ({ id, sourceId: 's', revision: 0 }),
    entry = (
      id: string,
      layer: string,
      chunk: number,
      bytes: number,
      requiredBytes?: number,
    ): GeometryEntry => ({
      id,
      family: id,
      partition: 'p',
      owner: owner(layer),
      job: { chunk, members: Int32Array.of(chunk) },
      state: requiredBytes === undefined ? 'ready' : 'error',
      meshes: [],
      ranges: [],
      fillRanges: [],
      screenSpace: false,
      bytes,
      used: 0,
      ...(requiredBytes === undefined ? {} : { requiredBytes, error: new RangeError('capacity') }),
    }),
    old = entry('old-a', 'a', 0, 60),
    prefix = entry('prefix-a', 'a', 0, 24),
    blocked = entry('blocked-a', 'a', 1, 4, 20),
    cold = entry('cold-c', 'c', 0, 4, 16),
    request = (
      id: string,
      entries: GeometryEntry[],
      fallback?: GeometryEntry[],
    ): GeometryRequest => ({
      owner: owner(id),
      input: {
        ...f.input,
        wholeLayer: true,
        shapes: id === 'a' ? [[[1, 1]], [[2, 2]]] : [[[3, 3]]],
      },
      plan: {
        key: 'p',
        ready: true,
        count: 2,
        boundsBytes: 0,
        sourceId: 's',
        revision: 0,
        used: 0,
        controller: new AbortController(),
        promise: Promise.resolve({ chunks: 2, membership: Uint32Array.of(0, 1) }),
      },
      key: id,
      frame: 0,
      cursor: 0,
      controller: new AbortController(),
      entries,
      fallback,
    }),
    atomic = request('a', [prefix, blocked], [old]),
    next = request('c', [cold]);
  Reflect.set(f.cache, 'entries', new Map([old, prefix, blocked, cold].map((e) => [e.id, e])));
  Reflect.set(
    f.cache,
    'requests',
    new Map([
      ['a', atomic],
      ['c', next],
    ]),
  );
  Reflect.set(f.cache, 'bytes', 92);
  const draw = () => {
    f.cache.pin([old, ...f.cache.drawable(next)]);
    f.cache.finish();
    expect(f.cache.stats.bytes).toBeLessThanOrEqual(100);
  };
  f.invalidate.mockImplementation(draw);
  try {
    draw();
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(f.transport.build.mock.calls[0][0].coordinates[0]).toBe(3);
    expect(f.cache.isResident(cold)).toBe(true);
    expect(f.cache.stats.bytes).toBeLessThanOrEqual(100);
  } finally {
    f.cache.dispose();
  }
});

it('trims an unpresented intermediate before admitting a replacement selection without evicting its prefix', async () => {
  const f = fixture(),
    input = {
      ...f.input,
      wholeLayer: true,
      ordered: true,
      shapes: Array.from({ length: 8193 }, () => [[1, 1]]),
      ids: Uint32Array.of(0, 4096, 8192),
    };
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const displayed = f.cache.drawable(first);
    f.cache.pin(displayed);
    const intermediate = f.frame({ ...input, interval: 1 });
    await vi.waitFor(() => expect(f.cache.complete(intermediate)).toBe(true));
    Reflect.set(f.cache, 'limit', 77);
    f.cache.begin();
    const latest = f.cache.request(
      { ...input, interval: 2 },
      { id: 'p', sourceId: 's', revision: 0 },
    );
    await vi.waitFor(() => expect(f.cache.complete(latest)).toBe(true));
    f.cache.finish();
    expect(displayed.every((entry) => f.cache.isResident(entry))).toBe(true);
    expect(intermediate.entries?.some((entry) => f.cache.isResident(entry))).toBe(false);
    expect(f.cache.stats.bytes).toBeLessThanOrEqual(154);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it.each([
  'clear',
  'dispose',
] as const)('wakes a pending presentation admission on %s without restoring retired geometry', async (action) => {
  const f = fixture(104),
    input = {
      ...f.input,
      shapes: [1, 9, 17, 25].map((n) => [
        [n, n],
        [n + 0.1, n + 0.1],
      ]),
      bounds: [0, 0, 32, 32] as const,
    };
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    f.cache.pin(f.cache.drawable(first));
    f.transport.build.mockImplementation(async (packet) => ({
      ...buildGeometryPacket(packet),
      geometries: [{ kind: 'point', vertices: new Float32Array(4), count: 1 }],
    }));
    const next = f.frame({ ...input, interval: 1 });
    await vi.waitFor(() => {
      expect(f.transport.build).toHaveBeenCalledTimes(6);
      expect(next.entries?.filter((entry) => f.cache.isResident(entry))).toHaveLength(1);
      expect(f.cache.failed(next)).toBe(false);
    });
    if (action === 'clear') f.cache.clear({ sourceId: 's' });
    else f.cache.dispose();
    await vi.waitFor(() => {
      expect(Reflect.get(f.cache, 'running')).toBe(false);
      expect(f.cache.stats.entries).toBe(0);
      expect(f.cache.stats.bytes).toBe(0);
      expect(f.cache.stats.pending).toBe(0);
    });
    expect(f.report).not.toHaveBeenCalled();
    expect(f.gpu.destroyMesh).toHaveBeenCalledTimes(5);
  } finally {
    f.cache.dispose();
  }
});

it('reports an atomic replacement that cannot fit instead of leaving known-cost failures pending', async () => {
  const f = fixture(84),
    input = {
      ...f.input,
      wholeLayer: true,
      ordered: true,
      shapes: Array.from({ length: 8193 }, () => [
        [1, 1],
        [1.1, 1.1],
      ]),
      ids: Uint32Array.of(0, 4096, 8192),
    };
  let interval = 0;
  let request: ReturnType<typeof f.cache.request>;
  const draw = () => {
    f.cache.begin();
    request = f.cache.request({ ...input, interval }, { id: 'p', sourceId: 's', revision: 0 });
    f.cache.pin(f.cache.drawable(request));
    f.cache.finish();
  };
  f.invalidate.mockImplementation(draw);
  try {
    draw();
    await vi.waitFor(() => expect(f.cache.complete(request)).toBe(true));
    draw();
    const previous = f.cache.drawable(request!);
    f.transport.build.mockImplementation(async (packet) => ({
      ...buildGeometryPacket(packet),
      geometries: [{ kind: 'point', vertices: new Float32Array(4), count: 1 }],
    }));
    interval = 1;
    draw();
    await vi.waitFor(() => expect(f.cache.stats.failedEntries).toBe(2));
    expect(f.cache.drawable(request!)).toEqual(previous);
    expect(f.cache.complete(request!)).toBe(false);
    expect(f.cache.failed(request!)).toBe(true);
    const builds = f.transport.build.mock.calls.length;
    for (let i = 0; i < 3; i++) draw();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(f.transport.build).toHaveBeenCalledTimes(builds);
    expect(f.cache.stats.bytes).toBeLessThanOrEqual(168);
    expect(f.report).toHaveBeenCalledTimes(2);
  } finally {
    f.cache.dispose();
  }
});

it('reserves known retry costs across one Worker batch and does not rebuild losing admissions', async () => {
  const f = fixture(104),
    input = {
      ...f.input,
      shapes: [1, 9, 17, 25].map((n) => [[n, n]]),
      bounds: [0, 0, 32, 32] as const,
    };
  let interval = 0,
    external = 0;
  let request: ReturnType<typeof f.cache.request>;
  const draw = () => {
    f.cache.begin(external);
    request = f.cache.request({ ...input, interval }, { id: 'p', sourceId: 's', revision: 0 });
    f.cache.pin(f.cache.drawable(request));
    f.cache.finish();
  };
  f.invalidate.mockImplementation(draw);
  const result = () => ({
    geometries: [{ kind: 'point' as const, vertices: new Float32Array(8), count: 2 }],
    screenSpace: false,
  });
  try {
    draw();
    await vi.waitFor(() => expect(f.cache.complete(request)).toBe(true));
    draw();
    f.transport.build.mockImplementation(async () => result());
    interval = 1;
    external = 64;
    draw();
    await vi.waitFor(() => expect(f.cache.stats.failedEntries).toBe(4));
    await vi.waitFor(() => expect(f.report).toHaveBeenCalledTimes(4));
    f.transport.build.mockClear();
    const buildBatch = vi.fn(async (packets: Parameters<typeof buildGeometryPacket>[0][]) => {
      expect(f.cache.stats.bytes + external + packets.length * 32).toBeLessThanOrEqual(208);
      return packets.map(() => ({ result: result() }));
    });
    Object.assign(f.transport, { buildBatch });
    external = 0;
    draw();
    await vi.waitFor(() => expect(f.cache.complete(request)).toBe(true));
    const jobs =
      f.transport.build.mock.calls.length +
      buildBatch.mock.calls.reduce((n, [packets]) => n + packets.length, 0);
    expect(jobs).toBe(4);
    expect(f.report).toHaveBeenCalledTimes(4);
    expect(f.cache.stats.failedEntries).toBe(0);
  } finally {
    f.cache.dispose();
  }
});

it.each([
  'success',
  'worker failure',
] as const)('defers a metadata admission report while another owner can retire memory (%s)', async (outcome) => {
  const f = fixture(),
    selectedInput = {
      ...f.input,
      wholeLayer: true,
      ordered: true,
      shapes: Array.from({ length: 8193 }, () => [[1, 1]]),
      ids: Uint32Array.of(0, 4096, 8192),
    },
    holderInput = {
      ...f.input,
      wholeLayer: true,
      ordered: true,
      shapes: [
        [
          [6, 6],
          [6.1, 6.1],
          [6.2, 6.2],
          [6.3, 6.3],
        ],
      ],
    };
  let interval = 0,
    holderInterval = 0;
  let selected: GeometryRequest, holder: GeometryRequest;
  let release: (() => void) | undefined;
  const draw = () => {
    f.cache.begin();
    selected = f.cache.request(
      { ...selectedInput, interval },
      { id: 'p', sourceId: 's', revision: 0 },
    );
    holder = f.cache.request(
      { ...holderInput, interval: holderInterval },
      { id: 'holder', sourceId: 's', revision: 0 },
    );
    f.cache.pin([selected, holder].flatMap((r) => f.cache.drawable(r)));
    f.cache.finish();
    expect(f.cache.stats.bytes).toBeLessThanOrEqual(170);
  };
  f.invalidate.mockImplementation(draw);
  try {
    draw();
    await vi.waitFor(() =>
      expect(f.cache.complete(selected) && f.cache.complete(holder)).toBe(true),
    );
    draw();
    expect(f.cache.stats.bytes).toBe(144);
    Reflect.set(f.cache, 'limit', 85);
    f.transport.build.mockImplementation(async (packet) => {
      if (packet.coordinates[0] === 6) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        if (outcome === 'worker failure') throw new Error('Holder Worker reconstruction failed');
        return {
          ...buildGeometryPacket(packet),
          geometries: [{ kind: 'point', vertices: new Float32Array(4), count: 1 }],
        };
      }
      return buildGeometryPacket(packet);
    });
    holderInterval = 1;
    draw();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    interval = 1;
    draw();
    await vi.waitFor(() => expect(selected.requiredMetadataBytes).toBeDefined());
    await vi.waitFor(() => expect(f.cache.stats.bytes).toBe(152));
    expect(f.cache.drawable(selected!)).toHaveLength(3);
    expect(f.report).not.toHaveBeenCalled();
    expect(f.cache.stats.errors).toBe(0);
    release!();
    if (outcome === 'success') {
      await vi.waitFor(() =>
        expect(f.cache.complete(selected) && f.cache.complete(holder)).toBe(true),
      );
      expect(f.report).not.toHaveBeenCalled();
      expect(f.cache.stats.errors).toBe(0);
    } else {
      await vi.waitFor(() => expect(f.report).toHaveBeenCalledTimes(2));
      expect(f.cache.failed(selected!)).toBe(true);
      expect(f.cache.failed(holder!)).toBe(true);
      const builds = f.transport.build.mock.calls.length;
      for (let i = 0; i < 3; i++) draw();
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(f.report).toHaveBeenCalledTimes(2);
      expect(f.transport.build).toHaveBeenCalledTimes(builds);
    }
  } finally {
    release?.();
    f.cache.dispose();
  }
});

it.each([
  false,
  true,
])('reports quiescent metadata admission once and recovers after frame retirement (self-dependent presentation plan: %s)', async (selfDependentPlan) => {
  const f = fixture(),
    input = {
      ...f.input,
      wholeLayer: true,
      ordered: true,
      shapes: Array.from({ length: 8193 }, () => [[1, 1]]),
      ids: Uint32Array.of(0, 4096, 8192),
    },
    holderInput = selfDependentPlan
      ? { ...input, wholeLayer: false, ordered: false, shapes: input.shapes.slice() }
      : input;
  let interval = 0,
    holderVisible = true;
  let selected: ReturnType<typeof f.cache.request>;
  let holder: ReturnType<typeof f.cache.request>;
  const draw = () => {
    f.cache.begin();
    selected = f.cache.request({ ...input, interval }, { id: 'p', sourceId: 's', revision: 0 });
    const requests = [selected];
    if (holderVisible) {
      holder = f.cache.request(holderInput, {
        id: selfDependentPlan ? 'p' : 'holder',
        sourceId: 's',
        revision: 0,
        ...(selfDependentPlan ? { content: 'fill' } : {}),
      });
      requests.push(holder);
    }
    const shown = requests
      .filter((request) => !(selfDependentPlan && interval && request === holder))
      .flatMap((request) => f.cache.drawable(request));
    if (interval) expect(f.cache.drawable(selected)).toHaveLength(3);
    f.cache.pin(shown, !!interval && selfDependentPlan);
    f.cache.finish();
  };
  f.invalidate.mockImplementation(draw);
  try {
    draw();
    await vi.waitFor(() =>
      expect(f.cache.complete(selected) && f.cache.complete(holder)).toBe(true),
    );
    draw();
    const initialBytes = f.cache.stats.bytes;
    const builds = f.transport.build.mock.calls.length;
    Reflect.set(f.cache, 'limit', initialBytes * 0.55);
    interval = 1;
    draw();
    await vi.waitFor(() => expect(f.cache.failed(selected)).toBe(true));
    const blocked = selected!;
    await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce());
    for (let i = 0; i < 5; i++) draw();
    expect(selected!).toBe(blocked);
    expect(f.cache.stats.bytes).toBe(initialBytes);
    expect(f.cache.stats.errors).toBe(1);
    expect(f.transport.build).toHaveBeenCalledTimes(builds);
    holderVisible = false;
    draw();
    await vi.waitFor(() => expect(f.cache.complete(selected)).toBe(true));
    expect(selected!).not.toBe(blocked);
    expect(f.cache.stats.failedRequests).toBe(0);
    expect(f.cache.stats.bytes).toBeLessThanOrEqual(f.cache.stats.budgetBytes * 2);
    expect(f.cache.stats.errors).toBe(1);
    expect(f.transport.build).toHaveBeenCalledTimes(builds + 3);
    expect(f.report).toHaveBeenCalledOnce();
  } finally {
    f.cache.dispose();
  }
});

it('defers metadata admission while another owner has a fitting known-cost retry after orphan cleanup', async () => {
  const f = fixture(86),
    input = { ...f.input, ids: Uint32Array.of(0) };
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const old = first.entries![0];
    old.bytes = 146;
    Reflect.set(f.cache, 'bytes', 146);
    f.cache.pin([old]);
    Reflect.set(f.cache, 'running', true);
    const retry = f.frame({ ...input, interval: 1 });
    await vi.waitFor(() => expect(retry.entries).not.toBeNull());
    const entry = retry.entries![0];
    entry.state = 'error';
    entry.requiredBytes = 16;
    entry.error = new RangeError('capacity');
    Reflect.set(f.cache, 'running', false);
    const waiting = f.cache.request(f.input, { id: 'a', sourceId: 's', revision: 0 });
    await vi.waitFor(() => expect(waiting.requiredMetadataBytes).toBeDefined());
    f.cache.finish();
    expect(f.cache.stats.bytes).toBe(154);
    expect(f.report).not.toHaveBeenCalled();
    expect(Reflect.get(f.cache, 'nextQueued').call(f.cache).request).toBe(retry);
  } finally {
    Reflect.set(f.cache, 'running', false);
    f.cache.dispose();
  }
});

it.each([
  'report',
  'clear',
  'dispose',
  'capacity',
] as const)('delivers quiescent metadata failure after finish and rechecks %s before notification', async (action) => {
  const f = fixture(86),
    input = { ...f.input, ids: Uint32Array.of(0) };
  let finishing = false;
  f.report.mockImplementation(() => expect(finishing).toBe(false));
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const old = first.entries![0];
    old.bytes = 154;
    Reflect.set(f.cache, 'bytes', 154);
    f.cache.pin([old]);
    Reflect.set(f.cache, 'running', true);
    f.cache.begin();
    f.cache.request(input, { id: 'p', sourceId: 's', revision: 0 });
    const waiting = f.cache.request(f.input, { id: 'a', sourceId: 's', revision: 0 });
    await vi.waitFor(() => expect(waiting.requiredMetadataBytes).toBeDefined());
    expect(f.report).not.toHaveBeenCalled();
    Reflect.set(f.cache, 'running', false);
    finishing = true;
    f.cache.finish();
    finishing = false;
    expect(f.report).not.toHaveBeenCalled();
    if (action === 'clear') f.cache.clear({ layerId: 'a' });
    else if (action === 'dispose') f.cache.dispose();
    else if (action === 'capacity') Reflect.set(f.cache, 'limit', 100);
    if (action === 'report') await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce());
    else {
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(f.report).not.toHaveBeenCalled();
      expect(f.cache.stats.errors).toBe(0);
    }
  } finally {
    Reflect.set(f.cache, 'running', false);
    f.cache.dispose();
  }
});

it.each([
  'validation',
  'worker',
] as const)('does not retry a real %s error when capacity changes', async (failure) => {
  const f = fixture(),
    input = screenPathInput();
  if (failure === 'validation') input.screen.width = 0;
  else
    f.transport.build.mockRejectedValueOnce(
      new RangeError('Geometry selection cache exceeds its bounded working set.'),
    );
  const draw = (externalBytes: number) => {
    f.cache.begin(externalBytes);
    const request = f.cache.request(input, { id: 'p', sourceId: 's', revision: 0 });
    f.cache.finish();
    return request;
  };
  try {
    const failed = draw(128);
    await vi.waitFor(() => expect(f.cache.failed(failed)).toBe(true));
    for (const bytes of [0, 128, 0]) expect(draw(bytes)).toBe(failed);
    expect(f.transport.build).toHaveBeenCalledOnce();
    expect(f.report).toHaveBeenCalledOnce();
  } finally {
    f.cache.dispose();
  }
});

it('notifies a drawable partial result before a deliberately slow later chunk finishes', async () => {
  const f = fixture();
  let release!: () => void;
  let count = 0;
  f.transport.build.mockImplementation(async (packet) => {
    if (++count === 2)
      await new Promise<void>((r) => {
        release = r;
      });
    return buildGeometryPacket(packet);
  });
  const request = f.frame();
  await vi.waitFor(() => expect(f.cache.drawable(request).length).toBe(1));
  await vi.waitFor(() => expect(f.invalidate).toHaveBeenCalled());
  expect(f.cache.complete(request)).toBe(false);
  release();
  await vi.waitFor(() => expect(f.cache.complete(request)).toBe(true));
  f.cache.dispose();
});

it('uses a previous detail level only as provisional geometry, not as the completed new mesh', async () => {
  const f = fixture();
  const old = f.frame();
  await vi.waitFor(() => expect(f.cache.complete(old)).toBe(true));
  const resident = f.cache.drawable(old);
  f.cache.pin(resident);
  let release!: () => void;
  f.transport.build.mockImplementationOnce(async (packet) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return buildGeometryPacket(packet);
  });
  const next = f.frame({ ...f.input, interval: 0.5 });
  await vi.waitFor(() => expect(typeof release).toBe('function'));
  expect(f.cache.complete(next)).toBe(false);
  expect(f.cache.drawable(next)).toEqual(resident);
  release();
  await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
  expect(f.cache.drawable(next)[0]).not.toBe(resident[0]);
  f.cache.dispose();
});

it('lets a bounded compatible camera job finish rather than starving every refinement during navigation', async () => {
  const f = fixture(),
    releases: (() => void)[] = [];
  const arcs = {
    size: () => 1,
    getArcIter() {
      let i = 0;
      return {
        x: 0,
        y: 0,
        hasNext() {
          if (i === 2) return false;
          this.x = 1 + i++;
          this.y = 1;
          return true;
        },
      };
    },
  } as GeometryInput['arcs'];
  const path: GeometryInput = { kind: 'path', interval: 0, bounds: [0, 0, 16, 16], arcs };
  const screen = {
    view: [1, 1, 0, 0] as [number, number, number, number],
    width: 100,
    height: 100,
    pixelRatio: 1,
    initialScale: 0,
    smallArcs: false,
    halfPixel: true,
    cull: false,
    padding: 8,
    revision: 0,
  };
  f.transport.build.mockImplementation(async (packet, signal?: AbortSignal) => {
    await new Promise<void>((resolve, reject) => {
      releases.push(resolve);
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    return buildGeometryPacket(packet);
  });
  f.frame({ ...path, screen });
  await vi.waitFor(() => expect(releases).toHaveLength(1));
  const next = f.frame({ ...path, screen: { ...screen, view: [1, 1, 10, 0] } });
  await vi.waitFor(() => expect(next.entries).not.toBeNull());
  expect(f.cache.stats.cancellations).toBe(0);
  releases[0]();
  await vi.waitFor(() => expect(releases).toHaveLength(2));
  expect(f.cache.complete(next)).toBe(false);
  expect(f.cache.drawable(next)).toHaveLength(1);
  expect(f.cache.drawable(next)[0].screenView).toEqual([1, 1, 0, 0]);
  releases[1]();
  await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
  f.cache.dispose();
});

it('protects preceding-frame requests until every layer has registered its next draw slot', async () => {
  const f = fixture(70);
  const first = f.frame();
  await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
  expect(f.cache.drawable(first)).toHaveLength(3);
  f.cache.begin();
  f.cache.admitExternal(16);
  const next = f.cache.request(f.input, { id: 'p', sourceId: 's', revision: 0 });
  f.cache.finish();
  expect(f.cache.complete(next)).toBe(true);
  expect(f.cache.drawable(next)).toHaveLength(3);
  expect(f.gpu.destroyMesh).not.toHaveBeenCalled();
  expect(f.gpu.createMesh).toHaveBeenCalledTimes(3);
  f.cache.dispose();
});

it('does not report evicted request entries as complete and repairs their draw slots', async () => {
  const f = fixture();
  const first = f.frame();
  await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
  const stale = first.entries![0];
  Reflect.get(f.cache, 'drop').call(f.cache, stale);
  expect(f.cache.complete(first)).toBe(false);
  const next = f.frame();
  await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
  expect(f.cache.drawable(next)).toHaveLength(3);
  expect(f.gpu.createMesh).toHaveBeenCalledTimes(4);
  f.cache.dispose();
});

it.each([
  false,
  true,
])('reuses a resident full fill mesh when a smaller upload coverage is requested (tight budget: %s)', async (tightBudget) => {
  const f = fixture();
  const path = [
    [-10, -10],
    [10, -10],
    [10, 10],
    [-10, 10],
    [-10, -10],
  ];
  const input: GeometryInput = {
    kind: 'fill',
    interval: 0,
    bounds: [-10, -10, 10, 10],
    shapes: [[[0]]],
    arcs: {
      size: () => 1,
      getArcIter() {
        let i = 0;
        return {
          x: 0,
          y: 0,
          hasNext() {
            if (i === path.length) return false;
            [this.x, this.y] = path[i++];
            return true;
          },
        };
      },
    } as unknown as NonNullable<GeometryInput['arcs']>,
  };
  const first = f.frame(input);
  await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
  if (tightBudget) {
    f.cache.pin(first.entries!);
    Reflect.set(f.cache, 'limit', (f.cache.stats.bytes + 2) / 2);
    Reflect.get(f.cache, 'options').retainPresentation = () => true;
  }
  const near = f.frame({ ...input, viewBounds: [-1, -1, 1, 1], storageBounds: [-2, -2, 2, 2] });
  await vi.waitFor(() => expect(f.cache.complete(near)).toBe(true));
  expect(f.gpu.createMesh).toHaveBeenCalledTimes(1);
  expect(f.cache.stats.cacheHits).toBeGreaterThan(0);
  f.cache.dispose();
});

describe('default admitted residency', () => {
  it('retains an admitted far scene across a subset view and small external uploads', async () => {
    const f = fixture(48);
    delete Reflect.get(f.cache, 'options').cacheBytes;
    try {
      const far = f.frame();
      await vi.waitFor(() => expect(f.cache.complete(far)).toBe(true));
      f.frame();
      expect(f.cache.stats.bytes).toBe(72);
      const nearInput = { ...f.input, ids: Uint32Array.of(0) };
      const near = f.frame(nearInput);
      await vi.waitFor(() => expect(f.cache.complete(near)).toBe(true));
      f.frame(nearInput);
      expect(far.entries!.every((entry) => f.cache.isResident(entry))).toBe(true);
      expect(f.cache.stats.evictions).toBe(0);
      f.cache.admitExternal(4);
      expect(far.entries!.every((entry) => f.cache.isResident(entry))).toBe(true);
      const builds = f.cache.stats.builds;
      const restored = f.frame();
      await vi.waitFor(() => expect(f.cache.complete(restored)).toBe(true));
      expect(f.cache.stats.builds).toBe(builds);
      expect(f.cache.stats.evictions).toBe(0);
      expect(f.cache.stats.budgetBytes).toBe(48);
      expect(f.cache.stats.peakBytes).toBeLessThanOrEqual(96);
      expect(f.report).not.toHaveBeenCalled();
    } finally {
      f.cache.dispose();
    }
  });

  it('evicts inactive admitted chunks when external allocations need hard-limit headroom', async () => {
    const f = fixture(48);
    delete Reflect.get(f.cache, 'options').cacheBytes;
    try {
      const far = f.frame();
      await vi.waitFor(() => expect(f.cache.complete(far)).toBe(true));
      f.frame();
      const input = { ...f.input, ids: Uint32Array.of(0) };
      const near = f.frame(input);
      await vi.waitFor(() => expect(f.cache.complete(near)).toBe(true));
      f.frame(input);
      expect(f.cache.stats.bytes).toBe(72);
      f.cache.admitExternal(32);
      expect(f.cache.stats.bytes).toBe(48);
      expect(f.cache.stats.bytes + 32).toBeLessThanOrEqual(96);
      expect(f.cache.isResident(near.entries![0])).toBe(true);
      expect(far.entries!.filter((entry) => f.cache.isResident(entry))).toHaveLength(2);
      expect(() => f.cache.admitExternal(80)).toThrow(RangeError);
      expect(f.cache.isResident(near.entries![0])).toBe(true);
    } finally {
      f.cache.dispose();
    }
  });

  it.each([
    true,
    false,
  ])('keeps the soft target for %s explicit-budget scenes and small default scenes', async (explicit) => {
    const f = fixture(48);
    if (!explicit) delete Reflect.get(f.cache, 'options').cacheBytes;
    try {
      const input = { ...f.input, ids: explicit ? undefined : Uint32Array.of(0) };
      const first = f.frame(input);
      await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
      f.frame(input);
      for (const id of [1, 2]) {
        const nextInput = { ...f.input, ids: Uint32Array.of(id) };
        const next = f.frame(nextInput);
        await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
        f.frame(nextInput);
        expect(f.cache.stats.bytes).toBeLessThanOrEqual(48);
        expect(f.cache.isResident(next.entries![0])).toBe(true);
      }
    } finally {
      f.cache.dispose();
    }
  });

  it.each([
    'source',
    'layer',
    'revision',
    'content',
    'arcs',
    'shapes',
    'interval',
    'layout',
    'clear',
  ] as const)('retires the default allowance after a %s change', async (change) => {
    const f = fixture(48);
    delete Reflect.get(f.cache, 'options').cacheBytes;
    try {
      const far = f.frame();
      await vi.waitFor(() => expect(f.cache.complete(far)).toBe(true));
      f.frame();
      if (change === 'clear') f.cache.clear({ sourceId: 's' });
      const input: GeometryInput = {
        ...f.input,
        ...(change === 'arcs' ? { arcs: { size: () => 0 } as GeometryInput['arcs'] } : {}),
        ...(change === 'shapes' ? { shapes: structuredClone(f.input.shapes) } : {}),
        ...(change === 'interval' ? { interval: 1 } : {}),
        ...(change === 'layout' ? { ordered: true } : {}),
      };
      const owner = {
        id: change === 'layer' ? 'other' : 'p',
        sourceId: change === 'source' ? 'other' : 's',
        revision: change === 'revision' ? 1 : 0,
        content: change === 'content' ? 'other' : undefined,
      };
      const frame = (id: number) => {
        f.cache.begin();
        const request = f.cache.request({ ...input, ids: Uint32Array.of(id) }, owner);
        f.cache.finish();
        return request;
      };
      for (const id of [0, 1, 2]) {
        const next = frame(id);
        await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
        frame(id);
        expect(f.cache.stats.bytes).toBeLessThanOrEqual(48);
        expect(f.cache.isResident(next.entries![0])).toBe(true);
      }
      expect(f.report).not.toHaveBeenCalled();
    } finally {
      f.cache.dispose();
    }
    expect(f.cache.stats.bytes).toBe(0);
  });
});

describe('selective presentation retirement', () => {
  it.each([
    false,
    true,
  ])('reserves external bytes while preserving explicit-budget eager release (%s)', async (explicit) => {
    const f = fixture(48, undefined, () => true);
    if (!explicit) delete Reflect.get(f.cache, 'options').cacheBytes;
    try {
      const far = f.frame();
      await vi.waitFor(() => expect(f.cache.complete(far)).toBe(true));
      f.frame();
      f.cache.pin(far.entries!);
      const input = { ...f.input, ids: Uint32Array.of(0) };
      const near = f.frame(input);
      await vi.waitFor(() => expect(f.cache.complete(near)).toBe(true));
      f.frame(input);
      expect(f.cache.stats.bytes).toBe(72);
      expect(() => f.cache.admitExternal(32)).not.toThrow();
      expect(f.cache.stats.bytes).toBe(explicit ? 24 : 48);
      expect(f.cache.stats.bytes + 32).toBeLessThanOrEqual(96);
      expect(f.cache.isResident(near.entries![0])).toBe(true);
      expect(far.entries!.filter((entry) => f.cache.isResident(entry))).toHaveLength(
        explicit ? 1 : 2,
      );
      expect(() => f.cache.admitExternal(80)).toThrow(RangeError);
      expect(f.cache.isResident(near.entries![0])).toBe(true);
    } finally {
      f.cache.dispose();
    }
  });

  it('protects wanted, active and admitting entries while freeing a retained presentation', async () => {
    const f = fixture(64, undefined, () => true);
    delete Reflect.get(f.cache, 'options').cacheBytes;
    const controller = new AbortController();
    try {
      const input = {
        ...f.input,
        shapes: [[[1, 1]], [[6, 6]], [[12, 12]], [[18, 18]]],
        bounds: [0, 0, 20, 20] as const,
      };
      const far = f.frame(input);
      await vi.waitFor(() => expect(f.cache.complete(far)).toBe(true));
      f.frame(input);
      f.cache.pin(far.entries!);
      const nearInput = { ...input, ids: Uint32Array.of(0) };
      const near = f.frame(nearInput);
      await vi.waitFor(() => expect(f.cache.complete(near)).toBe(true));
      f.frame(nearInput);
      Reflect.set(f.cache, 'active', { entries: new Set([far.entries![1]]), controller });
      Reflect.get(f.cache, 'admitting').add(far.entries![2]);
      expect(() => f.cache.admitExternal(40)).not.toThrow();
      expect(f.cache.stats.bytes).toBe(72);
      expect(far.entries!.slice(0, 3).every((entry) => f.cache.isResident(entry))).toBe(true);
      expect(f.cache.isResident(far.entries![3])).toBe(false);
      expect(controller.signal.aborted).toBe(false);
      expect(() => f.cache.admitExternal(80)).toThrow(RangeError);
      expect(far.entries!.slice(0, 3).every((entry) => f.cache.isResident(entry))).toBe(true);
      expect(controller.signal.aborted).toBe(false);
    } finally {
      Reflect.get(f.cache, 'admitting').clear();
      f.cache.dispose();
    }
  });

  it('releases only the old chunks needed for pending selection metadata', async () => {
    const f = fixture(40, undefined, () => true);
    delete Reflect.get(f.cache, 'options').cacheBytes;
    let release: (() => void) | undefined;
    let waiting = false;
    try {
      const far = f.frame();
      await vi.waitFor(() => expect(f.cache.complete(far)).toBe(true));
      f.frame();
      f.cache.pin(far.entries!);
      f.transport.build.mockImplementationOnce(async (packet) => {
        waiting = true;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return buildGeometryPacket(packet);
      });
      f.frame({ ...f.input, wholeLayer: true, interval: 1, ids: Uint32Array.of(0, 1) });
      await vi.waitFor(() => expect(waiting).toBe(true));
      expect(far.entries!.filter((entry) => f.cache.isResident(entry))).toHaveLength(2);
      expect(f.cache.stats.bytes).toBe(64);
      expect(f.cache.stats.bytes).toBeLessThanOrEqual(80);
      expect(f.report).not.toHaveBeenCalled();
    } finally {
      release?.();
      f.cache.dispose();
    }
  });

  it('releases only the old chunks needed for a pending result upload', async () => {
    const f = fixture(48, undefined, () => true);
    delete Reflect.get(f.cache, 'options').cacheBytes;
    let release: (() => void) | undefined;
    let waiting = false;
    try {
      const far = f.frame();
      await vi.waitFor(() => expect(f.cache.complete(far)).toBe(true));
      f.frame();
      f.cache.pin(far.entries!);
      let calls = 0;
      f.transport.build.mockImplementation(async (packet) => {
        if (++calls === 2) {
          waiting = true;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return buildGeometryPacket(packet);
      });
      const next = f.frame({ ...f.input, interval: 1, ids: Uint32Array.of(0, 1) });
      await vi.waitFor(() => expect(waiting).toBe(true));
      expect(far.entries!.filter((entry) => f.cache.isResident(entry))).toHaveLength(2);
      expect(next.entries![0].state).toBe('ready');
      expect(f.cache.stats.bytes).toBe(80);
      expect(f.cache.stats.bytes).toBeLessThanOrEqual(96);
      expect(f.report).not.toHaveBeenCalled();
    } finally {
      release?.();
      f.cache.dispose();
    }
  });
});

it('does not scan eviction candidates below budget or notify forever for ready requests', async () => {
  const f = fixture(),
    request = f.frame();
  await vi.waitFor(() => expect(f.cache.complete(request)).toBe(true));
  await new Promise((r) => setTimeout(r, 50));
  const notifications = f.invalidate.mock.calls.length;
  const entries = Reflect.get(f.cache, 'entries') as Map<string, unknown>,
    scan = vi.spyOn(entries, 'values');
  f.cache.admitExternal(0);
  expect(scan).not.toHaveBeenCalled();
  scan.mockRestore();
  f.frame();
  await new Promise((r) => setTimeout(r, 50));
  expect(f.transport.build).toHaveBeenCalledTimes(3);
  expect(f.invalidate.mock.calls.length).toBe(notifications);
  f.cache.dispose();
});
it('keeps the final completion notification even after an expensive partial frame', async () => {
  const f = fixture();
  f.cache.didPresent(500);
  const request = f.frame();
  await vi.waitFor(() => expect(f.cache.complete(request)).toBe(true));
  await vi.waitFor(() => expect(f.invalidate).toHaveBeenCalled(), { timeout: 150 });
  f.cache.dispose();
});

it('reuses completed partition plans across LOD identities and releases them on source removal', async () => {
  const f = fixture();
  const first = f.frame();
  await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
  const alternate = f.frame({ ...f.input, shapes: [[[2, 2]], [[7, 7]], [[11, 11]]] });
  await vi.waitFor(() => expect(f.cache.complete(alternate)).toBe(true));
  expect(f.cache.stats.partitions).toBe(2);
  const restored = f.frame();
  await vi.waitFor(() => expect(f.cache.complete(restored)).toBe(true));
  expect(f.cache.stats.partitions).toBe(2);
  expect(f.cache.stats.partitionHits).toBeGreaterThan(0);
  f.cache.clear({ sourceId: 's' });
  expect(f.cache.stats.partitionBytes).toBe(0);
  f.cache.dispose();
});

it('evicts inactive LOD plans when the metadata retention budget is exhausted', async () => {
  const f = fixture(1024 ** 2, 16);
  const a = f.frame();
  await vi.waitFor(() => expect(f.cache.complete(a)).toBe(true));
  const b = f.frame({ ...f.input, shapes: [[[2, 2]], [[7, 7]], [[11, 11]]] });
  await vi.waitFor(() => expect(f.cache.complete(b)).toBe(true));
  f.frame(b.input);
  const again = f.frame();
  await vi.waitFor(() => expect(f.cache.complete(again)).toBe(true));
  expect(f.cache.stats.partitions).toBe(3);
  f.cache.dispose();
  expect(f.cache.stats.partitionBytes).toBe(0);
});

it('skips housekeeping only for unchanged settled resident frames and rechecks pressure or membership', async () => {
  const f = fixture();
  const r = f.frame();
  await vi.waitFor(() => expect(f.cache.complete(r)).toBe(true));
  f.frame();
  const before = f.cache.stats.maintenanceSkips;
  f.frame();
  f.frame();
  expect(f.cache.stats.maintenanceSkips).toBeGreaterThan(before);
  const skipped = f.cache.stats.maintenanceSkips;
  f.cache.begin(123);
  f.cache.request(f.input, { id: 'p', sourceId: 's', revision: 0 });
  f.cache.finish();
  expect(f.cache.stats.maintenanceSkips).toBe(skipped);
  const next = f.frame({ ...f.input, ids: new Uint32Array([1]) });
  await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
  expect(f.cache.stats.maintenanceSkips).toBe(skipped);
  f.cache.begin();
  f.cache.finish();
  expect(f.cache.stats.entries).toBe(0);
  f.cache.clear();
  f.cache.dispose();
  expect(f.gpu.destroyMesh).toHaveBeenCalledTimes(3);
});

it('batches small jobs after first feedback without changing logical meshes', async () => {
  const f = fixture();
  const buildBatch = vi.fn(async (packets: Parameters<typeof buildGeometryPacket>[0][]) =>
    packets.map((p) => ({ result: buildGeometryPacket(p) })),
  );
  Object.assign(f.transport, { buildBatch });
  const r = f.frame();
  await vi.waitFor(() => expect(f.cache.complete(r)).toBe(true));
  expect(f.transport.build).toHaveBeenCalledTimes(1);
  expect(buildBatch).toHaveBeenCalledOnce();
  expect(buildBatch.mock.calls[0][0]).toHaveLength(2);
  expect(f.gpu.createMesh).toHaveBeenCalledTimes(3);
  expect(f.cache.stats.builds).toBe(3);
  f.cache.dispose();
  expect(f.gpu.destroyMesh).toHaveBeenCalledTimes(3);
});
it('isolates one failed batch member while retaining the other completed member', async () => {
  const f = fixture();
  Object.assign(f.transport, {
    buildBatch: vi.fn(async (packets: Parameters<typeof buildGeometryPacket>[0][]) => [
      { error: 'bad geometry' },
      { result: buildGeometryPacket(packets[1]) },
    ]),
  });
  const r = f.frame();
  await vi.waitFor(() => expect(f.cache.failed(r)).toBe(true));
  expect(f.report).toHaveBeenCalledTimes(1);
  expect(f.cache.stats.builds).toBe(2);
  expect(f.cache.drawable(r)).toHaveLength(2);
  f.cache.dispose();
});

it('aborts a retired batch and rebuilds reselected members without stuck reserved cursors', async () => {
  const f = fixture();
  let wait = true;
  const buildBatch = vi.fn(
    (packets: Parameters<typeof buildGeometryPacket>[0][], signal: AbortSignal) => {
      if (!wait) return Promise.resolve(packets.map((p) => ({ result: buildGeometryPacket(p) })));
      wait = false;
      return new Promise<never>((_, reject) =>
        signal.addEventListener(
          'abort',
          () => reject(new DOMException('cancelled', 'AbortError')),
          { once: true },
        ),
      );
    },
  );
  Object.assign(f.transport, { buildBatch });
  f.frame();
  await vi.waitFor(() => expect(buildBatch).toHaveBeenCalledTimes(1));
  f.cache.clear({ sourceId: 's' });
  const next = f.frame(f.input, 1);
  await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
  expect(f.cache.stats.pending).toBe(0);
  expect(f.report).not.toHaveBeenCalled();
  f.cache.dispose();
  expect(f.cache.stats.entries).toBe(0);
});

it("keeps parent requests out of each other's batch and dispatches their first jobs separately", async () => {
  const f = fixture();
  const buildBatch = vi.fn(async (packets: Parameters<typeof buildGeometryPacket>[0][]) =>
    packets.map((p) => ({ result: buildGeometryPacket(p) })),
  );
  Object.assign(f.transport, { buildBatch });
  const second: GeometryInput = {
    ...f.input,
    bounds: [100, 0, 116, 16],
    shapes: [[[101, 1]], [[106, 6]], [[112, 12]]],
  };
  f.cache.begin();
  const a = f.cache.request(f.input, { id: 'p', sourceId: 'a', revision: 0 });
  const b = f.cache.request(second, { id: 'p', sourceId: 'b', revision: 0 });
  f.cache.finish();
  await vi.waitFor(() => expect(f.cache.complete(a) && f.cache.complete(b)).toBe(true));
  expect(f.transport.build).toHaveBeenCalledTimes(2);
  expect(buildBatch).toHaveBeenCalledTimes(2);
  for (const [packets] of buildBatch.mock.calls) {
    const source = packets[0].coordinates[0] < 50;
    expect(packets.every((p) => p.coordinates[0] < 50 === source)).toBe(true);
  }
  f.cache.dispose();
  expect(f.cache.stats.bytes).toBe(0);
});

function threeUploadMeshes() {
  return {
    screenSpace: false,
    geometries: Array.from({ length: 3 }, () => ({
      kind: 'point' as const,
      vertices: new Float32Array(65536 * 4),
      count: 65536,
    })),
  };
}
it('yields within one multi-mesh result without publishing a partial entry', async () => {
  const mib = 1024 ** 2;
  const f = fixture(2 * mib);
  f.transport.build.mockResolvedValueOnce(threeUploadMeshes());
  let observed: boolean | undefined;
  let visibleMeshes: number | undefined;
  let externalError: unknown;
  const create = f.gpu.createMesh.getMockImplementation()!;
  f.gpu.createMesh.mockImplementation((g) => {
    if (f.gpu.createMesh.mock.calls.length === 1)
      setTimeout(() => {
        observed = f.cache.complete(request);
        visibleMeshes = f.cache.stats.visibleMeshes;
        try {
          f.cache.admitExternal(2 * mib);
        } catch (error) {
          externalError = error;
        }
      }, 0);
    return create(g);
  });
  const request = f.frame({ ...f.input, ids: new Uint32Array([0]) });
  await vi.waitFor(() => expect(f.cache.complete(request)).toBe(true));
  expect(observed).toBe(false);
  expect(visibleMeshes).toBe(0);
  expect(externalError).toBeInstanceOf(RangeError);
  expect(f.cache.stats.uploadYields).toBeGreaterThan(0);
  expect(f.cache.stats.peakResultBytes).toBe(3 * mib);
  expect(f.cache.stats.pendingUploadBytes).toBe(0);
  expect(f.cache.drawable(request)[0].meshes).toHaveLength(3);
  f.cache.dispose();
  expect(f.gpu.destroyMesh).toHaveBeenCalledTimes(3);
});
it('source retirement during a result upload cancels the remaining meshes and rolls back its reservation', async () => {
  const f = fixture(16 * 1024 ** 2);
  f.transport.build.mockResolvedValueOnce(threeUploadMeshes());
  const create = f.gpu.createMesh.getMockImplementation()!;
  f.gpu.createMesh.mockImplementation((g) => {
    if (f.gpu.createMesh.mock.calls.length === 1)
      setTimeout(() => f.cache.clear({ sourceId: 's' }), 0);
    return create(g);
  });
  f.frame({ ...f.input, ids: new Uint32Array([0]) });
  await vi.waitFor(() => expect(f.gpu.destroyMesh).toHaveBeenCalled());
  expect(f.gpu.createMesh.mock.calls.length).toBeLessThan(3);
  expect(f.gpu.destroyMesh.mock.calls.length).toBe(f.gpu.createMesh.mock.calls.length);
  expect(f.cache.stats.bytes).toBe(0);
  expect(f.cache.stats.pendingUploadBytes).toBe(0);
  expect(f.report).not.toHaveBeenCalled();
  f.cache.dispose();
});
it('releases a mesh returned after its source is cleared during allocation', async () => {
  const f = fixture(16 * 1024 ** 2);
  f.transport.build.mockResolvedValueOnce(threeUploadMeshes());
  const create = f.gpu.createMesh.getMockImplementation()!;
  f.gpu.createMesh.mockImplementationOnce((g) => {
    f.cache.clear({ sourceId: 's' });
    return create(g);
  });
  const request = f.frame({ ...f.input, ids: Uint32Array.of(0) });
  try {
    await vi.waitFor(() => expect(f.gpu.destroyMesh).toHaveBeenCalledOnce());
    expect(f.gpu.destroyMesh).toHaveBeenCalledWith(f.gpu.createMesh.mock.results[0].value);
    expect(f.gpu.createMesh).toHaveBeenCalledOnce();
    expect(f.cache.drawable(request)).toHaveLength(0);
    expect(f.cache.stats.bytes).toBe(0);
    expect(f.cache.stats.pendingUploadBytes).toBe(0);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});
it('failed partial uploads release their buffers and never leave a ready entry or charged payload', async () => {
  const f = fixture(16 * 1024 ** 2);
  f.transport.build.mockResolvedValueOnce(threeUploadMeshes());
  const create = f.gpu.createMesh.getMockImplementation()!;
  f.gpu.createMesh.mockImplementation((g) => {
    if (f.gpu.createMesh.mock.calls.length === 3) throw new Error('upload failed');
    return create(g);
  });
  const request = f.frame({ ...f.input, ids: new Uint32Array([0]) });
  await vi.waitFor(() => expect(f.cache.failed(request)).toBe(true));
  expect(f.cache.drawable(request)).toHaveLength(0);
  expect(f.gpu.destroyMesh).toHaveBeenCalledTimes(2);
  expect(f.cache.stats.pendingUploadBytes).toBe(0);
  expect(f.cache.stats.bytes).toBe(8);
  f.cache.dispose();
  expect(f.cache.stats.bytes).toBe(0);
});

it('reuses containing fill coverage only at identical membership and detail', async () => {
  const f = fixture();
  const vertices = [
    [-10, -10],
    [10, -10],
    [10, 10],
    [-10, 10],
    [-10, -10],
  ];
  const input: GeometryInput = {
    kind: 'fill',
    interval: 0,
    bounds: [-10, -10, 10, 10],
    shapes: [[[0]]],
    storageBounds: [-8, -8, 8, 8],
    arcs: {
      size: () => 1,
      getArcIter() {
        let i = 0;
        return {
          x: 0,
          y: 0,
          hasNext() {
            if (i === vertices.length) return false;
            [this.x, this.y] = vertices[i++];
            return true;
          },
        };
      },
    } as unknown as GeometryInput['arcs'],
  };
  const a = f.frame(input);
  await vi.waitFor(() => expect(f.cache.complete(a)).toBe(true));
  const b = f.frame({ ...input, storageBounds: [-3, -3, 3, 3] });
  await vi.waitFor(() => expect(f.cache.complete(b)).toBe(true));
  expect(f.gpu.createMesh).toHaveBeenCalledTimes(1);
  expect(f.cache.stats.coverageHits).toBeGreaterThan(0);
  const c = f.frame({ ...input, storageBounds: [-9, -9, 9, 9] });
  await vi.waitFor(() => expect(f.cache.complete(c)).toBe(true));
  expect(f.gpu.createMesh).toHaveBeenCalledTimes(2);
  const d = f.frame({ ...input, interval: 0.5, storageBounds: [-2, -2, 2, 2] });
  await vi.waitFor(() => expect(f.cache.complete(d)).toBe(true));
  expect(f.gpu.createMesh).toHaveBeenCalledTimes(3);
  f.cache.dispose();
});

function fillCoverageInput(centres = [0]): GeometryInput {
  const rings = centres.map((x) => [
    [x - 1, -10],
    [x + 1, -10],
    [x + 1, 10],
    [x - 1, 10],
    [x - 1, -10],
  ]);
  return {
    kind: 'fill',
    sourceSelection: true,
    interval: 0,
    bounds: [-1, -10, centres.at(-1)! + 1, 10],
    shapes: rings.map((_, id) => [[id]]),
    arcs: {
      size: () => rings.length,
      getArcIter(id: number) {
        let i = 0;
        return {
          x: 0,
          y: 0,
          hasNext() {
            if (i === rings[id].length) return false;
            [this.x, this.y] = rings[id][i++];
            return true;
          },
        };
      },
    } as unknown as GeometryInput['arcs'],
  };
}

function delayedFillFixture(delayAt = 1) {
  const f = fixture(),
    features = new FeatureGeometryCache();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.transport.build.mockImplementation(async (packet) => {
    if (f.transport.build.mock.calls.length === delayAt) await gate;
    return buildGeometryPacket(packet, features);
  });
  f.transport.dispose.mockImplementation(() => features.clear());
  return { ...f, release };
}

describe('queued fill coverage reuse', () => {
  it('does not report cache hits for a cold fill that requires its first build', async () => {
    const f = delayedFillFixture();
    try {
      f.release();
      const request = f.frame(fillCoverageInput());
      await vi.waitFor(() => expect(f.cache.complete(request)).toBe(true));
      expect(
        f.cache.drawable(request).flatMap((entry) => entry.meshes.map((mesh) => mesh.count)),
      ).toEqual([6]);
      expect(f.transport.build).toHaveBeenCalledOnce();
      expect(f.cache.stats.cacheHits).toBe(0);
      expect(f.report).not.toHaveBeenCalled();
    } finally {
      f.release();
      f.cache.dispose();
    }
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])('reuses a newly resident fill before dispatch (full: %s, recollect: %s)', async (full, recollect) => {
    const f = delayedFillFixture(),
      input = fillCoverageInput(),
      near = { ...input, storageBounds: [-1, -3, 1, 3] as const };
    let a!: GeometryRequest,
      b!: GeometryRequest,
      recollected: GeometryRequest | undefined,
      observedPartial = false;
    const create = f.gpu.createMesh.getMockImplementation()!;
    f.gpu.createMesh.mockImplementation((geometry) => {
      if (f.gpu.createMesh.mock.calls.length === 1) {
        const before = b.entries;
        observedPartial =
          !f.cache.isResident(a.entries![0]) &&
          Reflect.get(f.cache, 'queued').call(f.cache, b) === before![0] &&
          b.entries === before;
        if (recollect) queueMicrotask(() => (recollected = f.frame({ ...near })));
      }
      return create(geometry);
    });
    try {
      a = f.frame({ ...input, storageBounds: full ? undefined : [-1, -8, 1, 8] });
      await vi.waitFor(() => expect(a.entries?.[0].state).toBe('building'));
      b = f.frame(near);
      await vi.waitFor(() => expect(b.entries?.[0].state).toBe('queued'));
      const queued = b.entries!,
        orphan = queued[0];
      expect(a.plan).toBe(b.plan);
      expect(a.entries![0].job.members).toEqual(Int32Array.of(0));
      expect(orphan.job.members).toEqual(Int32Array.of(0));
      f.release();
      await vi.waitFor(() => expect(f.cache.complete(b)).toBe(true));
      expect(observedPartial).toBe(true);
      if (recollect) expect(recollected).toBe(b);
      expect(f.transport.build).toHaveBeenCalledTimes(1);
      expect(b.entries).not.toBe(queued);
      expect(b.entries![0]).toBe(a.entries![0]);
      expect(
        f.cache.drawable(b).flatMap((entry) => entry.meshes.map((mesh) => mesh.count)),
      ).toEqual([6]);
      expect(orphan.bytes).toBe(0);
      expect(f.cache.stats.entries).toBe(1);
      expect(f.cache.stats.visibleChunks).toBe(1);
      expect(f.cache.stats.pending).toBe(0);
      expect(f.cache.stats.bytes).toBe(a.entries![0].bytes);
      expect(f.cache.stats.cancellations).toBe(0);
      expect(f.cache.stats.evictions).toBe(0);
      expect(f.cache.stats.cacheHits).toBeGreaterThan(0);
      if (!full) expect(f.cache.stats.coverageHits).toBeGreaterThan(0);
      expect(f.gpu.createMesh).toHaveBeenCalledOnce();
      expect(f.report).not.toHaveBeenCalled();
    } finally {
      f.release();
      f.cache.dispose();
    }
  });

  it('rechecks later jobs inside a batch after its first job requires a build', async () => {
    const f = delayedFillFixture(3),
      input = fillCoverageInput([0, 4, 8]),
      buildBatch = vi.fn(async (packets) =>
        packets.map((packet: Parameters<typeof buildGeometryPacket>[0]) => ({
          result: buildGeometryPacket(packet),
        })),
      );
    Reflect.get(f.cache, 'worker').buildBatch = buildBatch;
    try {
      const a = f.frame({ ...input, storageBounds: [6, -8, 10, 8] });
      await vi.waitFor(() => expect(a.entries?.[2].state).toBe('building'));
      const b = f.frame({ ...input, storageBounds: [-2, -3, 10, 3] });
      await vi.waitFor(() =>
        expect(b.entries?.every((entry) => entry.state === 'queued')).toBe(true),
      );
      const before = b.entries!,
        orphan = before[2];
      f.release();
      await vi.waitFor(() => expect(f.cache.complete(b)).toBe(true));
      expect(b.entries).not.toBe(before);
      expect(b.entries![2]).toBe(a.entries![2]);
      expect(orphan.bytes).toBe(0);
      expect(
        f.cache.drawable(b).flatMap((entry) => entry.meshes.map((mesh) => mesh.count)),
      ).toEqual([6, 6, 6]);
      expect(f.transport.build).toHaveBeenCalledTimes(5);
      expect(buildBatch).not.toHaveBeenCalled();
      expect(f.cache.stats.pending).toBe(0);
      expect(f.report).not.toHaveBeenCalled();
    } finally {
      f.release();
      f.cache.dispose();
    }
  });

  it('replaces shared queued metadata in every current draw slot before releasing it', async () => {
    const f = delayedFillFixture(),
      input = fillCoverageInput(),
      near = { ...input, storageBounds: [-1, -3, 1, 3] as const },
      owner = { id: 'p', sourceId: 's', revision: 0 };
    try {
      const a = f.frame({ ...input, storageBounds: [-1, -8, 1, 8] });
      await vi.waitFor(() => expect(a.entries?.[0].state).toBe('building'));
      f.cache.begin();
      const b = f.cache.request(near, owner),
        c = f.cache.request(near, owner);
      f.cache.finish();
      await vi.waitFor(() => expect(b.entries?.[0].state === 'queued' && !!c.entries).toBe(true));
      const orphan = b.entries![0];
      expect(c.entries![0]).toBe(orphan);
      expect(f.cache.stats.visibleChunks).toBe(1);
      f.release();
      await vi.waitFor(() => expect(f.cache.complete(b) && f.cache.complete(c)).toBe(true));
      expect(b.entries![0]).toBe(a.entries![0]);
      expect(c.entries![0]).toBe(a.entries![0]);
      expect(orphan.bytes).toBe(0);
      expect(f.cache.stats.entries).toBe(1);
      expect(f.cache.stats.bytes).toBe(a.entries![0].bytes);
      expect(f.transport.build).toHaveBeenCalledTimes(1);
      expect(f.gpu.destroyMesh).not.toHaveBeenCalled();
      expect(f.report).not.toHaveBeenCalled();
    } finally {
      f.release();
      f.cache.dispose();
    }
  });

  it.each([
    'coverage',
    'membership',
    'detail',
  ] as const)('builds queued fills with incompatible %s', async (difference) => {
    const f = delayedFillFixture(),
      source = fillCoverageInput(),
      input = { ...source, shapes: [[[0]], [[0]]], ids: Uint32Array.of(0) };
    try {
      const a = f.frame({ ...input, storageBounds: [-1, -8, 1, 8] });
      await vi.waitFor(() => expect(a.entries?.[0].state).toBe('building'));
      const b = f.frame({
        ...input,
        interval: difference === 'detail' ? 0.5 : 0,
        ids: Uint32Array.of(difference === 'membership' ? 1 : 0),
        storageBounds: difference === 'coverage' ? [-1, -9, 1, 9] : [-1, -3, 1, 3],
      });
      await vi.waitFor(() => expect(b.entries?.[0].state).toBe('queued'));
      f.release();
      await vi.waitFor(() => expect(f.cache.complete(b)).toBe(true));
      expect(b.entries![0]).not.toBe(a.entries![0]);
      expect(f.transport.build).toHaveBeenCalledTimes(2);
      expect(f.cache.stats.cancellations).toBe(0);
      expect(f.report).not.toHaveBeenCalled();
    } finally {
      f.release();
      f.cache.dispose();
    }
  });

  it('builds the queued fill if the containing result loses residency before dispatch', async () => {
    const f = delayedFillFixture(),
      input = fillCoverageInput(),
      create = f.gpu.createMesh.getMockImplementation()!;
    let a!: GeometryRequest;
    f.gpu.createMesh.mockImplementation((geometry) => {
      if (f.gpu.createMesh.mock.calls.length === 1)
        queueMicrotask(() => Reflect.get(f.cache, 'drop').call(f.cache, a.entries![0]));
      return create(geometry);
    });
    try {
      a = f.frame({ ...input, storageBounds: [-1, -8, 1, 8] });
      await vi.waitFor(() => expect(a.entries?.[0].state).toBe('building'));
      const b = f.frame({ ...input, storageBounds: [-1, -3, 1, 3] });
      await vi.waitFor(() => expect(b.entries?.[0].state).toBe('queued'));
      f.release();
      await vi.waitFor(() => expect(f.cache.complete(b)).toBe(true));
      expect(f.cache.isResident(a.entries![0])).toBe(false);
      expect(b.entries![0]).not.toBe(a.entries![0]);
      expect(f.transport.build).toHaveBeenCalledTimes(2);
      expect(f.report).not.toHaveBeenCalled();
    } finally {
      f.release();
      f.cache.dispose();
    }
  });

  it('does not restore queued fill requests after their source is cleared', async () => {
    const f = delayedFillFixture(),
      input = fillCoverageInput();
    try {
      const a = f.frame({ ...input, storageBounds: [-1, -8, 1, 8] });
      await vi.waitFor(() => expect(a.entries?.[0].state).toBe('building'));
      const b = f.frame({ ...input, storageBounds: [-1, -3, 1, 3] });
      await vi.waitFor(() => expect(b.entries?.[0].state).toBe('queued'));
      f.cache.clear({ sourceId: 's' });
      f.release();
      await vi.waitFor(() => expect(Reflect.get(f.cache, 'active')).toBeNull());
      expect(b.controller.signal.aborted).toBe(true);
      expect(f.cache.stats.entries).toBe(0);
      expect(f.cache.stats.pending).toBe(0);
      expect(f.cache.stats.bytes).toBe(0);
      expect(f.gpu.createMesh).not.toHaveBeenCalled();
      expect(f.transport.build).toHaveBeenCalledTimes(1);
      expect(f.report).not.toHaveBeenCalled();
    } finally {
      f.release();
      f.cache.dispose();
    }
  });
});

function handoffInput(kind: 'point' | 'path' | 'fill'): GeometryInput {
  const points = [
    [1.1, 1.1],
    [1.2, 1.1],
    [1.3, 1.1],
    [0.1, 0.1],
  ];
  const rings = points.map(([x, y]) => [
    [x, y],
    [x + 0.02, y],
    [x + 0.02, y + 0.02],
    [x, y + 0.02],
    [x, y],
  ]);
  const arcs = {
    size: () => rings.length,
    getArcIter(id: number) {
      const ring = rings[id < 0 ? ~id : id];
      let at = 0;
      return {
        x: 0,
        y: 0,
        hasNext() {
          if (at === ring.length) return false;
          [this.x, this.y] = ring[at++];
          return true;
        },
      };
    },
  } as GeometryInput['arcs'];
  return {
    kind,
    bounds: [0, 0, 16, 16],
    interval: 0,
    ...(kind === 'point' ? { shapes: points.map((p) => [p]) } : { arcs }),
    ...(kind === 'fill' ? { shapes: rings.map((_, i) => [[i]]) } : {}),
  };
}

function screenPathInput(): GeometryInput & { screen: NonNullable<GeometryInput['screen']> } {
  const input = handoffInput('path'),
    arcs = input.arcs!;
  return {
    ...input,
    arcs: {
      size: () => arcs.size(),
      getArcIter(id: number) {
        const iter = arcs.getArcIter(id);
        let n = 0;
        return {
          get x() {
            return iter.x;
          },
          get y() {
            return iter.y;
          },
          hasNext: () => n++ < 2 && iter.hasNext(),
        };
      },
    } as GeometryInput['arcs'],
    sourceSelection: true,
    wholeLayer: true,
    screen: {
      view: [16, -16, -128, 128],
      width: 100,
      height: 100,
      pixelRatio: 2,
      initialScale: 0,
      smallArcs: false,
      halfPixel: true,
      cull: false,
      padding: 8,
      revision: 0,
    },
  };
}

it('reuploads full fill results after GPU eviction and viewport invisibility without rebuilding', async () => {
  const f = fixture(1024),
    input = { ...handoffInput('fill'), sourceSelection: true },
    read = vi.spyOn(input.arcs!, 'getArcIter');
  f.transport.build.mockImplementation(async (packet) => ({
    ...buildGeometryPacket(packet),
    preparationMs: 12,
    directFeatures: 7,
    uploadCulledBytes: 9,
  }));
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const original = f.gpu.createMesh.mock.calls.map(([g]) => g),
      values = original.map((g) => ({ vertices: g.vertices.slice(), indices: g.indices?.slice() })),
      builds = f.transport.build.mock.calls.length,
      preparationMs = f.cache.stats.preparationMs,
      directFeatures = f.cache.stats.directFeatures,
      uploadCulledBytes = f.cache.stats.uploadCulledBytes;
    const near = f.frame({ ...input, viewBounds: [8, 8, 9, 9] });
    await vi.waitFor(() => expect(f.cache.complete(near)).toBe(true));
    expect(near.entries).toEqual([]);
    f.cache.admitExternal(f.cache.stats.budgetBytes);
    expect(first.entries!.every((entry) => !f.cache.isResident(entry))).toBe(true);
    expect(f.gpu.destroyMesh).toHaveBeenCalledTimes(original.length);
    read.mockClear();
    const far = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(far)).toBe(true));
    expect(f.transport.build).toHaveBeenCalledTimes(builds);
    expect(read).not.toHaveBeenCalled();
    expect(f.cache.stats.fillResultHits).toBe(builds);
    expect(f.gpu.createMesh).toHaveBeenCalledTimes(original.length * 2);
    const replayed = f.gpu.createMesh.mock.calls.slice(original.length).map(([g]) => g);
    for (let i = 0; i < original.length; i++) {
      expect(replayed[i].vertices).toBe(original[i].vertices);
      expect(replayed[i].indices).toBe(original[i].indices);
      expect(replayed[i].vertices).toEqual(values[i].vertices);
      expect(replayed[i].indices).toEqual(values[i].indices);
    }
    expect(f.cache.stats.preparationMs).toBe(preparationMs);
    expect(f.cache.stats.directFeatures).toBe(directFeatures);
    expect(f.cache.stats.uploadCulledBytes).toBe(uploadCulledBytes);
    expect(f.cache.stats.fillResultCacheBytes).toBeGreaterThan(0);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
  expect(f.cache.stats.fillResultCacheBytes).toBe(0);
  expect(f.cache.stats.fillResultCacheEntries).toBe(0);
});

async function evictFillEntries(f: ReturnType<typeof fixture>, input: GeometryInput) {
  const first = f.frame(input);
  await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
  const near = f.frame({ ...input, viewBounds: [8, 8, 9, 9] });
  await vi.waitFor(() => expect(f.cache.complete(near)).toBe(true));
  expect(near.entries).toEqual([]);
  f.cache.admitExternal(f.cache.stats.budgetBytes);
  expect(first.entries!.every((entry) => !f.cache.isResident(entry))).toBe(true);
  return first;
}

it('replays a cached fill while an earlier uncached packet is held in the same batch', async () => {
  const f = fixture(4096),
    input = fillCoverageInput([0, 4, 8]),
    read = vi.spyOn(input.arcs!, 'getArcIter'),
    builtMembers: number[] = [];
  let waiting = false,
    release!: () => void;
  const gate = new Promise<void>((resolve) => {
      release = resolve;
    }),
    build = async (packet: Parameters<typeof buildGeometryPacket>[0]) => {
      builtMembers.push(packet.featureIds![0]);
      if (packet.featureIds![0] === 1) {
        waiting = true;
        await gate;
      }
      return buildGeometryPacket(packet);
    },
    buildBatch = vi.fn(async (packets: Parameters<typeof buildGeometryPacket>[0][]) =>
      Promise.all(packets.map(async (packet) => ({ result: await build(packet) }))),
    );
  f.transport.build.mockImplementation(build);
  Object.assign(f.transport, { buildBatch });
  try {
    const warm = f.frame({ ...input, ids: Uint32Array.of(2) });
    await vi.waitFor(() => expect(f.cache.complete(warm)).toBe(true));
    const builds = f.transport.build.mock.calls.length;
    const near = f.frame({ ...input, viewBounds: [100, 100, 101, 101] });
    await vi.waitFor(() => expect(f.cache.complete(near)).toBe(true));
    f.cache.admitExternal(f.cache.stats.budgetBytes);
    expect(warm.entries!.every((entry) => !f.cache.isResident(entry))).toBe(true);
    expect(f.cache.stats.fillResultCacheEntries).toBe(1);
    read.mockClear();
    const next = f.frame(input);
    await vi.waitFor(() => expect(waiting).toBe(true));
    expect(next.entries!.map((entry) => entry.state)).toEqual(['ready', 'building', 'ready']);
    expect(f.cache.complete(next)).toBe(false);
    expect(f.cache.isResident(next.entries![2])).toBe(true);
    expect(f.cache.stats.fillResultHits).toBe(1);
    expect(builtMembers).toEqual([2, 0, 1]);
    expect(read.mock.calls.some(([id]) => id === 0)).toBe(true);
    expect(read.mock.calls.some(([id]) => id === 1)).toBe(true);
    expect(read.mock.calls.some(([id]) => id === 2)).toBe(false);
    release();
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(next.entries).toHaveLength(3);
    expect(f.transport.build).toHaveBeenCalledTimes(builds + 2);
    expect(buildBatch).not.toHaveBeenCalled();
    expect(builtMembers).toEqual([2, 0, 1]);
    expect(read.mock.calls.some(([id]) => id === 2)).toBe(false);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    release();
    f.cache.dispose();
  }
});

it.each([
  'source',
  'layer',
  'revision',
  'plan',
] as const)('invalidates retained full fill arrays on %s changes after GPU eviction', async (change) => {
  const f = fixture(1024),
    input = { ...handoffInput('fill'), sourceSelection: true };
  try {
    const first = await evictFillEntries(f, input);
    expect(f.cache.stats.fillResultCacheBytes).toBeGreaterThan(0);
    const builds = f.transport.build.mock.calls.length;
    if (change === 'source') f.cache.clear({ sourceId: 's' });
    if (change === 'layer') f.cache.clear({ layerId: 'p' });
    if (change === 'source' || change === 'layer') {
      expect(f.cache.stats.fillResultCacheBytes).toBe(0);
      expect(f.cache.stats.fillResultCacheEntries).toBe(0);
    }
    if (change === 'plan') {
      f.options.partitionCacheBytes = f.cache.stats.partitionBytes;
      const replacementInput = { ...input, arcs: { ...input.arcs! } },
        replacement = f.frame(replacementInput);
      await vi.waitFor(() => expect(f.cache.complete(replacement)).toBe(true));
      f.frame(replacementInput);
      expect(Reflect.get(f.cache, 'plans').has(first.plan.key)).toBe(false);
      expect(f.cache.stats.fillResultCacheEntries).toBe(0);
    }
    const next = f.frame(input, change === 'revision' ? 1 : 0);
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(f.transport.build.mock.calls.length).toBeGreaterThan(builds);
    expect(f.cache.stats.fillResultHits).toBe(0);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it.each([
  'membership',
  'interval',
  'arcs',
  'content',
  'layout',
] as const)('keeps retained full fill identity exact after changing %s', async (change) => {
  const f = fixture(1024),
    input = { ...handoffInput('fill'), sourceSelection: true };
  try {
    await evictFillEntries(f, input);
    const builds = f.transport.build.mock.calls.length;
    f.cache.begin();
    const next = f.cache.request(
      {
        ...input,
        ...(change === 'membership' ? { ids: Uint32Array.of(0, 1) } : {}),
        ...(change === 'interval' ? { interval: 1 } : {}),
        ...(change === 'arcs' ? { arcs: { ...input.arcs! } } : {}),
        ...(change === 'layout' ? { spatialOrder: true } : {}),
      },
      { id: 'p', sourceId: 's', revision: 0, content: change === 'content' ? 'other' : undefined },
    );
    f.cache.finish();
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(f.transport.build.mock.calls.length).toBeGreaterThan(builds);
    expect(f.cache.stats.fillResultHits).toBe(0);
    if (change === 'membership')
      expect(next.entries!.flatMap((entry) => [...entry.job.members])).toEqual([0, 1]);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it('excludes partially covered fills from the final result cache', async () => {
  const f = fixture(1024),
    input = {
      ...handoffInput('fill'),
      sourceSelection: true,
      viewBounds: [1.11, 1.11, 1.115, 1.115] as const,
      storageBounds: [1.11, 1.11, 1.115, 1.115] as const,
    };
  try {
    const first = await evictFillEntries(f, input),
      builds = f.transport.build.mock.calls.length;
    expect(first.entries!.every((entry) => !!entry.coverage)).toBe(true);
    expect(f.cache.stats.fillResultCacheBytes).toBe(0);
    const next = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(f.transport.build.mock.calls.length).toBeGreaterThan(builds);
    expect(f.cache.stats.fillResultHits).toBe(0);
  } finally {
    f.cache.dispose();
  }
});

it('lets final fills displace packed paths inside the existing shared CPU quota', async () => {
  const f = fixture(1024 ** 2),
    path = screenPathInput(),
    fill = { ...handoffInput('fill'), sourceSelection: true };
  path.arcs = {
    size: () => 4,
    getArcIter(id: number) {
      let at = 0;
      return {
        x: 0,
        y: 0,
        hasNext() {
          this.x = id + at / 512;
          this.y = at / 512;
          return at++ < 256;
        },
      };
    },
  } as GeometryInput['arcs'];
  try {
    const warm = f.frame(path);
    await vi.waitFor(() => expect(f.cache.complete(warm)).toBe(true));
    const before = f.cache.stats,
      quota = before.partitionBytes + before.selectionCacheBytes + before.packedCacheBytes;
    expect(before.packedCacheBytes).toBeGreaterThan(8000);
    f.options.partitionCacheBytes = quota;
    f.cache.begin();
    const retained = f.cache.request(path, { id: 'p', sourceId: 's', revision: 0 }),
      added = f.cache.request(fill, { id: 'fill', sourceId: 's', revision: 0 });
    f.cache.finish();
    await vi.waitFor(() =>
      expect(f.cache.complete(retained) && f.cache.complete(added)).toBe(true),
    );
    const after = f.cache.stats;
    expect(after.fillResultCacheBytes).toBeGreaterThan(0);
    expect(after.packedCacheBytes).toBeLessThan(before.packedCacheBytes);
    expect(
      after.partitionBytes +
        after.selectionCacheBytes +
        after.packedCacheBytes +
        after.fillResultCacheBytes,
    ).toBeLessThanOrEqual(quota);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it('skips an oversized final fill backing allocation without flushing warm paths', async () => {
  const f = fixture(1024 ** 2, 16384),
    path = screenPathInput(),
    input = { ...handoffInput('fill'), sourceSelection: true, ids: Uint32Array.of(0) };
  f.transport.build.mockImplementation(async (packet) => {
    const result = buildGeometryPacket(packet);
    if (packet.kind === 'fill')
      for (const g of result.geometries) {
        const vertices = new Float32Array(new ArrayBuffer(32768), 0, g.vertices.length);
        vertices.set(g.vertices);
        g.vertices = vertices;
      }
    return result;
  });
  try {
    const warm = f.frame(path);
    await vi.waitFor(() => expect(f.cache.complete(warm)).toBe(true));
    const packed = f.cache.stats.packedCacheBytes;
    f.cache.begin();
    const retained = f.cache.request(path, { id: 'p', sourceId: 's', revision: 0 }),
      added = f.cache.request(input, { id: 'fill', sourceId: 's', revision: 0 });
    f.cache.finish();
    await vi.waitFor(() =>
      expect(f.cache.complete(retained) && f.cache.complete(added)).toBe(true),
    );
    expect(f.cache.stats.fillResultCacheBytes).toBe(0);
    expect(f.cache.stats.packedCacheBytes).toBe(packed);
  } finally {
    f.cache.dispose();
  }
});

it.each([
  'members',
  'components',
] as const)('checks exact cached fill %s even when the identity hash matches', async (change) => {
  const f = fixture(1024),
    input = { ...handoffInput('fill'), sourceSelection: true, ids: Uint32Array.of(0) };
  try {
    const original = await evictFillEntries(f, input);
    const hidden = f.frame({
      ...input,
      ids: Uint32Array.of(1),
      viewBounds: [8, 8, 9, 9],
    });
    await vi.waitFor(() => expect(f.cache.complete(hidden)).toBe(true));
    expect(hidden.entries).toEqual([]);

    const job = original.entries![0].job,
      builds = f.transport.build.mock.calls.length;
    if (change === 'members') job.members = Int32Array.of(1);
    else job.components = Uint32Array.of(1);

    const next = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(f.transport.build).toHaveBeenCalledTimes(builds + 1);
    expect(f.cache.stats.fillResultHits).toBe(0);
    expect(next.entries![0].job.members).toEqual(Int32Array.of(0));
  } finally {
    f.cache.dispose();
  }
});

it('charges a retained fill backing buffer once across shared typed-array views', async () => {
  const f = fixture(1024, 10000),
    input = { ...handoffInput('fill'), sourceSelection: true, ids: Uint32Array.of(0) };
  f.transport.build.mockImplementation(async (packet) => {
    const result = buildGeometryPacket(packet),
      backing = new ArrayBuffer(8192);
    for (const g of result.geometries) {
      const vertices = new Float32Array(backing, 0, g.vertices.length),
        indices = new Uint16Array(backing, 1024, g.indices!.length),
        bounds = new Float64Array(backing, 2048, g.fillRanges!.bounds.length);
      vertices.set(g.vertices);
      indices.set(g.indices!);
      bounds.set(g.fillRanges!.bounds);
      g.vertices = vertices;
      g.indices = indices;
      g.fillRanges = { ...g.fillRanges!, bounds };
    }
    return result;
  });
  try {
    await evictFillEntries(f, input);
    const stats = f.cache.stats;
    expect(stats.fillResultCacheEntries).toBe(1);
    expect(stats.fillResultCacheBytes).toBeGreaterThan(8192);
    expect(
      stats.fillResultCacheBytes + stats.partitionBytes + stats.selectionCacheBytes,
    ).toBeLessThanOrEqual(10000);
    const next = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(f.transport.build).toHaveBeenCalledOnce();
    expect(f.cache.stats.fillResultHits).toBe(1);
  } finally {
    f.cache.dispose();
  }
});

it.each([
  'clear',
  'dispose',
  'cancel',
] as const)('rolls back a yielded fill replay on %s without reviving its CPU payload', async (action) => {
  const f = fixture(8 * 1024 ** 2),
    input = { ...handoffInput('fill'), sourceSelection: true, ids: Uint32Array.of(0) };
  f.transport.build.mockImplementation(async (packet) => {
    const result = buildGeometryPacket(packet),
      g = result.geometries[0];
    result.geometries = Array.from({ length: 3 }, () => {
      const vertices = new Float32Array((2 * 1024 ** 2) / 4);
      vertices.set(g.vertices);
      return { ...g, vertices };
    });
    return result;
  });
  try {
    await evictFillEntries(f, input);
    expect(f.cache.stats.fillResultCacheEntries).toBe(1);
    const create = f.gpu.createMesh.getMockImplementation()!;
    f.gpu.createMesh.mockImplementation((g) => {
      setTimeout(() => {
        if (action === 'clear') f.cache.clear({ sourceId: 's' });
        else if (action === 'dispose') f.cache.dispose();
        else {
          f.cache.cancel(next);
          f.cache.finish();
        }
      }, 0);
      return create(g);
    });
    const next = f.frame(input);
    await vi.waitFor(() => expect(Reflect.get(f.cache, 'running')).toBe(false));
    await vi.waitFor(() => expect(f.gpu.createMesh).toHaveBeenCalledTimes(4));
    await vi.waitFor(() => expect(Reflect.get(f.cache, 'running')).toBe(false));
    expect(f.transport.build).toHaveBeenCalledOnce();
    expect(f.gpu.destroyMesh).toHaveBeenCalledTimes(4);
    expect(f.cache.stats.bytes).toBe(0);
    expect(f.cache.stats.fillResultCacheEntries).toBe(0);
    expect(f.cache.stats.fillResultCacheBytes).toBe(0);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it('yields between small cached fill uploads when the replay slice reaches four milliseconds', async () => {
  const f = fixture(1024),
    input = { ...handoffInput('fill'), sourceSelection: true };
  try {
    await evictFillEntries(f, input);
    const uploads = f.gpu.createMesh.mock.calls.length,
      create = f.gpu.createMesh.getMockImplementation()!;
    f.gpu.createMesh.mockImplementation((g) => {
      setTimeout(() => f.cache.clear({ sourceId: 's' }), 0);
      const deadline = performance.now() + 5;
      while (performance.now() < deadline) {}
      return create(g);
    });
    f.frame(input);
    await vi.waitFor(() => expect(f.gpu.createMesh).toHaveBeenCalledTimes(uploads + 1));
    await vi.waitFor(() => expect(Reflect.get(f.cache, 'running')).toBe(false));
    expect(f.transport.build).toHaveBeenCalledTimes(2);
    expect(f.cache.stats.bytes).toBe(0);
    expect(f.cache.stats.fillResultCacheBytes).toBe(0);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it('does not retain a full fill Worker result returned after its source was cleared', async () => {
  const f = fixture(),
    input = { ...handoffInput('fill'), sourceSelection: true };
  let release!: () => void;
  f.transport.build.mockImplementation(async (packet) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return buildGeometryPacket(packet);
  });
  try {
    f.frame(input);
    await vi.waitFor(() => expect(typeof release).toBe('function'));
    f.cache.clear({ sourceId: 's' });
    release();
    await vi.waitFor(() => expect(Reflect.get(f.cache, 'running')).toBe(false));
    expect(f.gpu.createMesh).not.toHaveBeenCalled();
    expect(f.cache.stats.fillResultCacheEntries).toBe(0);
    expect(f.cache.stats.fillResultCacheBytes).toBe(0);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    release?.();
    f.cache.dispose();
  }
});

function transferPathInput(packet: Parameters<typeof buildGeometryPacket>[0]) {
  const remote = structuredClone(packet, {
    transfer: [packet.coordinates.buffer, packet.offsets.buffer, packet.features.buffer],
  });
  return {
    remote,
    restore() {
      const returned = structuredClone(
        { coordinates: remote.coordinates, offsets: remote.offsets, features: remote.features },
        { transfer: [remote.coordinates.buffer, remote.offsets.buffer, remote.features.buffer] },
      );
      Object.assign(packet, returned);
      return returned;
    },
  };
}

it('keeps valid source packets across offscreen GPU eviction and invalidates them on revision', async () => {
  const f = fixture(1024),
    input = { ...screenPathInput(), wholeLayer: false };
  const read = vi.spyOn(input.arcs!, 'getArcIter');
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const bytes = f.cache.stats.packedCacheBytes;
    expect(bytes).toBeGreaterThan(0);
    const hidden = f.frame({ ...input, viewBounds: [8, 8, 9, 9] });
    await vi.waitFor(() => expect(f.cache.complete(hidden)).toBe(true));
    expect(hidden.entries).toEqual([]);
    f.frame({ ...input, viewBounds: [8, 8, 9, 9] });
    f.cache.admitExternal(f.cache.stats.budgetBytes);
    expect(first.entries!.every((entry) => !f.cache.isResident(entry))).toBe(true);
    expect(f.cache.stats.packedCacheBytes).toBe(bytes);
    read.mockClear();
    const back = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(back)).toBe(true));
    expect(read).not.toHaveBeenCalled();
    expect(f.cache.stats.packedHits).toBeGreaterThan(0);
    const hits = f.cache.stats.packedHits;
    const revised = f.frame(input, 1);
    await vi.waitFor(() => expect(f.cache.complete(revised)).toBe(true));
    expect(f.cache.stats.packedHits).toBe(hits);
    expect(read).toHaveBeenCalled();
    f.cache.clear({ sourceId: 's' });
    expect(f.cache.stats.packedCacheBytes).toBe(0);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
  expect(f.cache.stats.packedCacheBytes).toBe(0);
});

it('releases packets owned by replaced membership so the bounded quota can warm the new selection', async () => {
  const f = fixture(1024 ** 2, 128),
    input = screenPathInput();
  const read = vi.spyOn(input.arcs!, 'getArcIter');
  try {
    const first = f.frame({ ...input, ids: Uint32Array.of(0) });
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    expect(f.cache.stats.packedCacheBytes).toBeGreaterThan(0);
    const next = f.frame({ ...input, ids: Uint32Array.of(1) });
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    const hits = f.cache.stats.packedHits,
      builds = f.cache.stats.builds;
    read.mockClear();
    const zoom = f.frame({
      ...input,
      ids: Uint32Array.of(1),
      screen: { ...input.screen, view: [40, -40, -320, 320] },
    });
    await vi.waitFor(() => expect(f.cache.complete(zoom)).toBe(true));
    expect(f.cache.stats.builds).toBe(builds + 1);
    expect(read).not.toHaveBeenCalled();
    expect(f.cache.stats.packedHits).toBe(hits + 1);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it('reuses owned source packets after transfer while rebuilding paths for the current view', async () => {
  const f = fixture(),
    input = screenPathInput();
  const read = vi.spyOn(input.arcs!, 'getArcIter');
  const packets: Parameters<typeof buildGeometryPacket>[0][] = [];
  f.transport.build.mockImplementation(async (packet) => {
    const moved = transferPathInput(packet);
    packets.push(structuredClone(moved.remote));
    const result = buildGeometryPacket(moved.remote);
    moved.restore();
    return result;
  });
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const count = packets.length,
      builds = f.cache.stats.builds;
    read.mockClear();
    const screen: NonNullable<GeometryInput['screen']> = {
      ...input.screen,
      view: [40, -40, -320, 320],
    };
    const next = f.frame({ ...input, screen, compactStroke: true });
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(f.cache.stats.builds).toBe(builds + count);
    expect(read).not.toHaveBeenCalled();
    expect(f.cache.stats.packedHits).toBe(count);
    expect(f.cache.stats.packedCacheBytes).toBeGreaterThan(0);
    for (let i = 0; i < count; i++) {
      expect(packets[count + i].coordinates).toEqual(packets[i].coordinates);
      expect(packets[count + i].offsets).toEqual(packets[i].offsets);
      expect(packets[count + i].features).toEqual(packets[i].features);
      expect(packets[count + i].screen).toEqual(screen);
      expect(packets[count + i].compactStroke).toBe(true);
    }
    f.cache.clear({ layerId: 'p' });
    expect(f.cache.stats.packedCacheBytes).toBe(0);
  } finally {
    f.cache.dispose();
  }
  expect(f.cache.stats.packedCacheBytes).toBe(0);
});

it('hands the returned input buffers to the next Worker build without copying coordinates', async () => {
  const f = fixture(),
    input = screenPathInput(),
    read = vi.spyOn(input.arcs!, 'getArcIter');
  let returned: ReturnType<ReturnType<typeof transferPathInput>['restore']> | undefined;
  const reused: boolean[] = [];
  f.transport.build.mockImplementation(async (packet) => {
    if (returned)
      reused.push(
        packet.coordinates === returned.coordinates &&
          packet.offsets === returned.offsets &&
          packet.features === returned.features,
      );
    const moved = transferPathInput(packet);
    expect(packet.offsets.byteLength).toBe(0);
    const result = buildGeometryPacket(moved.remote);
    returned = moved.restore();
    return result;
  });
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    read.mockClear();
    const next = f.frame({
      ...input,
      screen: { ...input.screen, view: [40, -40, -320, 320] },
    });
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(reused).toEqual([true]);
    expect(read).not.toHaveBeenCalled();
    expect(f.cache.stats.packedHits).toBe(1);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it('repacks detached cached input after a Worker failure instead of counting a false cache hit', async () => {
  const f = fixture(),
    input = screenPathInput(),
    read = vi.spyOn(input.arcs!, 'getArcIter');
  const build = async (packet: Parameters<typeof buildGeometryPacket>[0]) => {
    const moved = transferPathInput(packet),
      result = buildGeometryPacket(moved.remote);
    moved.restore();
    return result;
  };
  f.transport.build.mockImplementation(build);
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const bytes = f.cache.stats.packedCacheBytes;
    f.transport.build.mockImplementationOnce(async (packet) => {
      transferPathInput(packet);
      throw new Error('Worker failed after receiving input');
    });
    const failed = f.frame({
      ...input,
      screen: { ...input.screen, view: [40, -40, -320, 320] },
    });
    await vi.waitFor(() => expect(f.cache.failed(failed)).toBe(true));
    const hits = f.cache.stats.packedHits;
    read.mockClear();
    const retry = f.frame({
      ...input,
      screen: { ...input.screen, view: [80, -80, -640, 640] },
    });
    await vi.waitFor(() => expect(f.cache.complete(retry)).toBe(true));
    expect(read).toHaveBeenCalled();
    expect(f.cache.stats.packedHits).toBe(hits);
    expect(f.cache.stats.packedCacheBytes).toBe(bytes);
    expect(f.report).toHaveBeenCalledOnce();
  } finally {
    f.cache.dispose();
  }
});

it('does not revive a cleared source cache when its transferred inputs return late', async () => {
  const f = fixture(),
    input = screenPathInput();
  let release!: () => void;
  let returned: Parameters<typeof buildGeometryPacket>[0] | undefined;
  f.transport.build.mockImplementation(async (packet) => {
    const moved = transferPathInput(packet);
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    const result = buildGeometryPacket(moved.remote);
    moved.restore();
    returned = packet;
    return result;
  });
  try {
    f.frame(input);
    await vi.waitFor(() => expect(typeof release).toBe('function'));
    expect(f.cache.stats.packedCacheBytes).toBeGreaterThan(0);
    f.cache.clear({ layerId: 'p' });
    expect(f.cache.stats.packedCacheBytes).toBe(0);
    release();
    await f.transport.build.mock.results[0].value;
    expect(returned!.offsets.byteLength).toBeGreaterThan(0);
    expect(f.cache.stats.packedCacheBytes).toBe(0);
    expect(f.cache.stats.packedCacheEntries).toBe(0);
    expect(f.gpu.createMesh).not.toHaveBeenCalled();
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    release?.();
    f.cache.dispose();
  }
});

it.each([
  'interval',
  'revision',
  'arcs',
  'membership',
] as const)('rebuilds cached source packets after changing %s', async (change) => {
  const f = fixture(),
    input = screenPathInput();
  const read = vi.spyOn(input.arcs!, 'getArcIter');
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    read.mockClear();
    const nextInput: GeometryInput = {
      ...input,
      screen: { ...input.screen, view: [40, -40, -320, 320] },
      ...(change === 'interval' ? { interval: 1 } : {}),
      ...(change === 'membership' ? { ids: Uint32Array.of(0, 1) } : {}),
      ...(change === 'arcs' ? { arcs: { ...input.arcs! } } : {}),
    };
    const next = f.frame(nextInput, change === 'revision' ? 1 : 0);
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(read).toHaveBeenCalled();
    expect(f.cache.stats.packedHits).toBe(0);
    f.cache.clear({ sourceId: 's' });
    expect(f.cache.stats.packedCacheBytes).toBe(0);
  } finally {
    f.cache.dispose();
  }
});

it('keeps the most recently reused path packet when the CPU quota shrinks', async () => {
  const f = fixture(),
    input = screenPathInput(),
    paths = [0, 1].map((revision) => ({ ...input, screen: { ...input.screen, revision } }));
  const frame = (inputs: GeometryInput[]) => {
    f.cache.begin();
    const requests = inputs.map((value, i) =>
      f.cache.request(value, { id: String(i), sourceId: 's', revision: 0 }),
    );
    f.cache.finish();
    return vi.waitFor(() =>
      expect(requests.every((request) => f.cache.complete(request))).toBe(true),
    );
  };
  try {
    await frame(paths);
    expect(f.cache.stats.packedCacheEntries).toBe(2);
    const [[oldest], [newest]] = f.transport.build.mock.calls;
    const oldestIndex = oldest.screen!.revision;

    await frame(
      paths.map((path, i) =>
        i === oldestIndex
          ? { ...path, screen: { ...path.screen, view: [40, -40, -320, 320] } }
          : path,
      ),
    );
    expect(f.transport.build.mock.calls[2][0]).toBe(oldest);
    const warm = f.cache.stats;
    expect(warm.packedHits).toBe(1);

    f.options.partitionCacheBytes =
      warm.partitionBytes + warm.selectionCacheBytes + warm.packedCacheBytes / 2;
    await frame(
      paths.map((path) => ({
        ...path,
        screen: { ...path.screen, revision: path.screen.revision + 2 },
      })),
    );

    const replay = f.transport.build.mock.calls.slice(3).map(([packet]) => packet);
    expect(replay).toHaveLength(2);
    expect(replay.some((packet) => packet === oldest)).toBe(true);
    expect(replay.some((packet) => packet === newest)).toBe(false);
    expect(f.cache.stats.packedCacheEntries).toBe(1);
    expect(f.cache.stats.packedHits).toBe(warm.packedHits + 1);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it('keeps source packet copies inside the existing partition and selection budget', async () => {
  const f = fixture(1024 ** 2, 160),
    input = screenPathInput();
  const read = vi.spyOn(input.arcs!, 'getArcIter');
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    read.mockClear();
    const next = f.frame({ ...input, screen: { ...input.screen, view: [40, -40, -320, 320] } });
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(read).toHaveBeenCalled();
    expect(f.cache.stats.packedHits).toBe(0);
    expect(
      f.cache.stats.packedCacheBytes +
        f.cache.stats.partitionBytes +
        f.cache.stats.selectionCacheBytes,
    ).toBeLessThanOrEqual(160);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it('trims warm source packets before preparing a new source with more index metadata', async () => {
  const f = fixture(1024 ** 2, 1000),
    input = screenPathInput();
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const previous = f.cache.stats.packedCacheBytes;
    expect(previous).toBeGreaterThan(0);
    f.cache.begin();
    const path = f.cache.request(input, { id: 'p', sourceId: 's', revision: 0 });
    const points = f.cache.request(
      {
        ...f.input,
        wholeLayer: true,
        bounds: [0, 0, 200, 200],
        shapes: Array.from({ length: 200 }, (_, i) => [[i, i]]),
      },
      { id: 'q', sourceId: 'other', revision: 0 },
    );
    f.cache.finish();
    await vi.waitFor(() => expect(f.cache.complete(path) && f.cache.complete(points)).toBe(true));
    const stats = f.cache.stats;
    expect(
      stats.packedCacheBytes + stats.partitionBytes + stats.selectionCacheBytes,
    ).toBeLessThanOrEqual(1000);
    expect(stats.packedCacheBytes).toBeLessThan(previous);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it('does not retain a source packet larger than the existing 2 MiB batch bound', async () => {
  const f = fixture(),
    input = screenPathInput();
  input.arcs = {
    size: () => 1,
    getArcIter() {
      let at = 0;
      return {
        x: 0,
        y: 0,
        hasNext() {
          if (at > 131072) return false;
          this.x = at++ / 131072;
          return true;
        },
      };
    },
  } as GeometryInput['arcs'];
  try {
    const request = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(request)).toBe(true));
    expect(f.transport.build.mock.calls[0][0].coordinates.byteLength).toBeGreaterThan(
      2 * 1024 ** 2,
    );
    expect(f.cache.stats.packedCacheBytes).toBe(0);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it('does not retain a packet when its source is cleared during packing', async () => {
  const f = fixture(),
    input = screenPathInput();
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const iter = input.arcs!.getArcIter.bind(input.arcs);
    let cleared = false;
    vi.spyOn(input.arcs!, 'getArcIter').mockImplementationOnce((id) => {
      cleared = true;
      f.cache.clear({ sourceId: 's' });
      return iter(id);
    });
    f.frame({ ...input, interval: 1 });
    await vi.waitFor(() => expect(cleared).toBe(true));
    expect(f.cache.stats.visibleChunks).toBe(0);
    expect(f.cache.stats.packedCacheBytes).toBe(0);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it('reuses whole-layer source membership without rescanning arcs on camera changes', async () => {
  const f = fixture(),
    input = screenPathInput(),
    small = vi.fn(() => false);
  Object.assign(input.arcs!, { arcIsSmaller: small });
  input.filter = arcVisibilityFilter(input.arcs!, 0.1, null);
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    expect(f.cache.stats.selectionBuilds).toBe(1);
    small.mockClear();
    for (const scale of [15, 12, 8]) {
      const next = f.frame({
        ...input,
        screen: { ...input.screen, view: [scale, -scale, -8 * scale, 8 * scale] },
      });
      await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    }
    expect(small).not.toHaveBeenCalled();
    expect(f.cache.stats.selectionBuilds).toBe(1);
    expect(f.cache.stats.selectionHits).toBe(3);
    expect(f.transport.build).toHaveBeenCalledOnce();
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it.each([
  0, 5000,
])('rebuilds a coarse path rather than retaining 10,000 fine segments beside %i empty arcs', async (emptyArcs) => {
  const f = fixture(),
    input = screenPathInput();
  input.arcs = {
    size: () => emptyArcs + 1,
    getArcIter(id: number) {
      let at = 0;
      return {
        x: 0,
        y: 0,
        hasNext() {
          if (id || at > 10_000) return false;
          this.x = at++ % 2 ? 0.04 : 0.02;
          return true;
        },
      };
    },
  } as GeometryInput['arcs'];
  input.screen = { ...input.screen, view: [16, -16, 0, 0], pixelRatio: 1 };
  try {
    const fine = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(fine)).toBe(true));
    expect(f.cache.drawable(fine)[0].screenStats?.outputSegments).toBe(10_000);
    const coarse = f.frame({ ...input, screen: { ...input.screen, view: [8, -8, 0, 0] } });
    await vi.waitFor(() => expect(f.cache.complete(coarse)).toBe(true));
    expect(f.cache.drawable(coarse)[0].screenStats?.outputSegments).toBe(1);
    expect(f.cache.stats.builds).toBe(2);
    expect(f.transport.build).toHaveBeenCalledTimes(2);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it('rebuilds coarser geometry when the worker omits screen work statistics', async () => {
  const f = fixture(),
    input = screenPathInput();
  f.transport.build.mockImplementationOnce(async (packet) => ({
    ...buildGeometryPacket(packet),
    screenStats: undefined,
  }));
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const next = f.frame({ ...input, screen: { ...input.screen, view: [8, -8, -64, 64] } });
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(f.cache.drawable(next)).not.toEqual(first.entries);
    expect(f.transport.build).toHaveBeenCalledTimes(2);
  } finally {
    f.cache.dispose();
  }
});

it('keeps spatial raw ordering distinct from source-order requests and their fallback', async () => {
  const f = fixture(),
    input = { ...handoffInput('path'), wholeLayer: true, sourceSelection: true };
  try {
    const original = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(original)).toBe(true));
    const ordered = f.frame({ ...input, spatialOrder: true });
    expect(ordered).not.toBe(original);
    expect(ordered.fallback).toBeUndefined();
    await vi.waitFor(() => expect(f.cache.complete(ordered)).toBe(true));
    expect([...f.cache.drawable(ordered)[0].job.members]).toEqual([3, 0, 1, 2]);
    const restored = f.frame(input);
    expect(restored).not.toBe(ordered);
    expect(restored.fallback).toBeUndefined();
    await vi.waitFor(() => expect(f.cache.complete(restored)).toBe(true));
    expect([...f.cache.drawable(restored)[0].job.members]).toEqual([0, 1, 2, 3]);
  } finally {
    f.cache.dispose();
  }
});

it('reuses sparse whole-layer screen paths across sixteenfold zoom-out without rebuilding or uploading', async () => {
  const f = fixture(4 * 1024 ** 2),
    input = screenPathInput(),
    arcs = input.arcs!;
  input.arcs = {
    size: () => 9000,
    getArcIter: (id: number) => arcs.getArcIter(id % arcs.size()),
  } as GeometryInput['arcs'];
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const resident = f.cache.drawable(first),
      builds = f.cache.stats.builds,
      bytes = f.cache.stats.bytes,
      uploads = f.gpu.createMesh.mock.calls.length;
    expect(resident).toHaveLength(2);
    expect(resident.reduce((n, entry) => n + entry.job.members.length, 0)).toBe(9000);
    expect(resident.every((entry) => entry.screenSpace)).toBe(true);
    for (const scale of [15, 14, 12, 10, 8, 4, 2, 1, 8, 16]) {
      const next = f.frame({
        ...input,
        screen: { ...input.screen, view: [scale, -scale, -8 * scale, 8 * scale] },
      });
      await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
      expect(f.cache.drawable(next)).toEqual(resident);
      expect(f.cache.stats.builds).toBe(builds);
      expect(f.transport.build).toHaveBeenCalledTimes(builds);
      expect(f.gpu.createMesh).toHaveBeenCalledTimes(uploads);
      expect(f.cache.stats.bytes).toBe(bytes);
    }
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it('rebuilds reducible wide-detail paths so another fitting layer is not blocked', async () => {
  const f = fixture(140, undefined, () => true),
    input = screenPathInput();
  input.bounds = [0, 0, 1, 1];
  input.screen = { ...input.screen, view: [16, -16, 0, 0] };
  input.arcs = {
    size: () => 1,
    getArcIter() {
      const xy = [
        [0, 0],
        [0.05, 0.05],
        [0.1, 0],
      ];
      let at = -1;
      return {
        get x() {
          return xy[at][0];
        },
        get y() {
          return xy[at][1];
        },
        hasNext: () => ++at < xy.length,
      };
    },
  } as GeometryInput['arcs'];
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    expect(first.entries![0].screenStats).toMatchObject({ outputVertices: 3, outputSegments: 2 });
    f.cache.pin(first.entries!);
    f.cache.begin();
    const coarse = f.cache.request(
      { ...input, screen: { ...input.screen, view: [1, -1, 0, 0] } },
      { id: 'p', sourceId: 's', revision: 0 },
    );
    const point = f.cache.request(
      {
        kind: 'point',
        interval: 0,
        bounds: [0, 0, 1, 1],
        shapes: [[[0.5, 0.5]]],
        wholeLayer: true,
      },
      { id: 'point', sourceId: 'q', revision: 0 },
    );
    f.cache.finish();
    await vi.waitFor(() =>
      expect(
        f.cache.complete(coarse) &&
          (f.cache.complete(point) || f.cache.failed(point)) &&
          f.cache.stats.pending === 0,
      ).toBe(true),
    );
    expect(f.cache.complete(point)).toBe(true);
    expect(coarse.entries![0].screenStats).toMatchObject({ outputVertices: 2, outputSegments: 1 });
    expect(f.cache.stats.bytes).toBeLessThanOrEqual(280);
    expect(f.cache.stats.blockedEntries).toBe(0);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it.each([
  false,
  true,
])('keeps wide compact reuse in its minimum storage format (exact XY: %s)', async (xy) => {
  const f = fixture(),
    input = { ...screenPathInput(), compactStroke: true };
  if (xy)
    input.arcs = {
      size: () => 1,
      getArcIter() {
        let at = 0;
        return {
          x: 0,
          y: 0,
          hasNext() {
            this.x = at++ / 8;
            return at <= 2;
          },
        };
      },
    } as GeometryInput['arcs'];
  try {
    const fine = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(fine)).toBe(true));
    const original = f.cache.drawable(fine);
    expect(original[0].meshes[0].compactStrokeXY).toBe(xy);
    const coarse = f.frame({
      ...input,
      screen: { ...input.screen, view: [1, -1, -8, 8] },
    });
    await vi.waitFor(() => expect(f.cache.complete(coarse)).toBe(true));
    expect(f.cache.stats.builds).toBe(xy ? 1 : 2);
    if (xy) expect(f.cache.drawable(coarse)).toEqual(original);
    else expect(f.cache.drawable(coarse)).not.toEqual(original);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it('reuses finer screen paths after the coarser mesh is evicted under the unchanged byte budget', async () => {
  const f = fixture(1024),
    input = screenPathInput(),
    coarse = {
      ...input,
      screen: { ...input.screen, view: [8, -8, -64, 64] as [number, number, number, number] },
    };
  try {
    const first = f.frame(coarse);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const old = f.cache.drawable(first);
    f.cache.pin(old);
    const finer = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(finer)).toBe(true));
    const retained = f.cache.drawable(finer),
      builds = f.cache.stats.builds,
      uploads = f.gpu.createMesh.mock.calls.length;
    f.cache.pin(retained);
    f.frame(input);
    expect(old.every((entry) => !f.cache.isResident(entry))).toBe(true);
    expect(f.cache.stats.bytes).toBeLessThanOrEqual(1024);
    const revisit = f.frame(coarse);
    await vi.waitFor(() => expect(f.cache.complete(revisit)).toBe(true));
    expect(f.cache.drawable(revisit)).toEqual(retained);
    expect(f.cache.stats.builds).toBe(builds);
    expect(f.gpu.createMesh).toHaveBeenCalledTimes(uploads);
    expect(f.cache.stats.budgetBytes).toBe(1024);
    expect(f.cache.stats.peakBytes).toBeLessThanOrEqual(2048);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it('rebuilds collapsed screen arcs beyond one octave while preserving their existing near-scale reuse', async () => {
  const f = fixture(),
    input = screenPathInput();
  input.arcs = {
    size: () => 1,
    getArcIter() {
      let read = false;
      return {
        x: 1,
        y: 1,
        hasNext() {
          if (read) return false;
          read = true;
          return true;
        },
      };
    },
  } as GeometryInput['arcs'];
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const resident = f.cache.drawable(first);
    expect(resident[0].screenStats?.collapsedArcs).toBe(1);
    const near = f.frame({ ...input, screen: { ...input.screen, view: [8, -8, -64, 64] } });
    await vi.waitFor(() => expect(f.cache.complete(near)).toBe(true));
    expect(f.cache.drawable(near)).toEqual(resident);
    expect(f.cache.stats.builds).toBe(1);
    const far = f.frame({ ...input, screen: { ...input.screen, view: [4, -4, -32, 32] } });
    await vi.waitFor(() => expect(f.cache.complete(far)).toBe(true));
    expect(f.cache.drawable(far)).not.toEqual(resident);
    expect(f.cache.drawable(far)[0].screenStats?.collapsedArcs).toBe(1);
    expect(f.cache.stats.builds).toBe(2);
    expect(f.gpu.createMesh).toHaveBeenCalledTimes(2);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it('keeps the final coarse screen frame when an obsolete zoom-in finishes later', async () => {
  const f = fixture(1024),
    input = screenPathInput();
  let release: (() => void) | undefined;
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const displayed = f.cache.drawable(first);
    f.cache.pin(displayed);
    f.transport.build.mockImplementationOnce(async (packet) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return buildGeometryPacket(packet);
    });
    const intermediate = f.frame({
      ...input,
      screen: { ...input.screen, view: [32, -32, -256, 256] },
    });
    await vi.waitFor(() => expect(typeof release).toBe('function'));
    expect(f.cache.complete(intermediate)).toBe(false);
    expect(f.cache.drawable(intermediate)).toEqual(displayed);
    const latest = f.frame({ ...input, screen: { ...input.screen, view: [8, -8, -64, 64] } });
    await vi.waitFor(() => expect(f.cache.complete(latest)).toBe(true));
    expect(f.cache.drawable(latest)).toEqual(displayed);
    release!();
    await vi.waitFor(() => expect(f.cache.stats.builds).toBe(2));
    expect(f.cache.drawable(latest)).toEqual(displayed);
    expect(f.transport.build).toHaveBeenCalledTimes(2);
    expect(f.gpu.createMesh).toHaveBeenCalledTimes(2);
    f.frame(latest.input);
    expect(f.cache.isResident(intermediate.entries![0])).toBe(false);
    expect(displayed.every((entry) => f.cache.isResident(entry))).toBe(true);
    expect(f.cache.stats.bytes).toBeLessThanOrEqual(1024);
    expect(f.cache.stats.peakBytes).toBeLessThanOrEqual(2048);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    release?.();
    f.cache.dispose();
  }
});

it('reuses sparse descending-octave screen paths while preferring exact resident resolutions', async () => {
  const f = fixture(),
    input = screenPathInput();
  try {
    for (const [scale, builds, frameScale] of [
      [16, 1, 16],
      [8, 1, 16],
      [4, 1, 16],
      [2, 1, 16],
      [1, 1, 16],
      [16, 1, 16],
      [4, 1, 16],
      [32, 2, 32],
      [16, 2, 16],
    ]) {
      const next = f.frame({
        ...input,
        screen: { ...input.screen, view: [scale, -scale, -8 * scale, 8 * scale] },
      });
      await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
      expect(f.cache.drawable(next)[0].screenView?.[0]).toBe(frameScale);
      expect(f.cache.stats.builds).toBe(builds);
      expect(f.gpu.createMesh).toHaveBeenCalledTimes(builds);
    }
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it.each<[string, Partial<NonNullable<GeometryInput['screen']>>]>([
  ['higher scale', { view: [32, -32, -256, 256] }],
  ['higher physical resolution', { pixelRatio: 4 }],
  ['more than sixteenfold extra detail', { view: [0.999, -0.999, -7.992, 7.992] }],
  ['different screen revision', { revision: 1 }],
  ['culling', { cull: true }],
  ['small-arc filtering', { smallArcs: true }],
  ['perspective projection', { perspective: { pitch: 30, bearing: 45 } }],
  ['unfiltered vertices', { halfPixel: false }],
  ['nonuniform projection', { view: [8, -4, -64, 32] }],
  ['reflected projection', { view: [-8, -8, 64, 64] }],
])('does not reuse screen paths across %s', async (_, screen) => {
  const f = fixture(),
    input = screenPathInput();
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const next = f.frame({
      ...input,
      screen: { ...input.screen, ...screen, view: [...(screen.view ?? input.screen.view)] },
    });
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(f.cache.drawable(next)).not.toEqual(first.entries);
    expect(f.cache.stats.builds).toBe(2);
    expect(f.transport.build).toHaveBeenCalledTimes(2);
  } finally {
    f.cache.dispose();
  }
});

it('validates new screen requests before reusing compatible resident geometry', async () => {
  const f = fixture(),
    input = screenPathInput();
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const invalid = f.frame({
      ...input,
      screen: { ...input.screen, width: 0, view: [8, -8, -64, 64] },
    });
    await vi.waitFor(() => expect(f.cache.failed(invalid)).toBe(true));
    expect(f.report).toHaveBeenCalledOnce();
    expect(f.transport.build).toHaveBeenCalledOnce();
    expect(f.cache.complete(invalid)).toBe(false);
  } finally {
    f.cache.dispose();
  }
});

it('keeps source detail, membership and raw overflow fallback distinct from reusable screen detail', async () => {
  const f = fixture(),
    input = screenPathInput();
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const detail = f.frame({
      ...input,
      interval: 1,
      screen: { ...input.screen, view: [8, -8, -64, 64] },
    });
    await vi.waitFor(() => expect(f.cache.complete(detail)).toBe(true));
    expect(f.cache.stats.builds).toBe(2);
    const selected = f.frame({
      ...input,
      ids: Uint32Array.of(0),
      screen: { ...input.screen, view: [8, -8, -64, 64] },
    });
    await vi.waitFor(() => expect(f.cache.complete(selected)).toBe(true));
    expect(f.cache.stats.builds).toBe(3);
    expect(f.cache.drawable(selected)[0].job.members).toEqual(Int32Array.of(0));
    const overflow = f.frame({
      ...input,
      screen: { ...input.screen, view: [1e12, -1e12, -8e12, 8e12] },
    });
    await vi.waitFor(() => expect(f.cache.complete(overflow)).toBe(true));
    expect(f.cache.drawable(overflow)[0].screenSpace).toBe(false);
    expect(f.cache.drawable(overflow)[0].screenStats?.rawFallbackChunks).toBe(1);
    const next = f.frame({ ...input, screen: { ...input.screen, view: [2, -2, -16, 16] } });
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(f.cache.drawable(next)[0].screenSpace).toBe(true);
    expect(f.cache.stats.builds).toBe(5);
    const raw = f.frame({ ...input, screen: undefined });
    await vi.waitFor(() => expect(f.cache.complete(raw)).toBe(true));
    expect(f.cache.drawable(raw)[0].screenSpace).toBe(false);
    expect(f.cache.drawable(raw)[0].screenStats).toBeUndefined();
    expect(f.cache.stats.builds).toBe(6);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it.each([
  'point',
  'path',
  'fill',
] as const)('retains the displayed %s chunk across changed camera membership until its replacement is ready', async (kind) => {
  const f = fixture(),
    input = handoffInput(kind);
  const old = f.frame({ ...input, ids: Uint32Array.of(0, 1) });
  await vi.waitFor(() => expect(f.cache.complete(old)).toBe(true));
  const displayed = f.cache.drawable(old);
  expect(displayed).toHaveLength(1);
  f.cache.pin(displayed);
  let release!: () => void;
  f.transport.build.mockImplementationOnce(async (packet) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return buildGeometryPacket(packet);
  });
  const next = f.frame({ ...input, ids: Uint32Array.of(1, 2), viewBounds: [0, 0, 2, 2] });
  try {
    await vi.waitFor(() => expect(typeof release).toBe('function'));
    expect(next.entries?.[0].job.members).toEqual(Int32Array.of(1, 2));
    expect(f.cache.complete(next)).toBe(false);
    expect(f.cache.drawable(next)).toEqual(displayed);
    expect(f.gpu.destroyMesh).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(f.cache.drawable(next)).toEqual(next.entries);
    expect(f.cache.drawable(next)).toHaveLength(1);
    expect(f.cache.drawable(next)).not.toContain(displayed[0]);
  } finally {
    release?.();
    f.cache.dispose();
  }
});

it('presents an independent new chunk while retaining a pending overlapping chunk without double drawing', async () => {
  const f = fixture(),
    input = handoffInput('fill');
  const old = f.frame({ ...input, ids: Uint32Array.of(0, 1) });
  await vi.waitFor(() => expect(f.cache.complete(old)).toBe(true));
  const displayed = f.cache.drawable(old);
  f.cache.pin(displayed);
  let release!: () => void,
    calls = 0;
  f.transport.build.mockImplementation(async (packet) => {
    if (++calls === 2)
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    return buildGeometryPacket(packet);
  });
  const next = f.frame({ ...input, ids: Uint32Array.of(1, 2, 3) });
  try {
    await vi.waitFor(() => expect(typeof release).toBe('function'));
    const shown = f.cache.drawable(next);
    expect(shown).toHaveLength(2);
    expect(shown[0].job.members).toEqual(Int32Array.of(3));
    expect(shown[1]).toBe(displayed[0]);
    release();
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    const members = f.cache.drawable(next).flatMap((e) => [...e.job.members]);
    expect(members).toEqual([3, 1, 2]);
    expect(new Set(members).size).toBe(members.length);
  } finally {
    release?.();
    f.cache.dispose();
  }
});

it('does not inherit camera fallback across changed content even when the preceding selection key was unchanged', async () => {
  const f = fixture(),
    input = handoffInput('fill');
  const frame = (content: string, ids: number[]) => {
    f.cache.begin();
    const r = f.cache.request(
      { ...input, ids: Uint32Array.from(ids) },
      { id: 'p', sourceId: 's', revision: 0, content },
    );
    f.cache.finish();
    return r;
  };
  try {
    const first = frame('red', [0, 1]);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const changed = frame('blue', [0, 1]);
    expect(changed).not.toBe(first);
    await vi.waitFor(() => expect(f.cache.complete(changed)).toBe(true));
    const next = frame('red', [1, 2]);
    expect(next.fallback?.length ?? 0).toBe(0);
    expect(f.cache.drawable(next)).toHaveLength(0);
  } finally {
    f.cache.dispose();
  }
});

it('keeps the same paint slot when an earlier visible expression bucket disappears', async () => {
  const f = fixture(),
    input = handoffInput('fill');
  const owner = { id: 'p', sourceId: 's', revision: 0 };
  const frame = (red: boolean) => {
    f.cache.begin();
    if (red) f.cache.request({ ...input, ids: Uint32Array.of(0) }, { ...owner, content: 'red' });
    const blue = f.cache.request(
      { ...input, ids: Uint32Array.of(1, 2) },
      { ...owner, content: 'blue' },
    );
    f.cache.finish();
    return blue;
  };
  try {
    const first = frame(true);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const next = frame(false);
    expect(next).toBe(first);
    expect(f.cache.complete(next)).toBe(true);
    expect(f.cache.drawable(next).flatMap((e) => [...e.job.members])).toEqual([1, 2]);
  } finally {
    f.cache.dispose();
  }
});

it('carries the displayed chunk through repeated superseded camera requests, then releases it after handoff', async () => {
  const f = fixture(160),
    input = handoffInput('point');
  const first = f.frame({ ...input, ids: Uint32Array.of(0, 1) });
  await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
  const displayed = f.cache.drawable(first);
  const releases: (() => void)[] = [];
  f.transport.build.mockImplementation(async (packet, signal?: AbortSignal) => {
    await new Promise<void>((resolve, reject) => {
      releases.push(resolve);
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    return buildGeometryPacket(packet);
  });
  try {
    const second = f.frame({ ...input, ids: Uint32Array.of(1, 2) });
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    expect(f.cache.drawable(second)).toEqual(displayed);
    const third = f.frame({ ...input, ids: Uint32Array.of(0, 2) });
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    f.cache.admitExternal(145);
    expect(f.cache.drawable(third)).toEqual(displayed);
    expect(f.gpu.destroyMesh).not.toHaveBeenCalled();
    releases[1]();
    await vi.waitFor(() => expect(f.cache.complete(third)).toBe(true));
    f.frame({ ...input, ids: Uint32Array.of(0, 2) });
    expect(third.fallback).toBeUndefined();
    f.cache.admitExternal(145);
    expect(f.cache.drawable(third)).toEqual(third.entries);
    expect(f.gpu.destroyMesh).toHaveBeenCalled();
    expect(f.cache.stats.budgetBytes).toBe(160);
  } finally {
    for (const release of releases) release();
    f.cache.dispose();
  }
});

it('keeps ordered repeated-chunk runs atomic while their replacement is incomplete', async () => {
  const f = fixture(),
    input = {
      ...handoffInput('point'),
      ordered: true,
      shapes: Array.from({ length: 4097 }, () => [[1, 1]]),
    };
  const first = f.frame({ ...input, ids: Uint32Array.of(0, 4096, 1) });
  await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
  const displayed = f.cache.drawable(first);
  let release!: () => void;
  f.transport.build.mockImplementationOnce(async (packet) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return buildGeometryPacket(packet);
  });
  try {
    const next = f.frame({
      ...input,
      ids: Uint32Array.of(1, 4096, 2),
      components: Uint32Array.of(0, 0, 0),
    });
    await vi.waitFor(() => expect(typeof release).toBe('function'));
    expect(f.cache.drawable(next)).toEqual(displayed);
    release();
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(f.cache.drawable(next)).toEqual(next.entries);
  } finally {
    release?.();
    f.cache.dispose();
  }
});

it.each([
  'fill',
  'path',
] as const)('retains %s coverage through an LOD partition split without alpha overlap', async (kind) => {
  const f = fixture();
  const arcs = (coarse: boolean) =>
    ({
      size: () => 2,
      getArcIter(id: number) {
        const x = id === 0 ? 1.99 : 2.02,
          width = id === 0 && coarse ? 0.008 : 0.02;
        const ring = [
          [x, 1.1],
          [x + width, 1.1],
          [x + width, 1.12],
          [x, 1.12],
          [x, 1.1],
        ];
        let i = 0;
        return {
          x: 0,
          y: 0,
          hasNext() {
            if (i === ring.length) return false;
            [this.x, this.y] = ring[i++];
            return true;
          },
        };
      },
    }) as GeometryInput['arcs'];
  const input: GeometryInput = {
    kind,
    interval: 0,
    bounds: [0, 0, 16, 16],
    arcs: arcs(false),
    ...(kind === 'fill' ? { shapes: [[[0]], [[1]]] } : {}),
  };
  const first = f.frame(input);
  await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
  const displayed = f.cache.drawable(first);
  expect(displayed).toHaveLength(1);
  let calls = 0,
    release!: () => void;
  f.transport.build.mockImplementation(async (packet) => {
    if (++calls === 2)
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    return buildGeometryPacket(packet);
  });
  try {
    const next = f.frame({ ...input, arcs: arcs(true) });
    await vi.waitFor(() => expect(typeof release).toBe('function'));
    expect(next.entries).toHaveLength(2);
    expect(next.entries![0].state).toBe('ready');
    expect(f.cache.drawable(next)).toEqual(displayed);
    expect(f.cache.complete(next)).toBe(false);
    release();
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(f.cache.drawable(next)).toEqual(next.entries);
    expect(f.cache.drawable(next).flatMap((e) => [...e.job.members])).toEqual([0, 1]);
  } finally {
    release?.();
    f.cache.dispose();
  }
});

it('does not treat equal-valued source bounds from another dataset as LOD continuity', async () => {
  const f = fixture(),
    input = handoffInput('fill');
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const next = f.frame({ ...input, arcs: { ...input.arcs! }, bounds: [...input.bounds] });
    expect(next.fallback).toBeUndefined();
    expect(f.cache.drawable(next)).toHaveLength(0);
  } finally {
    f.cache.dispose();
  }
});

it('reuses source membership and full interior fill chunks across camera storage windows', async () => {
  const f = fixture(4096),
    input = { ...handoffInput('fill'), sourceSelection: true };
  try {
    const first = f.frame({ ...input, viewBounds: [1, 1, 2, 2], storageBounds: [1, 1, 2, 2] });
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const shown = f.cache.drawable(first),
      builds = f.cache.stats.builds;
    expect(shown).toHaveLength(1);
    expect(shown[0].coverage).toBeUndefined();
    for (const x of [0.9, 1, 0.8]) {
      const next = f.frame({
        ...input,
        viewBounds: [x, 1, x + 1, 2],
        storageBounds: [x, 1, x + 1, 2],
      });
      await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
      expect(f.cache.drawable(next)).toEqual(shown);
    }
    expect(f.cache.stats.builds).toBe(builds);
    expect(f.cache.stats.selectionBuilds).toBe(1);
    expect(f.cache.stats.selectionHits).toBe(3);
    expect(f.cache.stats.budgetBytes).toBe(4096);
    f.cache.clear({ sourceId: 's' });
    expect(f.cache.stats.selectionCacheBytes).toBe(0);
  } finally {
    f.cache.dispose();
  }
});

it('does not reuse stable source membership after in-place ID edits or source revision changes', async () => {
  const f = fixture(),
    ids = Uint32Array.of(0, 1),
    input = { ...handoffInput('fill'), sourceSelection: true, ids };
  try {
    const first = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    ids[0] = 2;
    const second = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(second)).toBe(true));
    expect(f.cache.drawable(second).flatMap((e) => [...e.job.members])).toEqual([2, 1]);
    expect(f.cache.stats.selectionBuilds).toBe(2);
    const third = f.frame(input, 1);
    await vi.waitFor(() => expect(f.cache.complete(third)).toBe(true));
    expect(f.cache.stats.selectionBuilds).toBe(3);
  } finally {
    f.cache.dispose();
  }
});

it('rebuilds both sides of a moved shared edge and reuses other fill chunks', async () => {
  const f = fixture();
  const adapter = getDefaultMapshaperAdapter();
  const arcs = adapter.createArcCollection(
    [
      [
        [1, 1],
        [1, 2],
      ],
      [
        [1, 2],
        [0, 2],
        [0, 1],
        [1, 1],
      ],
      [
        [1, 1],
        [2, 1],
        [2, 2],
        [1, 2],
      ],
      [
        [6, 6],
        [6, 7],
        [7, 7],
        [7, 6],
        [6, 6],
      ],
    ].map((points) => ({
      xx: Float64Array.from(points, (point) => point[0]),
      yy: Float64Array.from(points, (point) => point[1]),
    })),
  );
  const input: GeometryInput = {
    kind: 'fill',
    arcs,
    shapes: [[[0, 1]], [[~0, 2]], [[3]]],
    interval: 0,
    bounds: [0, 0, 16, 16],
    sourceSelection: true,
    viewBounds: [0, 0, 8, 8],
  };
  const vertexEdits = {
    arcs,
    revision: 0,
    changes: new Map<number, { revision: number; bounds: Rect }>(),
  };
  const frame = (revision: number, viewBounds = input.viewBounds) => {
    f.cache.begin();
    const request = f.cache.request(
      { ...input, viewBounds },
      { id: 'p', sourceId: 's', revision, vertexEdits },
    );
    f.cache.finish();
    return request;
  };
  const move = (x: number) => {
    const revision = ++vertexEdits.revision;
    vertexEdits.changes.set(0, { revision, bounds: [1, 1, x, 2] });
    for (const id of [0, 5, 6]) adapter.snapVertices([id], [x, 1], arcs);
  };
  let finishObsolete: (() => void) | undefined;
  try {
    const first = frame(0);
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const untouched = f.cache.drawable(first).find((entry) => entry.job.members.includes(2));
    const retainedResults = f.cache.stats.fillResultCacheEntries;
    expect(untouched).toBeDefined();
    f.transport.build.mockClear();
    move(1.5);
    const next = frame(1);
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(
      f.transport.build.mock.calls.flatMap(([packet]) => [...packet.featureIds!]).sort(),
    ).toEqual([0, 1]);
    expect(f.cache.drawable(next)).toContain(untouched);

    f.transport.build.mockImplementationOnce(async (packet) => {
      await new Promise<void>((resolve) => {
        finishObsolete = resolve;
      });
      return buildGeometryPacket(packet);
    });
    move(9);
    const obsolete = frame(2);
    await vi.waitFor(() => expect(finishObsolete).toBeDefined());
    move(14);
    const latest = frame(3, [13, 0, 16, 3]);
    finishObsolete?.();
    await vi.waitFor(() => expect(f.cache.complete(latest)).toBe(true));
    expect(f.cache.complete(obsolete)).toBe(false);
    expect(
      f.cache
        .drawable(latest)
        .flatMap((entry) => [...entry.job.members])
        .sort(),
    ).toEqual([0, 1]);
    expect(
      f.transport.build.mock.calls.slice(-2).every(([packet]) => packet.coordinates.includes(14)),
    ).toBe(true);
    expect(f.cache.stats.selectionBuilds).toBe(1);
    expect(f.cache.stats.fillResultCacheEntries).toBe(retainedResults);
  } finally {
    finishObsolete?.();
    f.cache.dispose();
  }
});

it('reports queued work behind a failure and still completes independent members', async () => {
  const f = fixture();
  let release!: () => void;
  f.transport.build.mockRejectedValueOnce(new Error('isolated decode failure'));
  f.transport.build.mockImplementationOnce(async (packet) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return buildGeometryPacket(packet);
  });
  try {
    const r = f.frame();
    await vi.waitFor(() => expect(typeof release).toBe('function'));
    expect(f.cache.stats.failedEntries).toBe(1);
    expect(f.cache.stats.pending).toBeGreaterThan(0);
    expect(f.cache.stats.building).toBe(1);
    release();
    await vi.waitFor(() => expect(f.cache.stats.builds).toBe(2));
    expect(f.cache.complete(r)).toBe(false);
    expect(f.cache.stats.failedRequests).toBe(1);
    expect(f.cache.stats.queued).toBe(0);
    expect(f.report).toHaveBeenCalledOnce();
  } finally {
    release?.();
    f.cache.dispose();
  }
});

it('reuses source arc membership while selecting visible chunks during navigation', async () => {
  const f = fixture(),
    input = { ...handoffInput('path'), sourceSelection: true };
  const small = vi.fn(() => false),
    intersects = vi.fn((id: number, b: number[]) => (id === 3 ? b[0] <= 0.12 : b[0] <= 1.32));
  Object.assign(input.arcs!, { arcIsSmaller: small, arcIntersectsBBox: intersects });
  try {
    const first = f.frame({
      ...input,
      viewBounds: [0, 0, 3, 3],
      filter: arcVisibilityFilter(input.arcs!, 0.1, [0, 0, 3, 3]),
    });
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    small.mockClear();
    intersects.mockClear();
    const second = f.frame({
      ...input,
      viewBounds: [-0.1, -0.1, 3, 3],
      filter: arcVisibilityFilter(input.arcs!, 0.1, [-0.1, -0.1, 3, 3]),
    });
    await vi.waitFor(() => expect(f.cache.complete(second)).toBe(true));
    expect(small).not.toHaveBeenCalled();
    expect(intersects).not.toHaveBeenCalled();
    expect(f.cache.stats.selectionHits).toBe(1);
    const third = f.frame({
      ...input,
      viewBounds: [1, 1, 3, 3],
      filter: arcVisibilityFilter(input.arcs!, 0.1, [1, 1, 3, 3]),
    });
    await vi.waitFor(() => expect(f.cache.complete(third)).toBe(true));
    expect(f.cache.drawable(third).flatMap((e) => [...e.job.members])).toEqual([0, 1, 2]);
    expect(f.cache.stats.selectionBuilds).toBe(1);
  } finally {
    f.cache.dispose();
  }
});

it('reuses a resident boundary path chunk when panning changes its visible arcs', async () => {
  const f = fixture(),
    input = { ...handoffInput('path'), sourceSelection: true };
  const xs = [1.1, 1.2, 1.3, 0.1];
  Object.assign(input.arcs!, {
    arcIntersectsBBox: (id: number, b: number[]) => xs[id] + 0.02 >= b[0] && xs[id] <= b[2],
  });
  try {
    const first = f.frame({
      ...input,
      viewBounds: [1, 1, 1.25, 1.3],
      filter: arcVisibilityFilter(input.arcs!, 0, [1, 1, 1.25, 1.3]),
    });
    await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
    const displayed = f.cache.drawable(first);
    const builds = f.cache.stats.builds;
    const next = f.frame({
      ...input,
      viewBounds: [1.15, 1, 1.4, 1.3],
      filter: arcVisibilityFilter(input.arcs!, 0, [1.15, 1, 1.4, 1.3]),
    });
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(f.cache.stats.builds).toBe(builds);
    expect(f.cache.drawable(next)).toEqual(displayed);
    expect(f.cache.drawable(next).flatMap((entry) => [...entry.job.members])).toEqual([0, 1, 2]);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it('isolates concurrent stable selections with the same paint but different draw slots', async () => {
  const f = fixture(),
    input = { ...handoffInput('fill'), sourceSelection: true };
  try {
    f.cache.begin();
    const a = f.cache.request(
      { ...input, ids: Uint32Array.of(0) },
      { id: 'p', sourceId: 's', revision: 0 },
    );
    const b = f.cache.request(
      { ...input, ids: Uint32Array.of(1) },
      { id: 'p', sourceId: 's', revision: 0 },
    );
    f.cache.finish();
    await vi.waitFor(() => expect(f.cache.complete(a) && f.cache.complete(b)).toBe(true));
    expect(f.cache.drawable(a).flatMap((e) => [...e.job.members])).toEqual([0]);
    expect(f.cache.drawable(b).flatMap((e) => [...e.job.members])).toEqual([1]);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it('reuses an in-flight boundary chunk while panning instead of restarting its Worker', async () => {
  const f = fixture(),
    input = { ...handoffInput('path'), sourceSelection: true };
  const xs = [1.1, 1.2, 1.3, 0.1];
  Object.assign(input.arcs!, {
    arcIntersectsBBox: (id: number, b: number[]) => xs[id] >= b[0] && xs[id] <= b[2],
  });
  const releases: (() => void)[] = [];
  f.transport.build.mockImplementation(async (packet, signal?: AbortSignal) => {
    await new Promise<void>((resolve, reject) => {
      releases.push(resolve);
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    return buildGeometryPacket(packet);
  });
  try {
    f.frame({
      ...input,
      viewBounds: [1, 1, 1.25, 1.3],
      filter: arcVisibilityFilter(input.arcs!, 0, [1, 1, 1.25, 1.3]),
    });
    await vi.waitFor(() => expect(releases.length).toBe(1));
    const next = f.frame({
      ...input,
      viewBounds: [1.15, 1, 1.4, 1.3],
      filter: arcVisibilityFilter(input.arcs!, 0, [1.15, 1, 1.4, 1.3]),
    });
    await vi.waitFor(() => expect(next.entries).not.toBeNull());
    expect(f.cache.stats.cancellations).toBe(0);
    releases[0]();
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(releases).toHaveLength(1);
    expect(f.cache.drawable(next).flatMap((e) => [...e.job.members])).toEqual([0, 1, 2]);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    for (const release of releases) release();
    f.cache.dispose();
  }
});

it('bounds empty completed membership cache entries across many detail keys', async () => {
  const f = fixture(),
    input = { ...handoffInput('path'), sourceSelection: true, ids: new Uint32Array(0) };
  try {
    for (let detail = 0; detail < 140; detail++) {
      const r = f.frame({ ...input, filter: arcVisibilityFilter(input.arcs!, detail, null) });
      await vi.waitFor(() => expect(f.cache.complete(r)).toBe(true), {
        interval: 1,
        timeout: 1000,
      });
    }
    expect(Reflect.get(f.cache, 'selections').size).toBeLessThanOrEqual(128);
    expect(f.cache.stats.selectionCacheBytes).toBe(0);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it.each([
  'interrupted',
  'unchanged',
  'paint buckets',
  'metadata reserve',
  'oversized progressive',
] as const)('recovers a mixed-owner handoff (%s) by rolling back only an unpresented atomic prefix', async (mode) => {
  const f = fixture(75);
  const owner = (id: string) => ({ id, sourceId: 's', revision: 0 });
  const entry = (
    id: string,
    layer: string,
    chunk: number,
    members: number[],
    bytes: number,
    requiredBytes?: number,
  ): GeometryEntry => ({
    id,
    family: `${layer}:${chunk}`,
    partition: 'p',
    owner: owner(layer),
    job: { chunk, members: Int32Array.from(members) },
    state: requiredBytes === undefined ? 'ready' : 'error',
    meshes: (requiredBytes === undefined
      ? [{ kind: 'point', count: 1, bytes: bytes - members.length * 4 }]
      : []) as GeometryEntry['meshes'],
    ranges: [],
    fillRanges: [],
    screenSpace: false,
    bytes,
    used: 0,
    ...(requiredBytes === undefined ? {} : { requiredBytes, error: new RangeError('capacity') }),
  });
  const oldA = entry('old-a', 'a', 0, [0, 1], 60),
    oldB = [entry('old-b0', 'b', 0, [0], 20), entry('old-b1', 'b', 1, [1], 20)],
    prefix = entry('prefix-a', 'a', 0, [0], mode === 'oversized progressive' ? 20 : 24),
    nextA = [prefix, entry('next-a1', 'a', 1, [1], 4, mode === 'oversized progressive' ? 16 : 20)],
    nextB = [
      entry('next-b0', 'b', 0, [0], 4, mode === 'oversized progressive' ? 100 : 16),
      entry('next-b1', 'b', 1, [1], 4, mode === 'oversized progressive' ? 100 : 16),
    ];
  nextB.forEach((e, i) => {
    e.fallback = oldB[i];
  });
  const request = (
    id: string,
    wholeLayer: boolean,
    entries: GeometryEntry[],
    fallback: GeometryEntry[],
  ): GeometryRequest => ({
    input: {
      ...f.input,
      wholeLayer,
      shapes: id === 'a' ? [[[1, 1]], [[2, 2]]] : [[[3, 3]], [[4, 4]]],
      interval: 1,
    },
    owner: owner(id),
    plan: {
      key: 'p',
      ready: true,
      count: 2,
      boundsBytes: 0,
      sourceId: 's',
      revision: 0,
      used: 0,
      controller: new AbortController(),
      promise: Promise.resolve({ chunks: 2, membership: Uint32Array.of(0, 1) }),
    },
    controller: new AbortController(),
    key: 'current',
    entries,
    fallback,
    frame: 0,
    cursor: 0,
  });
  const atomic =
      mode === 'paint buckets'
        ? [request('a', true, [prefix], [oldA]), request('a', true, [nextA[1]], [oldA])]
        : [request('a', true, nextA, [oldA])],
    progressive = request('b', false, nextB, oldB),
    requests = [...atomic, progressive],
    all = [oldA, ...oldB, ...nextA, ...nextB];
  Reflect.set(f.cache, 'entries', new Map(all.map((e) => [e.id, e])));
  Reflect.set(f.cache, 'requests', new Map(requests.map((r, i) => [r.owner.id + i, r])));
  Reflect.set(f.cache, 'bytes', mode === 'oversized progressive' ? 132 : 136);
  Reflect.set(f.cache, 'handoffOwner', atomic[0].owner);
  Reflect.set(
    f.cache,
    'handoffRequests',
    mode === 'interrupted' ? atomic.map((r) => ({ ...r, key: 'interrupted' })) : atomic,
  );
  f.cache.pin([oldA, ...oldB]);
  const draw = () => {
    const ready = atomic.every((r) => f.cache.complete(r));
    const shown = [
      ...(ready ? atomic.flatMap((r) => f.cache.drawable(r)) : [oldA]),
      ...f.cache.drawable(progressive),
    ];
    if (!ready) expect(f.cache.isResident(oldA)).toBe(true);
    f.cache.pin(shown);
    f.cache.finish();
    expect(f.cache.stats.bytes).toBeLessThanOrEqual(150);
  };
  f.invalidate.mockImplementation(draw);
  f.transport.build.mockImplementation(async (packet) => ({
    geometries: [
      {
        kind: 'point',
        vertices: new Float32Array(
          packet.coordinates[0] < 3 && mode !== 'oversized progressive' ? 5 : 4,
        ),
        count: 1,
      },
    ],
    screenSpace: false,
  }));
  try {
    if (mode === 'metadata reserve') {
      prefix.screenSpace = true;
      prefix.screenView = [1, 1, 0, 0];
      prefix.screenStats = { outputVertices: 2, outputSegments: 1 } as GeometryEntry['screenStats'];
      Reflect.get(f.cache, 'trim').call(f.cache, 38, progressive);
      expect(prefix.bytes).toBe(4);
      expect(prefix.state).toBe('queued');
      expect(prefix.requiredBytes).toBeUndefined();
      expect(prefix.screenStats).toBeUndefined();
      expect(prefix.screenView).toBeUndefined();
      expect(f.cache.stats.bytes).toBe(116);
      expect(() => f.cache.admitExternal(34)).not.toThrow();
      expect(() => f.cache.admitExternal(38)).toThrow(RangeError);
    }
    draw();
    if (mode === 'oversized progressive') {
      await vi.waitFor(() => expect(atomic.every((r) => f.cache.complete(r))).toBe(true));
      draw();
      expect(f.cache.failed(progressive)).toBe(true);
      expect(f.cache.stats.pending).toBe(0);
      expect(f.transport.build).toHaveBeenCalledTimes(1);
      expect(f.report).not.toHaveBeenCalled();
      return;
    }
    await vi.waitFor(() => expect(requests.every((r) => f.cache.complete(r))).toBe(true));
    draw();
    expect(f.cache.stats.bytes).toBe(88);
    expect(f.cache.stats.peakBytes).toBeLessThanOrEqual(150);
    expect(f.cache.stats.failedRequests).toBe(0);
    expect(f.transport.build).toHaveBeenCalledTimes(4);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it('prepares retiring owners before presentation while all replacements fit the hard budget', async () => {
  const f = fixture();
  const input = { ...f.input, ordered: true };
  const frame = (interval: number) => {
    f.cache.begin();
    const requests = ['a', 'b', 'c'].map((id) =>
      f.cache.request({ ...input, interval }, { id, sourceId: 's', revision: 0 }),
    );
    f.cache.finish();
    return requests;
  };
  try {
    const first = frame(0);
    await vi.waitFor(() => expect(first.every((r) => f.cache.complete(r))).toBe(true));
    const displayed = first.flatMap((r) => f.cache.drawable(r));
    f.cache.pin(displayed);
    const initial = f.cache.stats.bytes;
    Reflect.set(f.cache, 'limit', initial * 1.1);
    const next = frame(1);
    await vi.waitFor(() => expect(next.every((r) => f.cache.complete(r))).toBe(true));
    expect(displayed.every((entry) => f.cache.isResident(entry))).toBe(true);
    expect(f.cache.stats.peakBytes).toBeLessThanOrEqual(initial * 2.2);
    expect(f.report).not.toHaveBeenCalled();
    f.cache.pin(next.flatMap((r) => f.cache.drawable(r)));
    f.cache.finish();
    expect(displayed.some((entry) => f.cache.isResident(entry))).toBe(false);
  } finally {
    f.cache.dispose();
  }
});

it('hands off one complete owner before allocating other replacements under memory pressure', async () => {
  const f = fixture();
  const input = {
    ...f.input,
    ordered: true,
    shapes: Array.from({ length: 8193 }, () => [[1, 1]]),
    ids: Uint32Array.of(0, 4096, 8192),
  };
  let interval = 0;
  let requests: ReturnType<typeof f.cache.request>[] = [];
  const draw = () => {
    f.cache.begin();
    requests = ['a', 'b', 'c'].map((id) =>
      f.cache.request({ ...input, interval }, { id, sourceId: 's', revision: 0 }),
    );
    for (const request of requests) {
      const shown = f.cache.drawable(request);
      if (interval)
        expect(shown.flatMap((entry) => [...entry.job.members])).toEqual([0, 4096, 8192]);
    }
    f.cache.pin(requests.flatMap((request) => f.cache.drawable(request)));
    f.cache.finish();
  };
  try {
    draw();
    await vi.waitFor(() => expect(requests.every((r) => f.cache.complete(r))).toBe(true));
    draw();
    const initial = f.cache.stats.bytes;
    (f.cache as unknown as { limit: number }).limit = initial * 0.875;
    f.invalidate.mockImplementation(draw);
    interval = 0.5;
    draw();
    await vi.waitFor(() => expect(requests.every((r) => f.cache.complete(r))).toBe(true), {
      timeout: 3000,
    });
    expect(f.report).not.toHaveBeenCalled();
    expect(f.cache.stats.peakBytes).toBeLessThanOrEqual(initial * 1.75);
    expect(f.cache.stats.evictions).toBeGreaterThan(0);
  } finally {
    f.cache.dispose();
  }
});

it('waits for the largest retiring owner to finish planning before spending its headroom elsewhere', async () => {
  const f = fixture();
  const input = { ...f.input, ordered: true, shapes: Array.from({ length: 50 }, () => [[1, 1]]) };
  let interval = 0;
  let requests: ReturnType<typeof f.cache.request>[] = [];
  let release: (() => void) | undefined;
  const draw = () => {
    f.cache.begin();
    requests = ['a', 'b'].map((id) =>
      f.cache.request(
        {
          ...input,
          interval,
          ids: Uint32Array.from(
            { length: id === 'a' ? (interval ? 5 : 30) : interval ? 50 : 15 },
            (_, i) => i,
          ),
        },
        { id, sourceId: 's', revision: 0 },
      ),
    );
    f.cache.pin(requests.flatMap((r) => f.cache.drawable(r)));
    f.cache.finish();
  };
  try {
    draw();
    await vi.waitFor(() => expect(requests.every((r) => f.cache.complete(r))).toBe(true));
    draw();
    const initial = f.cache.stats.bytes;
    (f.cache as unknown as { limit: number }).limit = (initial * 5) / 6;
    const select = Reflect.get(f.cache, 'selectJobs').bind(f.cache);
    Reflect.set(
      f.cache,
      'selectJobs',
      async (request: ReturnType<typeof f.cache.request>, partition: unknown) => {
        if (request.owner.id === 'a')
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        return select(request, partition);
      },
    );
    f.invalidate.mockImplementation(draw);
    interval = 0.5;
    draw();
    await vi.waitFor(() => expect(typeof release).toBe('function'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(f.report).not.toHaveBeenCalled();
    expect(f.transport.build).toHaveBeenCalledTimes(2);
    release!();
    await vi.waitFor(() => expect(requests.every((r) => f.cache.complete(r))).toBe(true));
    expect(f.report).not.toHaveBeenCalled();
    expect(f.cache.stats.peakBytes).toBeLessThanOrEqual((initial * 5) / 3);
  } finally {
    release?.();
    f.cache.dispose();
  }
});

it('reprioritizes retirement when navigation replaces an unfinished handoff', async () => {
  const f = fixture();
  const input = { ...f.input, ordered: true, shapes: Array.from({ length: 50 }, () => [[1, 1]]) };
  let step = 0;
  let release: (() => void) | undefined;
  let requests: ReturnType<typeof f.cache.request>[] = [];
  const draw = () => {
    f.cache.begin();
    requests = ['a', 'b'].map((id) =>
      f.cache.request(
        {
          ...input,
          interval: id === 'a' && step < 2 ? 0 : step,
          ids: Uint32Array.from(
            { length: id === 'a' ? (step < 2 ? 30 : 5) : step === 2 ? 50 : step === 1 ? 5 : 15 },
            (_, i) => i,
          ),
        },
        { id, sourceId: 's', revision: 0 },
      ),
    );
    f.cache.pin(requests.flatMap((r) => f.cache.drawable(r)));
    f.cache.finish();
  };
  try {
    draw();
    await vi.waitFor(() => expect(requests.every((r) => f.cache.complete(r))).toBe(true));
    draw();
    const initial = f.cache.stats.bytes;
    Reflect.set(f.cache, 'limit', (initial * 5) / 6);
    f.invalidate.mockImplementation(draw);
    let started = false;
    f.transport.build.mockImplementationOnce(async (packet, signal?: AbortSignal) => {
      started = true;
      await new Promise<void>((resolve, reject) => {
        release = resolve;
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      return buildGeometryPacket(packet);
    });
    step = 1;
    draw();
    await vi.waitFor(() => expect(started).toBe(true));
    step = 2;
    draw();
    await vi.waitFor(() => expect(requests.every((r) => r.entries !== null)).toBe(true));
    release!();
    await vi.waitFor(() => expect(requests.every((r) => f.cache.complete(r))).toBe(true));
    expect(f.report).not.toHaveBeenCalled();
    expect(f.cache.stats.peakBytes).toBeLessThanOrEqual((initial * 5) / 3);
  } finally {
    release?.();
    f.cache.dispose();
  }
});

it('retains expensive geometry across cheap navigation results without raising the byte budget', async () => {
  const f = fixture(48);
  f.transport.build.mockImplementation(async (packet) => ({
    ...buildGeometryPacket(packet),
    preparationMs: packet.coordinates[0] === 1 ? 100 : 1,
  }));
  const first = f.frame({ ...f.input, ids: Uint32Array.from([0, 1]) });
  await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
  const nextInput = { ...f.input, ids: Uint32Array.from([2]) };
  const next = f.frame(nextInput);
  await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
  f.frame(nextInput);
  expect(f.cache.stats.bytes).toBeLessThanOrEqual(48);
  const calls = f.transport.build.mock.calls.length;
  const revisit = f.frame({ ...f.input, ids: Uint32Array.from([0]) });
  await vi.waitFor(() => expect(f.cache.complete(revisit)).toBe(true));
  expect(f.transport.build).toHaveBeenCalledTimes(calls);
  f.cache.dispose();
  expect(f.cache.stats.bytes).toBe(0);
});

it.each([
  undefined,
  -1,
  NaN,
  Infinity,
])('keeps invalid/absent preparation timing out of retention scores (%s)', async (preparationMs) => {
  const f = fixture(48);
  f.transport.build.mockImplementation(async (packet) => ({
    ...buildGeometryPacket(packet),
    preparationMs,
  }));
  const first = f.frame();
  await vi.waitFor(() => expect(f.cache.complete(first)).toBe(true));
  expect(f.cache.stats.preparationMs).toBe(0);
  const one = { ...f.input, ids: Uint32Array.from([2]) };
  const next = f.frame(one);
  await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
  f.frame(one);
  expect(f.cache.stats.bytes).toBeLessThanOrEqual(48);
  expect(Number.isFinite(f.cache.stats.evictedPreparationMs)).toBe(true);
  f.cache.dispose();
});

it('ages expensive unused geometry out under sustained pressure and preserves revision invalidation', async () => {
  const f = fixture(48);
  f.input.shapes = Array.from({ length: 12 }, (_, i) => [[i, i]]);
  f.transport.build.mockImplementation(async (packet) => ({
    ...buildGeometryPacket(packet),
    preparationMs: packet.coordinates[0] === 0 ? 2 : 1,
  }));
  const initial = f.frame({ ...f.input, ids: Uint32Array.from([0, 1]) });
  await vi.waitFor(() => expect(f.cache.complete(initial)).toBe(true));
  for (let i = 2; i < 9; i++) {
    const input = { ...f.input, ids: Uint32Array.from([i]) };
    const request = f.frame(input);
    await vi.waitFor(() => expect(f.cache.complete(request)).toBe(true));
    f.frame(input);
    expect(f.cache.stats.bytes).toBeLessThanOrEqual(48);
  }
  const calls = f.transport.build.mock.calls.length;
  const revisit = f.frame({ ...f.input, ids: Uint32Array.from([0]) });
  await vi.waitFor(() => expect(f.cache.complete(revisit)).toBe(true));
  expect(f.transport.build).toHaveBeenCalledTimes(calls + 1);
  const edited = f.frame({ ...f.input, ids: Uint32Array.from([0]) }, 1);
  await vi.waitFor(() => expect(f.cache.complete(edited)).toBe(true));
  expect(f.transport.build).toHaveBeenCalledTimes(calls + 2);
  f.cache.dispose();
});

function admissionFixture(jobs = 5, retain = false, payloadBytes = 16) {
  const owner = { id: 'layer', sourceId: 'source', revision: 0 };
  const entry = (
    id: string,
    member: number,
    bytes: number,
    state: GeometryEntry['state'],
  ): GeometryEntry => ({
    id,
    family: id,
    partition: 'partition',
    owner,
    job: { chunk: member, members: Int32Array.of(member) },
    bytes,
    state,
    meshes: state === 'ready' ? [{ kind: 'point', count: 1, bytes: bytes - 4 } as never] : [],
    ranges: [],
    fillRanges: [],
    screenSpace: false,
    used: 0,
  });
  const old = entry('old', 0, 100, 'ready');
  const targets = [
    entry('ready-target', 0, 80, 'ready'),
    ...Array.from({ length: jobs }, (_, i) => entry('target-' + i, i + 1, 4, 'queued')),
  ];
  const meshByteSize = GpuRenderer.prototype.meshByteSize.bind({ meshPagesEnabled: true });
  const gpu = {
    meshByteSize,
    createMesh: vi.fn((geometry: GeometryBuffer) => ({ bytes: meshByteSize(geometry) })),
    destroyMesh: vi.fn(),
  };
  const report = vi.fn(),
    retainPresentation = vi.fn(() => retain);
  let admissionWakes = 0;
  const cache = new GeometryChunkCache(gpu as never, {
    cacheBytes: (188 + jobs * 4) / 2,
    workerUrl: new URL('http://example.test/worker.js'),
    retainPresentation,
    transport: {
      stats: {},
      dispose() {},
      build: async () => ({
        geometries: [{ kind: 'point', vertices: new Float32Array(payloadBytes / 4), count: 1 }],
        screenSpace: false,
      }),
    } as never,
    report,
    invalidate: () => {
      if (Reflect.get(cache, 'resumeAdmission')) admissionWakes++;
      cache.pin(cache.isResident(old) ? [old] : []);
      cache.finish();
    },
  });
  const request = {
    input: {
      kind: 'point',
      shapes: targets.map((_, i) => [[i + 1, i + 1]]),
      wholeLayer: true,
      interval: 1,
      bounds: [0, 0, 16, 16],
    },
    owner,
    controller: new AbortController(),
    key: 'new',
    entries: targets,
    fallback: [old],
    frame: 0,
    cursor: 0,
    plan: {
      key: 'partition',
      count: jobs + 1,
      boundsBytes: 0,
      sourceId: 'source',
      revision: 0,
      used: 0,
      ready: true,
      controller: new AbortController(),
      promise: Promise.resolve({ chunks: jobs + 1, membership: new Uint32Array(jobs + 1) }),
    },
  } as GeometryRequest;
  Reflect.set(cache, 'entries', new Map([old, ...targets].map((e) => [e.id, e])));
  Reflect.set(cache, 'requests', new Map([['request', request]]));
  Reflect.set(cache, 'bytes', 180 + jobs * 4);
  cache.pin([old]);
  cache.didPresent(1);
  return {
    cache,
    old,
    targets,
    request,
    gpu,
    report,
    retainPresentation,
    wakes: () => admissionWakes,
  };
}

it('waits only once for unchanged presentation capacity across rejected unknown-cost jobs', async () => {
  const f = admissionFixture();
  try {
    f.cache.finish();
    await vi.waitFor(() => expect(f.report).toHaveBeenCalledTimes(5));
    expect(f.wakes()).toBe(1);
    expect(f.cache.isResident(f.old)).toBe(true);
    expect(f.cache.stats.pending).toBe(0);
  } finally {
    f.cache.dispose();
  }
});

it('retires old geometry behind a retained complete image and admits a fitting atomic target', async () => {
  const f = admissionFixture(5, true);
  try {
    f.cache.finish();
    await vi.waitFor(() => expect(f.cache.complete(f.request)).toBe(true));
    expect(f.retainPresentation).toHaveBeenCalledOnce();
    expect(f.cache.isResident(f.old)).toBe(false);
    expect(f.gpu.destroyMesh).toHaveBeenCalledOnce();
    expect(f.cache.drawable(f.request)).toEqual(f.targets);
    expect(f.cache.stats.bytes).toBe(180);
    expect(f.cache.stats.peakBytes).toBeLessThanOrEqual(208);
    expect(f.cache.stats.blockedEntries).toBe(0);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
  expect(f.gpu.destroyMesh).toHaveBeenCalledTimes(7);
});

it('reports a target that still exceeds the hard budget after retiring its old geometry', async () => {
  const f = admissionFixture(5, true, 64);
  try {
    f.cache.finish();
    await vi.waitFor(() => expect(f.cache.stats.pending).toBe(0));
    await vi.waitFor(() => expect(f.report).toHaveBeenCalled());
    expect(f.cache.complete(f.request)).toBe(false);
    expect(f.cache.isResident(f.old)).toBe(false);
    expect(f.cache.stats.bytes).toBeLessThanOrEqual(208);
  } finally {
    f.cache.dispose();
  }
});

it('admits target metadata by retiring an old complete image before any target upload', async () => {
  const f = fixture();
  try {
    const old = f.frame({ ...f.input, wholeLayer: true });
    await vi.waitFor(() => expect(f.cache.complete(old)).toBe(true));
    f.cache.pin(old.entries!);
    const bytes = f.cache.stats.bytes;
    Reflect.set(f.cache, 'limit', (bytes + 4) / 2);
    Reflect.get(f.cache, 'options').retainPresentation = () => true;
    const next = f.frame({ ...f.input, wholeLayer: true, interval: 1 });
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(f.report).not.toHaveBeenCalled();
    expect(f.cache.stats.bytes).toBeLessThanOrEqual(bytes + 4);
    expect(old.entries!.every((entry) => !f.cache.isResident(entry))).toBe(true);
  } finally {
    f.cache.dispose();
  }
});

it('admits immediate geometry while collecting and repairs later reused chunks after retirement', async () => {
  const f = fixture();
  try {
    const old = f.frame();
    await vi.waitFor(() => expect(f.cache.complete(old)).toBe(true));
    f.cache.pin(old.entries!);
    const bytes = f.cache.stats.bytes;
    Reflect.set(f.cache, 'limit', (bytes + 4) / 2);
    Reflect.get(f.cache, 'options').retainPresentation = () => true;
    f.cache.begin();
    expect(() => f.cache.admitExternal(16)).not.toThrow();
    const next = f.cache.request(f.input, { id: 'p', sourceId: 's', revision: 0 });
    f.cache.finish();
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(f.cache.drawable(next)).toHaveLength(3);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it.each([
  'clear',
  'dispose',
  'replace',
  'cancel',
] as const)('settles paused admission on %s without stale uploads', async (action) => {
  const f = admissionFixture(5, true);
  Reflect.get(f.cache, 'options').invalidate = () => {};
  try {
    f.cache.finish();
    await vi.waitFor(() => expect(Reflect.get(f.cache, 'resumeAdmission')).not.toBeNull());
    if (action === 'dispose') f.cache.dispose();
    else if (action === 'clear') f.cache.clear({ sourceId: 'source' });
    else if (action === 'cancel') {
      f.cache.cancel(f.request);
      f.cache.finish();
    } else {
      f.cache.begin();
      const next = f.cache.request(
        { ...f.request.input, shapes: [[[2, 2]]], interval: 2 },
        f.request.owner,
      );
      f.cache.finish();
      await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
      expect(f.cache.drawable(next)).toHaveLength(1);
      expect(f.cache.drawable(next)).not.toContain(f.old);
    }
    await vi.waitFor(() => expect(Reflect.get(f.cache, 'resumeAdmission')).toBeNull());
    await vi.waitFor(() => expect(Reflect.get(f.cache, 'running')).toBe(false));
    expect(f.report).not.toHaveBeenCalled();
    if (action !== 'replace') {
      expect(f.gpu.createMesh).not.toHaveBeenCalled();
      expect(f.cache.stats.bytes).toBe(0);
    }
  } finally {
    f.cache.dispose();
  }
});

it('resolves a wholly reused selection before charging hypothetical metadata', async () => {
  const f = fixture();
  Reflect.get(f.cache, 'options').retainPresentation = () => true;
  try {
    const old = f.frame({ ...f.input, wholeLayer: true });
    await vi.waitFor(() => expect(f.cache.complete(old)).toBe(true));
    f.cache.pin(old.entries!);
    Reflect.set(f.cache, 'limit', (f.cache.stats.bytes + 4) / 2);
    const next = f.frame({ ...f.input, wholeLayer: true, viewBounds: [-1, -1, 17, 17] });
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(next.entries![0]).toBe(old.entries![0]);
    expect(f.transport.build).toHaveBeenCalledOnce();
    expect(f.gpu.destroyMesh).not.toHaveBeenCalled();
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it.each([
  0, 2,
])('protects shared target %s while admitting missing metadata and retiring an obsolete peer', async (shared) => {
  const f = fixture();
  Reflect.get(f.cache, 'options').retainPresentation = () => true;
  try {
    const old = f.frame({ ...f.input, ids: Uint32Array.of(shared, 1) });
    await vi.waitFor(() => expect(f.cache.complete(old)).toBe(true));
    f.cache.pin(old.entries!);
    const reused = old.entries!.find((entry) => entry.job.members.includes(shared))!;
    Reflect.set(f.cache, 'limit', 25);
    const next = f.frame({ ...f.input, ids: Uint32Array.of(0, 2) });
    await vi.waitFor(() => expect(f.cache.complete(next)).toBe(true));
    expect(next.entries).toContain(reused);
    expect(f.cache.isResident(reused)).toBe(true);
    expect(f.cache.stats.bytes).toBe(48);
    expect(f.cache.stats.peakBytes).toBeLessThanOrEqual(50);
    expect(f.transport.build).toHaveBeenCalledTimes(3);
    expect(next.entries!.flatMap((entry) => [...entry.job.members])).toEqual([0, 2]);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
});

it.each([
  'fill',
  'path',
] as const)('accounts for retired %s resources in existing eviction counters', async (kind) => {
  const f = admissionFixture(5, true);
  f.old.meshes[0].kind = kind;
  f.old.screenSpace = kind === 'path';
  f.old.preparationMs = 12;
  try {
    f.cache.finish();
    await vi.waitFor(() => expect(f.cache.complete(f.request)).toBe(true));
    expect(f.cache.stats.evictions).toBe(1);
    expect(f.cache.stats.evictedPreparationMs).toBe(12);
    expect(f.cache.stats.evictedFillEntries).toBe(kind === 'fill' ? 1 : 0);
    expect(f.cache.stats.evictedScreenEntries).toBe(kind === 'path' ? 1 : 0);
  } finally {
    f.cache.dispose();
  }
  expect(f.cache.stats.evictions).toBe(1);
});

it('cancels only an exact pending request while preserving sibling and replacement ownership', async () => {
  const f = fixture();
  const aOwner = { id: 'a', sourceId: 's', revision: 0 };
  const bOwner = { id: 'b', sourceId: 's', revision: 0 };
  try {
    f.cache.begin();
    const a = f.cache.request(f.input, aOwner);
    const b = f.cache.request(f.input, bOwner);
    f.cache.cancel(a);
    f.cache.finish();
    await vi.waitFor(() => expect(f.cache.complete(b)).toBe(true));
    expect(a.controller.signal.aborted).toBe(true);
    expect(b.controller.signal.aborted).toBe(false);
    expect(f.cache.stats.pending).toBe(0);
    expect(f.cache.stats.visibleChunks).toBe(b.entries!.length);
    const bEntries = b.entries;
    f.cache.begin();
    const replacement = f.cache.request(f.input, aOwner);
    const retainedB = f.cache.request(f.input, bOwner);
    f.cache.cancel(a);
    f.cache.finish();
    await vi.waitFor(() => expect(f.cache.complete(replacement)).toBe(true));
    expect(replacement.controller.signal.aborted).toBe(false);
    expect(retainedB.entries).toBe(bEntries);
    expect(f.report).not.toHaveBeenCalled();
  } finally {
    f.cache.dispose();
  }
  expect(f.cache.stats.bytes).toBe(0);
});
