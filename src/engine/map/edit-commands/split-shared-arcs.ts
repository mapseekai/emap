import { ArcTopologyPatchCommand } from '../../../domain/edit/commands/arc-topology-patch';
import type { SplitSharedArcsCommandOptions } from '../../../domain/edit/commands/split-shared-arcs';
import { getDefaultMapshaperAdapter } from '../../../integrations/mapshaper/adapter';

/**
 * Duplicate "shared" arcs (arcs referenced by both selected and unselected
 * features) so a subsequent translate / rotate / scale on the selection no
 * longer drags unselected neighbours along by their shared boundary.
 *
 * Topology stays valid: unselected features keep their original arc ids,
 * selected features get rewritten to point at the duplicates.
 *
 * Undo restores every rewritten shape to its captured pre-split state and
 * truncates the appended arcs off the `ArcCollection`. Redo re-appends and
 * re-rewrites. Both directions go through `arcs.updateVertexData` so the
 * collection's bounds and indices stay coherent.
 */
export class SplitSharedArcsCommand extends ArcTopologyPatchCommand {
  constructor(opts: SplitSharedArcsCommandOptions) {
    super(
      {
        ...opts,
        shapePatches: opts.remaps.map(({ layer, featureId, originalShape, newShape }) => ({
          layer,
          featureId,
          before: originalShape,
          after: newShape,
        })),
      },
      'SplitSharedArcsCommand',
      `Split ${opts.appendedArcs.length} shared arc${opts.appendedArcs.length === 1 ? '' : 's'}`,
      getDefaultMapshaperAdapter,
    );
  }
}
