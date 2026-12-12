import { EventDispatcher } from '../../core/events';
import type { EditCommand } from '../../../domain/edit/edit-command';
import { ReprojectMapCommand } from '../../../domain/edit/commands/reproject-map';
import type { HistoryStateSnapshot } from '../../../domain/edit/edit-history';
import {
  beginEditTransaction,
  canStartEdit,
  type Transaction,
} from '../../../domain/edit/transaction';
import { suspendSourcePreviews } from '../../../domain/edit/edit-previews';
import type { EmapHostInternal } from '../../map/emap-host';
import type { CacheContract as WorkspaceCache } from '../../../runtime/services/contracts/cache';
import type { DocumentContract as WorkspaceDocument } from '../../../runtime/services/contracts/document';
import type { RenderSignalsContract as RenderSignals } from '../../../runtime/services/contracts/signals';

interface Dependencies {
  cache: Pick<WorkspaceCache, '_invalidateAllShapeCaches'>;
  document: Pick<WorkspaceDocument, '_history' | '_removed'>;
  events: EventDispatcher;
  host: EmapHostInternal;
  signal: AbortSignal;
  signals: RenderSignals;
}

export class HistoryServiceImpl {
  _clearHistory(): void {
    const history = this.deps.document._history.snapshot();
    if (history.canUndo || history.canRedo) {
      this.deps.document._history.clear();
      this._fireHistoryChange();
    }
  }

  public pushCommand(cmd: EditCommand): void {
    if (!canStartEdit(this.deps.host)) throw new Error('Transaction: commit is in progress');
    this.deps.document._history.push(cmd);
    this._fireHistoryChange();
  }

  public undo(): boolean {
    return this.replay('undo');
  }

  public redo(): boolean {
    return this.replay('redo');
  }

  private replay(action: 'undo' | 'redo'): boolean {
    const history = this.deps.document._history;
    if (!(action === 'undo' ? history.canUndo() : history.canRedo())) return false;
    const resume = suspendSourcePreviews(this.deps.host._sources.values());
    try {
      const cmd = history[action]();
      if (!cmd) return false;
      this.deps.cache._invalidateAllShapeCaches();
      this.deps.signals.requestRender();
      this._publishCommand(cmd);
      this._fireHistoryChange(action);
      return true;
    } finally {
      resume();
    }
  }

  _publishCommand(command: EditCommand): void {
    if (command instanceof ReprojectMapCommand) {
      this.deps.events.fire('crschange');
      this.deps.events.fire('move');
    }
    command.publish?.();
  }

  public canUndo(): boolean {
    return this.deps.document._history.canUndo();
  }

  public canRedo(): boolean {
    return this.deps.document._history.canRedo();
  }

  public clearHistory(): void {
    const wasNonEmpty =
      this.deps.document._history.canUndo() || this.deps.document._history.canRedo();
    this.deps.document._history.clear();
    if (wasNonEmpty) this._fireHistoryChange();
  }

  public beginTransaction(): Transaction {
    if (this.deps.document._removed || this.deps.signal.aborted)
      throw new Error('Cannot begin a transaction after map removal');
    const transaction = beginEditTransaction(this.deps.host, (error) => {
      this.deps.events.fire('error', { error });
    });
    this._fireHistoryChange();
    return transaction;
  }

  _fireHistoryChange(action?: 'undo' | 'redo'): void {
    const snap: HistoryStateSnapshot = this.deps.document._history.snapshot();
    this.deps.events.fire('historychange', action ? { ...snap, action } : snap);
  }

  constructor(private readonly deps: Dependencies) {}
}
