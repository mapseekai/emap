// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { createArcCollection } from '../../../src/domain/data/arcs';
import type { DataLayer, VectorDataset, XY } from '../../../src/domain/data/dataset';
import {
  DatasetPainter,
  type DatasetStyle,
  type DatasetView,
} from '../../../src/engine/rendering/geometry/dataset-painter';
import { DatasetSpatialIndex } from '../../../src/engine/query/spatial/dataset-index';
import { DisplayGeometry } from '../../../src/engine/rendering/geometry/display-geometry';
import { datasetGeometry } from '../../../src/engine/rendering/luma/dataset-geometry';
import { vectorStyle } from '../../../src/engine/rendering/scene/vector';
import { markerVertices } from '../../../src/engine/rendering/luma/geometry';
import type { PointMarkerShape } from '../../../src/shared/types/mapshaper-types';
import { drawing } from './frame-probe';

const view: DatasetView = { box: [0, 0, 10, 10], width: 100, height: 100 };
const rectangle = (x: number, y: number, width: number, height = width): XY[] => [
  [x, y],
  [x + width, y],
  [x + width, y + height],
  [x, y + height],
  [x, y],
];

function paths(
  parts: XY[][],
  features = parts.map((_, i) => [i]),
  geometry: 'polyline' | 'polygon' = 'polygon',
) {
  let total = 0;
  const vertices = parts.flat(),
    arcs = createArcCollection(
      Uint32Array.from(parts, (p) => p.length),
      Float64Array.from(vertices, (p) => p[0]),
      Float64Array.from(vertices, (p) => p[1]),
    );
  const singleRingParts = geometry === 'polygon';
  const layer: DataLayer = {
    id: 'native',
    sourceId: 'v',
    layout: 'XY',
    geometry_type: geometry,
    name: 'areas',
    featureIds: features.map((_, i) => i),
    shapes: {
      featureOffsets: singleRingParts
        ? Uint32Array.from([0, ...features.map((f) => (total += f.length))])
        : Uint32Array.from({ length: features.length + 1 }, (_, i) => i),
      partOffsets: singleRingParts
        ? Uint32Array.from({ length: features.flat().length + 1 }, (_, i) => i)
        : Uint32Array.from([0, ...features.map((f) => (total += f.length))]),
      arcIds: Int32Array.from(features.flat()),
    },
  };
  return native(layer, arcs);
}
function dots(coords: XY[]) {
  const layer: DataLayer = {
    id: 'dots',
    sourceId: 'sample',
    name: 'sites',
    geometry_type: 'point',
    layout: 'XY',
    featureIds: coords.map((_, i) => i),
    shapes: {
      featureOffsets: Uint32Array.from({ length: coords.length + 1 }, (_, i) => i),
      xx: Float64Array.from(coords, (point) => point[0]),
      yy: Float64Array.from(coords, (point) => point[1]),
    },
  };
  return native(layer);
}
function native(layer: DataLayer, arcs?: VectorDataset['arcs']) {
  const dataset: VectorDataset = {
    kind: 'vector',
    id: 'native',
    name: 'native',
    layers: [layer],
    info: {},
    arcs,
  };
  const index = new DatasetSpatialIndex(dataset);
  const { api, calls } = drawing(document.createElement('canvas'));
  const painter = new DatasetPainter(api as unknown as CanvasRenderingContext2D);
  const draw = (style: DatasetStyle = {}, screen = view) =>
    painter.draw(index, layer, screen, style);
  const prepare = (style: DatasetStyle = {}) =>
    datasetGeometry(dataset, layer, index.partition(layer), 0, style);
  return { api, calls, index, layer, dataset, draw, painter, prepare, arcs };
}
function triangleArea(vertices: Float32Array, indices: Uint16Array | Uint32Array) {
  let total = 0;
  const at = (i: number) => [
    vertices[4 * i] + vertices[4 * i + 2],
    vertices[4 * i + 1] + vertices[4 * i + 3],
  ];
  for (let i = 0; i < indices.length; i += 3) {
    const [x, y] = at(indices[i]),
      [u, v] = at(indices[i + 1]),
      [a, b] = at(indices[i + 2]);
    total += Math.abs((u - x) * (b - y) - (v - y) * (a - x)) / 2;
  }
  return total;
}

describe('Canvas paths and device-independent triangulation', () => {
  it.each([1, 2, 99, 100, 101, 255, 1024])(
    'paints %i superimposed translucent features independently without parity cancellation or shared outlines',
    (n) => {
      const { api, draw, painter, calls, prepare } = paths(
        [rectangle(1, 1, 5)],
        Array.from({ length: n }, () => [0]),
      );
      draw({ fill: '#112233', stroke: '#223344', opacity: 0.35 });
      expect(api.beginPath).toHaveBeenCalledTimes(n);
      expect(api.moveTo).toHaveBeenCalledTimes(n);
      expect(api.lineTo).toHaveBeenCalledTimes(4 * n);
      expect(api.closePath).toHaveBeenCalledTimes(n);
      expect(api.fill).toHaveBeenCalledTimes(n);
      expect(api.stroke).toHaveBeenCalledTimes(n);
      expect(api.fill.mock.calls.every(([rule]) => rule === 'evenodd')).toBe(true);
      expect(calls).toEqual(Array.from({ length: n }, () => ['#112233', '#223344']).flat());
      expect(painter.stats()).toEqual({ rows: n, vertices: n * 5, draws: n });
      const [fill, outline] = prepare({ fill: '#112233', stroke: '#223344', opacity: 0.35 });
      expect(fill.count).toBe(n * 6);
      expect(triangleArea(fill.vertices, fill.indices!)).toBe(25 * n);
      expect(outline.kind).toBe('path');
      expect(api.restore).toHaveBeenCalledOnce();
    },
  );
  it.each([
    [0, 1],
    [~0, 1],
    [0, ~1],
    [~0, ~1],
    [1, 0],
    [~1, ~0],
  ])(
    'keeps a complete hole and both directed parts in one feature for references %j, %j',
    (shell, hole) => {
      const { api, draw, prepare } = paths(
        [rectangle(1, 1, 8), rectangle(3, 3, 4)],
        [[shell, hole]],
      );
      draw();
      expect(api.beginPath).toHaveBeenCalledOnce();
      expect(api.closePath).toHaveBeenCalledTimes(2);
      expect(api.fill).toHaveBeenCalledExactlyOnceWith('evenodd');
      expect(api.stroke).toHaveBeenCalledOnce();
      expect(api.moveTo.mock.calls).toEqual(
        [shell, hole].map((id) => ((id < 0 ? ~id : id) === 0 ? [10, 90] : [30, 70])),
      );
      expect(api.lineTo.mock.calls[0]).toEqual(
        (shell < 0 ? ~shell : shell) === 0
          ? shell < 0
            ? [10, 10]
            : [90, 90]
          : shell < 0
            ? [30, 30]
            : [70, 70],
      );
      const [fill, border] = prepare();
      expect(fill.indices).toHaveLength(24);
      expect(triangleArea(fill.vertices, fill.indices!)).toBe(48);
      expect(border.memberRanges?.length).toBe(6);
    },
  );
  it.each([0, 0.00000002, 0.000001, 0.25])(
    'keeps native origin precision, shell and hole parity around a large offset and source-sized island %s',
    (offset) => {
      const x = 1e7 + 0.17 + offset;
      const { prepare, draw, api } = paths(
        [rectangle(x, x, 4), rectangle(x + 1, x + 1, 2), rectangle(x + 1.1, x + 1.1, 0.01)],
        [[0, ~1, 2]],
      );
      const [fill] = prepare();
      expect(triangleArea(fill.vertices, fill.indices!)).toBeCloseTo(12.0001, 5);
      draw({}, { ...view, box: [x, x, x + 10, x + 10] });
      expect(api.fill).toHaveBeenCalledOnce();
      expect(api.moveTo.mock.calls).toHaveLength(3);
      expect(api.moveTo.mock.calls.at(-1)?.[0]).toBeCloseTo(11, 5);
    },
  );
  it.each([0, 0.01, 0.5, 1])(
    'restores independent fill and outline alpha for %s even when drawing throws',
    (alpha) => {
      const { api, draw } = paths([rectangle(0, 0, 5)]);
      const opacity: number[] = [];
      api.globalAlpha = 0.75;
      api.fill.mockImplementation(() => opacity.push(api.globalAlpha));
      api.stroke.mockImplementation(() => opacity.push(api.globalAlpha));
      draw({ opacity: alpha, strokeOpacity: 0.25 });
      expect(opacity).toEqual([alpha, 0.25]);
      expect(api.globalAlpha).toBe(0.75);
      const error = new Error('blocked path');
      api.lineTo.mockImplementationOnce(() => {
        throw error;
      });
      expect(() => draw({ opacity: alpha, strokeOpacity: 0.25 })).toThrow(error);
      expect(api.restore).toHaveBeenCalledTimes(2);
      expect(api.globalAlpha).toBe(0.75);
      draw({ fill: 'none', stroke: 'none' });
      expect(api.fill).toHaveBeenCalledOnce();
      expect(api.stroke).toHaveBeenCalledOnce();
    },
  );
  it.each([
    { fill: 'none' },
    { stroke: 'none' },
    { strokeWidth: 0 },
    { strokeWidth: -1 },
    { opacity: 0 },
    { opacity: 0, strokeOpacity: 0.8 },
  ])('schedules only visible paint operations for %j', (style) => {
    const { draw, api } = paths([rectangle(0, 0, 2)]);
    draw(style);
    const untouched = style.opacity === 0 && !style.strokeOpacity;
    expect(api.fill).toHaveBeenCalledTimes(untouched || style.fill === 'none' ? 0 : 1);
    expect(api.stroke).toHaveBeenCalledTimes(
      untouched || style.stroke === 'none' || (style.strokeWidth ?? 1) <= 0 ? 0 : 1,
    );
    expect(api.save.mock.calls).toHaveLength(api.restore.mock.calls.length);
  });
  it.each([true, false])(
    'packs the same fill triangles, path flags and measured distances for mixed paint in either direction (%s)',
    (reverse) => {
      const x = 17800001.123456;
      const ring = rectangle(x, 0, 6);
      const data = paths(
        [
          ring,
          rectangle(x + 1, 1, 1),
          rectangle(x + 9, 1, 0.01),
          [
            [0, 0],
            [5, 0],
            [1, 1],
            [0, 4],
            [0, 0],
          ],
          [
            [1, 1],
            [5, 5],
            [5, 1],
            [1, 5],
            [1, 1],
          ],
          [
            [0, 0],
            [2, 3],
            [4, 0],
            [0, 0],
          ],
          [
            [0, 0],
            [1, 0],
            [2, 0],
            [0, 0],
          ],
        ],
        [[0, ~1], [], [reverse ? ~2 : 2], [3], [4], [~5], [6], [reverse ? ~0 : 0]],
      );
      const { dataset, layer, index } = data;
      const style = { dash: [8, 4] };
      const layout = index.partition(layer, true);
      const [base, path] = datasetGeometry(dataset, layer, layout, 0, style);
      const [mixed] = datasetGeometry(dataset, layer, layout, 0, { ...style, interleave: true });
      const triangles: string[] = [],
        expected: string[] = [],
        outline: number[][] = [];
      const key = (...xyz: number[][]) =>
        xyz
          .map((v) => v.join(','))
          .sort()
          .join('|');
      const vertex = (buffer: Float32Array, at: number) => [...buffer.subarray(at, at + 4)];
      for (let i = 0; i < base.indices!.length; i += 3) {
        const tri = [...base.indices!.subarray(i, i + 3)].map((id) =>
          vertex(base.vertices, 4 * id),
        );
        expected.push(key(...tri));
      }
      const segment = (buffer: Float32Array, at: number) => [
        ...vertex(buffer, at),
        ...buffer.subarray(at + 7, at + 18),
        ...vertex(buffer, at + 21),
      ];
      const visibleSegments: number[][] = [];
      for (let i = 0; i < path.count; i++) {
        const at = i * 7;
        if (path.vertices[at + 13] !== 4) visibleSegments.push(segment(path.vertices, at));
      }
      for (let i = 0; i < mixed.count; i++) {
        const at = i * 7,
          flag = mixed.vertices[at + 13];
        if (flag === 4) continue;
        if (flag < 4) {
          outline.push(segment(mixed.vertices, at));
          continue;
        }
        const [a, b, c, d] = [0, 7, 14, 21].map((k) => vertex(mixed.vertices, at + k));
        if (flag === 9) triangles.push(key(a, b, d), key(d, b, c));
        else {
          expect(flag).toBe(8);
          triangles.push(key(a, b, c));
        }
      }
      expect(triangles.sort()).toEqual(expected.sort());
      expect(mixed.polygon).toEqual({
        triangles: expected.length,
        segments: visibleSegments.length,
      });
      expect(outline).toEqual(visibleSegments);
    },
  );
  it('visits only selected rows, culls distant features, preserves exact fractional endpoints and resets painted dash state', () => {
    const fixture = paths([
      rectangle(-20, 1, 1),
      rectangle(2.25, 2.25, 0.25),
      rectangle(4, 2, 1),
      rectangle(400, 0, 1),
    ]);
    const { api, draw, painter } = fixture;
    draw({
      filter: (row) => row !== 2,
      dash: [0.25, 3.5],
      join: 'bevel',
      cap: 'square',
      strokeWidth: 1.25,
    });
    expect(api.setLineDash).toHaveBeenCalledExactlyOnceWith([0.25, 3.5]);
    expect(painter.stats()).toEqual({ rows: 1, vertices: 5, draws: 1 });
    expect(api.moveTo).toHaveBeenCalledExactlyOnceWith(22.5, 77.5);
    draw({ rows: [2, 1] });
    expect(api.moveTo.mock.calls.slice(-2)).toEqual([
      [40, 80],
      [22.5, 77.5],
    ]);
    expect(api.setLineDash).toHaveBeenLastCalledWith([]);
    expect(api.lineWidth).toBe(1);
    painter.dispose();
    draw();
    expect(api.stroke).toHaveBeenCalledTimes(3);
  });
  it('stays inside the visible feature set even when the source has over 20000 unrelated rows', () => {
    const { draw, layer, index, painter, api } = dots([
      [1, 2],
      [9, 5],
      ...Array.from({ length: 20000 }, (_, i): XY => [100 + i, 90]),
    ]);
    expect(index.search(layer, view.box)).toEqual([0, 1]);
    draw({ radius: 2 });
    expect(api.arc).toHaveBeenCalledTimes(2);
    expect(api.fill).toHaveBeenCalledTimes(2);
    expect(painter.stats()).toEqual({ rows: 2, vertices: 2, draws: 2 });
    expect(api.arc).toHaveBeenNthCalledWith(1, 10, 80, 2, 0, 2 * Math.PI);
    expect(api.arc).toHaveBeenNthCalledWith(2, 90, 50, 2, 0, 2 * Math.PI);
  });
});

describe('point marker stencils', () => {
  it.each<[PointMarkerShape, number]>([
    ['circle', 0],
    ['square', 4],
    ['triangle', 3],
    ['triangle-down', 3],
    ['diamond', 4],
    ['pentagon', 5],
    ['star', 10],
    ['cross', 12],
    ['x', 12],
    ['hexagon', 6],
    ['octagon', 8],
  ])('traces %s at its projected anchor, leaving marker radius in display pixels', (shape, n) => {
    const { api, draw } = dots([[3, 7]]);
    draw({ shape, radius: 5, stroke: '#0af' });
    expect(api.stroke).toHaveBeenCalledOnce();
    expect(api.fill).toHaveBeenCalledOnce();
    if (!n) {
      expect(api.arc).toHaveBeenCalledExactlyOnceWith(30, 30, 5, 0, Math.PI * 2);
      return;
    }
    const points = [...api.moveTo.mock.calls, ...api.lineTo.mock.calls];
    expect(points).toHaveLength(n);
    expect(api.closePath).toHaveBeenCalledOnce();
    expect(points.flatMap(([x, y]) => [(x - 30) / 5, (y - 30) / 5])).toEqual(
      markerVertices(shape).map((v) => expect.closeTo(v, 10)),
    );
    expect(Math.max(...points.flat().map((n) => Math.abs(n - 30)))).toBeLessThanOrEqual(5);
    if (shape === 'triangle-down') expect(points[0]).toEqual([30, 35]);
    if (shape === 'triangle') expect(points[0]).toEqual([30, 25]);
  });
  it.each([0, -1])('suppresses radius %i with no invisible marker commands', (radius) => {
    const { draw, api } = dots([[1, 2]]);
    draw({ radius });
    expect(api.fill).not.toHaveBeenCalled();
    expect(api.arc).not.toHaveBeenCalled();
  });
});

describe('bounded directional stroke generation', () => {
  it('retains a visible arrow wing even when the centerline is outside the viewport', () => {
    const { draw, api } = paths(
      [
        [
          [-0.8, 0],
          [-0.8, 10],
        ],
      ],
      [[0]],
      'polyline',
    );
    draw({ arrow: { spacing: 64, size: 32 }, strokeWidth: 2 });
    expect(api.lineTo.mock.calls.some(([x]) => x > 6)).toBe(true);
  });
  it('fills the closed rings before stroking a separate arrow path', () => {
    const { draw, api, calls } = paths([rectangle(1, 1, 8), rectangle(3, 3, 2)], [[0, 1]]);
    draw({ arrow: { size: 7, spacing: 24 }, fill: 'blue', stroke: 'red' });
    expect(calls).toEqual(['blue', 'red']);
    expect(api.closePath).toHaveBeenCalledTimes(2);
    expect(api.beginPath).toHaveBeenCalledTimes(2);
    expect(api.fill.mock.invocationCallOrder[0]).toBeLessThan(
      api.beginPath.mock.invocationCallOrder[1],
    );
    expect(api.lineTo.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      api.fill.mock.invocationCallOrder[0],
    );
  });
  it('culls expression-based line styles using every possible arrow size, independent of row zero', () => {
    const { layer, index } = paths(
      [
        [
          [-2, 0],
          [-2, 10],
        ],
        [
          [-0.8, 0],
          [-0.8, 10],
        ],
      ],
      [[0], [1]],
      'polyline',
    );
    const rows = [{ pattern: 'solid' }, { pattern: 'arrow-dot' }];
    layer.data = {
      getRecordAt: (i) => rows[i],
      getRecords: () => rows,
      size: () => rows.length,
      getFields: () => ['pattern'],
    };
    const style = vectorStyle(
      {
        layer,
        index,
        spec: {
          id: 'arrows',
          source: 'v',
          type: 'line',
          paint: {
            'line-dashstyle': ['get', 'pattern'],
            'line-arrow-size': 32,
            'line-width': 2,
          },
        },
      },
      view,
    );
    style.expandSymbols(1);
    expect(style.batches().find((p) => p.arrow)?.rows).toEqual([1]);
  });
  it.each([1, -1])(
    'reverses the tangent for signed direction %i and clips million-pixel hidden segments before expansion',
    (direction) => {
      const { draw, api } = paths(
        [
          [
            [-1e6, 5],
            [1e6, 5],
          ],
        ],
        [[direction === 1 ? 0 : ~0]],
        'polyline',
      );
      draw({ arrow: { spacing: 32, size: 6 }, strokeWidth: 3 });
      const moves = api.moveTo.mock.calls,
        segments = api.lineTo.mock.calls;
      expect(moves.length).toBeGreaterThan(6);
      expect(moves.length).toBeLessThan(25);
      expect(segments).toHaveLength(moves.length);
      const tips = moves.filter(([x, y], i) => x === moves[i + 1]?.[0] && y === moves[i + 1]?.[1]);
      expect(tips.length).toBeGreaterThan(2);
      for (const [x, y] of tips) {
        expect(x).toBeGreaterThanOrEqual(-6);
        expect(x).toBeLessThanOrEqual(106);
        expect(y).toBe(50);
        const [u, v] = segments[moves.findIndex(([px, py]) => x === px && y === py)];
        expect((x - u) * direction).toBeGreaterThan(0);
        expect(Math.hypot(x - u, y - v)).toBeCloseTo(6);
      }
    },
  );
  it.each([0.125, 0.75, 1, 2, 8])(
    'keeps tangent spacing and tip size fixed across zoom %s',
    (zoom) => {
      const { api, draw } = paths(
        [
          [
            [0, 0],
            [10000, 0],
          ],
        ],
        [[0]],
        'polyline',
      );
      draw(
        { arrow: { size: 7, spacing: 25 } },
        { ...view, box: [0, -5 / zoom, 10 / zoom, 5 / zoom] },
      );
      const tips = api.moveTo.mock.calls.filter(
        ([x], i) => x === api.moveTo.mock.calls[i + 1]?.[0],
      );
      expect(tips).toHaveLength(4);
      for (const [i, [x, y]] of tips.entries()) {
        expect(x).toBeCloseTo(i * 25 + 19.5);
        expect(y).toBe(50);
      }
    },
  );
  it('advances the phase across reversed arcs, repeated vertices and multi-part restarts', () => {
    const { api, draw } = paths(
      [
        [
          [0, 5],
          [1, 5],
          [1, 5],
        ],
        [
          [10, 5],
          [1, 5],
        ],
        [
          [0, 4],
          [10, 4],
        ],
      ],
      [[0, ~1], [2]],
      'polyline',
    );
    draw({ arrow: { size: 3, spacing: 20 } });
    const tips = api.moveTo.mock.calls.filter(
      ([x, y], i) =>
        x === api.moveTo.mock.calls[i + 1]?.[0] && y === api.moveTo.mock.calls[i + 1]?.[1],
    );
    expect(tips).toHaveLength(10);
    for (let i = 0; i < 5; i++) {
      expect(tips[i][0]).toBeCloseTo(15.6 + i * 20);
      expect(tips[i + 5][0]).toBeCloseTo(tips[i][0]);
      expect(tips[i][1]).toBe(50);
      expect(tips[i + 5][1]).toBe(60);
    }
  });
});

describe('world-anchored simplification during camera movement', () => {
  it.each([1, 1.25, 2, 3])(
    'retains the same prepared native rows over pans at DPR %s with half-pixel display error or less',
    (dpr) => {
      const { arcs, index, draw, api } = paths(
        [
          [
            [0, 0],
            [0.002, 0.001],
            [0.003, 0.002],
            [0.4, 0.3],
            [0.5, 0.3],
            [3, 2],
          ],
        ],
        [[0]],
        'polyline',
      );
      const geometry = new DisplayGeometry();
      geometry.setScreenFiltering(true);
      const original = arcs!.xx.slice();
      for (const scale of [0.0001, 0.1, 1, 100, 1e6]) {
        const wide = {
          width: 400,
          height: 300,
          box: [0, 0, 400 / scale, 300 / scale] as const,
          pixelRatio: dpr,
        };
        const moved = {
          ...wide,
          box: [0.125, -0.125, 400 / scale + 0.125, 300 / scale - 0.125] as const,
        };
        const first = geometry.resolve(index, wide);
        const second = geometry.resolve(index, moved);
        expect(second.omitted).toEqual(first.omitted);
        expect(second.display.threshold).toBe(first.display.threshold);
        expect(geometry.resolve(index, moved)).toBe(second);
        expect(first.display.threshold).toBe(0);
        expect(first.display.original).toBe(6);
        for (const [i, coordinate] of arcs!.xx.entries())
          if (first.omitted?.[i]) {
            const cell = Math.round(coordinate * scale);
            expect(Math.abs(coordinate * scale - cell)).toBeLessThanOrEqual(0.5);
          }
        draw({ omitted: first.omitted }, wide);
        expect(api.moveTo).toHaveBeenCalled();
      }
      expect(arcs!.xx).toEqual(original);
    },
  );
  it.each([-0.1, NaN, Infinity, -Infinity])(
    'rejects invalid threshold %s without invalidating the prior generation or crossing between maps',
    (tolerance) => {
      const { index } = paths(
        [
          [
            [0, 0],
            [0.5, 0.00001],
            [1, 0],
          ],
        ],
        [[0]],
        'polyline',
      );
      const a = new DisplayGeometry(),
        b = new DisplayGeometry();
      a.setLod({ pixelTolerance: 0.5 });
      const small = a.resolve(index, view);
      expect(small.display).toMatchObject({ original: 3, displayed: 2, threshold: 0.05 });
      expect(() => a.setLod({ pixelTolerance: tolerance })).toThrow();
      expect(a.resolve(index, view)).toBe(small);
      expect(b.resolve(index, view).display.displayed).toBe(3);
      a.setLod(false);
      expect(a.resolve(index, view).display.displayed).toBe(3);
    },
  );
});
