import { expect, it, onTestFinished } from 'vitest';
import { createWorkspace, editorPreset } from '../../../src';
import { archivePlugin, snapshotPlugin } from '../../../src/runtime/plugins/persistence';
import { nodeBytes, nodeLinksOf } from '../../../src/engine/query/spatial/incidence';
import { visitLinkedEndpoints } from '../../../src/domain/data/nodes';
import { createArcUsage, usageOf } from '../../../src/domain/data/arc-usage';

const drawing = {
  type: 'vector' as const,
  data: {
    type: 'FeatureCollection',
    features: [
      [
        [0, 0],
        [1, 1],
        [2, 0],
      ],
      [
        [2, 0],
        [1, 1],
        [0, 0],
      ],
      [
        [2, 0],
        [3, 0],
      ],
      [
        [4, 0],
        [5, 0],
      ],
      [
        [6, 0],
        [7, 1],
        [8, 0],
        [6, 0],
      ],
    ].map((coordinates, id) => ({
      type: 'Feature',
      id: id + 10,
      properties: { name: 'edge' },
      geometry: { type: 'LineString', coordinates },
    })),
  },
};

async function open() {
  const w = await createWorkspace({
    preset: editorPreset,
    plugins: [archivePlugin, snapshotPlugin],
  });
  onTestFinished(() => w.dispose());
  await w.addSource('edges', drawing);
  await w.history.clear();
  const layer = { sourceId: 'edges', dataLayerId: w.getSource('edges')!.getLayers()[0].id };
  const ref = (featureId: number) => ({ ...layer, featureId });
  const dataset = () => w.ctx.workspaceData.catalog.state.layers.resolve('edges').dataset;
  return { w, layer, ref, dataset };
}

it('checks every active endpoint against Mapshaper across merge, detachment, deletion and replay', async () => {
  const { w, layer, ref, dataset } = await open();
  const { default: vendor } = await import('../../../src/integrations/mapshaper/vendor-esm');
  const { ArcCollection, NodeCollection } = vendor.internal;
  function compare() {
    const d = dataset(),
      arcs = d.arcs!;
    const links = nodeLinksOf(d);
    const active = Array.from(arcs.nn.keys()).filter((id) => usageOf(d).hasReferences(id));
    const ids = Int32Array.from(active);
    const into = active.flatMap((id) =>
      Array.from({ length: arcs.nn[id] }, (_, i) => arcs.ii[id] + i),
    );
    const reference = new NodeCollection(
      new ArcCollection(
        Int32Array.from(active, (id) => arcs.nn[id]),
        Float64Array.from(into, (i) => arcs.xx[i]),
        Float64Array.from(into, (i) => arcs.yy[i]),
      ),
    ) as unknown as { getConnectedArcs(id: number): number[] };
    for (let e = 0; e < links.length; e++) {
      const local = active.indexOf(e >>> 1);
      const actual: number[] = [];
      const visit = () => visitLinkedEndpoints(links, e, (member) => actual.push(member));
      if (local < 0) {
        expect(visit).toThrow();
        continue;
      }
      visit();
      const expected = reference
        .getConnectedArcs(e % 2 ? local : ~local)
        .map((id) => (id < 0 ? ids[~id] * 2 : ids[id] * 2 + 1));
      expect(actual.toSorted((a, b) => a - b)).toEqual([e, ...expected].sort((a, b) => a - b));
    }
    return links;
  }
  const old = compare(),
    saved = old.slice();
  const before = w.topology.inspect(w.topology.vertex(w.topology.parts(ref(13))[0][0], 0)).node!;

  const original = w.features.snapshot(layer);
  const command = {
    type: 'node.move' as const,
    target: before,
    coordinate: [2, 0] as [number, number],
  };
  await w.mutation.apply({ base: [original], changes: [command] });
  expect(nodeBytes(dataset())).toBe(old.byteLength);
  const updated = compare();
  const changed = Array.from(saved.keys()).filter((i) => saved[i] !== updated[i]);
  expect(changed).toHaveLength(2);
  expect(changed).toContain(before.endpointId);
  const [left, right] = changed;
  expect(updated[left]).toBe(saved[right]);
  expect(updated[right]).toBe(saved[left]);
  expect(old).toEqual(saved);
  expect(() => w.topology.inspect(before)).toThrow();
  await w.history.undoAsync();
  expect(compare()).toEqual(saved);
  expect(() => w.topology.inspect(before)).toThrow();
  await w.history.redoAsync();
  compare();
  await w.mutation.advanced({
    target: layer,
    type: 'moveSelected',
    featureIds: [10],
    delta: [-0.25, 0.25],
  });
  compare();
  await w.mutation.apply({
    base: [w.features.snapshot(layer)],
    changes: [{ type: 'feature.delete', target: ref(12) }],
  });
  compare();
  await w.history.undoAsync();
  compare();
  await w.history.undoAsync();
  compare();
  await w.history.undoAsync();
  expect(compare()).toEqual(saved);
  const frozen = w.features.snapshot(layer);
  const current = w.topology.inspect(w.topology.vertex(w.topology.parts(ref(13))[0][0], 0)).node!;
  await expect(
    w.mutation.apply({
      base: [frozen],
      changes: [
        { ...command, target: current },
        { type: 'feature.delete', target: ref(999) },
      ],
    }),
  ).rejects.toThrow();
  expect(w.features.snapshot(layer)).toEqual(frozen);
  expect(compare()).toEqual(saved);
});

it('keeps logical feature addresses across archive restore and rejects the old physical addresses', async () => {
  const { w, layer, ref } = await open();
  const prior = w.features.snapshot(layer);
  const arc = w.topology.parts(ref(10))[0][0];
  const vertex = w.topology.vertex(arc, 0);
  const node = w.topology.inspect(vertex).node!;
  const manifest = await w.snapshot.capture();
  const other = await createWorkspace({
    preset: editorPreset,
    plugins: [archivePlugin, snapshotPlugin],
    assets: w.ctx.workspacePersistence.assets,
  });
  onTestFinished(() => other.dispose());
  await other.snapshot.restore(JSON.parse(JSON.stringify(manifest)));
  const fresh = other.features.snapshot(layer);
  expect(fresh.datasetId).toBe(prior.datasetId);
  expect(fresh.generation).not.toBe(prior.generation);
  expect(other.features.get(ref(10)).properties).toEqual({ name: 'edge' });
  for (const read of [
    () => other.features.page(layer, { snapshot: prior }),
    () => other.topology.parts(ref(10), prior),
    () => other.topology.owners(arc),
    () => other.topology.inspect(vertex),
    () => other.topology.inspect(node),
  ])
    expect(read).toThrowError(expect.objectContaining({ code: 'STALE_REFERENCE' }));
  await expect(
    other.mutation.apply({
      base: [fresh],
      changes: [{ type: 'node.move', target: node, coordinate: [6, 7] }],
    }),
  ).rejects.toThrow();
  expect(other.features.snapshot(layer)).toEqual(fresh);
  expect(w.topology.inspect(vertex).owners).toHaveLength(2);
  expect(
    other.topology.inspect(other.topology.vertex(other.topology.parts(ref(10))[0][0], 0)).owners,
  ).toHaveLength(2);
});

it('keeps warm reverse incidence for a sparse shared-edge split and compacts a dense edit in the commit path', async () => {
  const w = await createWorkspace({ preset: editorPreset });
  onTestFinished(() => w.dispose());
  const features = Array.from({ length: 1024 }, (_, id) => {
    const x = Math.floor(id / 2);
    const coordinates = [
      [x, 0],
      [x + 0.25, 0.25],
      [x + 0.5, 0],
    ];
    return {
      type: 'Feature',
      id: id + 1,
      properties: {},
      geometry: { type: 'LineString', coordinates: id % 2 ? coordinates.reverse() : coordinates },
    };
  });
  await w.addSource('paths', { type: 'vector', data: { type: 'FeatureCollection', features } });
  const target = { sourceId: 'paths', dataLayerId: w.getSource('paths')!.getLayers()[0].id };
  const get = () => w.ctx.workspaceData.catalog.state.layers.resolve('paths').dataset;
  const first = get();
  const initial = usageOf(first);
  const shift = async (featureIds: number[]) =>
    w.mutation.advanced({ type: 'moveSelected', target, featureIds, delta: [0, 0.25] });
  const compareAll = () => {
    const dataset = get();
    const oracle = createArcUsage(dataset);
    const index = usageOf(dataset);
    for (let id = 0; id < dataset.arcs!.nn.length; id++) {
      const actual: number[] = [];
      index.forEachFeature(id, (_, row) => actual.push(row));
      expect(actual).toEqual(
        Array.from(oracle.references(id), (item) => (item < 0 ? ~item : item)),
      );
    }
    return index;
  };
  await shift([1]);
  const sparse = compareAll();
  expect(sparse.base).toBe(initial.base);
  expect(sparse.hasOverrides).toBe(true);
  expect(initial.isShared(0)).toBe(true);
  await shift(Array.from({ length: 80 }, (_, i) => 3 + i * 2));
  expect(compareAll().base).not.toBe(initial.base);
  await w.history.undoAsync();
  compareAll();
  await w.history.redoAsync();
  compareAll();
});
