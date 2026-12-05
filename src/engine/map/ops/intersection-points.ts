// mapshaper's CLI `-points intersections` flag is registered but its
// implementation is a debug-only timing benchmark; this op bypasses the
// CLI and uses `findSegmentIntersections` + `getIntersectionLayer`
// directly via the adapter. The resulting layer is one multi-point
// feature (mapshaper's `getIntersectionLayer` returns `shapes:
// [points]`). Pipe through `explodeLayer` for one feature per
// intersection.

import { Err, type OpResult } from '../../../shared/op-result';
import { getDefaultMapshaperAdapter } from '../../../integrations/mapshaper/adapter';
import type { IntersectionPointsLayerOptions } from '../types';
import type { OpContext } from './_context';
import { _runDatasetTransform } from './_runner';
import { resolveOperationLayer } from './_targets';

export function intersectionPointsLayer(
  ctx: OpContext,
  opts: IntersectionPointsLayerOptions,
): Promise<OpResult> {
  return _runDatasetTransform(
    ctx.host,
    opts.source,
    `Intersection points ${opts.target}`,
    'shape-count',
    (working) => {
      const selected = resolveOperationLayer(working, opts.target);
      if (!selected.ok) return selected;
      const targetLayer = selected.value;
      if (targetLayer.geometry_type !== 'polygon' && targetLayer.geometry_type !== 'polyline') {
        return Err.validation(
          'target',
          `expected polygon/polyline target, got ${targetLayer.geometry_type ?? 'unknown'}`,
        );
      }
      if (!working.arcs) return Err.validation('source', 'source has no arcs');

      const newName = opts.name?.trim() || `${targetLayer.name || 'layer'}-intersections`;
      if (working.layers.some((layer) => layer.name === newName)) {
        return Err.validation('name', `another layer already named '${newName}'`);
      }
      if (
        opts.tolerance !== undefined &&
        (typeof opts.tolerance !== 'number' ||
          !Number.isFinite(opts.tolerance) ||
          opts.tolerance <= 0)
      ) {
        return Err.validation('tolerance', 'must be a positive finite number');
      }

      const adapter = getDefaultMapshaperAdapter();
      const intersections = adapter.findSegmentIntersections(
        working.arcs,
        opts.tolerance === undefined ? {} : { tolerance: opts.tolerance },
      );
      const pointLayer = adapter.getIntersectionLayer(intersections, targetLayer, working.arcs);
      pointLayer.name = newName;
      working.layers.push(pointLayer);
    },
  );
}
