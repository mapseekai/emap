import type { SplitSharedNodePlan } from '../../../domain/edit/commands/split-shared-node';
import { SplitSharedArcsCommand } from './split-shared-arcs';

/**
 * Undoable command that applies a {@link SplitSharedNodePlan}.
 *
 * Executing the command duplicates topology shared with other features;
 * undo restores the original arc collection and feature shapes.
 */
export class SplitSharedNodeCommand extends SplitSharedArcsCommand {
  override readonly label = 'Split shared node';

  constructor(readonly plan: SplitSharedNodePlan) {
    super(plan);
  }
}
