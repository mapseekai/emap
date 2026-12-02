import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { DisplayArcs } from './display-arcs';
import {
  setDefaultMapshaperAdapter,
  getDefaultMapshaperAdapter,
  prepareDisplayLod,
  type MapshaperAdapter,
} from '../../integrations/mapshaper/adapter';
import type { ArcCollection } from '../../shared/types/mapshaper-types';

const displayLod = { getAdapter: getDefaultMapshaperAdapter, prepare: prepareDisplayLod };

function makeMockArcs(pointCount: number, opts?: { hasZZ?: boolean }) {
  const _zz = opts?.hasZZ === false ? null : new Float64Array(pointCount);
  let retainedInterval = 0;
  const arcs: any = {
    size: () => 1,
    getPointCount: () => pointCount,
    getVertexData: () => ({
      zz: _zz,
      xx: new Float64Array(pointCount),
      yy: new Float64Array(pointCount),
    }),
    getRetainedInterval: () => retainedInterval,
    setRetainedInterval: (v: number) => {
      retainedInterval = v;
      return arcs;
    },
    getThresholdByPct: () => 0.5,
    getFilteredCopy: () => ({ size: () => 1, isFilteredCopy: true }) as any,
  };
  return arcs as ArcCollection & { isFilteredCopy?: boolean };
}

function makeMockAdapter(): MapshaperAdapter {
  return {
    getAvgSegment: vi.fn(() => 1.0),
    simplifyArcsFast: vi.fn(
      (_arcs: any) => ({ size: () => 1, isFilteredCopy: true, fromFastPath: true }) as any,
    ),
  } as unknown as MapshaperAdapter;
}

describe('DisplayArcs lifecycle', () => {
  beforeEach(() => {
    setDefaultMapshaperAdapter(makeMockAdapter());
  });
  afterEach(() => {
    setDefaultMapshaperAdapter(null);
  });

  it('small dataset (<500k points) does not build a filtered copy at construction', () => {
    const arcs = makeMockArcs(1000);
    const da = new DisplayArcs(arcs, displayLod);
    expect(da.hasLOD()).toBe(false);
    expect(da.getArcs()).toBe(arcs);
  });

  it('keeps large datasets at source detail at any zoom until LOD is requested', () => {
    const arcs = makeMockArcs(600_000);
    const da = new DisplayArcs(arcs, displayLod);
    expect(da.getScaledArcs(0.001)).toBe(arcs);
    expect(da.getScaledArcs(100)).toBe(arcs);
    expect(da.hasLOD()).toBe(false);
    expect(da.getScaledArcs(100, 0.5)).not.toBe(arcs);
  });

  it('getScaledArcs returns unfiltered when no LOD copy exists', () => {
    const arcs = makeMockArcs(1000);
    const da = new DisplayArcs(arcs, displayLod);
    expect(da.getScaledArcs(0.001)).toBe(arcs);
    expect(da.getScaledArcs(100)).toBe(arcs);
  });

  it('getScaledArcs returns unfiltered when zoomed in (small unitsPerPixel)', () => {
    const arcs = makeMockArcs(600_000);
    const da = new DisplayArcs(arcs, displayLod);
    expect(da.getScaledArcs(0.001, 0.5)).toBe(arcs);
  });

  it('getScaledArcs returns filtered when zoomed out (large unitsPerPixel)', () => {
    const arcs = makeMockArcs(600_000);
    const da = new DisplayArcs(arcs, displayLod);
    const result = da.getScaledArcs(100, 0.5);
    expect(result).not.toBe(arcs);
    expect((result as any).isFilteredCopy).toBe(true);
  });

  it('scales the LOD switch with the requested pixel tolerance and permits full detail', () => {
    const arcs = makeMockArcs(600_000);
    const da = new DisplayArcs(arcs, displayLod);
    expect(da.getScaledArcs(1, 0.5)).toBe(arcs);
    expect(da.getScaledArcs(1, 2)).not.toBe(arcs);
    expect(da.getScaledArcs(100, 0)).toBe(arcs);
    expect(da.getScaledArcs(100, 0.001)).toBe(arcs);
    expect(da.getScaledArcs(100, 0.5)).not.toBe(arcs);
  });
});

describe('cooperative display LOD', () => {
  function largeArcs(thresholds: boolean) {
    const count = 500_001;
    const xx = Float64Array.from({ length: count }, (_, i) => i);
    const yy = Float64Array.from({ length: count }, (_, i) => Math.sin(i / 100));
    const arcs = getDefaultMapshaperAdapter().createArcCollection([{ xx, yy }]);
    if (thresholds) {
      const zz = Float64Array.from({ length: count }, (_, i) => i % 100);
      zz[0] = zz[count - 1] = Infinity;
      arcs.setThresholds!(zz);
      arcs.setRetainedInterval!(2);
    }
    return arcs;
  }
  for (const thresholds of [false, true])
    it(`prepares the same LOD as mapshaper after opt-in without blocking the first draw (ZZ=${thresholds})`, async () => {
      const arcs = largeArcs(thresholds),
        ready = vi.fn();
      const expected = new DisplayArcs(arcs, displayLod).getScaledArcs(100, 0.5);
      const actual = new DisplayArcs(arcs, displayLod, ready);
      expect(actual.hasLOD()).toBe(false);
      expect(actual.getScaledArcs(100, 0.5) === arcs).toBe(true);
      let ticks = 0;
      const timer = setInterval(() => ticks++, 0);
      try {
        await actual.ready;
      } finally {
        clearInterval(timer);
      }
      expect(ticks).toBeGreaterThan(1);
      expect(ready).toHaveBeenCalledOnce();
      expect(actual.getScaledArcs(100, 0.5).getVertexData!()).toMatchObject(
        expected.getVertexData!(),
      );
      expect(actual.getScaledArcs(100, 0)).toBe(arcs);
      expect(arcs.getRetainedInterval!()).toBe(thresholds ? 2 : 0);
      actual.dispose();
    });
  it('does not publish a cancelled preparation after an edit or source replacement', async () => {
    const arcs = largeArcs(false),
      ready = vi.fn();
    const actual = new DisplayArcs(arcs, displayLod, ready);
    actual.getScaledArcs(100, 0.5);
    const initial = actual.ready;
    actual.markDirty();
    arcs.getVertexData!().xx[0] = -100;
    expect(actual.getScaledArcs(100, 0.5) === arcs).toBe(true);
    await initial;
    await actual.ready;
    expect(ready).toHaveBeenCalledOnce();
    expect(actual.getScaledArcs(100, 0.5).getVertexData!().xx[0]).toBe(-100);
    actual.markDirty();
    actual.getScaledArcs(100, 0.5);
    actual.dispose();
    await actual.ready;
    expect(ready).toHaveBeenCalledOnce();
  });

  it('prepares new detail at the current scale after coordinates reduce segment lengths', async () => {
    const arcs = largeArcs(false);
    const ready = vi.fn();
    const display = new DisplayArcs(arcs, displayLod, ready);
    try {
      display.getScaledArcs(100, 0.5);
      await display.ready;
      expect(display.getScaledArcs(100, 0.5)).not.toBe(arcs);
      expect(display.getScaledArcs(2, 0.5)).toBe(arcs);
      const { xx, yy } = arcs.getVertexData!();
      for (let i = 0; i < xx.length; i++) {
        xx[i] /= 10;
        yy[i] /= 10;
      }
      display.markDirty();
      expect(display.getScaledArcs(2, 0.5)).toBe(arcs);
      await display.ready;
      expect(display.getScaledArcs(2, 0.5)).not.toBe(arcs);
      expect(ready).toHaveBeenCalledTimes(2);
    } finally {
      display.dispose();
    }
  });
});

describe('DisplayArcs.markDirty', () => {
  beforeEach(() => {
    setDefaultMapshaperAdapter(makeMockAdapter());
  });
  afterEach(() => {
    setDefaultMapshaperAdapter(null);
  });

  it('on a small dataset, markDirty is a no-op (no rebuild)', () => {
    const arcs = makeMockArcs(1000);
    const da = new DisplayArcs(arcs, displayLod);
    da.markDirty();
    expect(da.getScaledArcs(0.001, 0.5)).toBe(arcs);
    expect(da.hasLOD()).toBe(false);
  });

  it('on a large dataset zoomed-in, markDirty defers the rebuild', () => {
    const arcs = makeMockArcs(600_000);
    const getFilteredCopy = vi.spyOn(arcs, 'getFilteredCopy');
    const da = new DisplayArcs(arcs, displayLod);
    da.getScaledArcs(100, 0.5);
    expect(getFilteredCopy).toHaveBeenCalledOnce();
    da.markDirty();
    expect(da.getScaledArcs(0.001, 0.5)).toBe(arcs);
    expect(getFilteredCopy).toHaveBeenCalledOnce();
    da.getScaledArcs(100, 0.5);
    expect(getFilteredCopy).toHaveBeenCalledTimes(2);
  });

  it('on a large dataset, markDirty + zoomed-out request triggers a rebuild', () => {
    const arcs = makeMockArcs(600_000);
    const da = new DisplayArcs(arcs, displayLod);
    const first = da.getScaledArcs(100, 0.5);
    da.markDirty();
    const second = da.getScaledArcs(100, 0.5);
    expect(first).not.toBe(second);
  });
});

describe('DisplayArcs ZZ-vs-fallback path', () => {
  beforeEach(() => {
    setDefaultMapshaperAdapter(makeMockAdapter());
  });
  afterEach(() => {
    setDefaultMapshaperAdapter(null);
  });

  it('uses the ZZ threshold path when vertexData.zz is present', () => {
    const arcs = makeMockArcs(600_000, { hasZZ: true });
    const da = new DisplayArcs(arcs, displayLod);
    const filtered = da.getScaledArcs(100, 0.5);
    expect((filtered as any).fromFastPath).toBeUndefined();
    expect((filtered as any).isFilteredCopy).toBe(true);
  });

  it('falls back to adapter.simplifyArcsFast when zz is missing', () => {
    const arcs = makeMockArcs(600_000, { hasZZ: false });
    const da = new DisplayArcs(arcs, displayLod);
    const filtered = da.getScaledArcs(100, 0.5);
    expect((filtered as any).fromFastPath).toBe(true);
  });
});
