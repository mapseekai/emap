import { describe, expect, it, beforeEach, vi } from 'vitest';
import { FeatureQuery } from './feature-query';
import { AffineTransform } from '../../domain/geo/transform';
import { TopologySource } from './topology-source';
import { asMutableTopologySource } from '../../domain/source/source';
import { getDefaultMapshaperAdapter } from '../../integrations/mapshaper/adapter';

function setPrivate(target: object, key: string, value: unknown): void {
  Reflect.set(target, key, value);
}

function callPrivate<T>(target: any, name: string, ...args: unknown[]): T {
  return target[name](...args);
}

interface MockArcs {
  size: () => number;
  getSimpleShapeBbox: (parts: number[], out: number[]) => void;
}

function makeMockArcs(arcBboxes: number[][]): MockArcs {
  return {
    size: () => arcBboxes.length,
    getSimpleShapeBbox: (parts: number[], out: number[]) => {
      let xmin = Infinity,
        ymin = Infinity,
        xmax = -Infinity,
        ymax = -Infinity;
      for (const raw of parts) {
        const id = raw >= 0 ? raw : ~raw;
        const bb = arcBboxes[id];
        if (!bb) continue;
        if (bb[0] < xmin) xmin = bb[0];
        if (bb[1] < ymin) ymin = bb[1];
        if (bb[2] > xmax) xmax = bb[2];
        if (bb[3] > ymax) ymax = bb[3];
      }
      out[0] = xmin;
      out[1] = ymin;
      out[2] = xmax;
      out[3] = ymax;
    },
  };
}

function makeFeatureQuery(): FeatureQuery {
  const sources = new Map();
  return new FeatureQuery(
    sources,
    () => new AffineTransform(1, 0, 0, 1),
    () => ({ width: 100, height: 100 }),
    () => 1,
  );
}

it('uses boundary distance only to rank overlapping polygons or find a nearby miss', () => {
  const adapter = getDefaultMapshaperAdapter();
  const box = (min: number, max: number) => ({
    xx: Float64Array.of(min, min, max, max, min),
    yy: Float64Array.of(min, max, max, min, min),
  });
  const arcs = adapter.createArcCollection([box(0, 100), box(30, 70)]);
  const source = {
    getLayers: () => [{ name: 'parcels', geometry_type: 'polygon', shapes: [[[0]], [[1]]] }],
    getDisplayArcs: () => null,
    getArcs: () => arcs,
  };
  const fq = makeFeatureQuery();
  setPrivate(fq, '_sources', new Map([['s', source]]));
  setPrivate(fq, '_getTransform', () => new AffineTransform());
  const distance = vi.spyOn(adapter, 'getPointToShapeInfo');
  try {
    expect(fq.query([10, 50]).map((hit) => hit.id)).toEqual([0]);
    expect(distance).not.toHaveBeenCalled();
    expect(fq.query([40, 50]).map((hit) => hit.id)).toEqual([1]);
    expect(distance).toHaveBeenCalledTimes(2);
    distance.mockClear();
    expect(fq.query([112, 50]).map((hit) => hit.id)).toEqual([0]);
    expect(distance).toHaveBeenCalledOnce();
  } finally {
    distance.mockRestore();
  }
});

it('skips a source when its visibility lookup excludes every layer', async () => {
  const source = new TopologySource('hidden');
  await source.replaceDataset({
    layers: [
      { name: 'roads', geometry_type: 'point', shapes: [[[0, 0]]] },
      { name: 'roads', geometry_type: 'point', shapes: [[[1, 1]]] },
    ],
  });
  const query = new FeatureQuery(
    new Map([['hidden', asMutableTopologySource(source)]]),
    () => new AffineTransform(),
    () => ({ width: 100, height: 100 }),
    () => 1,
  );
  const options = { layers: ['roads'] };
  expect(query.query([0, 0], options, { get: () => ({ has: () => false }) })).toEqual([]);
  expect(() => query.query([0, 0], options)).toThrow(/ambiguous/i);
});

describe('FeatureQuery._getOrBuildIndex', () => {
  let fq: FeatureQuery;
  beforeEach(() => {
    fq = makeFeatureQuery();
  });

  it('returns null for shape-less layers', () => {
    const result = callPrivate<any>(fq, '_getOrBuildIndex', 'src1', 0, { shapes: [] }, undefined);
    expect(result).toBeNull();

    const result2 = callPrivate<any>(fq, '_getOrBuildIndex', 'src1', 0, {}, undefined);
    expect(result2).toBeNull();
  });

  it('builds an index for a point layer based on coord union per shape', () => {
    const layer = {
      geometry_type: 'point',
      shapes: [
        [[0, 0]],
        [[10, 10]],
        [
          [5, 5],
          [15, 15],
        ],
      ],
    };
    const result = callPrivate<any>(fq, '_getOrBuildIndex', 'src1', 0, layer, undefined);
    expect(result).not.toBeNull();
    expect(result.shapeCount).toBe(3);

    const a = result.index.search(-1, -1, 1, 1);
    expect(a.sort()).toEqual([0]);

    const b = result.index.search(8, 8, 16, 16);
    expect(b.sort()).toEqual([1, 2]);

    const c = result.index.search(-1, -1, 20, 20);
    expect(c.sort()).toEqual([0, 1, 2]);
  });

  it('builds an index for a path layer using arc bboxes', () => {
    const arcs = makeMockArcs([
      [0, 0, 5, 5],
      [10, 10, 20, 20],
      [50, 50, 60, 60],
    ]);
    const layer = {
      geometry_type: 'polyline',
      shapes: [[[0]], [[1]], [[0, 1]], [[2]]],
    };
    const result = callPrivate<any>(fq, '_getOrBuildIndex', 'src1', 0, layer, arcs);
    expect(result).not.toBeNull();

    const a = result.index.search(-1, -1, 6, 6);
    expect(a.sort()).toEqual([0, 2]);

    const b = result.index.search(11, 11, 19, 19);
    expect(b.sort()).toEqual([1, 2]);

    const c = result.index.search(55, 55, 56, 56);
    expect(c.sort()).toEqual([3]);
  });

  it('null shape entries get a degenerate placeholder bbox', () => {
    const arcs = makeMockArcs([[0, 0, 5, 5]]);
    const layer = {
      geometry_type: 'polyline',
      shapes: [[[0]], null, [[0]]],
    };
    const result = callPrivate<any>(fq, '_getOrBuildIndex', 'src1', 0, layer as any, arcs);
    expect(result).not.toBeNull();

    const a = result.index.search(2, 2, 4, 4);
    expect(a.sort()).toEqual([0, 2]);
  });

  it('caches by (source, layer, shapeCount, arcCount)', () => {
    const arcs = makeMockArcs([[0, 0, 5, 5]]);
    const layer = {
      geometry_type: 'polyline',
      shapes: [[[0]]],
    };
    const a = callPrivate<any>(fq, '_getOrBuildIndex', 'src1', 0, layer, arcs);
    const b = callPrivate<any>(fq, '_getOrBuildIndex', 'src1', 0, layer, arcs);
    expect(a).toBe(b);
  });

  it('cache invalidates when shape count changes', () => {
    const arcs = makeMockArcs([[0, 0, 5, 5]]);
    const layer1 = { geometry_type: 'polyline', shapes: [[[0]]] };
    const layer2 = { geometry_type: 'polyline', shapes: [[[0]], [[0]]] };

    const a = callPrivate<any>(fq, '_getOrBuildIndex', 'src1', 0, layer1, arcs);
    const b = callPrivate<any>(fq, '_getOrBuildIndex', 'src1', 0, layer2, arcs);
    expect(a).not.toBe(b);
    expect(a.shapeCount).toBe(1);
    expect(b.shapeCount).toBe(2);
  });

  it('cache invalidates when arc count changes', () => {
    const arcs1 = makeMockArcs([[0, 0, 5, 5]]);
    const arcs2 = makeMockArcs([
      [0, 0, 5, 5],
      [10, 10, 20, 20],
    ]);
    const layer = { geometry_type: 'polyline', shapes: [[[0]]] };

    const a = callPrivate<any>(fq, '_getOrBuildIndex', 'src1', 0, layer, arcs1);
    const b = callPrivate<any>(fq, '_getOrBuildIndex', 'src1', 0, layer, arcs2);
    expect(a).not.toBe(b);
  });

  it('cache is partitioned per (sourceId, layerIndex)', () => {
    const arcs = makeMockArcs([[0, 0, 5, 5]]);
    const layer = { geometry_type: 'polyline', shapes: [[[0]]] };

    const a = callPrivate<any>(fq, '_getOrBuildIndex', 'src1', 0, layer, arcs);
    const b = callPrivate<any>(fq, '_getOrBuildIndex', 'src2', 0, layer, arcs);
    const c = callPrivate<any>(fq, '_getOrBuildIndex', 'src1', 1, layer, arcs);

    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
    expect(b).not.toBe(c);
  });
});

describe('FeatureQuery.clear', () => {
  let fq: FeatureQuery;
  beforeEach(() => {
    fq = makeFeatureQuery();
  });

  function buildSomeIndexes(): void {
    const arcs = makeMockArcs([[0, 0, 5, 5]]);
    const layer = { geometry_type: 'polyline', shapes: [[[0]]] };
    callPrivate(fq, '_getOrBuildIndex', 'src1', 0, layer, arcs);
    callPrivate(fq, '_getOrBuildIndex', 'src1', 1, layer, arcs);
    callPrivate(fq, '_getOrBuildIndex', 'src2', 0, layer, arcs);
  }

  function cacheSize(): number {
    const cache = Reflect.get(fq, '_indexCache') as Map<string, Map<number, unknown>>;
    let size = 0;
    for (const layers of cache.values()) size += layers.size;
    return size;
  }

  it('clear() with no arg drops everything', () => {
    buildSomeIndexes();
    expect(cacheSize()).toBe(3);
    fq.clear();
    expect(cacheSize()).toBe(0);
  });

  it("clear(sourceId) drops only that source's entries", () => {
    buildSomeIndexes();
    expect(cacheSize()).toBe(3);
    fq.clear('src1');
    expect(cacheSize()).toBe(1);
  });

  it('clear(unknownSourceId) is a safe no-op', () => {
    buildSomeIndexes();
    fq.clear('nonexistent');
    expect(cacheSize()).toBe(3);
  });

  it('clear(sourceId) preserves a delimiter-bearing sibling source cache', () => {
    const arcs = makeMockArcs([[0, 0, 5, 5]]);
    const layer = { geometry_type: 'polyline', shapes: [[[0]]] };
    callPrivate(fq, '_getOrBuildIndex', 'src', 0, layer, arcs);
    const sibling = callPrivate(fq, '_getOrBuildIndex', 'src|nested', 0, layer, arcs);

    fq.clear('src');

    expect(callPrivate(fq, '_getOrBuildIndex', 'src|nested', 0, layer, arcs)).toBe(sibling);
  });
});

describe('FeatureQuery editVersion cache invalidation (regression)', () => {
  it('rebuilds the index when editVersion changes (same shape/arc counts)', () => {
    const fq = makeFeatureQuery();
    const arcBboxes = [[0, 0, 10, 10]];
    const arcs = makeMockArcs(arcBboxes);
    const layer = {
      geometry_type: 'polygon',
      shapes: [[[0]]],
    };

    const dataset0 = { editVersion: 0 };
    const indexed0 = callPrivate<any>(fq, '_getOrBuildIndex', 'src1', 0, layer, arcs, dataset0);
    expect(indexed0.index.search(2, 2, 8, 8).sort()).toEqual([0]);
    expect(indexed0.index.search(50, 50, 60, 60)).toEqual([]);

    arcBboxes[0] = [0, 0, 100, 100];

    const indexedStale = callPrivate<any>(fq, '_getOrBuildIndex', 'src1', 0, layer, arcs, dataset0);
    expect(indexedStale).toBe(indexed0);
    expect(indexedStale.index.search(50, 50, 60, 60)).toEqual([]);

    const dataset1 = { editVersion: 1 };
    const indexed1 = callPrivate<any>(fq, '_getOrBuildIndex', 'src1', 0, layer, arcs, dataset1);
    expect(indexed1).not.toBe(indexed0);
    expect(indexed1.index.search(50, 50, 60, 60).sort()).toEqual([0]);
  });

  it('drops stale entries (other editVersions for same source/layer) on rebuild', () => {
    const fq = makeFeatureQuery();
    const arcBboxes = [[0, 0, 10, 10]];
    const arcs = makeMockArcs(arcBboxes);
    const layer = { geometry_type: 'polygon', shapes: [[[0]]] };

    callPrivate<any>(fq, '_getOrBuildIndex', 'src1', 0, layer, arcs, { editVersion: 0 });
    callPrivate<any>(fq, '_getOrBuildIndex', 'src1', 0, layer, arcs, { editVersion: 1 });
    callPrivate<any>(fq, '_getOrBuildIndex', 'src1', 0, layer, arcs, { editVersion: 2 });
    const cache = Reflect.get(fq, '_indexCache') as Map<string, Map<number, unknown>>;
    expect(cache.get('src1')?.size).toBe(1);
  });

  it('treats undefined editVersion as 0 (back-compat path)', () => {
    const fq = makeFeatureQuery();
    const arcs = makeMockArcs([[0, 0, 10, 10]]);
    const layer = { geometry_type: 'polygon', shapes: [[[0]]] };

    const a = callPrivate<any>(fq, '_getOrBuildIndex', 'src1', 0, layer, arcs, undefined);
    const b = callPrivate<any>(fq, '_getOrBuildIndex', 'src1', 0, layer, arcs, {});
    expect(a).toBe(b);
  });
});

it('caches dense null candidate results and invalidates them when bounds change', () => {
  const fq = makeFeatureQuery();
  const layer = {
    geometry_type: 'point' as const,
    shapes: Array.from({ length: 10_000 }, () => [[0, 0]]),
  };
  const source = {
    getLayers: () => [layer],
    getArcs: () => undefined,
    getDataset: () => undefined,
  };
  setPrivate(fq, '_sources', new Map([['s', source]]));
  const search = vi.fn(() => Array.from({ length: 3000 }, (_, i) => i));
  const index = {
    bounds: [0, 0, 100, 100],
    shapeCount: 10000,
    index: { search },
    renderQuery: undefined,
  };
  setPrivate(fq, '_getOrBuildIndex', () => index);
  expect(fq.getRenderCandidates('s', layer, [0, 0, 10, 10])).toBeNull();
  expect(fq.getRenderCandidates('s', layer, [0, 0, 10, 10])).toBeNull();
  expect(search).toHaveBeenCalledTimes(1);
  expect(fq.getRenderCandidates('s', layer, [1, 0, 11, 10])).toBeNull();
  expect(search).toHaveBeenCalledTimes(2);
});

it('stops a crowded drag-region query at its budget without caching a partial layer', () => {
  const fq = makeFeatureQuery();
  const layer = {
    geometry_type: 'point' as const,
    shapes: Array.from({ length: 12000 }, () => [[5, 5]]),
  };
  setPrivate(
    fq,
    '_sources',
    new Map([
      ['s', { getLayers: () => [layer], getArcs: () => undefined, getDataset: () => undefined }],
    ]),
  );
  expect(fq.getRenderCandidates('s', layer, [0, 0, 10, 10], 16)).toBeNull();
  expect(fq.getRenderCandidates('s', layer, [0, 0, 10, 10], 12000)?.length).toBe(12000);
  expect(fq.getRenderCandidates('s', layer, [20, 20, 30, 30], 16)).toHaveLength(0);
});
