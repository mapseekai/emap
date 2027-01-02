// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { createPolygonDrawing } from '../../utils/drawn-polygon';
import { getDefaultMapshaperAdapter } from '../../../src/integrations/mapshaper/adapter';
import type { PathShape } from '../../../src/shared/types/mapshaper-types';
import { intersect } from '../../../src/integrations/duckdb/overlay/intersect';
import { union } from '../../../src/integrations/duckdb/overlay/union';
import { spatialFilter } from '../../../src/integrations/duckdb/selection/spatial-filter';

describe('DuckDB cancellation during geometry preparation', () => {
  it.each(['intersect', 'union', 'spatialFilter'] as const)(
    '%s preserves cancellation before converting a legacy wrong-winding mask',
    async (operation) => {
      const { draw, dataset } = await createPolygonDrawing();
      await draw([
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
      ]);
      const good = await dataset();
      const bad = getDefaultMapshaperAdapter().copyDataset(good);
      bad.layers[0]!.shapes![0] = (bad.layers[0]!.shapes![0] as PathShape).map((part) =>
        part
          .slice()
          .reverse()
          .map((id) => ~id),
      );
      const runtime = { ensureSpatial: vi.fn(), connect: vi.fn() };
      const inputBefore = structuredClone(good.layers[0].shapes);
      const maskBefore = structuredClone(bad.layers[0].shapes);
      const controller = new AbortController();
      const reason = new Error('cancel during CRS alignment');
      const pending =
        operation === 'intersect'
          ? intersect(good, bad, { signal: controller.signal }, runtime)
          : operation === 'union'
            ? union(good, bad, { signal: controller.signal }, runtime)
            : spatialFilter(
                good,
                bad,
                { predicate: 'intersects', signal: controller.signal },
                runtime,
              );
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
      expect(runtime.ensureSpatial).not.toHaveBeenCalled();
      expect(runtime.connect).not.toHaveBeenCalled();
      expect(good.layers[0].shapes).toEqual(inputBefore);
      expect(bad.layers[0].shapes).toEqual(maskBefore);
    },
  );
});
