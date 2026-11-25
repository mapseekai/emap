import type { EditCommand } from '../edit-command';
import type { MapshaperDataset } from '../../../shared/types/mapshaper-types';
import { asMutableTopologySource, type TopologySource } from '../../source/source';

export interface DatasetReplaceCommandOptions {
  /**
   * The source whose dataset is being swapped.
   *
   * The command trusts the caller to supply datasets already normalized to
   * the source owner's CRS; it does not perform map ownership or CRS checks.
   */
  source: TopologySource;
  /** Snapshot of the dataset BEFORE the operation. Restored by undo. */
  before: MapshaperDataset;
  /** Reference to the dataset AFTER the operation. Restored by redo. */
  after: MapshaperDataset;
  /** Human-readable label, surfaced via `historychange`. */
  label: string;
}

/** Undo restores the original dataset object, including earlier commands' live references. */
export class DatasetSwapCommand implements EditCommand {
  readonly label: string;

  constructor(private readonly opts: DatasetReplaceCommandOptions) {
    this.label = opts.label;
  }

  do(): void {
    asMutableTopologySource(this.opts.source).setDataset(this.opts.after, false);
  }

  undo(): void {
    asMutableTopologySource(this.opts.source).setDataset(this.opts.before, false);
  }

  publish(): void {
    this.opts.source.fire?.('data', { reason: 'replace' });
  }
}

/**
 * Replace a whole dataset and mark earlier undo entries as stale.
 * Undo restores `before`, and redo reinstalls `after`.
 *
 * @remarks
 * This low-level command expects both datasets to use the owning map's CRS.
 * Prefer `map.ops.*` for map-managed operations and `map.reproject()` for CRS changes.
 */
export class DatasetReplaceCommand extends DatasetSwapCommand {
  readonly invalidatesPriorCommands = true;
}
