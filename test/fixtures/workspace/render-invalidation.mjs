import assert from 'node:assert/strict';
import { FullGeometrySource } from 'baseline-grid';
import { clearUsage, usageBytes } from '../../../src/domain/data/arc-usage';
import {
  createArcCollection,
  moveArcVertex,
  refreshArcBounds,
  replaceArc,
} from '../../../src/domain/data/arcs';
import { DatasetSpatialIndex } from '../../../src/engine/query/spatial/dataset-index';
import { datasetGeometry } from '../../../src/engine/rendering/luma/dataset-geometry';
import { DatasetMeshes } from '../../../src/engine/rendering/luma/dataset-meshes';
import { GpuRenderer } from '../../../src/integrations/luma/gpu-renderer';
import { expected, fixture, layer } from '../spatial-benchmark/fixture.mjs';

const [scenario, mode, size, run, repetitions] = process.argv.slice(2);
const rows = Number(size);
const trial = Number(run);
const record = { scenario, mode, trial, edits: [], memory: {} };
const options = {
  localUploads: mode === 'local',
  incremental: ['local', 'replace'].includes(mode),
  grouped: !['ungrouped', 'scan'].includes(mode),
  spatial: mode !== 'scan',
};

function memory(name) {
  const live = process.memoryUsage();
  global.gc();
  global.gc();
  const retained = process.memoryUsage();
  record.memory[name] = {
    heap: live.heapUsed,
    buffers: live.arrayBuffers,
    rss: live.rss,
    gcHeap: retained.heapUsed,
    gcBuffers: retained.arrayBuffers,
    gcRss: retained.rss,
  };
}

function input() {
  const gridRows = scenario === 'polygons' || scenario === 'arcs' ? rows : 1000;
  const { data, area } = fixture(gridRows);
  const count = gridRows * 10;
  let arc = 5;
  let affected;
  if (scenario === 'polygons') {
    const right = area.shapes.arcIds[5];
    area.shapes.arcIds[10] = ~right;
    data.layers = [area, layer('boundary', 'polyline', Int32Array.of(~right), 1)];
    data.arcs = replaceArc(
      data.arcs,
      5,
      Float64Array.of(4, 4, 4),
      Float64Array.of(...(right < 0 ? [0, 2, 4] : [4, 2, 0])),
    );
    const hole = count + 1;
    data.arcs = replaceArc(
      data.arcs,
      hole,
      Float64Array.of(1, 3, 3, 1, 1),
      Float64Array.of(1, 1, 3, 3, 1),
    );
    const { featureOffsets, partOffsets, arcIds } = area.shapes;
    const ids = new Int32Array(arcIds.length + 1);
    ids.set(arcIds.subarray(0, 10));
    ids[10] = hole;
    ids.set(arcIds.subarray(10), 11);
    const offsets = new Uint32Array(partOffsets.length + 1);
    offsets[1] = 10;
    for (let i = 2; i < offsets.length; i++) offsets[i] = partOffsets[i - 1] + 1;
    for (let i = 1; i < featureOffsets.length; i++) featureOffsets[i]++;
    area.shapes = { featureOffsets, partOffsets: offsets, arcIds: ids };
    affected = [[0, 1], [0]];
  } else if (scenario === 'arcs') {
    data.layers = [
      layer(
        'short',
        'polyline',
        Int32Array.from({ length: count }, (_, id) => id),
        1,
      ),
    ];
    arc = Math.floor(count * (0.2 + 0.12 * (trial % 5))) + 3;
    affected = [[arc]];
  } else {
    const start = data.arcs.ii[count];
    const n = data.arcs.nn[count];
    data.layers = [layer('long', 'polyline', Int32Array.of(0), 1)];
    data.arcs = createArcCollection(
      Uint32Array.of(n),
      data.arcs.xx.slice(start, start + n),
      data.arcs.yy.slice(start, start + n),
    );
    arc = 0;
    affected = [[0]];
  }
  const { arcs } = data;
  const id = arcs.ii[arc] + Math.floor(arcs.nn[arc] / 2);
  const x = arcs.xx[id];
  const y = arcs.yy[id];
  if (scenario === 'long' || scenario === 'dashed') {
    arcs.zz = Float64Array.from(arcs.xx, (_, i) => (i % 8 === 0 ? Infinity : 0));
  }
  const box = [x - 0.01, y - 0.01, x + 0.01, y + 0.01];
  record.rows = data.layers.map((l) => l.featureIds.length);
  record.affected = affected.flat().length;
  record.vertices = arcs.nn[arc];
  record.arc = arc;
  return { data, arc, id, affected, box, x, y };
}

async function legacy({ data, arc, id, affected, x, y }) {
  const { arcs } = data;
  const layers = data.layers.map(({ geometry_type, shapes }) => {
    const { arcIds, partOffsets, featureOffsets } = shapes;
    const parts = Array.from({ length: featureOffsets.length - 1 }, (_, i) => {
      const rings = [];
      for (let j = featureOffsets[i]; j < featureOffsets[i + 1]; j++)
        rings.push(arcIds.subarray(partOffsets[j], partOffsets[j + 1]));
      return rings;
    });
    return { geometry_type, shapes: parts };
  });
  const original = {
    layers,
    arcs: { getVertexData: () => arcs, updateArcBounds: (key) => refreshArcBounds(arcs, key) },
  };
  const grid = new FullGeometrySource(original, [-4, -4, 12000, 4800]);
  const signal = new AbortController().signal;
  const start = performance.now();
  await grid.initialize(signal);
  record.coldMs = performance.now() - start;
  record.chunks = grid.chunks.length;
  memory('resident');
  let revision = 0;
  for (const moved of moves(x)) {
    const patch = { revision: ++revision, points: [], vertices: [{ id, x: moved, y }] };
    const begin = performance.now();
    const dirty = await grid.patch(patch, signal);
    const invalidationMs = performance.now() - begin;
    const fills = dirty.filter((chunk) => chunk.kind === 'fill');
    const lines = dirty.filter((chunk) => chunk.kind === 'line');
    assert.ok(lines.some((chunk) => chunk.ids.includes(arc)));
    for (const row of scenario === 'polygons' ? affected[0] : [])
      assert.ok(fills.some((chunk) => chunk.ids.includes(row)));
    assert.equal(arcs.xx[id], moved);
    const rows = new Set();
    for (const chunk of fills)
      for (const row of chunk.ids) {
        if (chunk.shapes[row].some((ring) => ring.includes(arc) || ring.includes(~arc)))
          rows.add(row);
      }
    assert.deepEqual(
      [...rows].toSorted((a, b) => a - b),
      scenario === 'polygons' ? affected[0] : [],
    );
    record.edits.push({
      invalidationMs,
      dirtyChunks: dirty.length,
      dirtyMembers: dirty.reduce((sum, c) => sum + c.ids.length, 0),
    });
  }
  const disposeAt = performance.now();
  grid.dispose();
  record.disposeMs = performance.now() - disposeAt;
  record.released = grid.chunks.length;
}

// Use the real renderer's create/update/destroy methods. The sink retains CPU bytes only.
function device(threshold) {
  const counters = { bytes: 0, peak: 0, written: 0 };
  const device = {
    createBuffer({ byteLength }) {
      const storage = new Uint8Array(byteLength);
      counters.bytes += byteLength;
      counters.peak = Math.max(counters.peak, counters.bytes);
      return {
        storage,
        write(view, offset = 0) {
          storage.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength), offset);
          counters.written += view.byteLength;
        },
        destroy() {
          counters.bytes -= byteLength;
        },
      };
    },
  };
  const gpu = Object.assign(Object.create(GpuRenderer.prototype), {
    device,
    meshes: new Set(),
    disposed: false,
    lost: false,
    stats: { uploads: 0, uploadedBytes: 0, liveBufferBytes: 0 },
  });
  const cache = new DatasetMeshes(gpu, 256 * 1024 ** 2);
  return {
    cache,
    gpu,
    style: { threshold, ...(scenario === 'dashed' ? { dash: [8, 4] } : {}) },
    counters,
  };
}

const world = [-Infinity, -Infinity, Infinity, Infinity];
function prepare(index, maps) {
  for (const { cache, style } of maps) {
    cache.begin();
    try {
      for (const source of index.dataset.layers) {
        const layout = index.partition(
          source,
          source.geometry_type === 'polygon' || scenario === 'dashed',
        );
        for (const chunk of layout.visible(world)) cache.get(index, source, layout, chunk, style);
      }
    } finally {
      cache.end();
    }
  }
}

function verify(index, maps, affected) {
  for (const { cache, style, gpu, counters } of maps) {
    assert.equal(counters.bytes, cache.stats().residentBytes);
    assert.equal(counters.written, gpu.stats.uploadedBytes);
    assert.equal(counters.bytes, gpu.stats.liveBufferBytes);
    cache.begin();
    const builds = cache.stats().builds;
    for (const [i, source] of index.dataset.layers.entries()) {
      const layout = index.partition(
        source,
        source.geometry_type === 'polygon' || scenario === 'dashed',
      );
      const dirty = new Set(affected[i].map((row) => layout.chunkForRow[row]));
      for (const chunk of dirty) {
        const meshes = cache.get(index, source, layout, chunk, style);
        const buffers = datasetGeometry(index.dataset, source, layout, chunk, style);
        assert.equal(meshes.length, buffers.length);
        assert.ok(meshes.length > 0);
        for (const [slot, mesh] of meshes.entries()) {
          const buffer = buffers[slot];
          assert.equal(mesh.count, buffer.count);
          assert.equal(mesh.kind, buffer.kind);
          for (const [sink, array] of [
            [mesh.buffer, buffer.vertices],
            [mesh.indices, buffer.indices],
          ]) {
            if (!array) {
              assert.equal(sink, undefined);
              continue;
            }
            const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
            assert.equal(
              Buffer.compare(sink.storage.subarray(0, bytes.length), bytes),
              0,
              'Stale cached geometry',
            );
          }
        }
      }
    }
    cache.end();
    assert.equal(cache.stats().builds, builds);
  }
  return maps.length;
}

function totals(maps) {
  const sum = {
    builds: 0,
    uploadBytes: 0,
    rangeBytes: 0,
    reallocations: 0,
    rangeWrites: 0,
    residentBytes: 0,
    hits: 0,
  };
  for (const { cache, counters } of maps) {
    const stats = cache.stats();
    for (const key of Object.keys(sum))
      sum[key] += key === 'uploadBytes' ? counters.written : stats[key];
  }
  return sum;
}

function moves(x) {
  return Array.from({ length: Number(repetitions) }, (_, i) =>
    i % 2 === 1 ? x : x + 0.125 * (1 + trial + i),
  );
}

function appendRow(data) {
  const [first, ...rest] = data.layers;
  const { featureOffsets, partOffsets } = first.shapes;
  const width = partOffsets[featureOffsets[1]];
  const ids = first.shapes.arcIds;
  const extended = new Int32Array(ids.length + width);
  extended.set(ids);
  extended.set(ids.subarray(0, width), ids.length);
  const next = { ...first, featureIds: new Uint32Array(first.featureIds.length + 1) };
  const features = new Uint32Array(featureOffsets.length + 1);
  features.set(featureOffsets);
  features[featureOffsets.length] = featureOffsets.at(-1) + featureOffsets[1];
  const parts = new Uint32Array(partOffsets.length + featureOffsets[1]);
  parts.set(partOffsets);
  for (let part = 1; part <= featureOffsets[1]; part++)
    parts[partOffsets.length - 1 + part] = ids.length + partOffsets[part];
  next.shapes = { featureOffsets: features, partOffsets: parts, arcIds: extended };
  next.featureIds.set(first.featureIds);
  next.featureIds[first.featureIds.length] = 1;
  return { ...data, layers: [next, ...rest] };
}

function current({ data, arc, id, affected, box, x, y }) {
  const index = new DatasetSpatialIndex(data, options);
  const maps = [device(0), device(1)];
  const { arcs } = data;
  const publication = {};
  index.subscribe((change) => {
    publication.latest = change;
  });
  const cold = performance.now();
  prepare(index, maps);
  index.searchArcs(box);
  record.coldMs = performance.now() - cold;
  record.cold = index.stats();
  record.layers = data.layers.map((source) => ({
    kind: source.geometry_type,
    parts: source.shapes.partOffsets.length - 1,
  }));
  record.coldCaches = maps.map((m) => m.cache.stats());
  if (scenario === 'long' || scenario === 'dashed')
    record.formats = maps.map(({ gpu }) => {
      const mesh = [...gpu.meshes][0];
      if (mesh.solidPath) return mesh.solidPath;
      const vertices = new Float32Array(mesh.buffer.storage.buffer);
      const measured = vertices.some((v, i) => i % 7 === 4 && v !== 0);
      assert.equal(measured, scenario === 'dashed');
      return measured ? 'measured' : 'solid';
    });
  memory('resident');

  for (const moved of moves(x)) {
    const prior = totals(maps);
    const begin = performance.now();
    const fixedLod = arcs.zz;
    moveArcVertex(arcs, arc, id, moved, y);
    // This fixture pins the two views to identical, predetermined retained offsets.
    if (fixedLod) arcs.zz = fixedLod;
    index.update(data, { arcs: [arc] });
    const updated = performance.now();
    prepare(index, maps);
    const prepared = performance.now();
    const beforeQuery = index.stats();
    const queryStart = performance.now();
    const hits = index.searchArcs(box);
    const end = performance.now();
    const afterQuery = index.stats();
    const tested = options.grouped
      ? afterQuery.arcsTested - beforeQuery.arcsTested
      : arcs.nn.length;
    assert.ok(tested >= hits.length);
    const overlay = afterQuery.changedArcs;
    const published = publication.latest;
    if (options.incremental) {
      assert.ok(published);
      for (const [i, source] of data.layers.entries())
        assert.deepEqual(published.rows.get(source.id), affected[i]);
    } else assert.equal(published, undefined);
    const after = totals(maps);
    const delta = Object.fromEntries(Object.keys(prior).map((k) => [k, after[k] - prior[k]]));
    assert.equal(delta.builds % 2, 0);
    const matches = verify(index, maps, affected);
    const oracle = expected(data, null, box, false);
    assert.deepEqual(
      hits.toSorted((a, b) => a - b),
      oracle,
    );
    record.edits.push({
      invalidationMs: updated - begin,
      prepareMs: prepared - updated,
      editMs: prepared - begin,
      queryMs: end - queryStart,
      queryHits: hits.length,
      tested,
      overlay,
      ...delta,
      dirtyChunks: delta.builds / 2,
      geometryMatches: matches,
    });
  }
  record.afterEdit = index.stats();
  const changed = maps.map((m) => m.cache.stats());
  assert.ok(changed.every((m) => m.builds > 0 && m.evictions === 0));
  if (scenario === 'long' || scenario === 'dashed')
    assert.ok(changed[0].residentBytes > changed[1].residentBytes);
  record.usageBytes = usageBytes(data);
  memory('edited');
  const appended = appendRow(data);
  const nextIndex = new DatasetSpatialIndex(appended, options);
  for (const source of appended.layers)
    nextIndex.partition(source, source.geometry_type === 'polygon' || scenario === 'dashed');
  nextIndex.searchArcs(box);
  record.stagedBytes = nextIndex.stats().bytes + index.stats().bytes;
  memory('overlap');
  nextIndex.dispose();
  const extra = appended.layers[0].featureIds.length - 1;
  const appendedRows = affected.map((a, i) => (i ? a : [...a, extra]));
  const start = performance.now();
  index.update(appended);
  prepare(index, maps);
  record.appendMs = performance.now() - start;
  record.appendCaches = maps.map((m) => m.cache.stats());
  memory('afterAppend');
  verify(index, maps, appendedRows);
  const undo = performance.now();
  index.update(data);
  prepare(index, maps);
  record.undoAppendMs = performance.now() - undo;
  verify(index, maps, affected);
  const releaseMap = performance.now();
  maps[0].cache.dispose();
  const oneReleased = performance.now() - releaseMap;
  assert.equal(maps[0].counters.bytes, 0);
  assert.ok(maps[1].counters.bytes > 0);
  verify(index, [maps[1]], affected);
  const releaseRest = performance.now();
  maps[1].cache.dispose();
  index.dispose();
  clearUsage(data);
  record.disposeMs = oneReleased + performance.now() - releaseRest;
  record.released = index.stats().bytes + usageBytes(data);
  for (const { cache, counters, gpu } of maps)
    record.released +=
      cache.stats().residentBytes + counters.bytes + gpu.meshes.size + gpu.stats.liveBufferBytes;
  record.peakSinkBytes = maps.map((m) => m.counters.peak);
  memory('disposed');
}

memory('empty');
let sample = input();
memory('input');
if (mode === 'legacy') await legacy(sample);
else current(sample);
memory('inputOnly');
sample = undefined;
memory('released');
record.peakRss = process.resourceUsage().maxRSS * 1024;
assert.ok(record.peakRss < 4 * 1024 ** 3);
console.log(JSON.stringify(record));
