// @vitest-environment jsdom
import { expect, it, vi, onTestFinished } from 'vitest';
import { createWorkspace, editorPreset } from '@mapseekai/emap';
import { host, mount } from '../sdk/display-host';
import { areas, line, AREAS, EDGES, BOUNDARY, CRS } from '../../fixtures/workspace/shared-project';
import { DatasetSpatialIndex, type Box } from '../../../src/engine/query/spatial/dataset-index';
import { createArcCollection, arcIndex } from '../../../src/domain/data/arcs';
import { usageOf } from '../../../src/domain/data/arc-usage';

it('keeps split ownership, atomic publication and physical leases coherent through two instances and an independent dataset', async () => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const w = await createWorkspace({ preset: editorPreset, crs: CRS });
  onTestFinished(async () => {
    await w.dispose();
  });
  const { catalog } = w.ctx.workspaceData;
  const { memory, adapters } = catalog;
  if (!adapters) throw new Error('Missing workspace adapters');
  const dispatch = adapters.topology.build;
  const calls: {
    rows: number;
    paths: number;
    expanded: number;
    output: number;
    elapsedMs: number;
    scratch: number;
  }[] = [];
  const build = vi.spyOn(adapters.topology, 'build').mockImplementation(async (input, signal) => {
    let rows = 0,
      paths = 0,
      expanded = 0;
    for (const { layer, arcs } of input) {
      rows += layer.featureIds.length;
      paths += layer.shapes.partOffsets.length - 1;
      for (const id of layer.shapes.arcIds) expanded += arcs!.nn[arcIndex(id)] - 1;
    }
    expanded += paths;
    const started = performance.now();
    const built = await dispatch(input, signal);
    calls.push({
      rows,
      paths,
      expanded,
      output: built.arcs.xx.length,
      elapsedMs: performance.now() - started,
      scratch: memory.stats.owners.worker,
    });
    return built;
  });
  onTestFinished(() => {
    build.mockRestore();
  });
  const trace: Record<string, typeof memory.stats> = {};
  const initial = await w.sources.preflightSource({
    entries: [areas(), line(EDGES, BOUNDARY, 'C')],
  });
  if (initial.status !== 'ready') throw new Error('Expected areas with a shared boundary');
  expect(initial.plan.buildCount).toBe(1);
  await w.sources.confirmSource(initial.plan);
  expect(build).toHaveBeenCalledTimes(1);
  trace.initial = memory.stats;
  await w.addSource('historic', areas(), { target: 'new', sourceCrs: CRS });
  expect(build).toHaveBeenCalledTimes(2);
  const left = await mount({ container: host().container, workspace: w }, true);
  const right = await mount({ container: host().container, workspace: w });
  left.addLayer({ id: 'districts', source: AREAS, type: 'fill' });
  right.addLayer({ id: 'edges', source: EDGES, type: 'line' });
  const ref = (sourceId: string, featureId: string) => ({
    sourceId,
    dataLayerId: w.getSource(sourceId)!.getLayers()[0].id,
    featureId,
  });
  const west = ref(AREAS, 'A'),
    east = ref(AREAS, 'B'),
    boundary = ref(EDGES, 'C'),
    historic = ref('historic', 'A');
  const original = catalog.state.layers.resolve(AREAS).dataset;
  const unchanged = catalog.state.layers.resolve('historic').dataset;
  const outside = w.features.snapshot(historic);
  const neighbor = catalog.index(unchanged);
  neighbor.prebuild(unchanged.layers[0], true);
  const external = neighbor.stats();
  const oldView = w.features.snapshot(west);
  const edge = w.topology.parts(boundary)[0][0];
  const node = w.topology.vertex(edge, 1);
  const oldRows = usageOf(original);
  const originalGeometry = w.features.get(boundary, { geometry: true }).geometry;
  const index = catalog.index(original);
  for (const layer of original.layers) index.prebuild(layer, true);
  const ordered = index.partition(original.layers[0]);
  const oldRowsOf = index.stats();
  await w.history.clear();
  const observed = vi.fn();
  catalog.on('commit', observed);
  const before = catalog.state;
  const next = line(
    'crossing',
    [
      [100, 31],
      [101, 31],
      [102, 31],
    ],
    'D',
  );
  const submit = () => w.sources.preflightSource({ entry: next });
  trace.beforeFailure = memory.stats;
  const failed = await submit();
  if (failed.status !== 'ready') throw new Error('Missing retry plan');
  build.mockRejectedValueOnce(new Error('Injected topology failure'));
  await expect(w.sources.confirmSource(failed.plan)).rejects.toThrow();
  expect(build).toHaveBeenCalledTimes(3);
  trace.failed = memory.stats;
  expect(memory.stats.used).toBe(trace.beforeFailure.used);
  expect(w.hasSource('crossing')).toBe(false);
  expect(catalog.state).toBe(before);
  expect(right.topology.inspect(node).owners).toHaveLength(3);
  expect(observed).not.toHaveBeenCalled();
  expect(index.stats().builds).toBe(oldRowsOf.builds);
  const tx = w.mutation.begin();
  await tx.stage({ type: 'attribute.update', target: west, set: { name: 'queued' } });
  const reader = catalog.pin([AREAS, EDGES], 'old-generation');
  const task = catalog.pin([AREAS, EDGES], 'late-analysis', 'task');
  onTestFinished(() => {
    reader.release();
    task.release();
  });
  const owner = index.prepareRebuild();
  trace.candidate = memory.stats;
  const plan = await submit();
  if (plan.status !== 'ready') throw new Error('Missing append plan');
  expect(plan.plan.buildCount).toBe(1);
  expect(w.hasSource('crossing')).toBe(false);
  expect(catalog.state).toBe(before);
  await w.sources.confirmSource(plan.plan);
  trace.published = memory.stats;
  expect(build).toHaveBeenCalledTimes(4);
  expect(observed).toHaveBeenCalledTimes(1);
  expect(owner.publish()).toBe(false);
  expect(reader.value.layers.resolve(AREAS).dataset).toBe(original);
  expect(task.value.layers.resolve(EDGES).dataset).toBe(original);
  expect(w.features.snapshot(historic)).toEqual(outside);
  expect(neighbor.stats()).toEqual(external);
  expect(index.ownsPartition(original.layers[0].id, ordered)).toBe(false);
  const current = catalog.state.layers.resolve(AREAS).dataset;
  expect(usageOf(current).base).not.toBe(oldRows.base);
  expect(current.arcs!.xx.buffer).not.toBe(original.arcs!.xx.buffer);
  expect(left.features.get(boundary, { geometry: true }).geometry).toEqual(originalGeometry);
  expect(right.features.get(boundary, { geometry: true }).geometry).toEqual(originalGeometry);
  expect(w.getProperties(west).name).toBe('West');
  expect(() => right.topology.inspect(node)).toThrowError(
    expect.objectContaining({ code: 'STALE_REFERENCE' }),
  );
  expect(() => right.features.get(west, { snapshot: oldView })).toThrowError(
    expect.objectContaining({ code: 'STALE_REFERENCE' }),
  );
  await expect(tx.commit()).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  const parts = w.topology.parts(boundary)[0];
  expect(parts).toHaveLength(2);
  const ids = (sourceId: string, row: number) => {
    const layer = catalog.state.layers.resolve(sourceId).layer;
    if (layer.geometry_type !== 'polygon' && layer.geometry_type !== 'polyline')
      throw new Error('Missing paths');
    const { featureOffsets, partOffsets, arcIds } = layer.shapes;
    const selected = new Set(parts.map((part) => arcIndex(part.arcId)));
    return [
      ...arcIds.subarray(partOffsets[featureOffsets[row]], partOffsets[featureOffsets[row + 1]]),
    ].filter((id) => selected.has(arcIndex(id)));
  };
  const signed = ids(EDGES, 0);
  expect(signed).toHaveLength(2);
  expect([ids(AREAS, 0), ids(AREAS, 1)]).toEqual(
    expect.arrayContaining([signed, signed.toReversed().map((id) => ~id)]),
  );
  for (const part of parts)
    expect(w.topology.owners(part)).toEqual(expect.arrayContaining([west, east, boundary]));
  const actual = catalog.index(current);
  const scan = new DatasetSpatialIndex(current, { grouped: false, spatial: false });
  for (const box of [
    [100, 31, 102, 31],
    [101, 30, 101, 30],
    [102, 32, 103, 33],
    [99, 29, 100, 30],
    [-1, -1, 0, 0],
  ] satisfies Box[]) {
    expect(actual.searchArcs(box).sort((a, b) => a - b)).toEqual(scan.searchArcs(box));
    for (const layer of current.layers)
      expect(actual.search(layer, box)).toEqual(scan.search(layer, box));
  }
  scan.dispose();
  await w.history.clear();
  trace.both = memory.stats;
  reader.release();
  trace.one = memory.stats;
  expect(trace.one.used).toBe(trace.both.used);
  task.release();
  trace.released = memory.stats;
  expect(trace.released.used).toBeLessThan(trace.one.used);
  expect(trace.one.used - trace.released.used).toBeGreaterThanOrEqual(original.arcs!.xx.byteLength);
  await left.mutation.apply({
    base: [left.mutation.snapshot(west)],
    changes: [{ type: 'attribute.update', target: west, set: { name: 'new' } }],
  });
  expect(right.getProperties(west).name).toBe('new');
  expect(await left.undoAsync()).toBe(true);
  expect(right.getProperties(west).name).toBe('West');
  expect(await left.redoAsync()).toBe(true);
  expect(right.getProperties(west).name).toBe('new');
  expect(() => right.topology.inspect(node)).toThrowError(
    expect.objectContaining({ code: 'STALE_REFERENCE' }),
  );
  expect(w.features.snapshot(historic)).toEqual(outside);
  trace.history = memory.stats;
  expect(trace.history.owners.history).toBeGreaterThan(0);
  expect(index.stats().groups).toBeGreaterThan(0);
  expect(memory.stats.owners.device).toBe(0);
  expect(trace.history.peak).toBeLessThan(memory.limit);
  await w.history.clear();
  await left.dispose();
  expect(right.features.get(boundary, { geometry: true }).geometry).toEqual(originalGeometry);
  await right.dispose();
  trace.unmounted = memory.stats;
  await w.dispose();
  trace.closed = memory.stats;
  expect(calls.map((item) => item.rows)).toEqual([3, 2, 4]);
  expect(calls.every((item) => item.scratch >= 16 * item.expanded + 40 * item.paths)).toBe(true);
  console.info(JSON.stringify({ builds: build.mock.calls.length, calls, trace }));
  expect(trace.closed).toMatchObject({ used: 0, pins: 0, reservations: 0 });
});

it('rejects an over-budget append before the native call without modifying either source or releasing a live query tree', async () => {
  const w = await createWorkspace({ crs: CRS });
  onTestFinished(async () => {
    await w.dispose();
  });
  const { catalog } = w.ctx.workspaceData;
  const { memory, adapters } = catalog;
  if (!adapters) throw new Error('Missing topology provider');
  await w.addSources([areas(), line(EDGES, BOUNDARY, 'C')]);
  const active = catalog.state.layers.resolve(EDGES);
  const original = catalog.index(active.dataset);
  original.prebuild(active.layer, true);
  const before = catalog.state;
  const stats = original.stats();
  const used = memory.stats.used;
  const create = vi.spyOn(adapters.topology, 'build');
  const notify = vi.fn();
  catalog.on('commit', notify);
  const ready = await w.sources.preflightSource({
    entry: line(
      'crossing',
      [
        [100, 31],
        [101, 31],
        [102, 31],
      ],
      'D',
    ),
  });
  if (ready.status !== 'ready') throw new Error('Expected append plan');
  const free = memory.hold('device', memory.limit - memory.stats.used);
  try {
    await expect(w.sources.confirmSource(ready.plan)).rejects.toMatchObject({
      code: 'RESOURCE_LIMIT',
    });
    expect(create).not.toHaveBeenCalled();
  } finally {
    free();
    create.mockRestore();
  }
  expect(w.hasSource('crossing')).toBe(false);
  expect(catalog.state).toBe(before);
  expect(original.stats()).toEqual(stats);
  expect(catalog.index(active.dataset)).toBe(original);
  expect(notify).not.toHaveBeenCalled();
  expect(memory.stats.used).toBe(used);
  await w.dispose();
  expect(memory.stats).toMatchObject({ used: 0, pins: 0, reservations: 0 });
});

it('accounts repeated references by expanded path vertices before entering the native builder', async () => {
  const w = await createWorkspace({ limits: { maxMemoryBytes: 512 * 1024 } });
  onTestFinished(async () => {
    await w.dispose();
  });
  const { catalog } = w.ctx.workspaceData;
  const { memory, adapters } = catalog;
  if (!adapters) throw new Error('No topology provider');
  const arcVertices = 1024,
    visits = 64;
  const arcs = createArcCollection(
    Uint32Array.of(arcVertices),
    Float64Array.from({ length: arcVertices }, (_, i) => i / 2048),
    new Float64Array(arcVertices),
  );
  const topology = vi.spyOn(adapters.topology, 'build');
  onTestFinished(() => {
    topology.mockRestore();
  });
  const draft = await w.sources.preflightSource({
    entry: {
      id: 'repeated',
      type: 'vector',
      format: 'native',
      sourceCrs: CRS,
      data: {
        id: 'staged',
        name: 'staged',
        kind: 'vector',
        info: {},
        arcs,
        layers: [
          {
            id: 'staged',
            sourceId: 'repeated',
            layout: 'XY',
            name: 'line',
            featureIds: ['a'],
            geometry_type: 'polyline',
            shapes: {
              featureOffsets: Uint32Array.of(0, 1),
              partOffsets: Uint32Array.of(0, visits),
              arcIds: Int32Array.from({ length: visits }, (_, i) => (i % 2 ? ~0 : 0)),
            },
          },
        ],
      },
    },
  });
  if (draft.status !== 'ready') throw new Error(JSON.stringify(draft));
  expect(memory.stats.used).toBeLessThan(memory.limit / 2);
  expect(16 * ((arcVertices - 1) * visits + 1)).toBeGreaterThan(memory.limit);
  await expect(w.sources.confirmSource(draft.plan)).rejects.toMatchObject({
    code: 'RESOURCE_LIMIT',
  });
  expect(topology.mock.calls).toHaveLength(0);
  expect(catalog.state.datasets.size).toBe(0);
  expect(w.hasSource('repeated')).toBe(false);
  expect(arcs.xx).toHaveLength(arcVertices);
  expect(memory.stats).toMatchObject({ used: 0, pins: 0, reservations: 0 });
});
