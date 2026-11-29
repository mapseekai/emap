import { CompositeCommand } from './commands/composite';
import { closeHistoryPreviews } from './edit-previews';
import { Err, OK, type OpResult } from '../../shared/op-result';
import type { EditHistory } from './edit-history';
import { runEditCommand } from './edit-command';
import type { MapshaperDataset } from '../../shared/types/mapshaper-types';
import type { SelectionDiff, SelectionSnapshot } from './selection-types';

export { getEditScope } from './edit-previews';

interface TransactionHost {
  readonly _removed: boolean;
  readonly _sources: ReadonlyMap<string, { setDataset(dataset: MapshaperDataset): void }>;
  readonly _history: EditHistory;
  readonly _selection: {
    snapshot(): SelectionSnapshot;
    restore(snapshot: SelectionSnapshot): SelectionDiff;
    diffFrom(snapshot: SelectionSnapshot): SelectionDiff;
  };
  _activeTransaction: TransactionInternal | null;
  _scheduleRender(): void;
  _fireHistoryChange(): void;
  _fireSelectionChange(diff: SelectionDiff): void;
}

export function canStartEdit(host: Pick<TransactionHost, '_activeTransaction'>): boolean {
  return host._activeTransaction?.isOpen !== false;
}

/** Internal surface of a Transaction consumed by the host and op runner. */
export interface TransactionInternal {
  readonly isOpen: boolean;
  /** @internal */
  readonly rollbackSignal?: AbortSignal;
  captureFirstTouch(sourceId: string, before: MapshaperDataset): void;
  trackOperation(operation: Promise<unknown>): void;
}

/**
 * An open edit transaction created by `Emap.beginTransaction()`.
 * Commit groups the captured edits into one undo entry. Rollback restores the
 * datasets and selection captured before the transaction.
 */
export interface Transaction {
  /** Whether the transaction can still accept edits. */
  readonly isOpen: boolean;
  /** Commit the captured edits as one history entry. */
  commit(label: string): Promise<OpResult>;
  /** Close the transaction and undo its captured edits. Failed undos emit one map error after cleanup. */
  rollback(): void;
}

/** @internal */
export function beginEditTransaction(
  host: TransactionHost,
  reportRollbackFailure: (error: AggregateError) => void = (error) => {
    console.error(error);
  },
): Transaction & TransactionInternal {
  return new EditTransaction(host, reportRollbackFailure);
}

class EditTransaction implements Transaction, TransactionInternal {
  private readonly datasetSnapshots = new globalThis.Map<string, MapshaperDataset>();
  private readonly selectionSnapshot: SelectionSnapshot;
  private closed = false;
  private readonly rollbackController = new AbortController();

  private readonly pendingOperations = new Set<Promise<unknown>>();

  /** @internal */
  get rollbackSignal(): AbortSignal {
    return this.rollbackController.signal;
  }

  constructor(
    private readonly host: TransactionHost,
    private readonly reportRollbackFailure: (error: AggregateError) => void,
  ) {
    if (host._activeTransaction) {
      throw new Error('Transaction: another transaction is already active');
    }
    this.selectionSnapshot = host._selection.snapshot();
    host._history.beginCapture();
    host._activeTransaction = this;
    this.cancelEditPreviews();
  }

  /**
   * Internal — invoked by the runner the first time each source's
   * dataset is about to be swapped within this transaction. The dataset
   * passed here is the pre-op snapshot the runner already produced for
   * its own undo bookkeeping; we keep a reference so rollback can
   * restore the source to its true pre-transaction state regardless of
   * how many ops touched it later.
   */
  captureFirstTouch(sourceId: string, before: MapshaperDataset): void {
    if (!this.datasetSnapshots.has(sourceId)) {
      this.datasetSnapshots.set(sourceId, before);
    }
  }

  trackOperation(operation: Promise<unknown>): void {
    if (this.closed) throw new Error('Transaction: already committed or rolled back');
    this.pendingOperations.add(operation);
    const settle = () => this.pendingOperations.delete(operation);
    void operation.then(settle, settle);
  }

  /** True iff `commit()` / `rollback()` has not been called yet. */
  get isOpen(): boolean {
    return !this.closed;
  }

  /**
   * Drain the capture buffer, push a single `CompositeCommand` wrapping
   * every staged child to the undo stack (no-op if nothing was staged),
   * and close the transaction. Returns `OK` on success or
   * `Err.hostRemoved()` if the host was torn down mid-transaction.
   *
   * The composite's children are NOT re-executed — their effects were
   * applied as each child was originally captured.
   */
  async commit(label: string): Promise<OpResult> {
    this.close();
    if (this.pendingOperations.size > 0) {
      await Promise.allSettled(this.pendingOperations);
    }
    this.host._activeTransaction = null;
    const cmds = this.host._history.endCapture();
    this.datasetSnapshots.clear();
    if (cmds.length === 0) {
      if (this.host._history.canUndo() || this.host._history.canRedo()) {
        this.host._fireHistoryChange();
      }
      return this.host._removed ? Err.hostRemoved() : OK;
    }
    const composite = new CompositeCommand(cmds, label);
    this.host._history.push(composite);
    this.host._fireHistoryChange();
    return this.host._removed ? Err.hostRemoved() : OK;
  }

  /**
   * Reverse-undo every staged command, restore each touched source's
   * dataset to its pre-transaction snapshot, restore the selection, and
   * close the transaction. Fires `selectionchange`, `historychange`, and
   * schedules a render.
   *
   * Idempotent only in the sense that calling it twice throws — once
   * the transaction is closed it cannot be re-used.
   */
  rollback(): void {
    this.close();
    this.rollbackEdits();
  }

  private rollbackEdits(): void {
    const selectionBeforeRollback = this.host._selection.snapshot();
    this.host._activeTransaction = null;
    const commands = this.host._history.endCapture();
    this.rollbackController.abort();
    const failures: Array<{ label: string | undefined; error: unknown }> = [];
    for (const command of commands.reverse()) {
      try {
        runEditCommand(command, 'undo');
      } catch (error) {
        failures.push({ label: command.label, error });
      }
    }
    for (const [sourceId, before] of this.datasetSnapshots) {
      const source = this.host._sources.get(sourceId);
      if (source) source.setDataset(before);
    }
    this.datasetSnapshots.clear();
    this.host._selection.restore(this.selectionSnapshot);
    const diff = this.host._selection.diffFrom(selectionBeforeRollback);
    if (diff.changed) this.host._fireSelectionChange(diff);
    this.host._fireHistoryChange();
    this.host._scheduleRender();
    if (failures.length > 0) {
      const labels = failures.map(({ label }) => `"${label ?? 'unlabeled command'}"`).join(', ');
      this.reportRollbackFailure(
        new AggregateError(
          failures.map(({ error }) => error),
          `emap: rollback could not undo ${labels}; in-place state may be partially reverted`,
        ),
      );
    }
  }

  private cancelEditPreviews(): void {
    try {
      closeHistoryPreviews(this.host._history);
    } catch (error) {
      this.closed = true;
      this.rollbackEdits();
      throw error;
    }
  }

  private close(): void {
    if (this.closed) {
      throw new Error('Transaction: already committed or rolled back');
    }
    this.closed = true;
    this.cancelEditPreviews();
  }
}
