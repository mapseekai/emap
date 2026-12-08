import { AffineTransform } from '../../domain/geo/transform';
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CanvasPainter } from './canvas-painter';
import type { MeasurementOverlayState } from './painter';
import type { SdfTextRaster } from './labels/text-types';
import { EMAP_THEME_COLORS, EMAP_THEME_FALLBACKS } from '../../shared/theme-colors';
import type {
  ArcCollection,
  PathShape,
  PointMarkerShape,
  PointShape,
} from '../../shared/types/mapshaper-types';
import { createCanvasPainterHarness } from '../../../test/utils/canvas-painter';

type Segment = readonly [number, number, number, number];

it('preserves the arc receiver while culling polygon parts outside the viewport', () => {
  const ctx = { beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), fill: vi.fn() };
  const { painter } = createCanvasPainterHarness(ctx);
  const arcs = {
    points: [
      [0, 0],
      [1, 0],
      [0, 1],
      [0, 0],
    ],
    size: () => 1,
    getArcIter() {
      let index = -1;
      const points = this.points;
      return {
        hasNext: () => ++index < points.length,
        get x() {
          return points[index][0];
        },
        get y() {
          return points[index][1];
        },
      };
    },
    getShapeIter() {
      return this.getArcIter(0);
    },
    getSimpleShapeBbox(_part: number[], bbox: number[]) {
      bbox[0] = Math.min(...this.points.map(([x]) => x));
      bbox[1] = Math.min(...this.points.map(([, y]) => y));
      bbox[2] = Math.max(...this.points.map(([x]) => x));
      bbox[3] = Math.max(...this.points.map(([, y]) => y));
    },
  } satisfies ArcCollection & { points: number[][] };
  painter.drawPolygonFill([[[0]]], arcs, '#123456', undefined, undefined, {
    viewBBox: [-1, -1, 2, 2],
  });
  expect(ctx.fill).toHaveBeenCalledOnce();
  painter.drawPolygonFill([[[0]]], arcs, '#123456', undefined, undefined, {
    viewBBox: [10, 10, 20, 20],
  });
  expect(ctx.fill).toHaveBeenCalledOnce();
});

function makeArrowPainter(width = 100, height = 100, pixelRatio = 1) {
  const segments: Segment[] = [];
  const strokes: number[] = [];
  let x = 0;
  let y = 0;
  const ctx: any = {
    canvas: { width, height },
    set strokeStyle(_value: string) {},
    set lineWidth(_value: number) {},
    set lineCap(_value: string) {},
    set lineJoin(_value: string) {},
    setLineDash() {},
    beginPath() {},
    moveTo(nx: number, ny: number) {
      x = nx;
      y = ny;
    },
    lineTo(nx: number, ny: number) {
      segments.push([x, y, nx, ny]);
      x = nx;
      y = ny;
    },
    stroke() {
      strokes.push(segments.length);
    },
    clearRect() {},
  };
  const { painter } = createCanvasPainterHarness(ctx, { width, height, pixelRatio });
  return { painter, segments, strokes };
}

function makeArrowArcs(parts: readonly (readonly [number, number][])[]) {
  let iteratorCount = 0;
  return {
    size: () => parts.length,
    get iteratorCount() {
      return iteratorCount;
    },
    getVertexData: () => ({ nn: Uint32Array.from(parts.map((part) => part.length)) }),
    getArcIter(arcId: number) {
      iteratorCount += 1;
      const source = parts[arcId >= 0 ? arcId : ~arcId];
      const points = arcId >= 0 ? source : [...source].reverse();
      let index = -1;
      return {
        x: 0,
        y: 0,
        hasNext() {
          index += 1;
          if (index >= points.length) return false;
          this.x = points[index][0];
          this.y = points[index][1];
          return true;
        },
      };
    },
  };
}

describe('independent Canvas screen path filtering', () => {
  it('initializes the exported painter at device DPR before any camera setter is called', () => {
    const ratio = window.devicePixelRatio;
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 });
    try {
      const ctx = {
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        stroke: vi.fn(),
        beginPath: vi.fn(),
        setLineDash: vi.fn(),
      };
      const painter = new CanvasPainter({ width: 100, height: 100, getContext: () => ctx } as any);
      painter.setScreenPathFiltering(false);
      painter.drawArcs(
        makeArrowArcs([
          [
            [1, 1],
            [2, 1],
          ],
        ]) as any,
        { width: 1, color: '#123456' },
      );
      expect(ctx.moveTo).toHaveBeenCalledWith(2, 2);
      expect(ctx.lineTo).toHaveBeenCalledWith(4, 2);
    } finally {
      Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: ratio });
    }
  });

  it.each([
    1, 2,
  ])('defaults to raw source positions and supports explicit filtering at DPR %s', (pixelRatio) => {
    const { painter, segments } = makeArrowPainter(100, 100, pixelRatio);
    const arcs = makeArrowArcs([
      [
        [0.1, 0.1],
        [0.11, 0.11],
        [1.1, 0.1],
      ],
    ]);
    const transform = new AffineTransform(1, -1, 3.35, 4.25);
    painter.setTransform(transform);
    painter.setLayerContext({ id: 'line', sourceId: 's', revision: 0, bounds: [-5, -5, 5, 5] });
    painter.drawArcs(arcs as any, { color: '#123456', width: 2 });
    expect(segments).toHaveLength(2);
    expect(segments[0][0]).toBeCloseTo(3.45 * pixelRatio);
    expect(segments[0][2]).toBeCloseTo(3.46 * pixelRatio);
    segments.length = 0;
    painter.setScreenPathFiltering(true);
    painter.drawArcs(arcs as any, { color: '#123456', width: 2 });
    expect(segments).toHaveLength(1);
    expect(segments[0]).toEqual([
      3.45 * pixelRatio,
      4.15 * pixelRatio,
      4.45 * pixelRatio,
      4.15 * pixelRatio,
    ]);
    segments.length = 0;
    transform.translate(0.17, -0.23);
    painter.setTransform(transform);
    painter.drawArcs(arcs as any, { color: '#123456', width: 2 });
    expect(segments).toHaveLength(1);
    expect(segments[0][0]).toBeCloseTo(3.62 * pixelRatio);
    expect(segments[0][2]).toBeCloseTo(4.62 * pixelRatio);
  });

  it.each([
    { dash: [2, 3] },
    { color: 'rgba(0, 0, 0, 0.5)' },
    { color: 'color(display-p3 0 0 0 / 50%)' },
  ])('preserves raw geometry for styles outside opaque solid filtering: %j', (style) => {
    const { painter, segments } = makeArrowPainter();
    const arcs = makeArrowArcs([
      [
        [0.1, 0.1],
        [0.11, 0.11],
        [1.1, 0.1],
      ],
    ]);
    painter.setScreenPathFiltering(true);
    painter.drawArcs(arcs as any, { width: 2, color: '#123456', ...style });
    expect(segments).toHaveLength(2);
    expect(segments[0][0]).toBeCloseTo(0.1);
    expect(segments[0][2]).toBeCloseTo(0.11);
  });

  it.each([
    'rgb(0, 0, 0)',
    'color(display-p3 0 0 0)',
  ])('also filters opaque native CSS colors: %s', (color) => {
    const { painter, segments } = makeArrowPainter();
    const arcs = makeArrowArcs([
      [
        [0.1, 0.1],
        [0.11, 0.11],
        [1.1, 0.1],
      ],
    ]);
    painter.setScreenPathFiltering(true);
    painter.drawArcs(arcs as any, { width: 2, color });
    expect(segments).toHaveLength(1);
  });

  it('keeps subpixel polygon rings at source precision with either screen setting', () => {
    const ctx = { beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), fill: vi.fn() };
    const { painter } = createCanvasPainterHarness(ctx);
    const base = makeArrowArcs([
      [
        [0.1, 0.1],
        [0.11, 0.1],
        [0.1, 0.11],
        [0.1, 0.1],
      ],
    ]);
    const arcs = { ...base, getShapeIter: (part: number[]) => base.getArcIter(part[0]) };
    for (const enabled of [true, false]) {
      painter.setScreenPathFiltering(enabled);
      ctx.lineTo.mockClear();
      painter.drawPolygonFill([[[0]]], arcs as any, '#123456', undefined, 0.5);
      expect(ctx.lineTo.mock.calls).toEqual([
        [0.11, 0.1],
        [0.1, 0.11],
        [0.1, 0.1],
      ]);
    }
  });
});

const arrowStyle = {
  color: '#2463eb',
  width: 2,
  dashType: 'arrow-dot' as const,
  arrowSpacing: 20,
  arrowSize: 6,
};

function arrowWings(segments: readonly Segment[]): Segment[] {
  return segments.filter((segment) => Math.abs(segment[3] - segment[1]) > 0.01);
}

describe('CanvasPainter arrow-dot rendering', () => {
  it('follows positive and negative signed-arc direction', () => {
    const arcs = makeArrowArcs([
      [
        [10, 50],
        [90, 50],
      ],
    ]);
    const forward = makeArrowPainter();
    forward.painter.drawArcs(arcs as any, arrowStyle, undefined, undefined, {
      shapes: [[[0]]],
      cacheKey: 'forward',
      geometryRevision: 0,
    });

    const reverse = makeArrowPainter();
    reverse.painter.drawArcs(arcs as any, arrowStyle, undefined, undefined, {
      shapes: [[[-1]]],
      cacheKey: 'reverse',
      geometryRevision: 0,
    });

    const forwardWings = arrowWings(forward.segments);
    const reverseWings = arrowWings(reverse.segments);
    expect(forwardWings.length).toBeGreaterThan(0);
    expect(reverseWings).toHaveLength(forwardWings.length);
    expect(forwardWings.every(([tipX, , tailX]) => tipX > tailX)).toBe(true);
    expect(reverseWings.every(([tipX, , tailX]) => tipX < tailX)).toBe(true);
  });

  it('draws outer and inner polygon rings in each ring coordinate order', () => {
    const arcs = makeArrowArcs([
      [
        [10, 10],
        [90, 10],
        [90, 90],
        [10, 90],
        [10, 10],
      ],
      [
        [35, 35],
        [35, 65],
        [65, 65],
        [65, 35],
        [35, 35],
      ],
    ]);
    const { painter, segments } = makeArrowPainter();

    painter.drawArcs(arcs as any, { ...arrowStyle, arrowSpacing: 16 }, undefined, undefined, {
      shapes: [[[0], [1]]],
      cacheKey: 'rings',
      geometryRevision: 0,
    });

    const wings = arrowWings(segments);
    expect(arcs.iteratorCount).toBe(2);
    expect(wings.some(([x1, , x2]) => x1 > x2)).toBe(true);
    expect(wings.some(([x1, , x2]) => x1 < x2)).toBe(true);
  });

  it('clips generated arrow tips to the visible backing canvas', () => {
    const arcs = makeArrowArcs([
      [
        [-100, 50],
        [200, 50],
      ],
    ]);
    const { painter, segments } = makeArrowPainter(100, 100);

    painter.drawArcs(arcs as any, arrowStyle, undefined, undefined, {
      shapes: [[[0]]],
      cacheKey: 'clipped',
      geometryRevision: 0,
    });

    const tips = arrowWings(segments).map(([x, y]) => [x, y]);
    expect(tips.length).toBeGreaterThan(0);
    expect(tips.every(([x, y]) => x >= 0 && x <= 100 && y >= 0 && y <= 100)).toBe(true);
  });

  it('keeps arrow size in CSS pixels across zoom and high DPI', () => {
    const arcs = makeArrowArcs([
      [
        [0, 40],
        [80, 40],
      ],
    ]);
    const { painter, segments } = makeArrowPainter(200, 100, 2);
    const options = { shapes: [[[0]]], cacheKey: 'hidpi', geometryRevision: 0 } as const;

    painter.drawArcs(arcs as any, arrowStyle, undefined, undefined, options as any);
    const firstWing = arrowWings(segments)[0];
    const firstLength = Math.hypot(firstWing[2] - firstWing[0], firstWing[3] - firstWing[1]);

    segments.length = 0;
    painter.setTransform({ mx: 2, my: 1, bx: 0, by: 0 } as any);
    painter.drawArcs(arcs as any, arrowStyle, undefined, undefined, options as any);
    const zoomedWing = arrowWings(segments)[0];
    const zoomedLength = Math.hypot(zoomedWing[2] - zoomedWing[0], zoomedWing[3] - zoomedWing[1]);

    expect(firstLength).toBeCloseTo(12, 5);
    expect(zoomedLength).toBeCloseTo(12, 5);
  });

  it('reuses generated commands until view, style, or geometry changes', () => {
    const arcs = makeArrowArcs([
      [
        [10, 50],
        [90, 50],
      ],
    ]);
    const { painter } = makeArrowPainter();
    const options = { shapes: [[[0]]], cacheKey: 'cached', geometryRevision: 1 } as const;

    painter.drawArcs(arcs as any, arrowStyle, undefined, undefined, options as any);
    expect(arcs.iteratorCount).toBe(1);

    painter.drawArcs(arcs as any, { ...arrowStyle }, undefined, undefined, options as any);
    expect(arcs.iteratorCount).toBe(1);

    painter.setTransform({ mx: 2, my: 2, bx: 0, by: 0 } as any);
    painter.drawArcs(arcs as any, arrowStyle, undefined, undefined, options as any);
    expect(arcs.iteratorCount).toBe(2);

    painter.drawArcs(
      arcs as any,
      { ...arrowStyle, arrowSpacing: 24 },
      undefined,
      undefined,
      options as any,
    );
    expect(arcs.iteratorCount).toBe(3);

    painter.drawArcs(arcs as any, arrowStyle, undefined, undefined, {
      ...options,
      geometryRevision: 2,
    } as any);
    expect(arcs.iteratorCount).toBe(4);
  });

  it('evicts arrow command entries by byte budget, not only entry count', () => {
    const arcs = makeArrowArcs([
      [
        [10, 50],
        [90, 50],
      ],
    ]);
    const { painter } = makeArrowPainter();
    const first = { shapes: [[[0]]], cacheKey: 'first', geometryRevision: 1 } as const;
    const second = { ...first, cacheKey: 'second' } as const;

    painter.drawArcs(arcs as any, arrowStyle, undefined, undefined, first as any);
    const oneEntryBytes = Reflect.get(painter, '_arrowDotCacheBytes') as number;
    expect(oneEntryBytes).toBeGreaterThan(0);
    Reflect.set(painter, '_arrowDotCacheByteLimit', oneEntryBytes);

    painter.drawArcs(arcs as any, arrowStyle, undefined, undefined, second as any);
    expect(arcs.iteratorCount).toBe(2);
    expect(Reflect.get(painter, '_arrowDotCacheBytes')).toBe(oneEntryBytes);

    painter.drawArcs(arcs as any, arrowStyle, undefined, undefined, first as any);
    expect(arcs.iteratorCount).toBe(3);
  });
});

function makeBatchPainter(strokeCalls: string[], dashCalls: number[][] = []) {
  const ctx: any = {
    canvas: { width: 100, height: 100 },
    set strokeStyle(_v: string) {},
    set lineWidth(_v: number) {},
    set lineCap(_v: string) {},
    set lineJoin(_v: string) {},
    setLineDash(values: number[]) {
      dashCalls.push(values);
    },
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {
      strokeCalls.push('stroke');
    },
    clearRect() {},
  };
  return createCanvasPainterHarness(ctx).painter;
}

function makeBatchArcs(size: number) {
  return {
    size: () => size,
    getArcIter: (_i: number) => {
      let done = false;
      return {
        x: 0,
        y: 0,
        hasNext() {
          if (done) return false;
          done = true;
          return true;
        },
      };
    },
  };
}

function makeVertexCountArcs(vertexCounts: number[]) {
  return {
    size: () => vertexCounts.length,
    getVertexData: () => ({ nn: Uint32Array.from(vertexCounts) }),
    getArcIter: (_i: number) => {
      let done = false;
      return {
        x: 0,
        y: 0,
        hasNext() {
          if (done) return false;
          done = true;
          return true;
        },
      };
    },
  };
}

function makeCountingArcs(visited: number[], size = 4) {
  return {
    size: () => size,
    getArcIter: (i: number) => {
      visited.push(i);
      let done = false;
      return {
        x: i,
        y: i,
        hasNext() {
          if (done) return false;
          done = true;
          return true;
        },
      };
    },
  };
}

function makePointPainter(
  fillCalls: string[],
  arcCalls: unknown[] = [],
  pathCalls: string[] = [],
  vertexCalls: unknown[][] = [],
) {
  const ctx: any = {
    canvas: { width: 100, height: 100 },
    set strokeStyle(_v: string) {},
    set fillStyle(_v: string) {},
    beginPath() {},
    moveTo(...args: unknown[]) {
      pathCalls.push('moveTo');
      vertexCalls.push(args);
    },
    lineTo(...args: unknown[]) {
      pathCalls.push('lineTo');
      vertexCalls.push(args);
    },
    rect() {
      pathCalls.push('rect');
    },
    closePath() {
      pathCalls.push('closePath');
    },
    arc(...args: unknown[]) {
      arcCalls.push(args);
      pathCalls.push('arc');
    },
    fill() {
      fillCalls.push('fill');
    },
    stroke() {},
  };
  return createCanvasPainterHarness(ctx).painter;
}

describe('CanvasPainter batching', () => {
  it('requests the GPU-friendly default 2d context', () => {
    const calls: unknown[][] = [];
    const ctx: any = {};
    const canvas = {
      getContext(...args: unknown[]) {
        calls.push(args);
        return ctx;
      },
      width: 100,
      height: 100,
      style: {},
    };

    new CanvasPainter(canvas as any);

    expect(calls).toEqual([['2d']]);
  });

  it('flushes drawArcs every 100 arcs plus a final stroke', () => {
    const strokes: string[] = [];
    const painter = makeBatchPainter(strokes);

    painter.drawArcs(makeBatchArcs(250) as any, { color: '#333', width: 1 });

    expect(strokes).toHaveLength(3);
  });

  it('flushes drawArcs when the vertex budget would be exceeded', () => {
    const strokes: string[] = [];
    const painter = makeBatchPainter(strokes);

    painter.drawArcs(makeVertexCountArcs([8000, 5000, 2000]) as any, {
      color: '#333',
      width: 1,
    });

    expect(strokes).toHaveLength(2);
  });

  it('applies and clears device-pixel-scaled line dashes', () => {
    const strokes: string[] = [];
    const dashes: number[][] = [];
    const painter = makeBatchPainter(strokes, dashes);
    (painter as any)._pixelRatio = 2;

    painter.drawArcs(makeBatchArcs(1) as any, { color: '#333', width: 1, dash: [8, 4] });
    painter.drawArcs(makeBatchArcs(1) as any, { color: '#333', width: 1 });

    expect(dashes).toEqual([[16, 8], []]);
  });

  it('applies line dashes when drawing selected paths', () => {
    const dashes: number[][] = [];
    const painter = makeBatchPainter([], dashes);

    painter.drawPaths(
      [[[0]]] as any,
      { color: '#333', width: 1, dash: [6, 3] },
      makeBatchArcs(1) as any,
    );

    expect(dashes).toEqual([[6, 3]]);
  });

  it('drawPaths consumes feature indices directly, applies viewport culling, and deduplicates shared arcs', () => {
    const visited: number[] = [];
    const painter = makeBatchPainter([]);
    const arcs = makeCountingArcs(visited, 4);
    const shapes = [[[0, 1]], [[1, 2]], [[3]]] as any;

    painter.drawPaths(
      shapes,
      { color: '#333', width: 1 },
      arcs as any,
      (arcId) => arcId !== 2,
      Uint32Array.from([0, 1]),
    );

    expect(visited).toEqual([0, 1]);
  });

  it('flushes drawPoints every 100 points plus a final fill', () => {
    const fills: string[] = [];
    const painter = makePointPainter(fills);
    const shapes = Array.from({ length: 250 }, (_, i) => [[i % 50, i % 50]]);

    painter.drawPoints(shapes as any, { color: '#333', radius: 4, fill: true });

    expect(fills).toHaveLength(3);
  });

  it('culls points outside the backing canvas', () => {
    const fills: string[] = [];
    const arcs: unknown[] = [];
    const painter = makePointPainter(fills, arcs);

    painter.drawPoints([[[10, 10]], [[500, 500]]] as any, { color: '#333', radius: 4, fill: true });

    expect(arcs).toHaveLength(1);
  });

  it('drawPoints consumes feature indices directly without scanning unrelated shapes', () => {
    const fills: string[] = [];
    const arcs: unknown[] = [];
    const painter = makePointPainter(fills, arcs);
    const shapes = [[[10, 10]], [[20, 20]], [[30, 30]]] as any;

    painter.drawPoints(shapes, { color: '#333', radius: 4, fill: true }, Uint32Array.from([1]));

    expect(arcs).toHaveLength(1);
    expect(arcs[0]).toEqual([20, 20, 4, 0, Math.PI * 2]);
  });

  it('does not flush empty point batches for offscreen points after a full batch', () => {
    const fills: string[] = [];
    const painter = makePointPainter(fills);
    const visible = Array.from({ length: 100 }, (_, i) => [[i % 50, i % 50]]);
    const offscreen = Array.from({ length: 500 }, () => [[500, 500]]);

    painter.drawPoints([...visible, ...offscreen] as any, {
      color: '#333',
      radius: 4,
      fill: true,
    });

    expect(fills).toHaveLength(1);
  });

  it.each([
    ['circle', ['moveTo', 'arc']],
    ['square', ['rect']],
    ['triangle', ['moveTo', 'lineTo', 'lineTo', 'closePath']],
    ['triangle-down', ['moveTo', 'lineTo', 'lineTo', 'closePath']],
    ['diamond', ['moveTo', 'lineTo', 'lineTo', 'lineTo', 'closePath']],
    ['pentagon', ['moveTo', 'lineTo', 'lineTo', 'lineTo', 'lineTo', 'closePath']],
    [
      'star',
      [
        'moveTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'closePath',
      ],
    ],
    [
      'cross',
      [
        'moveTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'closePath',
      ],
    ],
    [
      'x',
      [
        'moveTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'lineTo',
        'closePath',
      ],
    ],
    ['hexagon', ['moveTo', 'lineTo', 'lineTo', 'lineTo', 'lineTo', 'lineTo', 'closePath']],
    [
      'octagon',
      ['moveTo', 'lineTo', 'lineTo', 'lineTo', 'lineTo', 'lineTo', 'lineTo', 'lineTo', 'closePath'],
    ],
  ] satisfies ReadonlyArray<
    readonly [PointMarkerShape, readonly string[]]
  >)('draws the %s point marker path', (shape, expectedCalls) => {
    const fills: string[] = [];
    const pathCalls: string[] = [];
    const painter = makePointPainter(fills, [], pathCalls);
    const shapes: PointShape[] = [[[10, 10]]];

    painter.drawPoints(shapes, { color: '#333', radius: 4, fill: true, shape });

    expect(pathCalls).toEqual(expectedCalls);
    expect(fills).toEqual(['fill']);
  });

  it('orients triangle-down toward the bottom of the canvas', () => {
    const fills: string[] = [];
    const vertexCalls: unknown[][] = [];
    const painter = makePointPainter(fills, [], [], vertexCalls);
    const shapes: PointShape[] = [[[10, 10]]];

    painter.drawPoints(shapes, {
      color: '#333',
      radius: 4,
      fill: true,
      shape: 'triangle-down',
    });

    expect(vertexCalls[0]).toEqual([10, 14]);
  });

  it('skips vertex-dot arcs rejected by the edit viewport filter', () => {
    const fills: string[] = [];
    const visited: number[] = [];
    const painter = makePointPainter(fills);

    painter.drawVertexDots([[[0, 1, 2]]] as any, makeCountingArcs(visited) as any, {
      arcFilter: (arcId) => arcId === 1,
    });

    expect(visited).toEqual([1]);
    expect(fills).toHaveLength(1);
  });

  it('does not add offscreen vertex dots to the canvas path', () => {
    const fills: string[] = [];
    const arcCalls: unknown[] = [];
    const painter = makePointPainter(fills, arcCalls);
    const arcs = {
      getArcIter: () => {
        const points = [
          [-10, 10],
          [20, 20],
          [110, 20],
        ];
        let idx = -1;
        return {
          x: 0,
          y: 0,
          hasNext() {
            idx += 1;
            if (idx >= points.length) return false;
            this.x = points[idx][0];
            this.y = points[idx][1];
            return true;
          },
        };
      },
    };

    painter.drawVertexDots([[[0]]] as any, arcs as any);

    expect(arcCalls).toHaveLength(1);
  });
});

function makeFillHarness(shapeCount: number) {
  const styleSets: string[] = [];
  const fills: Array<string | undefined> = [];
  let tracedParts = 0;
  const ctx = {
    canvas: { width: 100, height: 100 },
    globalAlpha: 1,
    set fillStyle(v: string) {
      styleSets.push(v);
    },
    get fillStyle() {
      return '';
    },
    beginPath() {},
    fill(rule?: string) {
      fills.push(rule);
    },
    moveTo() {},
    lineTo() {},
    closePath() {},
    clearRect() {},
  };
  const { painter } = createCanvasPainterHarness(ctx);
  const arcs = {
    size: () => shapeCount,
    getVertexData: () => ({ nn: Int32Array.from({ length: shapeCount }, () => 2) }),
    getShapeIter: () => {
      tracedParts++;
      let done = false;
      return {
        x: 0,
        y: 0,
        hasNext() {
          if (done) return false;
          done = true;
          return true;
        },
      };
    },
  };
  const shapes = Array.from({ length: shapeCount }, (_, i) => [[i]]);
  return { painter, arcs, shapes, styleSets, fills, traced: () => tracedParts };
}

describe('drawPolygonFill styleBuckets', () => {
  it('sets fillStyle once per non-empty bucket; every shape traced exactly once', () => {
    const { painter, arcs, shapes, styleSets, fills, traced } = makeFillHarness(3);
    painter.drawPolygonFill(shapes, arcs as never, '#000000', undefined, undefined, {
      styleBuckets: {
        buckets: [Uint32Array.from([0, 2]), Uint32Array.from([1])],
        colors: ['#111111', '#999999'],
      },
    });
    expect(styleSets).toEqual(['#111111', '#999999']);
    expect(traced()).toBe(3);
    expect(fills.length).toBeGreaterThanOrEqual(2);
  });

  it('omitting styleBuckets keeps the legacy single-style path', () => {
    const { painter, arcs, shapes, styleSets, traced } = makeFillHarness(2);
    painter.drawPolygonFill(shapes, arcs as never, '#123456');
    expect(styleSets).toEqual(['#123456']);
    expect(traced()).toBe(2);
  });
});

function makeCtx() {
  const calls: Array<[string, any]> = [];
  let _alpha = 1;
  const ctx: any = {
    get globalAlpha() {
      return _alpha;
    },
    set globalAlpha(v: number) {
      _alpha = v;
      calls.push(['globalAlpha=', v]);
    },
    set fillStyle(v: string) {
      calls.push(['fillStyle=', v]);
    },
    beginPath() {
      calls.push(['beginPath', null]);
    },
    moveTo() {},
    lineTo() {},
    closePath() {
      calls.push(['closePath', null]);
    },
    fill(rule?: string) {
      calls.push(['fill', rule]);
    },
    clearRect() {},
  };
  return { ctx, calls };
}

function makeOpacityPainter(ctx: any) {
  return createCanvasPainterHarness(ctx).painter;
}

function makeOpacityArcs() {
  const arcs: any = {
    size: () => 1,
    getShapeIter: (_part: number[]) => {
      const xs = [0, 1, 1, 0, 0];
      const ys = [0, 0, 1, 1, 0];
      let i = 0;
      return {
        get x() {
          return xs[i];
        },
        get y() {
          return ys[i];
        },
        hasNext() {
          if (i >= xs.length) return false;
          i++;
          return true;
        },
      };
    },
  };
  return arcs;
}

function makeVisibilityArcs(visitedParts: number[][]) {
  return {
    getSimpleShapeBbox: (part: number[], out: number[]) => {
      const arcId = part[0];
      if (arcId === 0) {
        out[0] = 0;
        out[1] = 0;
        out[2] = 1;
        out[3] = 1;
      } else {
        out[0] = 10;
        out[1] = 10;
        out[2] = 11;
        out[3] = 11;
      }
    },
    getShapeIter: (part: number[]) => {
      visitedParts.push(part);
      const xs = [0, 1, 0];
      const ys = [0, 0, 1];
      let i = 0;
      return {
        get x() {
          return xs[i];
        },
        get y() {
          return ys[i];
        },
        hasNext() {
          if (i >= xs.length) return false;
          i++;
          return true;
        },
      };
    },
  };
}

function makeBudgetArcs() {
  return {
    getVertexData: () => ({
      nn: new Int32Array([10_000, 10_000]),
    }),
    getShapeIter: (_part: number[]) => {
      const xs = [0, 1, 0];
      const ys = [0, 0, 1];
      let i = 0;
      return {
        get x() {
          return xs[i];
        },
        get y() {
          return ys[i];
        },
        hasNext() {
          if (i >= xs.length) return false;
          i++;
          return true;
        },
      };
    },
  };
}

describe('CanvasPainter.drawPolygonFill — fill-opacity', () => {
  const shapes = [[[0]]];

  it('leaves globalAlpha untouched when opacity is undefined', () => {
    const { ctx, calls } = makeCtx();
    const painter = makeOpacityPainter(ctx);
    const arcs = makeOpacityArcs();
    painter.drawPolygonFill(shapes as any, arcs as any, '#1e88e5');
    const alphaSets = calls.filter(([k]) => k === 'globalAlpha=');
    expect(alphaSets).toHaveLength(0);
  });

  it('multiplies opacity onto current globalAlpha and restores it', () => {
    const { ctx, calls } = makeCtx();
    const painter = makeOpacityPainter(ctx);
    const arcs = makeOpacityArcs();
    ctx.globalAlpha = 0.8;
    calls.length = 0;
    painter.drawPolygonFill(shapes as any, arcs as any, '#1e88e5', undefined, 0.5);
    const alphaSets = calls.filter(([k]) => k === 'globalAlpha=').map(([, v]) => v);
    expect(alphaSets).toEqual([0.4, 0.8]);
  });

  it('clamps opacity to [0, 1]', () => {
    const { ctx, calls } = makeCtx();
    const painter = makeOpacityPainter(ctx);
    const arcs = makeOpacityArcs();
    calls.length = 0;
    painter.drawPolygonFill(shapes as any, arcs as any, '#1e88e5', undefined, 1.5);
    const sets = calls.filter(([k]) => k === 'globalAlpha=').map(([, v]) => v);
    expect(sets[0]).toBe(1);
  });

  it('opacity = 1 is a no-op (no globalAlpha writes)', () => {
    const { ctx, calls } = makeCtx();
    const painter = makeOpacityPainter(ctx);
    const arcs = makeOpacityArcs();
    calls.length = 0;
    painter.drawPolygonFill(shapes as any, arcs as any, '#1e88e5', undefined, 1);
    const sets = calls.filter(([k]) => k === 'globalAlpha=');
    expect(sets).toHaveLength(0);
  });

  it('lets fill implicitly close polygon parts instead of calling closePath per part', () => {
    const { ctx, calls } = makeCtx();
    const painter = makeOpacityPainter(ctx);
    const arcs = makeOpacityArcs();

    painter.drawPolygonFill(shapes as any, arcs as any, '#1e88e5');

    expect(calls.filter(([k]) => k === 'closePath')).toHaveLength(0);
    expect(calls.filter(([k]) => k === 'fill')).toEqual([['fill', 'evenodd']]);
  });

  it('skips polygon parts whose bbox is outside the viewport', () => {
    const { ctx } = makeCtx();
    const painter = makeOpacityPainter(ctx);
    const visitedParts: number[][] = [];
    const arcs = makeVisibilityArcs(visitedParts);

    painter.drawPolygonFill([[[0], [1]]] as any, arcs as any, '#1e88e5', undefined, undefined, {
      viewBBox: [0, 0, 2, 2],
    });

    expect(visitedParts).toEqual([[0]]);
  });

  it('flushes polygon fill paths when the vertex budget would be exceeded', () => {
    const { ctx, calls } = makeCtx();
    const painter = makeOpacityPainter(ctx);
    const arcs = makeBudgetArcs();

    painter.drawPolygonFill([[[0]], [[1]]] as any, arcs as any, '#1e88e5');

    expect(calls.filter(([k]) => k === 'fill')).toEqual([
      ['fill', 'evenodd'],
      ['fill', 'evenodd'],
    ]);
  });
});

type CanvasCall = [string, ...unknown[]];

interface CanvasContextStub {
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  closePath(): void;
  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number): void;
  fill(): void;
  stroke(): void;
  setLineDash(segments: number[]): void;
  fillRect(x: number, y: number, width: number, height: number): void;
  drawImage(image: HTMLCanvasElement, x: number, y: number): void;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  save(): void;
  restore(): void;
  clearRect(): void;
}

interface CanvasContextFixture {
  ctx: CanvasContextStub;
  calls: CanvasCall[];
}

function makeContext(): CanvasContextFixture {
  const calls: CanvasCall[] = [];
  let alpha = 1;
  const ctx = {
    set fillStyle(value: string) {
      calls.push(['fillStyle', value]);
    },
    set strokeStyle(value: string) {
      calls.push(['strokeStyle', value]);
    },
    set lineWidth(value: number) {
      calls.push(['lineWidth', value]);
    },
    set lineJoin(value: CanvasLineJoin) {
      calls.push(['lineJoin', value]);
    },
    set lineCap(value: CanvasLineCap) {
      calls.push(['lineCap', value]);
    },
    get globalAlpha() {
      return alpha;
    },
    set globalAlpha(value: number) {
      alpha = value;
      calls.push(['globalAlpha', value]);
    },
    beginPath() {
      calls.push(['beginPath']);
    },
    closePath() {
      calls.push(['closePath']);
    },
    moveTo(x: number, y: number) {
      calls.push(['moveTo', x, y]);
    },
    lineTo(x: number, y: number) {
      calls.push(['lineTo', x, y]);
    },
    arc(x: number, y: number, radius: number, startAngle: number, endAngle: number) {
      calls.push(['arc', x, y, radius, startAngle, endAngle]);
    },
    fill() {
      calls.push(['fill']);
    },
    stroke() {
      calls.push(['stroke']);
    },
    setLineDash(segments: number[]) {
      calls.push(['setLineDash', segments]);
    },
    fillRect(x: number, y: number, width: number, height: number) {
      calls.push(['fillRect', x, y, width, height]);
    },
    drawImage(image: HTMLCanvasElement, x: number, y: number) {
      calls.push(['drawImage', image, x, y]);
    },
    setTransform(a: number, b: number, c: number, d: number, e: number, f: number) {
      calls.push(['setTransform', a, b, c, d, e, f]);
    },
    save() {},
    restore() {},
    clearRect() {},
  };
  return { ctx, calls };
}

const completedArea: MeasurementOverlayState = {
  mode: 'area',
  vertices: [
    [0, 0],
    [10, 0],
    [0, 10],
  ],
  committedPath: [
    [0, 0],
    [10, 0],
    [0, 10],
    [0, 0],
  ],
  previewPath: null,
  fillPath: [
    [0, 0],
    [10, 0],
    [0, 10],
    [0, 0],
  ],
  segmentLabels: [{ label: '5.50 km', coord: [5, 0] }],
  label: '12.4 km²',
  labelCoord: [0, 10],
  completed: true,
  drawColor: '#224466',
};

describe('CanvasPainter.drawVertexDots', () => {
  it.each([1, 2])('draws separate hover and selection radii at device scale %s', (pixelRatio) => {
    const arc = vi.fn();
    const { painter } = createCanvasPainterHarness(
      { arc, beginPath() {}, fill() {} },
      { pixelRatio },
    );
    const arcs = { size: () => 0 } as unknown as ArcCollection;

    painter.drawVertexDots([], arcs, {
      hoverVertex: [10, 10],
      hoverRadius: 8,
      selectedVertices: [[20, 20]],
      selectedRadius: 6,
    });

    expect(arc.mock.calls.map((call) => call[2])).toEqual([6 * pixelRatio, 8 * pixelRatio]);
  });

  it('deduplicates shared arcs and batches large vertex paths', () => {
    const fills: number[] = [];
    let dots = 0;
    const visited: number[] = [];
    const { painter } = createCanvasPainterHarness({
      set fillStyle(_value: string) {},
      beginPath() {
        dots = 0;
      },
      moveTo() {},
      arc() {
        dots++;
      },
      fill() {
        fills.push(dots);
      },
    });
    const arcs = {
      size: () => 2,
      getArcIter(id: number) {
        visited.push(id);
        let index = 0;
        return {
          x: 0,
          y: 0,
          hasNext() {
            if (index >= 60) return false;
            this.x = index;
            this.y = id * 10;
            index++;
            return true;
          },
        };
      },
    } as unknown as ArcCollection;

    painter.drawVertexDots([[[0, 1]], [[0]]] as PathShape[], arcs, {
      dotColor: '#123456',
      hoverColor: '#123456',
    });

    expect(visited).toEqual([0, 1]);
    expect(fills).toEqual([100, 20]);
  });
});

describe('CanvasPainter.drawMeasurementOverlay', () => {
  it('draws the original measurement geometry while PBF text is pending', () => {
    const { ctx, calls } = makeContext();
    const { painter } = createCanvasPainterHarness(ctx);
    painter.drawMeasurementOverlay(completedArea, () => null);

    const firstFill = calls.findIndex(([name]) => name === 'fill');
    const firstVertexArc = calls.findIndex(([name]) => name === 'arc');
    expect(firstFill).toBeGreaterThanOrEqual(0);
    expect(firstFill).toBeLessThan(firstVertexArc);
    expect(calls.filter(([name]) => name === 'fillRect' || name === 'drawImage')).toEqual([]);
  });

  it('places PBF text inside its existing measurement background', () => {
    const { ctx, calls } = makeContext();
    const canvas = document.createElement('canvas');
    const { painter } = createCanvasPainterHarness(ctx, { canvas });
    const pixelSource = {
      createImageData: (width: number, height: number): ImageData => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
        colorSpace: 'srgb',
      }),
      putImageData: vi.fn(),
      drawImage: vi.fn(),
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      () => pixelSource as unknown as ReturnType<HTMLCanvasElement['getContext']>,
    );
    const page = { data: Uint8Array.of(255), width: 1, height: 1, generation: 1, version: 1 };
    const resolve = vi.fn(
      (text: string, fontSize: number): SdfTextRaster => ({
        mode: 'sdf',
        width: text === '5.50 km' ? 48 : 57,
        height: fontSize,
        haloWidth: 0,
        color: [0.13, 0.27, 0.4, 1],
        haloColor: [0, 0, 0, 0],
        glyphs: [{ page, generation: 1, rect: [0, 0, 1, 1], plane: [0, 0, 1, 1], rangeCss: 4 }],
      }),
    );
    painter.drawMeasurementOverlay(completedArea, resolve);
    expect(resolve.mock.calls).toEqual([
      ['5.50 km', 11, '#224466'],
      ['12.4 km²', 12, '#224466'],
    ]);
    expect(calls).toContainEqual(['fillRect', 5, -15, 56, 15]);
    expect(calls).toContainEqual(['fillRect', 0, -6, 65, 16]);
    expect(calls).toContainEqual(['setTransform', 1, 0, 0, 1, 0, 0]);
    expect(calls.filter(([name]) => name === 'drawImage')).toEqual([
      ['drawImage', expect.any(HTMLCanvasElement), 32, -8],
      ['drawImage', expect.any(HTMLCanvasElement), 32, 1],
    ]);
    expect(painter.textStats.canvasShadedBytes).toBeGreaterThan(0);
    painter.dispose();
    expect(painter.textStats.canvasShadedBytes).toBe(0);
  });
});

function harness() {
  const fills: number[] = [];
  let parts = 0;
  const { painter } = createCanvasPainterHarness({
    globalAlpha: 1,
    fillStyle: '',
    beginPath: () => {
      parts = 0;
    },
    moveTo: () => {
      parts++;
    },
    lineTo: () => {},
    fill: () => fills.push(parts),
  });
  const arcs = {
    size: () => 3,
    getVertexData: () => ({ nn: new Uint32Array([5, 5, 5]) }),
    getShapeIter(part: number[]) {
      const offset = part[0] === 1 ? 10 : part[0] === 2 ? 3 : 0;
      const coords = [
        [offset, offset],
        [offset + 20, offset],
        [offset + 20, offset + 20],
        [offset, offset + 20],
        [offset, offset],
      ];
      let i = -1;
      return {
        hasNext: () => ++i < coords.length,
        get x() {
          return coords[i][0];
        },
        get y() {
          return coords[i][1];
        },
      };
    },
  } as unknown as ArcCollection;
  return { painter, arcs, fills };
}

describe('polygon fills isolate independent features', () => {
  it('overlapping features never share an evenodd path', () => {
    const { painter, arcs, fills } = harness();
    painter.drawPolygonFill([[[0]], [[1]]], arcs, '#333');
    expect(fills).toEqual([1, 1]);
  });
  it('keeps a feature shell and hole in the same path', () => {
    const { painter, arcs, fills } = harness();
    painter.drawPolygonFill([[[0], [2]], [[1]]], arcs, '#333');
    expect(fills).toEqual([2, 1]);
  });
  it('does not change parity at the old 100-feature batch boundary', () => {
    const { painter, arcs, fills } = harness();
    painter.drawPolygonFill(
      Array.from({ length: 101 }, () => [[0]]),
      arcs,
      '#333',
      undefined,
      0.5,
    );
    expect(fills).toHaveLength(101);
    expect(fills.every((n) => n === 1)).toBe(true);
  });
  it('also isolates overlapping features in a style bucket', () => {
    const { painter, arcs, fills } = harness();
    painter.drawPolygonFill([[[0]], [[1]]], arcs, '#333', undefined, 0.5, {
      styleBuckets: { buckets: [new Uint32Array([0, 1])], colors: ['#333'] },
    });
    expect(fills).toEqual([1, 1]);
  });
});

describe('bounded point-only polygon replay', () => {
  function cachedHarness(pointOnly = true) {
    const commands: unknown[][] = [];
    const { painter } = createCanvasPainterHarness({
      globalAlpha: 1,
      beginPath: () => commands.push(['begin']),
      moveTo: (x: number, y: number) => commands.push(['move', x, y]),
      lineTo: (x: number, y: number) => commands.push(['line', x, y]),
      fill: (rule: string) => commands.push(['fill', rule]),
      clearRect: vi.fn(),
    });
    const { arcs } = harness();
    if (pointOnly)
      arcs.getShapeIter = (part) => {
        let visited = false;
        return {
          x: part[0] + 0.25,
          y: part[0] + 0.75,
          hasNext() {
            if (visited) return false;
            visited = true;
            return true;
          },
        };
      };
    const trace = vi.spyOn(arcs, 'getShapeIter');
    let interval = 0;
    arcs.getRetainedInterval = () => interval;
    arcs.getSimpleShapeBbox = (_part, bbox) => {
      bbox.splice(0, 4, 0, 0, 30, 30);
      return bbox;
    };
    const layer = { id: 'fill', sourceId: 'source', revision: 0 };
    const shapes = [[[0]], [[1]]];
    const camera = new AffineTransform();
    camera.mx = camera.my = 0.00001;
    painter.setTransform(camera);
    const draw = () => {
      painter.setLayerContext(layer);
      painter.drawPolygonFill(shapes, arcs, '#333', undefined, 0.5, {
        viewBBox: [-10, -10, 100, 100],
      });
    };
    return {
      painter,
      arcs,
      trace,
      layer,
      shapes,
      camera,
      commands,
      draw,
      setInterval: (n: number) => {
        interval = n;
      },
    };
  }

  it('replays the exact moves and per-feature fills without visiting collapsed geometry again', () => {
    const { draw, trace, commands } = cachedHarness();
    draw();
    const first = commands.splice(0);
    draw();
    expect(trace).toHaveBeenCalledTimes(2);
    expect(commands).toEqual(first);
    expect(commands.filter((c) => c[0] === 'fill')).toEqual([
      ['fill', 'evenodd'],
      ['fill', 'evenodd'],
    ]);
  });

  it('does not retain or discard paths that still contain edges', () => {
    const h = cachedHarness(false);
    h.camera.mx = h.camera.my = 1;
    h.painter.setTransform(h.camera);
    h.draw();
    const first = h.commands.splice(0);
    h.draw();
    expect(h.trace).toHaveBeenCalledTimes(4);
    expect(h.commands).toEqual(first);
  });

  it('preserves every move and fill for multipart point-only contours', () => {
    const h = cachedHarness();
    h.shapes[0] = [[0], [2]];
    h.draw();
    const first = h.commands.splice(0);
    h.draw();
    expect(h.trace).toHaveBeenCalledTimes(5);
    expect(h.commands).toEqual(first);
  });

  it('invalidates on mutable cameras, DPR, resize, revisions, LOD and live edits', () => {
    const h = cachedHarness();
    h.draw();
    const changes = [
      () => {
        h.camera.bx++;
        h.painter.setTransform(h.camera);
      },
      () => h.painter.setPixelRatio(2),
      () => h.painter.resize(200, 200),
      () => h.layer.revision++,
      () => h.setInterval(1),
      () => h.painter.clearGeometryCache({ sourceId: 'source' }),
    ];
    for (const change of changes) {
      const before = h.trace.mock.calls.length;
      change();
      h.draw();
      h.draw();
      expect(h.trace).toHaveBeenCalledTimes(before + 2);
    }
    h.painter.clear();
    h.painter.setLayerContext(null);
    h.painter.finishFrame();
    const before = h.trace.mock.calls.length;
    h.draw();
    expect(h.trace).toHaveBeenCalledTimes(before + 2);
    h.painter.dispose();
    expect(Reflect.get(h.painter, '_fillPathBytes')).toBe(0);
  });

  it('keeps the typed-array budget bounded and draws uncached layers when it is full', () => {
    const h = cachedHarness();
    const shapes = new Array(Math.floor((32 * 1024 ** 2) / 17));
    shapes[0] = [[0]];
    const draw = () =>
      h.painter.drawPolygonFill(shapes, h.arcs, '#333', undefined, 1, {
        shapeIndices: Uint32Array.of(0),
      });
    h.painter.setLayerContext(h.layer);
    draw();
    draw();
    expect(h.trace).toHaveBeenCalledTimes(1);
    expect(Reflect.get(h.painter, '_fillPathBytes')).toBe(shapes.length * 17);
    h.layer.id = 'second';
    h.draw();
    h.draw();
    expect(h.trace).toHaveBeenCalledTimes(5);
    expect(Reflect.get(h.painter, '_fillPathBytes')).toBeLessThanOrEqual(32 * 1024 ** 2);
    h.painter.clearGeometryCache();
    expect(Reflect.get(h.painter, '_fillPathBytes')).toBe(0);
  });
});

it('does not connect an empty LOD arc to stale coordinates from its shared iterator', () => {
  const moveTo = vi.fn(),
    lineTo = vi.fn();
  const { painter } = createCanvasPainterHarness({
    moveTo,
    lineTo,
    beginPath: vi.fn(),
    stroke: vi.fn(),
    setLineDash: vi.fn(),
  });
  const iter = { x: 17, y: 19, hasNext: () => false };
  const arcs = { size: () => 1, getArcIter: () => iter } as unknown as ArcCollection;
  painter.drawArcs(arcs, { color: '#333', width: 1 });
  expect(moveTo).not.toHaveBeenCalled();
  expect(lineTo).not.toHaveBeenCalled();
});

describe('classified path arc cache', () => {
  it('does not revisit shapes on a warm draw, retains direction, and invalidates on revision', () => {
    const visited: number[] = [];
    const arcs: ArcCollection = {
      size: () => 3,
      getArcIter: (id) => {
        visited.push(id);
        let next = true;
        return {
          x: 0,
          y: 0,
          hasNext: () => {
            const result = next;
            next = false;
            return result;
          },
        };
      },
    };
    const context = { beginPath() {}, stroke() {}, moveTo() {}, lineTo() {}, setLineDash() {} };
    const { painter } = createCanvasPainterHarness(context);
    const first = vi.fn(() => [[~1, 0]]);
    const shapes: PathShape[] = [];
    Object.defineProperty(shapes, '0', { get: first, configurable: true });
    shapes[1] = [[1, 2]];
    const ids = new Uint32Array([0, 1]);
    painter.drawPaths(shapes, { width: 1, color: '#123456' }, arcs, undefined, ids, 0);
    expect(visited).toEqual([~1, 0, 2]);
    first.mockClear();
    visited.length = 0;
    painter.drawPaths(shapes, { width: 1, color: '#123456' }, arcs, (id) => id !== 0, ids, 0);
    expect(first).not.toHaveBeenCalled();
    expect(visited).toEqual([~1, 2]);
    painter.drawPaths(shapes, { width: 1, color: '#123456' }, arcs, undefined, ids, 1);
    expect(first).toHaveBeenCalled();
  });
});

function makeArcIterator(points: Array<[number, number]>) {
  let index = 0;
  return {
    x: 0,
    y: 0,
    hasNext() {
      const point = points[index++];
      if (!point) return false;
      this.x = point[0];
      this.y = point[1];
      return true;
    },
  };
}

function mockMissingThemeVariables() {
  const style = document.createElement('div').style;
  vi.spyOn(style, 'getPropertyValue').mockReturnValue('');
  return vi.spyOn(window, 'getComputedStyle').mockReturnValue(style);
}

function makeThemePainter() {
  const assignments: string[] = [];
  const ctx = {
    set fillStyle(value: string) {
      assignments.push(value);
    },
    set strokeStyle(value: string) {
      assignments.push(value);
    },
    beginPath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    fill() {},
    stroke() {},
    setLineDash() {},
    clearRect() {},
  } as unknown as CanvasRenderingContext2D;
  const canvas = document.createElement('canvas');
  const { painter } = createCanvasPainterHarness(ctx, { canvas });
  return { assignments, canvas, painter };
}

describe('CanvasPainter theme colors', () => {
  it('uses the primary fallback when drawPaths receives an unset primary token', () => {
    const { assignments, painter } = makeThemePainter();
    mockMissingThemeVariables();

    painter.drawPaths([[[0]]] as any, { color: EMAP_THEME_COLORS.primary, width: 1 }, {
      size: () => 1,
      getArcIter: () =>
        makeArcIterator([
          [0, 0],
          [10, 10],
        ]),
    } as any);

    expect(assignments).toContain(EMAP_THEME_FALLBACKS.primary);
  });

  it('uses the selection fallback when drawPolygonFill receives an unset selection token', () => {
    const { assignments, painter } = makeThemePainter();
    mockMissingThemeVariables();

    painter.drawPolygonFill(
      [[[0]]] as any,
      {
        getShapeIter: () =>
          makeArcIterator([
            [0, 0],
            [10, 0],
            [10, 10],
          ]),
      } as any,
      EMAP_THEME_COLORS.selection,
    );

    expect(assignments).toContain(EMAP_THEME_FALLBACKS.selection);
  });

  it('uses the primary fallback when a primary token resolves through a cycle', () => {
    const { assignments, canvas, painter } = makeThemePainter();
    const getComputedStyle = vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      getPropertyValue: (name: string) =>
        name === '--emap-primary'
          ? 'var(--cycle)'
          : name === '--cycle'
            ? 'var(--emap-primary)'
            : '',
    } as CSSStyleDeclaration);

    painter.drawPaths([[[0]]] as any, { color: EMAP_THEME_COLORS.primary, width: 1 }, {
      size: () => 1,
      getArcIter: () =>
        makeArcIterator([
          [0, 0],
          [10, 10],
        ]),
    } as any);

    expect(assignments).toContain(EMAP_THEME_FALLBACKS.primary);
    expect(getComputedStyle).toHaveBeenCalledWith(canvas);
  });

  it('resolves computed theme variables once per frame and refreshes after clear', () => {
    const { assignments, canvas, painter } = makeThemePainter();
    const getComputedStyle = vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
      const values = new Map(
        Array.from((element as HTMLElement).style).map((name) => [
          name,
          (element as HTMLElement).style.getPropertyValue(name),
        ]),
      );
      return {
        getPropertyValue: (name: string) => values.get(name) ?? '',
      } as CSSStyleDeclaration;
    });
    canvas.style.setProperty('--emap-primary', 'rgb(1, 2, 3)');
    painter.drawPoints([[[10, 10]]] as any, {
      color: 'var(--emap-primary)',
      radius: 4,
      fill: true,
    });
    painter.drawPoints([[[20, 20]]] as any, {
      color: 'var(--emap-primary)',
      radius: 4,
      fill: true,
    });
    expect(assignments).toContain('rgb(1, 2, 3)');
    expect(getComputedStyle).toHaveBeenCalledTimes(1);

    canvas.style.setProperty('--emap-primary', 'rgb(4, 5, 6)');
    painter.clear();
    painter.drawPoints([[[10, 10]]] as any, {
      color: 'var(--emap-primary)',
      radius: 4,
      fill: true,
    });
    expect(assignments).toContain('rgb(4, 5, 6)');
    expect(getComputedStyle).toHaveBeenCalledTimes(2);
  });

  it('prefers a local host primary over the inherited emap alias', () => {
    const { assignments, canvas, painter } = makeThemePainter();
    const host = document.createElement('div');
    host.style.setProperty('--primary', 'rgb(10, 20, 30)');
    canvas.style.setProperty('--emap-primary', 'rgb(40, 50, 60)');
    host.append(canvas);
    vi.spyOn(window, 'getComputedStyle').mockImplementation(
      (element) =>
        ({
          getPropertyValue: (name: string) =>
            (element as HTMLElement).style.getPropertyValue(name) ||
            (element as HTMLElement).parentElement?.style.getPropertyValue(name) ||
            '',
        }) as CSSStyleDeclaration,
    );

    painter.drawPoints([[[10, 10]]] as any, {
      color: EMAP_THEME_COLORS.primary,
      radius: 4,
      fill: true,
    });

    expect(assignments).toContain('rgb(10, 20, 30)');
  });

  it('passes explicit literal colors unchanged', () => {
    const { assignments, painter } = makeThemePainter();
    painter.drawPoints([[[10, 10]]] as any, {
      color: '#abcdef',
      radius: 4,
      fill: true,
    });
    expect(assignments).toContain('#abcdef');
  });
});

afterEach(() => vi.restoreAllMocks());

describe('progressive raster clipping', () => {
  it('clips partial old imagery on the same rounded device-pixel boundaries as replacement tiles', () => {
    const ctx = {
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      rect: vi.fn(),
      clip: vi.fn(),
      drawImage: vi.fn(),
    };
    const { painter } = createCanvasPainterHarness(ctx, { pixelRatio: 1.5 });
    painter.setTransform(new AffineTransform(1.31, -1.31, 0.2, 132.8));
    const image = {} as HTMLCanvasElement;
    painter.drawRasterImage(image, [0, 0, 100, 100], 0.5, true, [25, 0, 50, 100]);
    expect(ctx.rect).toHaveBeenCalledWith(49, 3, 50, 196);
    expect(ctx.drawImage).toHaveBeenCalledWith(image, 0, 3, 197, 196);
    expect(ctx.save).toHaveBeenCalledTimes(1);
    expect(ctx.restore).toHaveBeenCalledTimes(1);
  });
  it('does not paint outside or empty clips and restores state after a draw failure', () => {
    const ctx = {
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      rect: vi.fn(),
      clip: vi.fn(),
      drawImage: vi.fn(() => {
        throw new Error('draw failed');
      }),
    };
    const { painter } = createCanvasPainterHarness(ctx);
    painter.setTransform(new AffineTransform(1, -1, 0, 100));
    const image = {} as HTMLCanvasElement;
    painter.drawRasterImage(image, [0, 0, 100, 100], 1, false, [200, 0, 300, 100]);
    expect(ctx.drawImage).not.toHaveBeenCalled();
    expect(() =>
      painter.drawRasterImage(image, [0, 0, 100, 100], 1, false, [25, 0, 50, 100]),
    ).toThrow('draw failed');
    expect(ctx.restore).toHaveBeenCalledTimes(1);
  });
});

describe('cooperative Canvas frames', () => {
  function harness(cooperative = true) {
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock++);
    const frames = new Map<number, FrameRequestCallback>();
    let next = 0;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frames.set(++next, cb);
      return next;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    const contexts: {
      canvas: HTMLCanvasElement;
      commands: unknown[][];
      published: unknown[][][];
    }[] = [];
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
      this: HTMLCanvasElement,
    ) {
      const commands: unknown[][] = [];
      const published: unknown[][][] = [];
      const ctx = new Proxy(
        { canvas: this, globalAlpha: 1, commands, published },
        {
          get(target, name) {
            if (name in target) return Reflect.get(target, name);
            return (...args: unknown[]) => {
              if (name === 'drawImage' && args[0] instanceof HTMLCanvasElement) {
                const source = [...contexts].reverse().find((c) => c.canvas === args[0]);
                if (source) published.push(source.commands.slice());
              }
              commands.push([name, ...args]);
            };
          },
          set(target, name, value) {
            Reflect.set(target, name, value);
            commands.push(['set', name, value]);
            return true;
          },
        },
      );
      contexts.push(ctx);
      return ctx as unknown as CanvasRenderingContext2D;
    } as unknown as typeof HTMLCanvasElement.prototype.getContext);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 100;
    const painter = new CanvasPainter(canvas, cooperative ? { cooperative: true } : undefined);
    painter.setPixelRatio(1);
    painter.setTransform(new AffineTransform());
    const flush = () => {
      let count = 0;
      while (frames.size) {
        if (++count > 1000) throw Error('endless frames');
        const batch = [...frames.values()];
        frames.clear();
        for (const cb of batch) cb(0);
      }
      return count;
    };
    return { painter, frames, contexts, flush };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps small frames synchronous and retains the old image until a large replacement completes', () => {
    const h = harness();
    h.painter.clear();
    h.painter.drawPoints([[[1.25, 2.75]]], { color: '#123456' });
    h.painter.finishFrame();
    expect(h.painter.frameComplete).toBe(true);
    expect(h.frames.size).toBe(0);
    const published = h.contexts[0].published.length;
    h.painter.clear();
    h.painter.drawPoints(
      Array.from({ length: 20_000 }, () => [[1.25, 2.75]]),
      { color: 'rgba(0,0,0,.5)' },
    );
    h.painter.finishFrame();
    expect(h.painter.frameComplete).toBe(false);
    expect(h.painter.frameRetained).toBe(true);
    expect(h.contexts[0].published).toHaveLength(published);
    expect(h.frames.size).toBe(1);
    expect(h.flush()).toBeGreaterThan(1);
    expect(h.painter.frameComplete).toBe(true);
    expect(h.contexts[0].published).toHaveLength(published + 1);
  });

  it.each([
    'points',
    'arcs',
    'polygons',
    'arrow-dot',
  ] as const)('preserves complete %s command ordering and fractional geometry across yields', (kind) => {
    const parts = Array.from(
      { length: 5000 },
      (_, i) =>
        [
          [(i % 80) + 0.25, 10.5],
          [(i % 80) + 0.75, 11.25],
          [(i % 80) + 0.25, 10.5],
        ] as [number, number][],
    );
    const arcs = {
      ...makeArrowArcs(parts),
      getVertexData: () => ({
        xx: Float64Array.from(parts.flatMap((part) => part.map(([x]) => x))),
        yy: Float64Array.from(parts.flatMap((part) => part.map(([, y]) => y))),
        nn: Uint32Array.from(parts.map((part) => part.length)),
        ii: Uint32Array.from(parts.map((_, i) => i * 3)),
        zz: null,
      }),
      getShapeIter(part: number[]) {
        return this.getArcIter(part[0]);
      },
    };
    const data = arcs.getVertexData();
    arcs.getVertexData = () => data;
    const draw = (painter: CanvasPainter) => {
      painter.clear();
      if (kind === 'points') painter.drawPoints(parts, { color: 'rgba(20,30,40,.5)' });
      else if (kind === 'arcs') painter.drawArcs(arcs, { color: 'rgba(20,30,40,.5)', width: 2 });
      else if (kind === 'arrow-dot')
        painter.drawArcs(
          arcs,
          { color: '#123456', width: 2, dashType: 'arrow-dot' },
          undefined,
          undefined,
          { shapes: parts.map((_, i) => [[i]]), cacheKey: 'test', geometryRevision: 1 },
        );
      else
        painter.drawPolygonFill(
          parts.map((_, i) => [[i]]),
          arcs,
          '#12345680',
          undefined,
          0.5,
        );
      painter.drawPoints([[[30.5, 40.25]]], { color: '#abcdef' });
      painter.finishFrame();
    };
    const sync = harness(false);
    draw(sync.painter);
    const expected = sync.contexts[0].commands;
    vi.restoreAllMocks();
    const async = harness();
    draw(async.painter);
    expect(async.painter.frameComplete).toBe(false);
    expect(async.contexts[0].published).toHaveLength(0);
    if (kind !== 'points')
      expect(async.contexts[1].commands.filter(([name]) => name === 'lineTo').length).toBeLessThan(
        expected.filter(([name]) => name === 'lineTo').length,
      );
    async.flush();
    expect(async.contexts[0].published[0]).toEqual(expected);
  });

  it.each([
    ['polygon', false],
    ['polygon', true],
    ['arrow', false],
    ['arrow', true],
  ] as const)('bounds one multipart %s feature including filtered=%s parts', (kind, filtered) => {
    const h = harness();
    const count = 10_000;
    const data = {
      xx: Float64Array.from({ length: count * 2 }, (_, i) => i % 2),
      yy: new Float64Array(count * 2),
      nn: new Uint32Array(count).fill(2),
      ii: Uint32Array.from({ length: count }, (_, i) => i * 2),
      zz: null,
    };
    let consumed = 0;
    const filter = () => {
      consumed++;
      return !filtered;
    };
    const arcs: ArcCollection = {
      size: () => count,
      getVertexData: () => data,
      getArcIter: () => {
        throw Error('use independent raw iterator');
      },
      getShapeIter: () => {
        throw Error('use independent raw iterator');
      },
    };
    h.painter.clear();
    if (kind === 'polygon')
      h.painter.drawPolygonFill(
        [Array.from({ length: count }, (_, i) => [i])],
        arcs,
        '#123456',
        filter,
      );
    else
      h.painter.drawArcs(arcs, { width: 1, dashType: 'arrow-dot' }, filter, undefined, {
        shapes: [[Array.from({ length: count }, (_, i) => i)]],
        cacheKey: 'many-short-arcs',
        geometryRevision: 1,
      });
    h.painter.finishFrame();
    expect(consumed).toBeGreaterThan(0);
    expect(consumed).toBeLessThan(count);
    expect(h.painter.frameComplete).toBe(false);
    h.flush();
    expect(consumed).toBe(count);
    expect(h.painter.frameComplete).toBe(true);
  });

  it.each([
    'cancel',
    'dispose',
    'replace',
  ] as const)('honors %s performed by a deferred pass error handler', (action) => {
    const h = harness();
    h.painter.clear();
    Reflect.set(h.contexts[1], 'drawImage', () => {
      throw Error('broken pass raster');
    });
    const report = vi.fn(() => {
      if (action === 'dispose') h.painter.dispose();
      else if (action === 'cancel') h.painter.cancelFrame();
      else {
        h.painter.clear();
        h.painter.drawPoints(
          Array.from({ length: 20_000 }, () => [[1, 2]]),
          { color: '#00ff00' },
        );
        h.painter.finishFrame();
      }
    });
    h.painter.setRenderPassErrorHandler(report);
    h.painter.drawRasterImage({} as CanvasImageSource, [0, 10, 10, 0]);
    h.painter.setRenderPassErrorHandler(null);
    h.painter.finishFrame();
    expect(report).toHaveBeenCalledOnce();
    expect(h.contexts[0].commands.filter(([name]) => name === 'drawImage')).toHaveLength(0);
    expect(h.contexts[0].published).toHaveLength(0);
    if (action === 'replace') {
      expect(h.painter.frameComplete).toBe(false);
      h.flush();
      expect(h.contexts[0].published).toHaveLength(1);
    } else {
      h.flush();
      expect(h.contexts[0].published).toHaveLength(0);
    }
  });

  it('skips commands after a deferred failure in the same pass while continuing unrelated layers', () => {
    const h = harness();
    h.painter.clear();
    Reflect.set(h.contexts[1], 'drawImage', () => {
      throw Error('broken pass raster');
    });
    const report = vi.fn();
    h.painter.setRenderPassErrorHandler(report);
    h.painter.drawRasterImage({} as CanvasImageSource, [0, 10, 10, 0]);
    h.painter.drawPoints([[[1, 2]]], { color: '#ff0000' });
    h.painter.setRenderPassErrorHandler(null);
    h.painter.drawPoints([[[3, 4]]], { color: '#00ff00' });
    h.painter.finishFrame();
    h.flush();
    expect(report).toHaveBeenCalledOnce();
    const colors = h.contexts[0].published[0]
      .filter(([operation, property]) => operation === 'set' && property === 'fillStyle')
      .map(([, , value]) => value);
    expect(colors).toEqual(['#00ff00']);
  });

  it('finishes many cheap batches synchronously when they fit the time budget', () => {
    const h = harness();
    vi.spyOn(performance, 'now').mockReturnValue(0);
    h.painter.clear();
    h.painter.drawPoints(
      Array.from({ length: 10_000 }, () => [[1, 2]]),
      { color: '#123456' },
    );
    h.painter.finishFrame();
    expect(h.painter.frameComplete).toBe(true);
    expect(h.frames.size).toBe(0);
  });

  it('yields within a single long path and restores captured LOD after every slice', () => {
    const h = harness();
    const count = 20_000;
    const data = {
      xx: Float64Array.from({ length: count }, (_, i) => i / 1000),
      yy: new Float64Array(count),
      nn: new Uint32Array([count]),
      ii: new Uint32Array([0]),
      zz: Float64Array.from({ length: count }, (_, i) => (i % 2 ? 0.5 : Infinity)),
    };
    let interval = 1;
    const arcs: ArcCollection = {
      size: () => 1,
      getVertexData: () => data,
      getRetainedInterval: () => interval,
      setRetainedInterval(value) {
        interval = value;
        return this;
      },
      getArcIter: () => {
        throw Error('shared iterator must not survive a yield');
      },
    };
    h.painter.clear();
    h.painter.drawArcs(arcs, { width: 1 });
    interval = 7;
    h.painter.finishFrame();
    expect(interval).toBe(7);
    expect(h.painter.frameComplete).toBe(false);
    expect(h.contexts[0].published).toHaveLength(0);
    h.flush();
    expect(interval).toBe(7);
    expect(h.contexts[0].published[0].filter(([name]) => name === 'lineTo')).toHaveLength(
      count / 2 - 1,
    );
  });

  it('defers outline collection and keeps shared arcs in forward orientation', () => {
    const h = harness();
    const arcs = makeArrowArcs([
      [
        [1, 2],
        [3, 4],
      ],
    ]) as unknown as ArcCollection;
    h.painter.clear();
    h.painter.drawOutlinePaths!([[[~0]], [[0]]], { width: 1 }, arcs);
    expect(arcs.getArcIter).toBeDefined();
    h.painter.finishFrame();
    h.flush();
    const commands = h.contexts[0].published[0];
    expect(commands.filter(([method]) => method === 'moveTo')).toEqual([['moveTo', 1, 2]]);
    expect(commands.filter(([method]) => method === 'lineTo')).toEqual([['lineTo', 3, 4]]);
  });

  it.each(['cancelFrame', 'dispose', 'resize'] as const)('does not publish after %s', (action) => {
    const h = harness();
    h.painter.clear();
    h.painter.drawPoints(
      Array.from({ length: 20_000 }, () => [[1, 2]]),
      {},
    );
    h.painter.finishFrame();
    expect(h.frames.size).toBe(1);
    if (action === 'resize') h.painter.resize(200, 200);
    else h.painter[action]();
    h.flush();
    expect(h.frames.size).toBe(0);
    expect(h.contexts[0].published).toHaveLength(0);
  });
});
