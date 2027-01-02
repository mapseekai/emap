import assert from 'node:assert/strict';
import { createArcCollection } from '../../../src/domain/data/arcs';
import { createArcUsage, usageOf } from '../../../src/domain/data/arc-usage';
import { createNodeIndex, endpointVertex } from '../../../src/domain/data/nodes';
import { validateVectorDataset } from '../../../src/domain/data/validate';
import { DatasetSpatialIndex } from '../../../src/engine/query/spatial/dataset-index';
import { layer } from './fixture.mjs';

function probeUsage() {
  const data = {
    arcs: { nn: Uint32Array.of(2, 2) },
    layers: [layer('a', 'polyline', Int32Array.of(0, -1, 1, -2), 4)],
  };
  const table = createArcUsage(data);
  assert.deepEqual([...table.base.offsets], [0, 2, 4]);
  assert.deepEqual([...table.base.refs], [0, -1, 0, -1]);
  assert.equal(table.isShared(0), false);
  const before = data.layers[0].shapes.arcIds;
  const after = Int32Array.of(-2);
  table.update({ layerId: 'a', row: 0, before, after });
  assert.deepEqual([...table.references(0)], []);
  assert.deepEqual([...table.references(1)], [-1]);
  table.update({ layerId: 'a', row: 0, before: after, after: before });
  assert.deepEqual([...table.references(0)], [0, -1]);
  assert.deepEqual([...table.references(1)], [0, -1]);
  assert.throws(() => table.update({ layerId: 'a', row: 0, before, after: Int32Array.of(2) }));
  assert.deepEqual([...table.references(0)], [0, -1]);
  const extra = layer('cross-source', 'polyline', Int32Array.of(~0), 1);
  const previous = usageOf(data);
  const second = {
    ...data,
    layers: [...data.layers, layer('empty', 'polyline', new Int32Array(), 1), extra],
  };
  const rebuilt = usageOf(second);
  assert.notEqual(previous.base, rebuilt.base);
  assert.equal(rebuilt.isShared(0), true);
  const found = [];
  rebuilt.forEachFeature(0, (owner, row) => found.push([owner.id, row]));
  assert.deepEqual(found, [
    ['a', 0],
    ['cross-source', 0],
  ]);
  table.invalidate();
  assert.throws(() => table.references(0));
  const permuted = { ...second, layers: [extra, data.layers[0]] };
  const reordered = usageOf(permuted);
  assert.deepEqual([...reordered.base.refs], [~0, 1, ~1, 1, ~1]);
  assert.equal(usageOf({ ...permuted, layers: [data.layers[0]] }).isShared(0), false);
  assert.equal(usageOf({ ...permuted, layers: [...second.layers] }).isShared(0), true);
}

async function probeNodes() {
  const { default: vendor } = await import('../../../src/integrations/mapshaper/vendor-esm');
  const { ArcCollection, NodeCollection } = vendor.internal;
  const nn = Uint32Array.of(3, 2, 2, 3, 2, 0);
  const xx = Float64Array.of(0, 1, 2, 2, 3, 1, 1, 0, -1, 0, 0, 1);
  const yy = Float64Array.of(0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0);
  const data = {
    arcs: createArcCollection(nn, xx, yy),
    layers: [layer('line', 'polyline', Int32Array.of(~0, 1, 2, 3), 1)],
  };
  const native = createNodeIndex(data);
  const other = new NodeCollection(
    new ArcCollection(nn.slice(0, 4), xx.slice(0, 10), yy.slice(0, 10)),
  );
  const members = (nodes, endpoint) => {
    const ids = [];
    nodes.forEachEndpoint(endpoint, (id) => ids.push(id));
    return ids.sort((a, b) => a - b);
  };
  for (let i = 0; i < 8; i++) {
    const signed = i % 2 ? Math.floor(i / 2) : ~Math.floor(i / 2);
    const connected = [
      i,
      ...other.getConnectedArcs(signed).map((id) => (id < 0 ? 2 * ~id : 2 * id + 1)),
    ];
    assert.deepEqual(
      members(native, i),
      connected.sort((a, b) => a - b),
    );
  }
  assert.deepEqual(members(native, 4), [4]);
  assert.throws(() => members(native, 8));
  assert.throws(() => members(native, 10));
  const saved = native.next.slice();
  native.move(0, -3, -3);
  assert.deepEqual(native.next, saved);
  assert.equal(data.arcs.xx[1], 1);
  assert.equal(data.arcs.bb[0], -3);
  native.move(0, 0, 0);
  // Join an isolated endpoint to an existing node in a new topology and undo it.
  native.move(4, 0, 0);
  native.invalidate();
  assert.throws(() => members(native, 0));
  const joined = createNodeIndex(data);
  assert.deepEqual(members(joined, 0), [0, 4, 6, 7]);
  joined.invalidate();
  data.arcs.xx[5] = 1;
  assert.deepEqual(createNodeIndex(data).next, saved);
  const original = data.layers;
  for (const ids of [
    [0, 1, 2, 3, 4],
    [0, 1, 2],
    [0, 1, 2, 3],
  ]) {
    data.layers = [layer('row', 'polyline', Int32Array.from(ids), 1)];
    const next = createNodeIndex(data);
    assert.deepEqual(members(next, 0), [
      0,
      ...(ids.includes(3) ? [6, 7] : []),
      ...(ids.includes(4) ? [8] : []),
    ]);
    next.invalidate();
  }
  data.layers = original;
  assert.deepEqual(createNodeIndex(data).next, saved);
}

function probeGeometry() {
  const arcs = createArcCollection(
    Uint32Array.of(5, 5, 0),
    Float64Array.of(0, 10, 10, 0, 0, 2, 3, 3, 2, 2),
    Float64Array.of(0, 0, 10, 10, 0, 2, 2, 3, 3, 2),
  );
  const area = layer('donut', 'polygon', Int32Array.of(-1, 1), 2);
  area.shapes.partOffsets = Uint32Array.of(0, 1, 2);
  area.shapes.featureOffsets = Uint32Array.of(0, 2);
  const shared = layer('other', 'polyline', Int32Array.of(0), 1);
  const empty = layer('empty', 'polygon', new Int32Array(), 1);
  empty.featureIds = Uint32Array.of(999);
  empty.shapes.featureOffsets = Uint32Array.of(0, 0);
  const overlap = layer(
    'overlap',
    'polyline',
    Int32Array.from({ length: 513 }, (_, i) => (i % 2 ? ~0 : 0)),
    1,
  );
  const data = { arcs, layers: [area, shared, empty, overlap] };
  for (const options of [{}, { grouped: false }, { spatial: false }, { incremental: false }]) {
    const index = new DatasetSpatialIndex(data, options);
    assert.deepEqual(index.search(empty, [0, 0, 0, 0]), []);
    assert.deepEqual(index.searchArcs([0, 0, 0, 0]), [0]);
    assert.deepEqual(index.search(area, [2, 2, 3, 3]), [0]);
    assert.deepEqual(index.pick(area, 2.5, 2.5, 0), []);
    assert.equal(index.pick(area, 4, 4, 0)[0].row, 0);
    assert.equal(index.pick(shared, 5, 0.25, 0.5)[0].arcId, 0);
    assert.deepEqual(index.pick(shared, 5, 0.51, 0.5), []);
    assert.deepEqual(
      index.pick(overlap, 5, 0, 0).map((hit) => overlap.featureIds[hit.row]),
      [...overlap.featureIds].reverse(),
    );
    const both = index.search(overlap, [5, 0, 5, 0]);
    assert.deepEqual(
      both,
      Array.from({ length: 513 }, (_, i) => i),
    );
    const old = index.prepareRebuild();
    const fresh = index.prepareRebuild();
    assert.equal(old.publish(), false);
    assert.equal(fresh.publish(), true);
    index.update({ ...data, layers: [empty] });
    assert.equal(index.stats().bytes, 0);
    assert.deepEqual(index.search(empty, [0, 0, 0, 0]), []);
    index.dispose();
  }
}

/** Validates directed references, shared nodes, zero, holes and stale revision guards. */
export async function probes() {
  probeUsage();
  await probeNodes();
  probeGeometry();
  return { mapshaperEndpoints: 8, csrOffsets: [0, 2, 4], geometryModes: 4 };
}

/** Times actual CSR construction, lookup and updates as references per physical arc change. */
export function reverseLookup({ data, area }, record, checkpoint) {
  const { arcs } = data;
  for (const density of [0.1, 1, 4]) {
    const unique = area.shapes.arcIds.length;
    const refs = Int32Array.from({ length: unique * density }, (_, i) =>
      i % 2 ? ~(i % unique) : i % unique,
    );
    const paths = layer('refs', 'polyline', refs, 10);
    paths.shapes.featureOffsets = paths.shapes.partOffsets;
    paths.shapes.partOffsets = Uint32Array.from({ length: refs.length + 1 }, (_, i) => i);
    const source = { ...data, layers: [paths] };
    validateVectorDataset(source);
    const name = `usage${density}_`;
    checkpoint(name + 'Input');
    const start = performance.now();
    const index = createArcUsage(source);
    record.time(name + 'BuildMs', performance.now() - start);
    checkpoint(name + 'Built');
    const { offsets, layerOffsets, refs: users } = index.base;
    record[name] = {
      refs: users.length,
      bytes: offsets.byteLength + users.byteLength + layerOffsets.byteLength,
    };
    assert.equal(users.length, refs.length);
    assert.equal(offsets.at(-1), refs.length);
    for (let id = 0; id < arcs.nn.length; id++) {
      const end = offsets[id + 1];
      let write = offsets[id];
      for (let i = id; i < refs.length && id < unique; i += unique) {
        const row = Math.floor(i / 10);
        assert.equal(users[write++], i % 2 ? ~row : row);
      }
      assert.equal(write, end);
    }
    for (let block = 0; block < 100; block++) {
      const start = performance.now();
      let total = 0;
      const first = (block * 1000) % unique;
      for (let i = 0; i < 1000; i++) total += index.references(first + i).length;
      record.time(name + '1000ReadsMs', performance.now() - start);
      const valid = Math.min(1000, Math.max(0, Math.min(unique, refs.length) - first));
      assert.equal(total, valid * Math.ceil(density));
      record.checked++;
      record.ids += total;
    }
    const empty = new Int32Array();
    for (let row = 0; row < 100; row++) {
      const before = refs.subarray(row * 10, row * 10 + 10);
      const start = performance.now();
      index.update({ layerId: 'refs', row, before, after: empty });
      record.time(name + 'RemoveMs', performance.now() - start);
      for (const id of before) {
        const values = index.references(id);
        assert.equal(values.length, Math.ceil(density) - 1);
        assert.ok(!values.includes(row) && !values.includes(~row));
      }
      index.update({ layerId: 'refs', row, before: empty, after: before });
      for (const id of before) assert.equal(index.references(id).length, Math.ceil(density));
    }
    checkpoint(name + 'Overlay');
    index.invalidate();
    assert.throws(() => index.references(0));
  }
  checkpoint('nodesInput');
  const start = performance.now();
  const nodes = createNodeIndex(data);
  record.time('nodesBuildMs', performance.now() - start);
  checkpoint('nodesBuilt');
  record.nodeBytes = nodes.next.byteLength;
  assert.equal(record.nodeBytes, arcs.nn.length * 8);
  for (let batch = 0; batch < 100; batch++) {
    let seen = 0;
    const start = performance.now();
    for (let i = 0; i < 1000; i++) {
      nodes.forEachEndpoint((batch * 1000 + i) % 20000, () => {
        seen++;
      });
    }
    record.time('nodes1000ReadsMs', performance.now() - start);
    assert.ok(seen >= 1000);
    record.ids += seen;
    record.checked++;
  }
  const vertex = endpointVertex(arcs, 0);
  const original = [arcs.xx[vertex], arcs.yy[vertex]];
  for (let i = 0; i < 80; i++) {
    const start = performance.now();
    nodes.move(0, i % 2 ? original[0] : -1, original[1]);
    record.time('nodesMoveMs', performance.now() - start);
    assert.equal(arcs.xx[vertex], i % 2 ? original[0] : -1);
  }
  nodes.invalidate();
  assert.throws(() => nodes.forEachEndpoint(0, () => {}));
}
