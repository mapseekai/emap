import { describe, it, expect, vi } from 'vitest';
import { Viewport } from './viewport';
import { Bounds } from './bounds';

function vp(): Viewport {
  const v = new Viewport();
  v.updateSize(800, 600);
  v.setExtent(new Bounds(0, 0, 100, 100));
  return v;
}

describe('Viewport camera-state primitives', () => {
  it('creates a finite transform for a zero-area extent', () => {
    const v = new Viewport();
    v.updateSize(800, 600);
    v.setExtent(new Bounds(5, 7, 5, 7));

    const t = v.transform;
    expect(Number.isFinite(t.mx)).toBe(true);
    expect(Number.isFinite(t.my)).toBe(true);
    expect(Number.isFinite(t.bx)).toBe(true);
    expect(Number.isFinite(t.by)).toBe(true);
    const projected = v.project(5, 7);
    expect(projected[0]).toBeCloseTo(400);
    expect(projected[1]).toBeCloseTo(300);
  });

  it.each([
    [1150, 637, 116, 37.44, 118.56, 40],
    [643, 481, -122.52, 37.77, -122.41, 37.8],
    [1201, 800, 12930291.34, 4792132.37, 12931645.24, 4794955.7],
  ])(
    'restores the same sampling grid after fitting and zooming a %d by %d view',
    (width, height, left, bottom, right, top) => {
      const view = new Viewport();
      view.updateSize(width, height);
      view.setExtent(new Bounds(left, bottom, right, top));
      const initial = view.getViewBounds();
      const { center, scale } = view.getCameraState();
      for (const factor of [2, 16, 1]) view.applyCameraState(center, scale * factor);
      expect(view.getViewBounds()).toEqual(initial);
      expect(view.transform.my).toBe(-view.transform.mx);
    },
  );

  it('getCameraState returns center (data coords) + positive scale', () => {
    const v = vp();
    const s = v.getCameraState();
    expect(s.scale).toBeGreaterThan(0);
    expect(s.center).toHaveLength(2);
    expect(Number.isFinite(s.center[0])).toBe(true);
    expect(Number.isFinite(s.center[1])).toBe(true);
  });
  it('applyCameraState then getCameraState round-trips center+scale', () => {
    const v = vp();
    v.applyCameraState([42, 17], 3);
    const s = v.getCameraState();
    expect(s.center[0]).toBeCloseTo(42, 6);
    expect(s.center[1]).toBeCloseTo(17, 6);
    expect(s.scale).toBeCloseTo(3, 9);
  });
  it('applyCameraState centers the data point at the viewport middle', () => {
    const v = vp();
    v.applyCameraState([10, 20], 2);
    const t = v.transform;
    const [px, py] = t.project(10, 20);
    expect(px).toBeCloseTo(400, 6);
    expect(py).toBeCloseTo(300, 6);
  });
});

describe('Viewport Web Mercator constraints', () => {
  const maxY = 6378137 * Math.PI;

  it('uses the canonical EPSG:3857 world Y limit', () => {
    const v = new Viewport();
    v.updateSize(800, 600);
    v.setCRS('EPSG:3857');
    v.setExtent(new Bounds(-maxY, -maxY, maxY, maxY));
    v.applyCameraState([0, maxY * 2], 1);

    expect(v.getCameraState().center[1]).toBeCloseTo(maxY - 300, 6);
  });

  it('derives the minimum Web Mercator scale from the canonical world height', () => {
    const v = new Viewport();
    v.updateSize(800, 600);
    v.setCRS('EPSG:3857');
    v.setExtent(new Bounds(-maxY, -maxY, maxY, maxY));
    v.applyCameraState([0, 0], 1e-12);

    expect(v.getCameraState().scale).toBeCloseTo(600 / (maxY * 2), 12);
  });
});

describe('Viewport arc filtering', () => {
  it('scales tiny-arc filtering with geometry LOD tolerance and preserves viewport culling when off', () => {
    const v = vp();
    const arcs = {
      arcIsSmaller: vi.fn((_id: number, min: number) => min > 0),
      arcIntersectsBBox: (id: number) => id === 0,
    };
    v.geometryLodTolerance = 2;
    expect(v.getArcFilter(arcs)(0)).toBe(false);
    expect(arcs.arcIsSmaller.mock.calls[0][1]).toBeCloseTo((0.35 * 4) / Math.abs(v.transform.mx));
    v.geometryLodTolerance = 0;
    expect(v.getArcFilter(arcs)(0)).toBe(true);
    expect(v.getArcFilter(arcs)(1)).toBe(false);
    expect(arcs.arcIsSmaller).toHaveBeenCalledOnce();
  });
  it('filters tiny arcs near full extent when LOD is enabled', () => {
    const v = vp();
    v.geometryLodTolerance = 0.5;
    let smallerCalls = 0;
    let bboxCalls = 0;
    const filter = v.getArcFilter({
      arcIsSmaller: () => {
        smallerCalls++;
        return true;
      },
      arcIntersectsBBox: () => {
        bboxCalls++;
        return false;
      },
    });

    expect(filter(0)).toBe(false);
    expect(smallerCalls).toBe(1);
    expect(bboxCalls).toBe(0);
  });

  it('still applies viewport bbox filtering near full extent', () => {
    const v = vp();
    let bboxCalls = 0;
    const filter = v.getArcFilter({
      arcIsSmaller: () => false,
      arcIntersectsBBox: () => {
        bboxCalls++;
        return false;
      },
    });

    expect(filter(0)).toBe(false);
    expect(bboxCalls).toBe(1);
  });

  it('uses the 0.35 pixel path-length threshold once zoomed in with LOD enabled', () => {
    const v = vp();
    v.geometryLodTolerance = 0.5;
    v.applyCameraState([50, 50], Math.abs(v.transform.mx) * 2);
    let minLen = 0;
    const filter = v.getArcFilter({
      arcIsSmaller: (_i, value) => {
        minLen = value;
        return false;
      },
    });

    expect(filter(0)).toBe(true);
    expect(minLen).toBeCloseTo((1 / Math.abs(v.transform.mx)) * 0.35, 12);
  });
});
