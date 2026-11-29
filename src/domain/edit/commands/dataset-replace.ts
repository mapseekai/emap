import { attemptEdit, type EditCommand } from '../edit-command';
import type { MapshaperDataset } from '../../../shared/types/mapshaper-types';
import type { MutableTopologySource, TopologySource } from '../../source/source';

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
    this.swap(this.opts.after, this.opts.before);
  }

  undo(): void {
    this.swap(this.opts.before, this.opts.after);
  }

  private swap(next: MapshaperDataset, previous: MapshaperDataset): void {
    const source: TopologySource & { setDataset?: MutableTopologySource['setDataset'] } =
      this.opts.source;
    const { setDataset } = source;
    if (typeof setDataset !== 'function') {
      throw new TypeError('Dataset replacement requires a source with setDataset');
    }

    attemptEdit((onFailure) => {
      onFailure(() => setDataset.call(source, previous, false));
      setDataset.call(source, next, false);
    });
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
