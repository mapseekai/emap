import { EventDispatcher } from '../../core/events';
import {
  ReprojectMapCommand,
  type ReprojectedView,
} from '../../../domain/edit/commands/reproject-map';
import { suspendSourcePreviews } from '../../../domain/edit/edit-previews';
import { EpsgProjectionError } from '../../../domain/geo/crs-resolver';
import {
  normalizeProjectCrs,
  normalizeProjectCrsMetadata,
  resolveProjectCrs,
} from '../../../integrations/mapshaper/adapter';
import type { CacheContract as WorkspaceCache } from '../../../runtime/services/contracts/cache';
import type { DocumentContract as WorkspaceDocument } from '../../../runtime/services/contracts/document';
import type { HistoryContract as HistoryServiceImpl } from '../../../runtime/services/contracts/history';
import type { RenderSignalsContract as RenderSignals } from '../../../runtime/services/contracts/signals';
import { assertViewSupportsProjection } from './document';

interface Dependencies {
  cache: Pick<WorkspaceCache, '_invalidateAllShapeCaches'>;
  document: Pick<
    WorkspaceDocument,
    | '_activeTransaction'
    | '_applyReprojectedView'
    | '_history'
    | '_projection'
    | '_removed'
    | '_setCRS'
    | '_sources'
    | '_viewSupportsProjection'
    | '_viewport'
  >;
  events: EventDispatcher;
  history: Pick<HistoryServiceImpl, '_fireHistoryChange' | '_publishCommand'>;
  signal: AbortSignal;
  signals: RenderSignals;
}

export class ProjectionServiceImpl {
  public setCRS(crs: string): void {
    const { document } = this.deps;
    assertViewSupportsProjection(document);
    if (document._sources.size > 0) {
      throw new Error(
        'Cannot change the map CRS while sources are registered; use map.reproject()',
      );
    }
    document._setCRS(crs);
    this.deps.events.fire('crschange');
  }

  public async reproject(targetCrs: string): Promise<void> {
    assertViewSupportsProjection(this.deps.document);
    if (this.deps.document._activeTransaction) {
      throw new Error('Cannot reproject during an active transaction');
    }
    if (targetCrs.trim().length === 0) {
      throw new Error('targetCrs must be a non-empty CRS string');
    }
    const resume = suspendSourcePreviews(this.deps.document._sources.values());
    try {
      await this.reprojectSources(targetCrs);
    } finally {
      resume();
    }
  }

  private async reprojectSources(targetCrs: string): Promise<void> {
    const { document } = this.deps;
    const startCrs = document._projection.crs;
    const sourceStates = new Map(
      Array.from(this.deps.document._sources, ([id, source]) => {
        const dataset = source.getDataset();
        return [
          id,
          {
            source,
            dataset,
            editVersion: dataset?.editVersion ?? 0,
            attributeVersion: dataset?.attributeVersion ?? 0,
          },
        ] as const;
      }),
    );
    const assertCurrent = () => {
      assertViewSupportsProjection(document);
      if (this.deps.document._removed || this.deps.signal.aborted)
        throw new Error('Map was removed during reprojection');
      if (this.deps.document._activeTransaction)
        throw new Error('Cannot reproject during an active transaction');
      if (document._projection.crs !== startCrs)
        throw new Error('Map CRS changed during reprojection');
      if (this.deps.document._sources.size !== sourceStates.size)
        throw new Error('Map sources changed during reprojection');
      for (const [id, state] of sourceStates) {
        if (
          this.deps.document._sources.get(id) !== state.source ||
          state.source.getDataset() !== state.dataset ||
          (state.dataset?.editVersion ?? 0) !== state.editVersion ||
          (state.dataset?.attributeVersion ?? 0) !== state.attributeVersion
        )
          throw new Error(`Source "${id}" changed during reprojection`);
      }
    };
    assertCurrent();
    const targetCrsMetadata = normalizeProjectCrsMetadata(targetCrs);
    const normalizedTarget = await resolveProjectCrs(targetCrs);
    let normalizedCurrent: string;
    try {
      normalizedCurrent = await resolveProjectCrs(document._projection.crs);
    } catch (err) {
      if (!(err instanceof EpsgProjectionError)) throw err;
      normalizedCurrent = normalizeProjectCrs(document._projection.crs);
    }
    assertCurrent();
    if (normalizedCurrent === normalizedTarget) return;

    const viewport = document._viewport;
    const captureView = (crs: string, extent = viewport.extent): ReprojectedView =>
      extent.hasBounds()
        ? { crs, extent: extent.clone() }
        : { crs, transform: viewport.transform.clone() };
    const beforeView = captureView(startCrs);
    const prepared = await document._projection.prepareReproject(
      normalizedTarget,
      this.deps.document._sources,
      targetCrsMetadata,
    );
    assertCurrent();
    for (const replacement of prepared.replacements) {
      if (
        this.deps.document._sources.get(replacement.sourceId) !== replacement.source ||
        replacement.source.getDataset() !== replacement.before ||
        (replacement.before.editVersion ?? 0) !== replacement.beforeEditVersion ||
        (replacement.before.attributeVersion ?? 0) !== (replacement.beforeAttributeVersion ?? 0)
      ) {
        throw new Error(`Source "${replacement.sourceId}" changed during reprojection`);
      }
    }

    const afterView = captureView(
      normalizedTarget,
      prepared.extent.hasBounds() ? prepared.extent : viewport.extent,
    );
    const command = new ReprojectMapCommand({
      replacements: prepared.replacements,
      before: beforeView,
      after: afterView,
      assertViewReady: () => assertViewSupportsProjection(document),
      applyViewState: (state) => document._applyReprojectedView(state),
    });
    command.do();
    this.deps.document._history.push(command);
    this.deps.cache._invalidateAllShapeCaches();
    this.deps.signals.requestRender();
    this.deps.history._publishCommand(command);
    this.deps.history._fireHistoryChange();
  }

  constructor(private readonly deps: Dependencies) {}
}
