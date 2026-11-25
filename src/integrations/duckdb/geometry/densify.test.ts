import { describe, expect, it } from 'vitest';
import type { MapshaperDataset } from '../../../shared/types/mapshaper-types';
import { getDefaultMapshaperAdapter } from '../../mapshaper/adapter';
import { densify } from './densify';

function lineDataset(): MapshaperDataset {
  const adapter = getDefaultMapshaperAdapter();
  return {
    arcs: adapter.createArcCollection([
      { xx: Float64Array.of(10, 12), yy: Float64Array.of(4, 4) },
      { xx: Float64Array.of(0, 2), yy: Float64Array.of(0, 0) },
    ]),
    layers: [
      { name: 'other', geometry_type: 'polyline', shapes: [[[0]]] },
      { name: 'target', geometry_type: 'polyline', shapes: [[[~1]]] },
    ],
  };
}

describe('densify', () => {
  it('densifies the selected layer without changing unrelated arcs or the input', async () => {
    const dataset = lineDataset();
    const result = await densify(dataset, { layer: 'target', maxSegmentLength: 1 });

    expect(result.layers).toEqual([dataset.layers[1]]);
    expect(result.arcs?.getVertexData?.().xx).toEqual(Float64Array.of(10, 12, 0, 1, 2));
    expect(dataset.arcs?.getVertexData?.().xx).toEqual(Float64Array.of(10, 12, 0, 2));
  });

  it('densifies full-detail segments and keeps every vertex in unrelated arcs', async () => {
    const dataset = lineDataset();
    const thresholds = Float64Array.of(Infinity, 1, Infinity, Infinity, 1, Infinity);
    dataset.arcs = getDefaultMapshaperAdapter().createArcCollection([
      { xx: Float64Array.of(10, 11, 12), yy: Float64Array.of(4, 5, 4), zz: thresholds.slice(0, 3) },
      { xx: Float64Array.of(0, 1, 4), yy: Float64Array.of(0, 1, 0), zz: thresholds.slice(3) },
    ]);
    dataset.arcs.setRetainedInterval?.(2);

    const result = await densify(dataset, { layer: 'target', maxSegmentLength: 2 });

    expect(result.layers[0]?.shapes).toEqual([[[~1]]]);
    expect(result.arcs?.getVertexData?.()).toMatchObject({
      nn: Int32Array.of(3, 4),
      xx: Float64Array.of(10, 11, 12, 0, 1, 2.5, 4),
      yy: Float64Array.of(4, 5, 4, 0, 1, 0.5, 0),
    });
    expect(result.arcs?.getRetainedInterval?.()).toBe(0);
    expect(dataset.arcs.getRetainedInterval?.()).toBe(2);
    expect(dataset.arcs.getVertexData?.().zz).toEqual(thresholds);
  });

  it('rejects an already aborted operation with the caller reason', async () => {
    const reason = new DOMException('Cancelled', 'AbortError');
    await expect(
      densify(lineDataset(), { maxSegmentLength: 1, signal: AbortSignal.abort(reason) }),
    ).rejects.toBe(reason);
  });

  it('yields during a long expansion of a single segment so it can be cancelled', async () => {
    const controller = new AbortController();
    const reason = new DOMException('Cancelled', 'AbortError');
    const timer = setTimeout(() => controller.abort(reason), 0);
    try {
      await expect(
        densify(lineDataset(), {
          layer: 'target',
          maxSegmentLength: 0.00001,
          signal: controller.signal,
        }),
      ).rejects.toBe(reason);
    } finally {
      clearTimeout(timer);
    }
  });

  it('rejects output beyond the vertex budget', async () => {
    await expect(
      densify(lineDataset(), { layer: 'target', maxSegmentLength: 0.000001 }),
    ).rejects.toMatchObject({
      kind: 'validation',
      field: 'maxSegmentLength',
      message: expect.stringContaining('vertex budget'),
    });
  });
});
