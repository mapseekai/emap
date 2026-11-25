import type { EditHistory } from './edit-history';
import type { TopologySource } from '../source/source';

interface EditScopeOwner {
  readonly _history: EditHistory;
  readonly _activeTransaction: { readonly isOpen: boolean } | null;
}
type ClosePreview = () => void;

const historyPreviews = new WeakMap<EditHistory, Set<ClosePreview>>();
const sourcePreviews = new WeakMap<TopologySource, ClosePreview>();
const suspendedSources = new WeakMap<TopologySource, Set<() => void>>();

/** A gesture may preview and publish only between the same transaction boundaries. */
export function getEditScope(host: EditScopeOwner) {
  const history = host._history;
  const transaction = host._activeTransaction;
  const callbacks = historyPreviews.get(history) ?? new Set<ClosePreview>();
  historyPreviews.set(history, callbacks);
  return {
    get isOpen(): boolean {
      return (
        transaction?.isOpen !== false &&
        host._activeTransaction === transaction &&
        historyPreviews.get(history) === callbacks
      );
    },
    onClose(cancel: ClosePreview, sources: readonly TopologySource[] = []): () => void {
      const close = () => {
        if (!callbacks.has(close)) return;
        release();
        cancel();
      };
      const release = () => {
        callbacks.delete(close);
        for (const source of sources) {
          if (sourcePreviews.get(source) === close) sourcePreviews.delete(source);
        }
      };
      callbacks.add(close);
      for (const source of sources) sourcePreviews.set(source, close);
      return release;
    },
  };
}

export function canPreviewSources(sources: Iterable<TopologySource>): boolean {
  for (const source of sources) {
    if (sourcePreviews.has(source) || suspendedSources.has(source)) return false;
  }
  return true;
}

/** Restore committed geometry and prevent new previews until the caller releases the sources. */
export function suspendSourcePreviews(
  sources: Iterable<TopologySource>,
  signal?: AbortSignal,
): () => void {
  const unique = new Set(sources);
  const callbacks = new Set<ClosePreview>();
  const release = () => {
    signal?.removeEventListener('abort', release);
    for (const source of unique) {
      const suspensions = suspendedSources.get(source);
      if (suspensions?.delete(release) && suspensions.size === 0) suspendedSources.delete(source);
    }
  };
  for (const source of unique) {
    const suspensions = suspendedSources.get(source) ?? new Set<() => void>();
    suspensions.add(release);
    suspendedSources.set(source, suspensions);
    const close = sourcePreviews.get(source);
    if (close) callbacks.add(close);
  }
  try {
    closePreviews(callbacks);
    if (signal?.aborted) release();
    else signal?.addEventListener('abort', release, { once: true });
  } catch (error) {
    release();
    throw error;
  }
  return release;
}

export function releaseSourcePreviewSuspensions(source: TopologySource): void {
  suspendedSources.delete(source);
}

export function closeHistoryPreviews(history: EditHistory): void {
  const callbacks = historyPreviews.get(history);
  if (!callbacks) return;
  historyPreviews.delete(history);
  closePreviews(callbacks);
}

function closePreviews(callbacks: Iterable<ClosePreview>): void {
  const failures: unknown[] = [];
  for (const close of [...callbacks].reverse()) {
    try {
      close();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Failed to release edit previews');
}
