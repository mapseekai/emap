import { CompositeCommand } from './commands/composite';
import { Err, OK, type OpResult } from '../../engine/map/op-result';
import type { EmapHostInternal } from '../../engine/map/emap-host';
import type { MapshaperDataset } from '../../shared/types/mapshaper-types';
import type { SelectionSnapshot } from '../../engine/map/selection';

type EditHost = Pick<EmapHostInternal, '_activeTransaction' | '_history'>;
const previews = new WeakMap<EditHost['_history'], Set<() => void>>();

export function canStartEdit(host: Pick<EditHost, '_activeTransaction'>): boolean {
  return host._activeTransaction?.isOpen !== false;
}

/** A gesture may preview and publish only between the same two transaction boundaries. */
export function getEditScope(host: EditHost) {
  const history = host._history;
  const transaction = host._activeTransaction;
  const callbacks = previews.get(history) ?? new Set<() => void>();
  previews.set(history, callbacks);
  return {
    get isOpen(): boolean {
      return (
        transaction?.isOpen !== false &&
        host._activeTransaction === transaction &&
        previews.get(history) === callbacks
      );
    },
    onClose(cancel: () => void): () => void {
      callbacks.add(cancel);
      return () => callbacks.delete(cancel);
    },
  };
}

/** Internal surface of a Transaction consumed by the host and op runner. */
export interface TransactionInternal {
  readonly isOpen: boolean;
  /** @internal */
  readonly _rollbackSignal?: AbortSignal;
  _captureFirstTouch(sourceId: string, before: MapshaperDataset): void;
  _trackOperation(operation: Promise<unknown>): void;
}

/**
 * Atomic multi-step edit unit. Stages every command pushed during its
 * lifetime; `commit()` collapses them into one history entry and
 * `rollback()` restores the dataset + selection to the state at
 * construction.
 *
 * Construct via `Emap.beginTransaction()` — direct construction is
 * supported for tests but bypasses the Emap host wiring.
 */
export class Transaction implements TransactionInternal {
  private readonly _host: EmapHostInternal;
  private readonly _datasetSnapshots = new globalThis.Map<string, MapshaperDataset>();
  private readonly _selectionSnapshot: SelectionSnapshot;
  private _closed = false;
  private readonly _rollbackController = new AbortController();

  private readonly _pendingOperations = new Set<Promise<unknown>>();

  /** @internal */
  get _rollbackSignal(): AbortSignal {
    return this._rollbackController.signal;
  }

  constructor(host: EmapHostInternal) {
    if (host._activeTransaction) {
      throw new Error('Transaction: another transaction is already active');
    }
    this._host = host;
    this._selectionSnapshot = host._selection.snapshot();
    host._history.beginCapture();
    host._activeTransaction = this;
    this._cancelEditPreviews();
  }

  /**
   * Internal — invoked by the runner the first time each source's
   * dataset is about to be swapped within this transaction. The dataset
   * passed here is the pre-op snapshot the runner already produced for
   * its own undo bookkeeping; we keep a reference so rollback can
   * restore the source to its true pre-transaction state regardless of
   * how many ops touched it later.
   */
  _captureFirstTouch(sourceId: string, before: MapshaperDataset): void {
    if (!this._datasetSnapshots.has(sourceId)) {
      this._datasetSnapshots.set(sourceId, before);
    }
  }

  _trackOperation(operation: Promise<unknown>): void {
    if (this._closed) throw new Error('Transaction: already committed or rolled back');
    this._pendingOperations.add(operation);
    const settle = () => this._pendingOperations.delete(operation);
    void operation.then(settle, settle);
  }

  /** True iff `commit()` / `rollback()` has not been called yet. */
  get isOpen(): boolean {
    return !this._closed;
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
    this._close();
    if (this._pendingOperations.size > 0) {
      await Promise.allSettled(this._pendingOperations);
    }
    this._host._activeTransaction = null;
    const cmds = this._host._history.endCapture();
    this._datasetSnapshots.clear();
    if (cmds.length === 0) {
      if (this._host._history.canUndo() || this._host._history.canRedo()) {
        this._host._fireHistoryChange();
      }
      return this._host._removed ? Err.hostRemoved() : OK;
    }
    const composite = new CompositeCommand(cmds, label);
    this._host._history.push(composite);
    this._host._fireHistoryChange();
    return this._host._removed ? Err.hostRemoved() : OK;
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
    this._close();
    this._rollback();
  }

  private _rollback(): void {
    this._host._activeTransaction = null;
    const cmds = this._host._history.endCapture();
    this._rollbackController.abort();
    for (let i = cmds.length - 1; i >= 0; i--) {
      try {
        cmds[i]!.undo();
      } catch (error) {
        console.error(
          `emap: rollback could not undo "${cmds[i]!.label}"; in-place state may be partially reverted`,
          error,
        );
      }
    }
    for (const [sourceId, before] of this._datasetSnapshots) {
      const source = this._host._sources.get(sourceId);
      if (source) source.setDataset(before);
    }
    this._datasetSnapshots.clear();
    const diff = this._host._selection.restore(this._selectionSnapshot);
    if (diff.changed) this._host._fireSelectionChange(diff);
    this._host._fireHistoryChange();
    this._host._scheduleRender();
  }

  private _cancelEditPreviews(): void {
    const history = this._host._history;
    const callbacks = previews.get(history);
    if (!callbacks) return;
    previews.delete(history);
    const failures: unknown[] = [];
    // Release nested previews in reverse registration order.
    for (const cancel of [...callbacks].reverse()) {
      try {
        cancel();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) {
      this._closed = true;
      this._rollback();
      throw new AggregateError(failures, 'Failed to release transaction edit previews');
    }
  }

  private _close(): void {
    if (this._closed) {
      throw new Error('Transaction: already committed or rolled back');
    }
    this._closed = true;
    this._cancelEditPreviews();
  }
}
