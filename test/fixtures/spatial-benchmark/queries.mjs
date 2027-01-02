import assert from 'node:assert/strict';
import { FullGeometrySource } from 'baseline-grid';
import Flatbush from 'flatbush';
import { refreshArcBounds } from '../../../src/domain/data/arcs';
import { usageOf } from '../../../src/domain/data/arc-usage';
import { DatasetSpatialIndex } from '../../../src/engine/query/spatial/dataset-index';
import { expected } from './fixture.mjs';

function buildGrid(data, area) {
  const { nn, ii, xx, yy, bb } = data.arcs;
  const rows = area.featureIds.length;
  const shapes = Array.from({ length: rows }, (_, row) => [
    area.shapes.arcIds.subarray(10 * row, 10 * row + 10),
  ]);
  shapes.push([[10 * rows]], [[10 * rows + 1]]);
  const legacy = {
    layers: [{ geometry_type: 'polyline', shapes }],
    arcs: { getVertexData: () => ({ nn, ii, xx, yy, bb }) },
  };
  const grid = new FullGeometrySource(legacy, [-4, -4, 12000, 4800]);
  let tested = 0;
  return {
    initialize: () => grid.initialize(new AbortController().signal),
    query: ([west, south, east, north]) => {
      const hits = [];
      // Both arms receive a box in storage coordinates. The old grid emits chunks.
      const chunks = grid.visible(
        { unproject: (x, y) => [x + west, y + south] },
        east - west,
        north - south,
        0,
      );
      for (const chunk of chunks) {
        tested += chunk.ids.length;
        for (const id of chunk.ids) {
          const i = id * 4;
          if (bb[i] <= east && bb[i + 1] <= north && bb[i + 2] >= west && bb[i + 3] >= south)
            hits.push(id);
        }
      }
      return hits;
    },
    stats: () => ({
      chunks: grid.chunks.length,
      arcsTested: tested,
      memberBytes: grid.chunks.reduce((sum, chunk) => sum + chunk.ids.byteLength, 0),
    }),
    dispose: () => grid.dispose(),
  };
}

function perArcTree({ arcs }) {
  // The only unused slot is last. Physical IDs therefore equal leaf IDs.
  assert.equal(arcs.nn.at(-1), 0);
  const tree = new Flatbush(arcs.nn.length - 1);
  for (let i = 0; i < arcs.nn.length - 1; i++) {
    const offset = i * 4;
    tree.add(arcs.bb[offset], arcs.bb[offset + 1], arcs.bb[offset + 2], arcs.bb[offset + 3]);
  }
  tree.finish();
  return { query: (box) => tree.search(...box), stats: () => ({ bytes: tree.data.byteLength }) };
}

function native(data, area, variant, features) {
  const index = new DatasetSpatialIndex(data, {
    grouped: variant !== 'scan',
    spatial: variant !== 'rowScan' && variant !== 'cells',
  });
  if (['cells', 'span', 'ordered'].includes(variant)) index.partition(area, variant === 'ordered');
  return {
    query: features ? (box) => index.search(area, box) : (box) => index.searchArcs(box),
    stats: () => index.stats(),
    dispose: () => index.dispose(),
  };
}

/** Measures build and back-to-back view requests, with an independent row/arc oracle. */
export async function queries(variant, { data, area, views }, record, checkpoint) {
  const features = ['tree', 'ordered', 'span', 'cells', 'rowScan'].includes(variant);
  const matches = views.map((pair) => pair.map((box) => expected(data, area, box, features)));
  const warmup = views.slice(0, 5);
  checkpoint('input');
  let path;
  const startCpu = process.cpuUsage();
  const start = performance.now();
  if (variant === 'grid') {
    path = buildGrid(data, area);
    await path.initialize();
  } else if (variant === 'perArc') {
    path = perArcTree(data);
  } else {
    path = native(data, area, variant, features);
  }
  const initial = path.query(views[0][0]);
  record.time('buildFirstMs', performance.now() - start);
  record.time('buildFirstCpuMs', cpuMs(startCpu));
  checkpoint('built');
  const verify = (ids, oracle) => {
    if (!features) ids.sort((a, b) => a - b);
    assert.deepEqual(ids, oracle);
    record.ids += ids.length;
    record.checked++;
  };
  verify(initial, matches[0][0]);
  for (const pair of warmup) for (const box of pair) path.query(box);
  const before = path.stats();
  for (let i = 0; i < views.length; i++) {
    const [a, b] = views[i];
    const begin = performance.now();
    const first = path.query(a);
    const second = path.query(b);
    record.time('viewsMs', performance.now() - begin);
    verify(first, matches[i][0]);
    verify(second, matches[i][1]);
  }
  const after = path.stats();
  record.counters = { before, after };
  record.matched = record.ids - initial.length;
  if (after.arcsTested !== undefined) record.examined = after.arcsTested - before.arcsTested;
  if (after.groupsVisited !== undefined) record.hits = after.groupsVisited - before.groupsVisited;
  if (variant === 'grouped') {
    assert.ok(after.arcBytes < 7 * data.arcs.nn.length);
    assert.ok(record.hits > 0);
    assert.equal(after.scans, 0);
  }
  if (variant === 'scan' || variant === 'rowScan') assert.ok(after.scans >= views.length * 2);
  if (features) {
    const interior = path.query([0.5, 0.5, 0.6, 0.6]);
    assert.deepEqual(interior, [0]);
    assert.equal(area.featureIds[interior[0]], area.featureIds.length + 100);
  }
  path.dispose?.();
  if (path.dispose) {
    record.disposed = path.stats();
    assert.equal(record.disposed.bytes ?? record.disposed.memberBytes, 0);
  }
  path = undefined;
  checkpoint('released');
}

function cpuMs(before) {
  const used = process.cpuUsage(before);
  return (used.user + used.system) / 1000;
}

/** Measures a cold edit, then matched moves and full invalidations on two alternating views. */
export function edits({ data, area }, record, checkpoint) {
  const { arcs } = data;
  const box = [0, 0, 1, 1];
  const destination = [-100, -100, -99, -99];
  const ids = Array.from({ length: 10 }, (_, id) => id);
  const index = new DatasetSpatialIndex(data);
  const full = new DatasetSpatialIndex(data, { incremental: false });
  const events = [0, 0];
  const detach = events.map((_, i) =>
    index.subscribe(() => {
      events[i]++;
    }),
  );
  const fullEvents = [0, 0];
  const stop = fullEvents.map((_, i) =>
    full.subscribe(() => {
      fullEvents[i]++;
    }),
  );
  function read(engine, query) {
    return [engine.searchArcs(query), engine.search(area, query)];
  }
  checkpoint('input');
  for (const engine of [index, full]) read(engine, box);
  checkpoint('built');
  const stale = index.prepareRebuild();
  checkpoint('overlap');
  const move = (offset) => {
    for (const id of ids) {
      for (let vertex = 2 * id; vertex < 2 * id + 2; vertex++) {
        arcs.xx[vertex] += offset;
        arcs.yy[vertex] += offset;
      }
      refreshArcBounds(arcs, id);
    }
  };
  for (let step = 0; step < 10; step++) {
    move(step % 2 ? 100 : -100);
    const expectedViews = [box, destination].map((view) => [
      expected(data, area, view, false),
      expected(data, area, view, true),
    ]);
    for (const engine of step % 2 ? [full, index] : [index, full]) {
      const start = performance.now();
      engine.update(data, { arcs: ids });
      const result = [read(engine, box), read(engine, destination)];
      record.time(
        engine === full ? 'fullEditViewsMs' : step === 0 ? 'coldEditViewsMs' : 'warmEditViewsMs',
        performance.now() - start,
      );
      for (let i = 0; i < 2; i++) {
        result[i][0].sort((a, b) => a - b);
        assert.deepEqual(result[i], expectedViews[i]);
        record.checked += 2;
        record.ids += result[i][0].length + result[i][1].length;
      }
    }
    if (step === 0) {
      assert.equal(stale.publish(), false);
      assert.equal(usageOf({ ...data }).base, usageOf(data).base);
    }
    if (step === 4) {
      detach[0]();
      stop[0]();
    }
  }
  assert.deepEqual(events, [5, 10]);
  assert.deepEqual(fullEvents, events);
  const roads = data.layers[1];
  assert.deepEqual(index.search(roads, [6000, 2400, 6000, 2400]), [0]);
  for (let i = 0; i < 40; i++) {
    const started = performance.now();
    const hit = index.pick(roads, 6000, 2400, 0);
    record.time('longPickMs', performance.now() - started);
    assert.equal(hit.length, 1);
    assert.equal(hit[0].arcId, area.shapes.arcIds.length);
    assert.equal(hit[0].row, 0);
  }
  assert.equal(index.stats().changedArcs, 10);
  assert.equal(index.stats().changedRows, 1);
  assert.equal(full.stats().changedRows, 0);
  record.counters = index.stats();
  const rebuild = index.prepareRebuild();
  checkpoint('secondGeneration');
  assert.equal(rebuild.publish(), true);
  assert.equal(rebuild.publish(), false);
  assert.equal(index.stats().changedArcs, 0);
  assert.equal(index.stats().changedRows, 0);
  assert.deepEqual(read(index, box)[1], [0]);
  detach[1]();
  stop[1]();
  for (const engine of [index, full]) {
    engine.dispose();
    assert.equal(engine.stats().bytes, 0);
    assert.throws(() => read(engine, box));
  }
  record.disposed = index.stats();
}
