import { describe, expect, it, vi } from 'vitest';
import {
  bumpAttributeVersion,
  bumpEditVersion,
  type MapshaperDataset,
  type MapshaperLayer,
} from '../../shared/types/mapshaper-types';
import { StyleResolver } from './style-resolver';
import { DEFAULT_LAYER_COLOR, type FillLayerPaint } from './layer';
import * as styleExpressions from './style-expression';

function makeLayer(records: Array<Record<string, unknown>>, shapes: unknown[] | null = null) {
  return {
    geometry_type: 'polygon',
    shapes: shapes ?? records.map((_, i) => [[i]]),
    data: { getRecords: () => records },
  } as unknown as MapshaperLayer;
}
const dataset = {
  layers: [],
  arcs: null,
  editVersion: 0,
  attributeVersion: 0,
} as unknown as MapshaperDataset;

describe('StyleResolver.resolveFill', () => {
  it('returns null for static layers (no expression, no opt-in)', () => {
    const r = new StyleResolver();
    expect(
      r.resolveFill({
        layerId: 'a',
        paint: { 'fill-color': '#fff' },
        styleSource: undefined,
        dataset,
        layer: makeLayer([{}]),
      }),
    ).toBeNull();
  });

  it('evaluates match expression into LUT + buckets', () => {
    const r = new StyleResolver();
    const layer = makeLayer([{ t: 'a' }, { t: 'b' }, { t: 'a' }]);
    const res = r.resolveFill({
      layerId: 'a',
      paint: { 'fill-color': ['match', ['get', 't'], 'a', '#111111', '#999999'] },
      styleSource: undefined,
      dataset,
      layer,
    })!;
    expect(res.styles).toEqual(['#111111', '#999999']);
    expect([...res.buckets[0]]).toEqual([0, 2]);
    expect([...res.buckets[1]]).toEqual([1]);
  });

  it('declared static fill-color wins over styleSource opt-in', () => {
    const r = new StyleResolver();
    const layer = makeLayer([{ fill: '#123456' }]);
    expect(
      r.resolveFill({
        layerId: 'a',
        paint: { 'fill-color': '#ffffff' },
        styleSource: 'mapshaper',
        dataset,
        layer,
      }),
    ).toBeNull();
  });

  it('opt-in reads baked fill field; eval/type errors land in null bucket (theme)', () => {
    const r = new StyleResolver();
    const layer = makeLayer([{ fill: '#123456' }, { fill: 42 }, {}]);
    const res = r.resolveFill({
      layerId: 'a',
      paint: undefined,
      styleSource: 'mapshaper',
      dataset,
      layer,
    })!;
    expect(res.styles[0]).toBe('#123456');
    expect([...res.buckets[1]]).toEqual([1, 2]);
  });

  it('continuous interpolate stays bucket-bounded (≤ 257 + null)', () => {
    const r = new StyleResolver();
    const records = Array.from({ length: 1000 }, (_, i) => ({ v: i / 10 }));
    const layer = makeLayer(records);
    const res = r.resolveFill({
      layerId: 'a',
      paint: {
        'fill-color': ['interpolate', 'linear', ['get', 'v'], 0, '#000000', 100, '#ffffff'],
      },
      styleSource: undefined,
      dataset,
      layer,
    })!;
    expect(res.styles.length).toBeLessThanOrEqual(258);
  });

  it('K above threshold fires onWarn and still renders', () => {
    const warns: Array<{ layerId: string; buckets?: number }> = [];
    const r = new StyleResolver({ onWarn: (w) => warns.push(w) });
    const records = Array.from({ length: 300 }, (_, i) => ({ t: `c${i}` }));
    const layer = makeLayer(records);
    const matchExpr: unknown[] = ['match', ['get', 't']];
    records.forEach((_, i) => matchExpr.push(`c${i}`, `#000${String(i).padStart(3, '0')}`));
    matchExpr.push('#ffffff');
    const res = r.resolveFill({
      layerId: 'L9',
      paint: { 'fill-color': matchExpr },
      styleSource: undefined,
      dataset,
      layer,
    });
    expect(res).not.toBeNull();
    expect(warns).toEqual([{ layerId: 'L9', buckets: 300 }]);
  });

  it('warns and keeps the previous resolution after a coordinate-only edit', () => {
    const onWarn = vi.fn();
    const r = new StyleResolver({ onWarn });
    const layer = makeLayer([{ t: '#123456' }]);
    const dataset: MapshaperDataset = { layers: [layer] };
    const args = { layerId: 'a', styleSource: undefined, dataset, layer };
    const good = { 'fill-color': ['get', 't'] };
    const first = r.resolveFill({ ...args, paint: good });
    expect(first?.styles).toEqual(['#123456']);

    bumpEditVersion(dataset);
    expect(r.resolveFill({ ...args, paint: good })).toBe(first);
    expect(r.resolveFill({ ...args, paint: { 'fill-color': ['bogus-op', 1] } })).toBe(first);
    expect(onWarn).toHaveBeenCalledExactlyOnceWith({
      layerId: 'a',
      error: expect.objectContaining({ name: 'StyleExpressionError' }),
    });
  });

  it.each([
    'dataset',
    'data layer',
    'attribute revision',
    'feature count',
  ] as const)('warns and uses default paint after the %s changes', (change) => {
    const onWarn = vi.fn();
    const r = new StyleResolver({ onWarn });
    let layer = makeLayer([{ t: '#123456' }]);
    let dataset: MapshaperDataset = { layers: [layer] };
    const args = { layerId: 'a', styleSource: undefined };
    const good = { 'fill-color': ['get', 't'] };
    const first = r.resolveFill({ ...args, dataset, layer, paint: good });
    expect(first?.buckets).toEqual([Uint32Array.of(0)]);

    switch (change) {
      case 'dataset':
        dataset = { ...dataset };
        break;
      case 'data layer':
        layer = makeLayer([{ t: '#abcdef' }]);
        dataset.layers[0] = layer;
        break;
      case 'attribute revision':
        bumpAttributeVersion(dataset);
        break;
      case 'feature count':
        layer.shapes?.push([[1]]);
        break;
      default:
        throw new Error(`Unexpected change: ${change satisfies never}`);
    }

    expect(
      r.resolveFill({ ...args, dataset, layer, paint: { 'fill-color': ['bogus-op', 1] } }),
    ).toBeNull();
    expect(onWarn).toHaveBeenCalledExactlyOnceWith({
      layerId: 'a',
      error: expect.objectContaining({ name: 'StyleExpressionError' }),
    });
    expect(r.resolveFill({ ...args, dataset, layer, paint: good })).not.toBe(first);
  });

  it('cache: same key returns identical reference; attributeVersion bump rebuilds', () => {
    const r = new StyleResolver();
    const layer = makeLayer([{ t: 'a' }]);
    const paint = { 'fill-color': ['get', 't'] };
    const a1 = r.resolveFill({ layerId: 'a', paint, styleSource: undefined, dataset, layer });
    const a2 = r.resolveFill({ layerId: 'a', paint, styleSource: undefined, dataset, layer });
    expect(a2).toBe(a1);
    (dataset as { attributeVersion: number }).attributeVersion = 1;
    const a3 = r.resolveFill({ layerId: 'a', paint, styleSource: undefined, dataset, layer });
    expect(a3).not.toBe(a1);
    (dataset as { attributeVersion: number }).attributeVersion = 0;
  });

  it('dataset reference swap invalidates', () => {
    const r = new StyleResolver();
    const layer = makeLayer([{ t: 'a' }]);
    const paint = { 'fill-color': ['get', 't'] };
    const a1 = r.resolveFill({ layerId: 'a', paint, styleSource: undefined, dataset, layer });
    const other = { ...dataset };
    expect(
      r.resolveFill({ layerId: 'a', paint, styleSource: undefined, dataset: other, layer }),
    ).not.toBe(a1);
  });
});

describe('StyleResolver non-color paint expressions', () => {
  it('reuses compiled extras until an in-place expression edit invalidates the resolution', () => {
    const r = new StyleResolver();
    const expression = ['get', 'marker'];
    const args = {
      layerId: 'a',
      paint: { 'circle-color': '#123456', 'circle-shape': expression },
      styleSource: undefined,
      dataset,
      layer: makeLayer([{ marker: 'star', alternate: 'square' }]),
    };
    const compile = vi.spyOn(styleExpressions, 'compileStyleExpression');
    try {
      const first = r.resolveCircle(args);
      expect(first?.extras).toEqual([{ shape: 'star' }]);
      expect(r.resolveCircle(args)).toBe(first);
      expect(compile).toHaveBeenCalledOnce();
      expression[1] = 'alternate';
      expect(r.resolveCircle(args)?.extras).toEqual([{ shape: 'square' }]);
      expect(compile).toHaveBeenCalledTimes(2);
    } finally {
      compile.mockRestore();
    }
  });

  it('warns on each resolution of an invalid extra while retaining the cached color', () => {
    const onWarn = vi.fn();
    const r = new StyleResolver({ onWarn });
    const args = {
      layerId: 'a',
      paint: { 'circle-color': ['get', 'fill'], 'circle-shape': ['unknown-op'] },
      styleSource: undefined,
      dataset,
      layer: makeLayer([{ fill: '#123456' }]),
    };
    const compile = vi.spyOn(styleExpressions, 'compileStyleExpression');
    try {
      const first = r.resolveCircle(args);
      expect(first?.styles).toEqual(['#123456']);
      expect(first?.extras).toBeUndefined();
      expect(r.resolveCircle(args)).toBe(first);
      expect(onWarn.mock.calls).toEqual([
        [{ layerId: 'a', error: expect.objectContaining({ name: 'StyleExpressionError' }) }],
        [{ layerId: 'a', error: expect.objectContaining({ name: 'StyleExpressionError' }) }],
      ]);
      expect(compile).toHaveBeenCalledTimes(2);
    } finally {
      compile.mockRestore();
    }
  });

  it('warns and uses static paint when an invalid extra cannot be serialized', () => {
    const onWarn = vi.fn();
    const r = new StyleResolver({ onWarn });
    expect(
      r.resolveCircle({
        layerId: 'a',
        paint: { 'circle-color': '#123456', 'circle-shape': ['get', 1n] },
        styleSource: undefined,
        dataset,
        layer: makeLayer([{}]),
      }),
    ).toBeNull();
    expect(onWarn).toHaveBeenCalledOnce();
    expect(onWarn).toHaveBeenCalledWith({
      layerId: 'a',
      error: expect.objectContaining({ name: 'StyleExpressionError' }),
    });
  });

  it('line-dashstyle expression buckets features and fills extras', () => {
    const r = new StyleResolver();
    const layer = makeLayer([{ k: 'a' }, { k: 'b' }, { k: 'a' }]);
    const res = r.resolveLine({
      layerId: 'a',
      paint: {
        'line-color': '#123456',
        'line-dashstyle': ['match', ['get', 'k'], 'a', 'dash', 'solid'],
      },
      styleSource: undefined,
      dataset,
      layer,
    })!;
    expect(res.styles).toEqual(['#123456', '#123456']);
    expect(res.extras).toEqual([{ dashType: 'dash' }, { dashType: 'solid' }]);
    expect([...res.buckets[0]]).toEqual([0, 2]);
    expect([...res.buckets[1]]).toEqual([1]);
  });

  it('circle-shape expression buckets; invalid values fall back to the static layer value', () => {
    const r = new StyleResolver();
    const layer = makeLayer([{ k: 'a' }, { k: 'bad' }, { k: 'a' }]);
    const res = r.resolveCircle({
      layerId: 'a',
      paint: {
        'circle-shape': ['match', ['get', 'k'], 'a', 'star', 'nonsense'],
      },
      styleSource: undefined,
      dataset,
      layer,
    })!;
    expect(res.extras).toEqual([{ shape: 'star' }, {}]);
    expect([...res.buckets[0]]).toEqual([0, 2]);
    expect([...res.buckets[1]]).toEqual([1]);
  });

  it('color + dashstyle expressions cross-product into shared buckets', () => {
    const r = new StyleResolver();
    const layer = makeLayer([
      { t: 'a', k: 'x' },
      { t: 'a', k: 'y' },
      { t: 'b', k: 'x' },
    ]);
    const res = r.resolveLine({
      layerId: 'a',
      paint: {
        'line-color': ['match', ['get', 't'], 'a', '#111111', '#999999'],
        'line-dashstyle': ['match', ['get', 'k'], 'x', 'dash', 'dot'],
      },
      styleSource: undefined,
      dataset,
      layer,
    })!;
    expect(res.styles).toEqual(['#111111', '#111111', '#999999']);
    expect(res.extras).toEqual([{ dashType: 'dash' }, { dashType: 'dot' }, { dashType: 'dash' }]);
    expect(res.buckets.map((b) => [...b])).toEqual([[0], [1], [2]]);
  });

  it('static dashstyle without any expression keeps the static painter path', () => {
    const r = new StyleResolver();
    expect(
      r.resolveLine({
        layerId: 'a',
        paint: { 'line-color': '#123456', 'line-dashstyle': 'dash' },
        styleSource: undefined,
        dataset,
        layer: makeLayer([{ k: 'a' }]),
      }),
    ).toBeNull();
    expect(
      r.resolveCircle({
        layerId: 'a',
        paint: { 'circle-shape': 'star' },
        styleSource: undefined,
        dataset,
        layer: makeLayer([{ k: 'a' }]),
      }),
    ).toBeNull();
  });

  it('extras-only expression does not hijack baked fill/stroke fields without styleSource', () => {
    const r = new StyleResolver();
    const records = [
      { k: 'a', fill: '#ff0000', stroke: '#00ff00' },
      { k: 'b', fill: '#ff0000', stroke: '#00ff00' },
    ];
    const circle = r.resolveCircle({
      layerId: 'a',
      paint: { 'circle-shape': ['match', ['get', 'k'], 'a', 'star', 'square'] },
      styleSource: undefined,
      dataset,
      layer: makeLayer(records),
    })!;
    expect([...new Set(circle.styles)]).toEqual([DEFAULT_LAYER_COLOR]);
    expect(circle.extras).toEqual([{ shape: 'star' }, { shape: 'square' }]);
    const line = r.resolveLine({
      layerId: 'b',
      paint: { 'line-dashstyle': ['match', ['get', 'k'], 'a', 'dash', 'dot'] },
      styleSource: undefined,
      dataset,
      layer: makeLayer(records),
    })!;
    expect([...new Set(line.styles)]).toEqual([DEFAULT_LAYER_COLOR]);
  });

  it('rejects prototype-chain property names as enum values', () => {
    const r = new StyleResolver();
    const records = [{ k: 'toString' }, { k: 'constructor' }, { k: '__proto__' }];
    const res = r.resolveCircle({
      layerId: 'a',
      paint: { 'circle-shape': ['get', 'k'] },
      styleSource: undefined,
      dataset,
      layer: makeLayer(records),
    })!;
    expect(res.extras).toEqual([{}]);
    expect(res.buckets.map((b) => [...b])).toEqual([[0, 1, 2]]);
  });
});

const RUN = process.env.STYLE_BENCH === '1';

describe.skipIf(!RUN)('style resolution bench (STYLE_BENCH=1)', () => {
  for (const n of [100_000, 1_000_000]) {
    it(`resolves ${n} records and reports ms`, () => {
      const records = Array.from({ length: n }, (_, i) => ({ pop: i % 100 }));
      const layer = {
        shapes: records.map((_, i) => [[i]]),
        data: { getRecords: () => records },
      } as unknown as MapshaperLayer;
      const dataset = { attributeVersion: 0 } as unknown as MapshaperDataset;
      const r = new StyleResolver();
      const paint = {
        'fill-color': ['step', ['get', 'pop'], '#a', 25, '#b', 50, '#c', 75, '#d'],
      } as unknown as FillLayerPaint;
      const t0 = performance.now();
      r.resolveFill({ layerId: 'b', paint, styleSource: undefined, dataset, layer });
      const cold = performance.now() - t0;
      const t1 = performance.now();
      r.resolveFill({ layerId: 'b', paint, styleSource: undefined, dataset, layer });
      const warm = performance.now() - t1;
      console.log(
        JSON.stringify({ records: n, coldMs: +cold.toFixed(2), warmMs: +warm.toFixed(2) }),
      );
      expect(warm).toBeLessThan(1);
    });
  }
});
