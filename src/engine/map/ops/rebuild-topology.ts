import { OK, type OpResult } from '../../../shared/op-result';
import { getDefaultMapshaperAdapter } from '../../../integrations/mapshaper/adapter';
import type { RebuildTopologyOptions } from '../types';
import type { OpContext } from './_context';
import { _runDatasetTransform } from './_runner';

export function rebuildTopology(ctx: OpContext, opts: RebuildTopologyOptions): Promise<OpResult> {
  return _runDatasetTransform(
    ctx.host,
    opts.source,
    'Rebuild topology',
    'topology-only',
    (working) => {
      if (!working.arcs) return OK;
      getDefaultMapshaperAdapter().addIntersectionCuts(working, {
        snap_interval: opts.snapInterval,
        no_snap: opts.noSnap,
        rebuild_topology: opts.rebuildTopology,
      });
    },
  );
}
