import type { PolygonsOptions } from '../types';
import { defineLayerOp } from './_define';

export const polygonsLayer = defineLayerOp<PolygonsOptions>({
  name: 'polygonsLayer',
  command: 'polygons',
  geometry: 'polyline',
  label: (o) => `Polygons ${o.target}`,
  options: (o) => {
    const polyOpts: Record<string, unknown> = {};
    if (typeof o.gapTolerance === 'number' && o.gapTolerance > 0) {
      polyOpts.gap_tolerance = String(o.gapTolerance);
    }
    if (o.fromRings) polyOpts.from_rings = true;
    return polyOpts;
  },
});
