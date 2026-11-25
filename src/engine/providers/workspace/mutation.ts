import { canStartEdit } from '../../../domain/edit/transaction';
import { suspendSourcePreviews } from '../../../domain/edit/edit-previews';
import { deleteSelectedFeatures } from '../../map/delete-selected';
import type { CacheContract as WorkspaceCache } from '../../../runtime/services/contracts/cache';
import type { DocumentContract as WorkspaceDocument } from '../../../runtime/services/contracts/document';
import type { HistoryContract as HistoryServiceImpl } from '../../../runtime/services/contracts/history';
import type { SelectionContract as SelectionServiceImpl } from '../../../runtime/services/contracts/selection';
import type { RenderSignalsContract as RenderSignals } from '../../../runtime/services/contracts/signals';

interface Dependencies {
  cache: Pick<WorkspaceCache, '_invalidateShapeCachesForSources'>;
  document: Pick<WorkspaceDocument, '_activeTransaction' | '_history' | '_selection' | '_sources'>;
  history: Pick<HistoryServiceImpl, '_fireHistoryChange'>;
  selection: Pick<SelectionServiceImpl, '_fireSelectionChange'>;
  signals: RenderSignals;
}

export class FeatureMutationService {
  public deleteSelected(): boolean {
    if (!canStartEdit(this.deps.document)) return false;
    const refs = this.deps.document._selection.getAll();
    const sources = refs
      .map((ref) => this.deps.document._sources.get(ref.source))
      .filter((source) => source !== undefined);
    const resume = suspendSourcePreviews(sources);
    try {
      const deletion = deleteSelectedFeatures(refs, this.deps.document._sources);
      if (!deletion) return false;

      this.deps.document._history.push(deletion.command);
      this.deps.history._fireHistoryChange();

      this.deps.cache._invalidateShapeCachesForSources(deletion.sourceIds);

      this.deps.selection._fireSelectionChange(this.deps.document._selection.clear());
      this.deps.signals.requestRender(
        'redraw',
        undefined,
        false,
        deletion.dirtyBounds ?? undefined,
      );

      return true;
    } finally {
      resume();
    }
  }

  constructor(private readonly deps: Dependencies) {}
}
