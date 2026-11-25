import { Err, okValue, type OpResult } from '../../../shared/op-result';
import { getDefaultMapshaperAdapter } from '../../../integrations/mapshaper/adapter';
import type { CheckGeometryOptions, GeometryCheckReport } from '../types';
import type { OpContext } from './_context';

export async function checkGeometry(
  ctx: OpContext,
  opts: CheckGeometryOptions,
): Promise<OpResult<GeometryCheckReport>> {
  const source = ctx.host._sources.get(opts.source);
  if (!source) return Err.notFound('source', opts.source);
  const dataset = source.getDataset();
  if (!dataset) return Err.notFound('source', opts.source);
  if (!dataset.arcs) {
    return okValue({ ok: true, intersections: [], intersectionCount: 0 });
  }

  const internalOpts: { tolerance?: number } = {};
  if (opts.tolerance !== undefined) internalOpts.tolerance = opts.tolerance;

  const raw = getDefaultMapshaperAdapter().findSegmentIntersections(dataset.arcs, internalOpts);
  const intersections = raw.map((r) => ({ x: r.x, y: r.y }));
  return okValue({
    ok: intersections.length === 0,
    intersections,
    intersectionCount: intersections.length,
  });
}
