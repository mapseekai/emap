import { describe, expect, it, vi } from 'vitest';
import { createArcUsage, retainUsage, usageOf } from './arc-usage';
import { createArcCollection, replaceArc } from './arcs';
import type { DataLayer, VectorDataset } from './dataset';
import { createNodeIndex } from './nodes';
import { allocateFeatureIds, createFeatureIndex } from './identity';
import { readPart, vertexIndex } from './geometry';

function path(id: string, refs: number[]): DataLayer {
  return {
    id,
    name: id,
    sourceId: id,
    featureIds: refs.length ? ['stable'] : [],
    layout: 'XY',
    geometry_type: 'polyline',
    shapes: {
      featureOffsets: Uint32Array.from(refs.length ? [0, 1] : [0]),
      partOffsets: Uint32Array.from(refs.length ? [0, refs.length] : [0]),
      arcIds: Int32Array.from(refs),
    },
  };
}
function fixture(): VectorDataset {
  const arcs = createArcCollection(
    new Uint32Array([3, 2, 0, 2]),
    new Float64Array([0, 1, 2, 2, 0, 0, 3]),
    new Float64Array([0, 0, 0, 0, 0, 0, 1]),
    new Float64Array(7).fill(4),
  );
  return {
    kind: 'vector',
    id: 'test',
    name: 'Test',
    info: {},
    arcs,
    layers: [path('empty', []), path('a', [0, ~0, 1, ~1]), path('b', [~0])],
  };
}
describe('incident feature and endpoint lookup', () => {
  it('rebinds current records but rejects reordered, renamed or replaced paths and feature slots', () => {
    const source = fixture();
    const [empty, a, b] = source.layers;
    const current = { ...a, name: 'renamed' };
    const after = { ...source, layers: [empty, current, b] };
    expect(retainUsage(source, after)).toBe(false);
    const before = usageOf(source);
    expect(retainUsage(source, after)).toBe(true);
    const next = usageOf(after);
    expect(next.base).toBe(before.base);
    const visit = vi.fn();
    next.forEachFeature(0, visit);
    expect(visit.mock.calls[0][0]).toBe(current);
    for (const layers of [
      [empty, b, a],
      [a, b],
      [empty, { ...a, id: 'new-path' }, b],
      [empty, { ...a, featureIds: ['new-feature'] }, b],
      [empty, a, path('b', [~1])],
    ]) {
      const changed = { ...source, layers };
      expect(retainUsage(source, changed)).toBe(false);
      expect(usageOf(changed).base).not.toBe(before.base);
    }
  });
  it('shares the immutable reverse table only across revisions with identical references and arc counts', () => {
    const data = fixture();
    const table = usageOf(data);
    expect(usageOf(data)).toBe(table);
    const moved = { ...data, arcs: fixture().arcs };
    expect(usageOf(moved).base).toBe(table.base);
    const rebound = { ...moved, layers: [...data.layers.slice(0, 2), path('b', [~1])] };
    expect(usageOf(rebound).isShared(0)).toBe(false);
    expect(usageOf(rebound).isShared(1)).toBe(true);
    expect(table.isShared(0)).toBe(true);
    const shorter = {
      ...data,
      arcs: createArcCollection(
        new Uint32Array([2, 2]),
        new Float64Array([1, 2, 3, 4]),
        new Float64Array(4),
      ),
    };
    expect(usageOf(shorter).base.offsets).toHaveLength(3);
    expect(table.base.offsets).toHaveLength(5);
  });
  it('retains repeated signed usage, ignores empty layers, and clears a complete override', () => {
    const ds = fixture();
    const index = createArcUsage(ds);
    expect([...index.base.offsets]).toEqual([0, 3, 5, 5, 5]);
    expect([...index.references(~0)]).toEqual([0, ~0, ~1]);
    expect(index.isShared(0)).toBe(true);
    expect(index.isShared(1)).toBe(false);
    const visited: string[] = [];
    index.forEachFeature(0, (layer, row) => {
      visited.push(layer.id + String(row));
    });
    expect(visited).toEqual(['a0', 'b0']);
    index.update({
      layerId: 'a',
      row: 0,
      before: new Int32Array([0, ~0, 1, ~1]),
      after: new Int32Array([~0]),
    });
    expect(index.references(1)).toHaveLength(0);
    expect([...index.references(0)]).toEqual([~0, ~1]);
    index.update({
      layerId: 'a',
      row: 0,
      before: new Int32Array([~0]),
      after: new Int32Array([0, ~0, 1, ~1]),
    });
    expect([...index.references(1)]).toEqual([0, ~0]);
    index.invalidate();
    expect(() => index.references(0)).toThrow('Stale');
  });
  it('links only referenced endpoints, co-moves linked vertices and recomputes exact bounds after private replacement', () => {
    const dataset = fixture();
    const arcs = dataset.arcs;
    if (!arcs) throw new Error('Missing arcs');
    const nodes = createNodeIndex(dataset);
    const members: number[] = [];
    nodes.forEachEndpoint(0, (e) => {
      members.push(e);
    });
    expect(members).toEqual([0, 3]);
    expect(() => nodes.forEachEndpoint(4, () => {})).toThrow();
    expect(() => nodes.forEachEndpoint(6, () => {})).toThrow();
    const next = nodes.next.slice();
    nodes.move(0, 0.5, 0);
    expect(nodes.next).toEqual(next);
    expect(arcs.zz).toBeUndefined();
    expect(arcs.bb[0]).toEqual(0.5);
    expect(arcs.bb[4]).toEqual(0.5);
    expect(arcs.xx[1]).toEqual(1);
    const reversed = path('a', [~0]);
    if (reversed.geometry_type !== 'polyline') throw new Error('Invalid line');
    expect(readPart(arcs, reversed.shapes, 0)).toEqual([
      [2, 0],
      [1, 0],
      [0.5, 0],
    ]);
    expect(vertexIndex(arcs, ~0, 2)).toEqual(0);
    dataset.arcs = replaceArc(arcs, 0, new Float64Array([0.5, 2]), new Float64Array([0, 0]));
    expect(dataset.arcs.ii[1]).toBe(2);
    expect(() => nodes.move(0, 0, 0)).toThrow('Stale');
  });
  it('maintains typed stable IDs and rejects a stale physical row map', () => {
    const layer = path('a', [0]);
    layer.featureIds = [1, '1', 42];
    const index = createFeatureIndex(layer);
    expect(index.rowOf('1')).toBe(1);
    expect(index.rowOf(1)).toBe(0);
    expect(allocateFeatureIds(layer, 2)).toEqual([43, 44]);
    layer.featureIds = ['1', 1];
    expect(() => index.rowOf(1)).toThrow();
    expect(allocateFeatureIds(layer, 1)).toEqual([45]);
  });
});
