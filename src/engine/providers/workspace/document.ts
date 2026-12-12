import type { ReprojectedView } from '../../../domain/edit/commands/reproject-map';
import { Viewport } from '../../../domain/geo/viewport';
import { Projection } from '../../map/projection';
import { acquireSource, normalizeSourceDataset } from '../../map/source-loading';
import { EditHistory } from '../../../domain/edit/edit-history';
import { type TransactionInternal } from '../../../domain/edit/transaction';
import { projectCrsEqual } from '../../../integrations/mapshaper/adapter';
import { HighlightManager } from '../../map/highlight-manager';
import { LayerRegistry } from '../../map/layer-registry';
import { Selection } from '../../map/selection';
import type { ViewContract } from '../../../runtime/services/contracts/view';
import type {
  DocumentContract,
  SourceConnection,
} from '../../../runtime/services/contracts/document';
import type { FormatRegistryContract } from '../../../domain/source/format-registry';
import { type MutableTopologySource } from '../../../domain/source/source';

interface SourceRegistration {
  ownership: ReturnType<typeof acquireSource>;
  release(): void;
}

export function assertViewSupportsProjection(
  document: Pick<DocumentContract, '_viewSupportsProjection'>,
): void {
  if (document._viewSupportsProjection === false) {
    throw new Error(
      'The built-in projection service requires a view with a projection and viewport',
    );
  }
}

export function assertViewSupportsSourceWrite(
  document: Pick<DocumentContract, '_viewSupportsProjection' | '_assertViewMatchesProjection'>,
  adoptsCrs: boolean,
): void {
  if (adoptsCrs) assertViewSupportsProjection(document);
  else document._assertViewMatchesProjection?.();
}

export class WorkspaceDocument {
  readonly _sources: globalThis.Map<string, MutableTopologySource> = new globalThis.Map<
    string,
    MutableTopologySource
  >();

  readonly layers = new LayerRegistry(this._sources);

  private readonly sourceRegistrations = new Map<MutableTopologySource, SourceRegistration>();

  _sourceConnection: SourceConnection | null = null;

  private readonly savedView = { _projection: new Projection(), _viewport: new Viewport() };

  private viewInitialized = false;

  private publicView: Pick<ViewContract, 'getCRS'> | undefined;

  _projection = this.savedView._projection;

  _viewport = this.savedView._viewport;

  get _viewSupportsProjection(): boolean {
    return this.publicView === undefined;
  }

  _crsEstablished = false;

  _highlightManager: HighlightManager = new HighlightManager();

  _selection: Selection = new Selection();

  _history: EditHistory = new EditHistory();

  _activeTransaction: TransactionInternal | null = null;

  _removed = false;

  bindView(view: Pick<ViewContract, '_projection' | '_viewport' | 'getCRS'> | undefined): void {
    const attachedView = view?._projection && view._viewport ? view : undefined;
    this.publicView = attachedView ? undefined : view;
    const { _projection: projection, _viewport: viewport } = attachedView ?? this.savedView;
    if (!this._removed && (this.viewInitialized || this._crsEstablished)) {
      if (projection !== this._projection) projection.setCRS(this._projection.crs);
      if (viewport !== this._viewport) Viewport.copyViewState(this._viewport, viewport);
    }
    this._projection = projection;
    this._viewport = viewport;
    this.viewInitialized ||= attachedView !== undefined;
  }

  _assertViewMatchesProjection(): void {
    if (!this.publicView) return;
    const viewCrs = this.publicView.getCRS();
    const workspaceCrs = this._projection.crs;
    if (viewCrs === workspaceCrs) return;
    const message = 'The active view CRS does not match the workspace CRS';
    try {
      if (projectCrsEqual(viewCrs, workspaceCrs)) return;
    } catch (cause) {
      throw new Error(message, { cause });
    }
    throw new Error(message);
  }

  _setCRS(crs: string): void {
    this._projection.setCRS(crs);
    this._viewport.setCRS(crs);
    this._crsEstablished = true;
  }

  _applyReprojectedView(view: ReprojectedView): void {
    this._setCRS(view.crs);
    if ('extent' in view) {
      this._viewport.clearInitialState();
      this._viewport.setExtent(view.extent);
    } else {
      Viewport.restoreUnfittedView(this._viewport, view.transform);
    }
  }

  _registerSource(
    id: string,
    source: MutableTopologySource,
    formats: FormatRegistryContract,
  ): void {
    const ownership = acquireSource(source, formats);
    const registration: SourceRegistration = {
      ownership,
      release() {
        const errors: unknown[] = [];
        try {
          for (const cleanup of [
            () => source.setDatasetNormalizer(null),
            () => source.setManagedCRS(null),
            ownership.releaseFormats,
          ]) {
            try {
              cleanup();
            } catch (error) {
              errors.push(error);
            }
          }
        } finally {
          ownership.releaseOwner();
        }
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1)
          throw new AggregateError(errors, 'Failed to release source registration');
      },
    };
    try {
      source.setDatasetNormalizer((dataset) => {
        const targetCrs = this._projection.crs;
        const connection = this._sourceConnection;
        return normalizeSourceDataset(id, source, dataset, targetCrs, () => {
          this._assertViewMatchesProjection();
          if (this._removed) throw new Error('Cannot replace data after map removal');
          if (this._activeTransaction)
            throw new Error('Cannot replace external data during an active transaction');
          if (
            this._sources.get(id) !== source ||
            this.sourceRegistrations.get(source) !== registration
          )
            throw new Error(`Source "${id}" is no longer registered`);
          if (
            !connection ||
            connection._connectionSignal.aborted ||
            this._sourceConnection !== connection
          )
            throw new Error('Cannot replace data while the source service is unavailable');
          if (this._projection.crs !== targetCrs)
            throw new Error(`Map CRS changed during source normalization for "${id}"`);
        });
      });
      source.setManagedCRS(() => this._projection.crs);
      this.sourceRegistrations.set(source, registration);
    } catch (error) {
      try {
        registration.release();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Failed to register source', {
          cause: error,
        });
      }
      throw error;
    }
  }

  _rebindSourceFormats(
    source: MutableTopologySource,
    formats: FormatRegistryContract,
    reportCleanup: (release: () => void) => void,
  ): void {
    this.sourceRegistrations.get(source)?.ownership.rebindFormats(formats, reportCleanup);
  }

  _releaseSource(source: MutableTopologySource): void {
    const registration = this.sourceRegistrations.get(source);
    this.sourceRegistrations.delete(source);
    registration?.release();
  }

  constructor(readonly _ownsProvider?: (name: 'source' | 'view', provider: object) => boolean) {}

  dispose(reportCleanupError?: (error: unknown) => void): void {
    this._removed = true;
    this._sourceConnection = null;
    this._sources.clear();
    const errors: unknown[] = [];
    for (const source of this.sourceRegistrations.keys()) {
      try {
        this._releaseSource(source);
      } catch (error) {
        errors.push(error);
      }
    }
    this._highlightManager.clearHighlightedFeatures();
    this._selection.clear();
    if (reportCleanupError) {
      errors.forEach(reportCleanupError);
    } else if (errors.length) {
      throw new AggregateError(errors, 'Failed to release workspace sources');
    }
  }
}
