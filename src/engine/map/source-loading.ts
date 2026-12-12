import type { FormatRegistryContract } from '../../domain/source/format-registry';
import {
  normalizeProjectCrsMetadata,
  projectCrsEqual,
  resolveDatasetCRSMetadata,
} from '../../integrations/mapshaper/adapter';
import { releaseSourcePreviewSuspensions } from '../../domain/edit/edit-previews';
import type {
  NormalizedDatasetCommit,
  MutableTopologySource,
  TopologySource,
} from '../../domain/source/source';
import type { TopologySourceInput, TopologySourceOptions } from './topology-source';
import type { MapshaperDataset } from '../../shared/types/mapshaper-types';

/**
 * Source or raw input submitted to {@link Emap.preflightSource}.
 *
 * @example
 * const request: SourceLoadRequest = { id: 'roads', input: '/data/roads.geojson' };
 */
export type SourceLoadRequest =
  | {
      readonly id: string;
      readonly source: TopologySource;
      readonly sourceCrs?: string;
    }
  | {
      readonly id: string;
      readonly input: TopologySourceInput;
      readonly sourceOptions?: Omit<TopologySourceOptions, 'data'>;
      readonly sourceCrs?: string;
    };

/**
 * User-provided answers used to continue source preflight.
 *
 * @example
 * const answers: SourceLoadAnswers = { sourceCrs: 'EPSG:4326' };
 */
export interface SourceLoadAnswers {
  readonly sourceCrs?: string;
}

/**
 * Stable diagnostic codes emitted during source preflight and confirmation.
 *
 * @example
 * const code: SourceLoadDiagnosticCode = 'source-crs-required';
 */
export type SourceLoadDiagnosticCode =
  | 'source-crs-invalid'
  | 'source-crs-required'
  | 'source-crs-overrides-metadata'
  | 'source-id-conflict'
  | 'source-load-cancelled'
  | 'source-load-rejected'
  | 'source-plan-invalid'
  | 'source-plan-stale';

/**
 * Structured warning or error produced while preparing a source.
 *
 * @example
 * const diagnostic: SourceLoadDiagnostic = { code: 'source-crs-required', severity: 'error' };
 */
export interface SourceLoadDiagnostic {
  readonly code: SourceLoadDiagnosticCode;
  readonly severity: 'warning' | 'error';
  readonly message?: string;
  readonly suppliedCrs?: string;
  readonly metadataCrs?: string;
  readonly effectiveCrs?: string;
}

/**
 * Additional input required before source loading can continue.
 *
 * @example
 * const requirement: SourceLoadRequirement = { code: 'source-crs', field: 'sourceCrs', reason: 'missing' };
 */
export interface SourceLoadRequirement {
  readonly code: 'source-crs';
  readonly field: 'sourceCrs';
  readonly reason: 'missing' | 'invalid';
}

/**
 * Metadata summary returned without registering the prepared source.
 *
 * @example
 * const summary: SourceLoadSummary = { id: 'roads', layerCount: 1, sourceCrs: 'EPSG:4326' };
 */
export interface SourceLoadSummary {
  readonly id: string;
  readonly layerCount: number;
  readonly metadataCrs?: string;
  readonly sourceCrs?: string;
}

/**
 * Opaque handle retaining a parsed detached dataset for another preflight pass.
 *
 * @example
 * if (result.status === 'needs-input') await map.preflightSource(result.draft, answers);
 */
export interface SourceLoadDraft {
  readonly kind: 'source-load-draft';
}

/**
 * Opaque, map-bound, single-use handle consumed by {@link Emap.confirmSource}.
 *
 * @example
 * if (result.status === 'ready') await map.confirmSource(result.plan);
 */
export interface ReadySourceLoadPlan {
  readonly kind: 'ready-source-load-plan';
}

/**
 * Discriminated result returned by {@link Emap.preflightSource}.
 *
 * @example
 * const result: SourcePreflightResult = await map.preflightSource(request);
 */
export type SourcePreflightResult =
  | {
      readonly status: 'ready';
      readonly plan: ReadySourceLoadPlan;
      readonly summary: SourceLoadSummary;
      readonly diagnostics: readonly SourceLoadDiagnostic[];
    }
  | {
      readonly status: 'needs-input';
      readonly draft: SourceLoadDraft;
      readonly requirements: readonly SourceLoadRequirement[];
      readonly summary: SourceLoadSummary;
      readonly diagnostics: readonly SourceLoadDiagnostic[];
    }
  | {
      readonly status: 'rejected';
      readonly diagnostics: readonly SourceLoadDiagnostic[];
    };

/**
 * Error raised when source confirmation cannot commit its prepared plan.
 *
 * @example
 * const error = new SourceLoadError('source-plan-stale', [
 *   { code: 'source-plan-stale', severity: 'error' },
 * ]);
 */
export class SourceLoadError extends Error {
  constructor(
    readonly code: SourceLoadDiagnosticCode,
    readonly diagnostics: readonly SourceLoadDiagnostic[],
  ) {
    super(diagnostics[0]?.message ?? code);
    this.name = 'SourceLoadError';
  }
}

/** @internal */
export interface PreparedDatasetCommit extends NormalizedDatasetCommit {
  readonly intendedMapCrs: string;
}

export interface DatasetRevision<
  T extends MapshaperDataset | undefined = MapshaperDataset | undefined,
> {
  readonly dataset: T;
  readonly editVersion: number | undefined;
  readonly attributeVersion: number | undefined;
}

export function datasetRevision<T extends MapshaperDataset | undefined>(
  dataset: T,
): DatasetRevision<T> {
  return {
    dataset,
    editVersion: dataset?.editVersion,
    attributeVersion: dataset?.attributeVersion,
  };
}

export function matchesDatasetRevision(
  revision: DatasetRevision,
  dataset: MapshaperDataset | undefined,
): boolean {
  return (
    dataset === revision.dataset &&
    dataset?.editVersion === revision.editVersion &&
    dataset?.attributeVersion === revision.attributeVersion
  );
}

export interface SourceLoadState extends DatasetRevision<MapshaperDataset> {
  readonly owner: object;
  readonly id: string;
  readonly source: MutableTopologySource;
  readonly metadataCrs?: string;
  readonly mapCrs?: string;
}

export interface ReadySourceLoadState extends SourceLoadState {
  readonly sourceCrs: string;
  consumed: boolean;
}

const draftStates = new WeakMap<SourceLoadDraft, SourceLoadState>();
const readyStates = new WeakMap<ReadySourceLoadPlan, ReadySourceLoadState>();

export function createSourceLoadDraft(state: SourceLoadState): SourceLoadDraft {
  const draft: SourceLoadDraft = Object.freeze({ kind: 'source-load-draft' });
  draftStates.set(draft, state);
  return draft;
}

export function getSourceLoadDraftState(
  owner: object,
  draft: SourceLoadDraft,
): SourceLoadState | undefined {
  const state = draftStates.get(draft);
  return state?.owner === owner ? state : undefined;
}

export function createReadySourceLoadPlan(
  state: SourceLoadState,
  sourceCrs: string,
): ReadySourceLoadPlan {
  const plan: ReadySourceLoadPlan = Object.freeze({ kind: 'ready-source-load-plan' });
  readyStates.set(plan, { ...state, sourceCrs, consumed: false });
  return plan;
}

export function consumeReadySourceLoadPlan(
  owner: object,
  plan: ReadySourceLoadPlan,
): ReadySourceLoadState {
  const state = readyStates.get(plan);
  if (!state || state.owner !== owner || state.consumed) {
    const diagnostic: SourceLoadDiagnostic = {
      code: 'source-plan-invalid',
      severity: 'error',
      message: 'Source load plan is invalid, belongs to another map, or was already consumed',
    };
    throw new SourceLoadError(diagnostic.code, [diagnostic]);
  }
  state.consumed = true;
  return state;
}

const sourceOwners = new WeakMap<MutableTopologySource, symbol>();

/** @internal Register the single workspace owner for the lifetime of this binding. */
export function acquireSource(source: MutableTopologySource, formats: FormatRegistryContract) {
  if (sourceOwners.has(source))
    throw new Error(`TopologySource "${source.id}" already belongs to a workspace`);
  const owner = Symbol(source.id);
  sourceOwners.set(source, owner);
  const bindFormats = (registry: FormatRegistryContract) => source.bindFormatRegistry?.(registry);
  try {
    let releaseFormat = bindFormats(formats);
    let registeredFormats = formats;
    return {
      releaseOwner: () => {
        if (sourceOwners.get(source) !== owner) return;
        sourceOwners.delete(source);
        releaseSourcePreviewSuspensions(source);
      },
      releaseFormats: () => releaseFormat?.(),
      rebindFormats(
        next: FormatRegistryContract,
        reportCleanup: (release: () => void) => void,
      ): void {
        if (next === registeredFormats) return;
        if (releaseFormat) reportCleanup(releaseFormat);
        try {
          releaseFormat = bindFormats(next);
          registeredFormats = next;
        } catch (error) {
          try {
            releaseFormat = bindFormats(registeredFormats);
          } catch (rollbackError) {
            throw new AggregateError(
              [error, rollbackError],
              'Failed to restore source format binding',
              { cause: error },
            );
          }
          throw error;
        }
      },
    };
  } catch (error) {
    sourceOwners.delete(source);
    throw error;
  }
}

/** @internal Read the registration identity independently of dataset edits. */
export function sourceRegistration(source: MutableTopologySource | undefined): symbol | undefined {
  return source && sourceOwners.get(source);
}

/** @internal */
export async function normalizeSourceDataset(
  id: string,
  source: MutableTopologySource,
  dataset: MapshaperDataset,
  targetCrs: string,
  assertOwner: () => void,
): Promise<PreparedDatasetCommit> {
  assertOwner();
  const installed = datasetRevision(source.getDataset());
  const incoming = datasetRevision(dataset);
  const assertCurrent = () => {
    assertOwner();
    if (
      !matchesDatasetRevision(installed, source.getDataset()) ||
      !matchesDatasetRevision(incoming, dataset)
    )
      throw new Error(`Source "${id}" changed during source normalization`);
  };
  const sourceCrs = resolveDatasetCRSMetadata(dataset);
  if (!sourceCrs) {
    throw new Error(`Dataset for source "${id}" has no explicit CRS metadata`);
  }

  const needsReprojection = !projectCrsEqual(sourceCrs, targetCrs);
  assertCurrent();
  let prepared = dataset;
  if (needsReprojection) {
    const targetMetadata = normalizeProjectCrsMetadata(targetCrs) ?? targetCrs;
    prepared = await source.prepareReprojectDataset(dataset, targetCrs, targetMetadata);
    assertCurrent();
  }
  const candidate = datasetRevision(prepared);
  const commit: PreparedDatasetCommit = {
    dataset: prepared,
    intendedMapCrs: targetCrs,
    assertCommittable: () => {
      assertCurrent();
      if (!matchesDatasetRevision(candidate, commit.dataset))
        throw new Error(`Prepared dataset for source "${id}" changed before replacement`);
    },
  };
  return commit;
}
