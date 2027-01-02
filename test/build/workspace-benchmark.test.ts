import { describe, expect, it } from 'vitest';
import { compareRuns } from '../fixtures/workspace/comparison.mjs';

function samples() {
  return Array.from({ length: 5 }, (_, i) =>
    (i % 2 ? ['after', 'before'] : ['before', 'after']).map((side) => ({
      side,
      mode: 'viewer',
      renderer: 'webgl2',
      backend: 'webgl2',
      points: false,
      count: 100000,
      featureCount: 100000,
      bytes: 18631309,
      viewport: [960, 640],
      browser: 'same',
      dpr: 2,
      errors: [] as string[],
      closedBytes: null,
      colored: 6112,
      queries: 503,
      checksum: 25043101,
      beforeDataRequests: [] as string[],
      requests: [{ name: 'mapshaper-vendor.mjs' }],
      moduleMs: 2,
      readyMs: 10,
      importMs: 20,
      usableMs: 40,
      queryMs: 3,
      totalMs: side === 'before' ? 100 : 65,
    })),
  ).flat();
}

const compare = (rows: ReturnType<typeof samples>) => compareRuns(rows, 'viewer', 'webgl2', 5);

describe('paired production browser check', () => {
  it('expects the native table provider once after the point import, never at empty startup', () => {
    const runs = samples().map((sample) => ({
      ...sample,
      mode: 'headless',
      renderer: 'canvas2d',
      points: true,
      bytes: 12614995,
      queries: 5000,
      checksum: 249507500,
    }));
    const comparePoints = () => compareRuns(runs, 'headless', 'canvas2d', 5);
    expect(comparePoints().passed).toBe(true);
    runs[1].beforeDataRequests.push('mapshaper-vendor.mjs');
    expect(comparePoints).toThrow(/vendor/);
    runs[1].beforeDataRequests = [];
    runs[1].requests = [];
    expect(comparePoints).toThrow(/vendor/);
  });
  it('compares median total latency, keeping slow runs and pair-level wins', () => {
    const runs = samples();
    runs[1].totalMs = 104;
    const result = compare(runs);
    expect(result).toMatchObject({ passed: true, faster: 4 });
    expect(result.timings.totalMs.after.p95).toBe(104);
    expect(result.timings.totalMs.reduction).toBeCloseTo(0.35);
  });

  it('rejects faster timings if data, pixels, loading order or cleanup differ', () => {
    const mutations: Partial<ReturnType<typeof samples>[number]>[] = [
      { side: 'before' },
      { dpr: 1 },
      { browser: 'other' },
      { colored: 6100 },
      { backend: 'canvas2d' },
      { featureCount: 99999 },
      { queries: 502 },
      { checksum: 1 },
      { requests: [] },
      { beforeDataRequests: ['mapshaper-vendor.mjs'] },
      { errors: ['stale frame'] },
      { queryMs: Number.NaN },
      { totalMs: 31 },
    ];
    for (const mutation of mutations) {
      const rows = samples();
      Object.assign(rows[1], mutation);
      expect(() => compare(rows)).toThrow();
    }
    const live = samples();
    Reflect.deleteProperty(live[1], 'closedBytes');
    expect(() => compare(live)).toThrow(/Incomplete/);
    expect(() => compare(live.slice(1))).toThrow(/pairs/);
  });

  it.each([
    [97, true],
    [100, false],
    [101, false],
  ] as const)('requires a repeatable median improvement at %i ms', (ms, passed) => {
    const rows = samples();
    for (const row of rows) if (row.side === 'after') row.totalMs = ms;
    expect(compare(rows).passed).toBe(passed);
  });

  it('rejects a median improvement inside the observed variation', () => {
    const rows = samples();
    let index = 0;
    for (const row of rows) if (row.side === 'after') row.totalMs = [45, 46, 65, 99, 109][index++];
    expect(compare(rows)).toMatchObject({ passed: false, faster: 4 });
  });
});
