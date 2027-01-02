import type { SourceLayerRef } from '../../domain/data/references';
import type {
  CheckGeometryOptions,
  ValidationBatch,
  ValidationCheck,
  ValidationIssue,
  ValidationLayer,
  ValidationService,
} from '../../domain/validators/validation';
import { EmapError } from '../../shared/emap-error';
import { featureGeometry } from '../data/geojson';
import type { Caller } from '../workspace/access';
import {
  type Catalog,
  type CatalogCommit,
  type CatalogState,
  snapshotRef,
} from '../workspace/catalog';
import { requireSourceRead } from '../workspace/import/availability';
import { diagnoseGeometry } from './geometry';

function inspection(state: CatalogState, target: SourceLayerRef): ValidationLayer {
  const { layer, dataset } = state.layers.exact(target.sourceId, target.dataLayerId);
  const snapshot = snapshotRef(state.datasets.get(dataset.id)!);
  const address = { sourceId: layer.sourceId, dataLayerId: layer.id };
  const rows = Array.from(layer.featureIds, (featureId, row) => {
    const properties = layer.data?.getRecordAt(row);
    return {
      feature: { ...address, featureId },
      row,
      snapshot,
      ...(properties && { properties: structuredClone(properties) }),
      geometry: featureGeometry(layer, row, dataset.arcs),
    };
  });
  return { ...address, name: layer.name, snapshot, rows };
}

function geometry(state: CatalogState, target: SourceLayerRef, options: CheckGeometryOptions) {
  const { layer, dataset } = state.layers.exact(target.sourceId, target.dataLayerId);
  const snapshot = snapshotRef(state.datasets.get(dataset.id)!);
  const expected = options.snapshot;
  if (
    expected &&
    (expected.datasetId !== snapshot.datasetId ||
      expected.generation !== snapshot.generation ||
      expected.revision !== snapshot.revision)
  )
    throw new EmapError('STALE_REFERENCE', 'Layer revision expired');
  return diagnoseGeometry(layer, dataset.arcs, snapshot, options.tolerance ?? 0);
}

function affected(state: CatalogState, commit: CatalogCommit, owner: Caller) {
  const layers: ValidationLayer[] = [];
  const { sourceIds, dataLayerIds } = commit.receipt.impact;
  const changed = new Set(dataLayerIds);
  for (const sourceId of sourceIds) {
    owner.assertRead(sourceId);
    for (const { layer } of state.layers.list(sourceId)) {
      if (changed.has(layer.id))
        layers.push(inspection(state, { sourceId, dataLayerId: layer.id }));
    }
  }
  return layers;
}

export class WorkspaceValidators {
  readonly #checks = new Map<string, ValidationCheck>();
  #detach?: () => void;
  constructor(
    readonly catalog: Catalog,
    readonly owner: Caller,
  ) {}

  private validate(commit: CatalogCommit) {
    const { owner } = this;
    const lifetime = owner.signal;
    const { origin } = commit.receipt;
    for (const check of [...this.#checks.values()]) {
      const before = affected(commit.before, commit, this.owner);
      const after = affected(commit.after, commit, this.owner);
      if (!before.length && !after.length) continue;
      const eligible = new Set(after.map((layer) => layer.dataLayerId));
      let candidate: CatalogState | undefined = commit.after;
      const proposal: ValidationBatch = {
        origin,
        before,
        after,
        checkGeometry({ sourceId, dataLayerId }, { snapshot, tolerance } = {}) {
          if (!candidate)
            throw new EmapError('SERVICE_DISPOSED', 'This candidate is no longer available');
          owner.checkpoint(lifetime);
          if (
            !eligible.has(dataLayerId) ||
            !owner.readable(sourceId) ||
            !candidate.layers.owns(sourceId, dataLayerId)
          )
            throw new EmapError('TARGET_OUT_OF_SCOPE', 'Expected an affected layer');
          return geometry(candidate, { sourceId, dataLayerId }, { snapshot, tolerance });
        },
      };
      try {
        const report = check.run(proposal);
        if (report instanceof Promise) {
          void report.catch(() => undefined);
          throw new TypeError('A workspace policy must return synchronously');
        }
        if (
          report.ok !== true ||
          !Array.isArray(report.issues) ||
          report.issues.some(
            (issue: ValidationIssue) =>
              issue.severity !== 'warning' || typeof issue.message !== 'string',
          )
        )
          throw new TypeError('Invalid proposal');
      } catch {
        throw new EmapError('VALIDATION_FAILED', 'Workspace validation failed');
      } finally {
        candidate = undefined;
      }
      this.owner.checkpoint(lifetime);
    }
  }

  private register(caller: Caller, check: ValidationCheck) {
    caller.checkpoint();
    if (caller !== this.owner)
      throw new EmapError(
        'ACCESS_DENIED',
        'Only the workspace host can register validation checks',
      );
    if (
      !check ||
      typeof check.name !== 'string' ||
      !check.name.trim() ||
      typeof check.run !== 'function' ||
      this.#checks.has(check.name)
    )
      throw new EmapError('INVALID_INPUT', 'Expected a unique named validation check');
    const name = check.name;
    const installed = { name, run: check.run.bind(check) };
    this.#detach ??= this.catalog.registerValidation((commit) => this.validate(commit));
    this.#checks.set(name, installed);
    return () => {
      if (this.#checks.get(name) !== installed) return;
      this.#checks.delete(name);
      if (!this.#checks.size) this.dispose();
    };
  }

  dispose() {
    this.#detach?.();
    this.#detach = undefined;
    this.#checks.clear();
  }

  bind(caller: Caller): ValidationService {
    const { catalog } = this;
    return {
      inspect({ sourceId, dataLayerId }) {
        requireSourceRead(catalog, caller, sourceId);
        return inspection(catalog.state, { sourceId, dataLayerId });
      },
      checkGeometry({ sourceId, dataLayerId }, { snapshot, tolerance } = {}) {
        requireSourceRead(catalog, caller, sourceId);
        return geometry(catalog.state, { sourceId, dataLayerId }, { snapshot, tolerance });
      },
      register: (check) => this.register(caller, check),
    };
  }
}
