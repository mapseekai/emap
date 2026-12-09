import { expect, it } from 'vitest';
import { AffineTransform } from '../../domain/geo/transform';
import { getDefaultMapshaperAdapter } from '../../integrations/mapshaper/adapter';
import { VertexDragRegion } from './vertex-drag-region';

const makeArcs = (parts: number[][][]) =>
  getDefaultMapshaperAdapter().createArcCollection(
    parts.map((points) => ({
      xx: Float64Array.from(points, (p) => p[0]),
      yy: Float64Array.from(points, (p) => p[1]),
    })),
  );
const covers = (r: readonly number[], x: number, y: number) =>
  x >= r[0] && x < r[2] && y >= r[1] && y < r[3];

it('covers both swept shared edges but not the unchanged interior, at fractional DPR', () => {
  const arcs = makeArcs([
    [
      [100, 500],
      [100, 100],
    ],
    [
      [100, 100],
      [700, 100],
    ],
  ]);
  const region = new VertexDragRegion();
  const view = new AffineTransform(),
    dpr = 1.25;
  region.include('draw', arcs, [1, 2], [75, 90]);
  const rects = region.damage(view, dpr, 1000, 750, 2)!;
  expect(rects.every((r) => r.every(Number.isInteger))).toBe(true);
  for (const [x, y] of [
    [95, 300],
    [350, 97],
    [101, 495],
    [689, 101],
  ])
    expect(rects.some((r) => covers(r, x * dpr, y * dpr))).toBe(true);
  expect(rects.some((r) => covers(r, 400 * dpr, 300 * dpr))).toBe(false);
  region.include('draw', arcs, [1, 2], [100, 100]);
  expect(region.damage(view, dpr, 1000, 750, 2)).toEqual([]);
});

it('does not expand a thin diagonal sweep to its rectangular envelope when both ends move', () => {
  const arcs = makeArcs([
    [
      [10, 10],
      [700, 500],
    ],
  ]);
  const region = new VertexDragRegion();
  region.include('s', arcs, [0], [15, 30]);
  region.include('s', arcs, [1], [690, 525]);
  const rects = region.damage(new AffineTransform(), 1, 800, 600, 3)!;
  for (let i = 0; i <= 100; i++) {
    const t = i / 100;
    const a = [10 + 690 * t, 10 + 490 * t],
      b = [15 + 675 * t, 30 + 495 * t];
    for (const k of [0, 0.5, 1])
      expect(
        rects.some((r) => covers(r, a[0] * (1 - k) + b[0] * k, a[1] * (1 - k) + b[1] * k)),
      ).toBe(true);
  }
  expect(rects.some((r) => covers(r, 600, 50))).toBe(false);
});

it('retains original spatial-index hits for a batch moving a feature in from offscreen', () => {
  const arcs = makeArcs([
    [
      [-20, 40],
      [-10, 40],
    ],
  ]);
  const region = new VertexDragRegion();
  region.include('s', arcs, [0], [10, 40]);
  region.include('s', arcs, [1], [20, 40]);
  expect([...region.offscreenOrigins(arcs, new AffineTransform(), 100, 100)]).toEqual([
    [-20, 40, -20, 40],
    [-10, 40, -10, 40],
  ]);
});
