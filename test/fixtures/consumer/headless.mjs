import assert from 'node:assert/strict';
assert.equal(typeof document, 'undefined');
const started = performance.now();
const { createRuntime } = await import('@mapseekai/emap/runtime');
const runtime = createRuntime();
await runtime.ready;
try {
  assert.deepEqual(runtime.services.list(), []);
  const runtimeMs = performance.now() - started;
  const { createWorkspace, indexPlugin } = await import('@mapseekai/emap/presets/headless');
  const workspace = await createWorkspace({ runtime, plugins: [indexPlugin] });
  try {
    const ready = performance.now();
    assert.deepEqual(workspace.services.list().toSorted(),['crsService','features','indexes','query','sources','topology']);
    assert.equal(workspace.services.require('crsService').parse(4326).coordinateSystem,'EPSG:4326');
    await workspace.addSources(
      ['one', 'two'].map((id) => ({
        id,
        type: 'vector',
        format: 'geojson',
        data: {
          type: 'Feature',
          id,
          geometry: { type: 'Point', coordinates: [1, 2] },
          properties: { id },
        },
      })),
    );
    const source = workspace.getSource('two');
    const layer = source.getLayers()[0];
    const ref = { sourceId: source.id, dataLayerId: layer.id, featureId: source.id };
    assert.deepEqual(workspace.features.bounds(ref), [1, 2, 1, 2]);
    assert.deepEqual(workspace.getProperties(ref), { id: 'two' });
    assert.equal(workspace.services.has('history'), false);
    assert.equal(workspace.services.has('mutation'), false);
    assert.equal(workspace.services.has('operations'), false);
    assert.equal(workspace.getSources().length, 2);
    const points = performance.now();
    const data = (id, coordinates) => ({
      type: 'vector',
      format: 'geojson',
      data: {
        type: 'Feature',
        id,
        geometry: { type: 'LineString', coordinates },
        properties: { id },
      },
    });
    await workspace.addSource(
      'trunk',
      data(4, [
        [-1, 0],
        [1, 0],
      ]),
    );
    const first = performance.now();
    await workspace.addSource(
      'reversed',
      data(5, [
        [1, 0],
        [-1, 0],
      ]),
    );
    const appended = performance.now();
    const road = {
      sourceId: 'trunk',
      dataLayerId: workspace.getSource('trunk').getLayers()[0].id,
      featureId: 4,
    };
    const before = workspace.indexes.stats(road);
    assert.equal(before.nodeBytes + before.usageBytes, 0);
    const t = performance.now();
    const point = workspace.topology.vertex(workspace.topology.parts(road)[0][0], 0);
    const owners = workspace.topology.inspect(point).owners;
    const topologyMs = performance.now() - t;
    assert.deepEqual(owners.map((owner) => owner.featureId).sort(), [4, 5]);
    const built = workspace.indexes.stats(road);
    assert.ok(built.nodeBytes && built.usageBytes);
    const version = workspace.features.snapshot(road);
    for (let i = 0; i < 100; i++) assert.equal(workspace.topology.inspect(point).owners.length, 2);
    assert.deepEqual(workspace.features.snapshot(road), version);
    await workspace.indexes.clear(road);
    const cleared = workspace.indexes.stats(road);
    assert.equal(cleared.nodeBytes + cleared.usageBytes, 0);
    assert.equal(typeof document, 'undefined');
    assert.equal(typeof window, 'undefined');
    await assert.rejects(import('@mapseekai/emap/arrow'), /apache-arrow/);
    assert.deepEqual(workspace.features.snapshot(road), version);
    console.log(
      'Headless SDK read four sources without a DOM or optional engines.',
      JSON.stringify({
        runtimeMs,
        readyMs: ready - started,
        pointsMs: points - ready,
        firstPathMs: first - points,
        appendMs: appended - first,
        topologyMs,
        before,
        built,
        cleared,
      }),
    );
  } finally {
    await workspace.dispose();
  }
} finally {
  await runtime.dispose();
}
