import { expect, it, vi } from 'vitest';
import { createArcCollection } from '../../domain/data/arcs';
import type { VectorDataset } from '../../domain/data/dataset';
import { incidence } from '../query/spatial/incidence';
import { VertexEdits } from './vertices';

const revision = { datasetId: 'paths', generation: 'a', topologyRevision: 0 };
const layer = { id: 'line', sourceId: 's', name: 'line', layout: 'XY', featureIds: [1] } as const;

it('reuses only the exact drag source and resolves destination owners independently', () => {
  const arcs = createArcCollection(
    Uint32Array.of(2, 2),
    Float64Array.of(0, 1, 3, 4),
    Float64Array.of(0, 1, 1, 0),
  );
  const dataset: VectorDataset = {
    id: revision.datasetId,
    kind: 'vector',
    name: 'paths',
    info: {},
    arcs,
    layers: [
      {
        ...layer,
        featureIds: [1, 2],
        geometry_type: 'polyline',
        shapes: {
          featureOffsets: Uint32Array.of(0, 1, 2),
          partOffsets: Uint32Array.of(0, 1, 2),
          arcIds: Int32Array.of(0, 1),
        },
      },
    ],
  };
  const target = { ...revision, arcId: 0, offset: 0 };
  const footprint = incidence(dataset, target, { candidates: () => [0] });
  const move = (base: VectorDataset, address: typeof target) => {
    const candidates = vi.fn(() => [0, 1]);
    const result = new VertexEdits().apply(
      base,
      { type: 'vertex.move', target: { ...address }, coordinate: [3, 1] },
      () => {},
      candidates,
      { dataset, target, footprint },
    )!;
    expect(result.topology).toBe(true);
    expect(result.affected.map(({ featureId }) => featureId)).toEqual([1, 2]);
    return candidates.mock.calls;
  };
  expect(move(dataset, target)).toEqual([[3, 1]]);
  expect(move({ ...dataset }, target)).toEqual([
    [0, 0],
    [3, 1],
  ]);
  expect(move(dataset, { ...target, generation: 'b' })).toEqual([
    [0, 0],
    [3, 1],
  ]);
  expect(move(dataset, { ...target, offset: 1 })).toEqual([
    [1, 1],
    [3, 1],
  ]);
  expect(arcs.xx[0]).toBe(0);
});

it('checks every ring of a changed polygon at nonzero feature and part offsets', () => {
  const arcs = createArcCollection(
    Uint32Array.of(4, 5, 4),
    Float64Array.of(-4, -4, -2, -4, 0, 0, 5, 5, 0, 1, 2, 1, 1),
    Float64Array.of(-4, -2, -2, -4, 0, 5, 5, 0, 0, 1, 1, 2, 1),
  );
  const dataset: VectorDataset = {
    id: revision.datasetId,
    kind: 'vector',
    name: 'paths',
    info: {},
    arcs,
    layers: [
      {
        ...layer,
        geometry_type: 'polygon',
        featureIds: [1, 2],
        shapes: {
          featureOffsets: Uint32Array.of(0, 1, 3),
          partOffsets: Uint32Array.of(0, 1, 2, 3),
          arcIds: Int32Array.of(0, 1, 2),
        },
      },
    ],
  };
  const target = { ...revision, arcId: 2, offset: 0 };
  expect(() =>
    new VertexEdits().apply(
      dataset,
      { type: 'vertex.move', target, coordinate: [-1, -1] },
      () => {},
      () => [2],
    ),
  ).toThrow('Hole outside polygon');
  expect(arcs.xx[9]).toBe(1);
});

it('reuses private node and vertex columns, leaving other drafts and thresholds isolated', () => {
  const arcs = createArcCollection(
    Uint32Array.of(3, 2),
    Float64Array.of(0, 1, 2, 2, 4),
    Float64Array.of(0, 1, 0, 0, 2),
    Float64Array.of(Infinity, 1, Infinity, Infinity, Infinity),
  );
  const base: VectorDataset = {
    id: revision.datasetId,
    kind: 'vector',
    name: 'paths',
    info: {},
    arcs,
    layers: [
      {
        ...layer,
        geometry_type: 'polyline',
        shapes: {
          featureOffsets: Uint32Array.of(0, 1),
          partOffsets: Uint32Array.of(0, 2),
          arcIds: Int32Array.of(0, 1),
        },
      },
    ],
  };
  const draft = new VertexEdits();
  const move = (dataset: VectorDataset, y: number) =>
    draft.apply(
      dataset,
      {
        type: 'vertex.move',
        target: { ...revision, arcId: 0, offset: 1 },
        coordinate: [1, y],
      },
      () => {},
      () => [0, 1],
    )!.dataset;
  let next = move(base, 2);
  const privateArcs = next.arcs!;
  const { xx, yy, bb } = privateArcs;
  expect(privateArcs.xx).not.toBe(arcs.xx);
  expect(privateArcs.yy).not.toBe(arcs.yy);
  expect(privateArcs.bb).not.toBe(arcs.bb);
  expect(privateArcs.nn).toBe(arcs.nn);
  expect(privateArcs.ii).toBe(arcs.ii);
  for (let i = 1; i <= 199; i++) {
    next = move(next, i % 2 ? 3 : 2);
    expect(next.arcs?.xx).toBe(xx);
    expect(next.arcs?.yy).toBe(yy);
    expect(next.arcs?.bb).toBe(bb);
  }
  const last = draft.apply(
    next,
    { type: 'node.move', target: { ...revision, endpointId: 1 }, coordinate: [3, -1] },
    () => {},
    () => [0, 1],
  )!.dataset;
  expect(last.arcs).toBe(privateArcs);
  expect(last.arcs!.xx).toEqual(Float64Array.of(0, 1, 3, 3, 4));
  expect(last.arcs!.yy).toEqual(Float64Array.of(0, 3, -1, -1, 2));
  expect(last.arcs!.bb).toEqual(Float64Array.of(0, -1, 3, 3, 3, -1, 4, 2));
  expect(last.arcs!.zz).toBeUndefined();
  const concurrent = new VertexEdits().apply(
    last,
    { type: 'vertex.move', target: { ...revision, arcId: 0, offset: 1 }, coordinate: [1, 4] },
    () => {},
    () => [],
  )!;
  expect(concurrent.dataset.arcs!.yy).not.toBe(privateArcs.yy);
  expect(privateArcs.yy[1]).toBe(3);
  expect(arcs.xx).toEqual(Float64Array.of(0, 1, 2, 2, 4));
  expect(arcs.yy).toEqual(Float64Array.of(0, 1, 0, 0, 2));
  expect(arcs.bb).toEqual(Float64Array.of(0, 0, 2, 1, 2, 0, 4, 2));
  expect(arcs.zz).toEqual(Float64Array.of(Infinity, 1, Infinity, Infinity, Infinity));

  draft.beginBatch();
  draft.apply(
    base,
    {
      type: 'vertex.insert',
      target: { ...revision, arcId: 0, offset: 0 },
      coordinate: [0.5, 7],
    },
    () => {},
    () => [],
  );
  draft.apply(
    base,
    { type: 'vertex.delete', target: { ...revision, arcId: 0, offset: 1 } },
    () => {},
    () => [],
  );
  const packed = draft.finish(base)!.dataset.arcs!;
  expect(packed).toEqual(
    createArcCollection(
      Uint32Array.of(3, 2),
      Float64Array.of(0, 0.5, 2, 2, 4),
      Float64Array.of(0, 7, 0, 0, 2),
    ),
  );
  expect(packed.zz).toBeUndefined();
  expect(arcs.zz).toEqual(Float64Array.of(Infinity, 1, Infinity, Infinity, Infinity));
});

it('shares untouched offsets, copies point coordinates once and detaches unrelated replacements', () => {
  const featureOffsets = Uint32Array.of(0, 2);
  const original = { featureOffsets, xx: Float64Array.of(1, 2), yy: Float64Array.of(3, 4) };
  const base: VectorDataset = {
    id: revision.datasetId,
    kind: 'vector',
    name: 'paths',
    info: {},
    layers: [{ ...layer, geometry_type: 'point', shapes: original }],
  };
  const draft = new VertexEdits();
  const move = (dataset: VectorDataset, pointIndex: number, y: number) =>
    draft.apply(
      dataset,
      {
        type: 'vertex.move',
        target: {
          feature: { sourceId: 's', dataLayerId: 'line', featureId: 1 },
          snapshot: { datasetId: 'paths', generation: 'a', revision: 0 },
          geometryRevision: 0,
          pointIndex,
        },
        coordinate: [5, y],
      },
      () => {},
      () => [],
    )!.dataset;
  const next = move(base, 0, 7);
  const shapes = next.layers[0].shapes;
  expect(shapes).not.toBe(original);
  expect(shapes?.featureOffsets).toBe(featureOffsets);
  const last = move(next, 1, 9);
  expect(last.layers[0].shapes).toBe(shapes);
  expect(shapes).toEqual({ featureOffsets, xx: Float64Array.of(5, 5), yy: Float64Array.of(7, 9) });
  const replaced = move({ ...last, layers: base.layers }, 1, 12);
  expect(replaced.layers[0].shapes).not.toBe(original);
  expect(original.xx).toEqual(Float64Array.of(1, 2));
  expect(original.yy).toEqual(Float64Array.of(3, 4));
});
