import type { FeatureRef } from '../../domain/data/references';
import type { CommitResult, DatasetImpact, SpatialExtent } from '../../domain/edit/changes';
import type { CRS } from '../../domain/geo/crs/crs';
import { awaitWithSignal } from '../../shared/await-with-signal';
import { type CatalogCommit, snapshotRef } from './catalog';
import type { AccessAction, Authorize } from '../../domain/source/access';
import { EmapError } from '../../shared/emap-error';
import { EventDispatcher } from '../../shared/events';

interface CallerOptions {
  readonly instanceId?: string;
  readonly readOnly: boolean;
  readonly editing: boolean;
}

function denied(): never {
  throw new EmapError('ACCESS_DENIED', 'This action is unavailable for the current access scope');
}

function expired(): never {
  throw new EmapError('SERVICE_DISPOSED', 'The caller no longer owns a workspace lease');
}

export class Caller {
  readonly initiator = Symbol();
  readonly token = Object.freeze({});
  readonly #visible = new Set<string>();
  readonly #pendingReads = new Map<string, symbol>();
  #lifetime = new AbortController();
  #active = true;

  constructor(
    readonly options: CallerOptions,
    private readonly authorize: Authorize | undefined,
    private readonly detach: () => void,
  ) {}

  get signal() {
    return this.#lifetime.signal;
  }
  get active() {
    return this.#active;
  }
  get editing() {
    return this.options.editing && !this.options.readOnly;
  }

  checkpoint(signal: AbortSignal = this.signal) {
    if (!this.#active) expired();
    if (signal !== this.signal || signal.aborted) denied();
  }

  readable(id: string) {
    return this.#active && (!this.authorize || this.#visible.has(id));
  }

  assertRead(id: string) {
    this.checkpoint();
    if (!this.readable(id)) denied();
  }

  async allows(
    action: AccessAction,
    ids?: readonly string[],
    operation?: string,
  ): Promise<boolean> {
    this.checkpoint();
    if (
      action !== 'read' &&
      action !== 'export' &&
      (this.options.readOnly || (action !== 'manage' && !this.options.editing))
    )
      return false;
    if (!this.authorize) return true;
    const signal = this.signal;
    let granted = false;
    try {
      granted = await this.authorize({
        action,
        instanceId: this.options.instanceId,
        sourceIds: ids && [...new Set(ids)],
        operation,
      });
    } catch {
      return false;
    }
    this.checkpoint(signal);
    return granted === true;
  }

  async require(
    action: AccessAction,
    ids?: readonly string[],
    operation?: string,
    signal?: AbortSignal,
  ) {
    const lifetime = this.signal;
    const allowed = this.allows(action, ids, operation);
    const granted = await (this.authorize && signal ? awaitWithSignal(allowed, signal) : allowed);
    signal?.throwIfAborted();
    if (!granted) denied();
    this.checkpoint(lifetime);
  }

  async stageReads(ids: readonly string[]) {
    const lifetime = this.signal;
    const decisions = await awaitWithSignal(
      Promise.all(ids.map((id) => this.allows('read', [id]))),
      lifetime,
    );
    return () => {
      if (lifetime.aborted) return;
      const previous = ids.filter((id) => this.#visible.has(id));
      for (const [index, id] of ids.entries()) {
        this.forget(id);
        if (decisions[index]) this.#visible.add(id);
      }
      return () => {
        if (lifetime.aborted) return;
        for (const id of ids) this.#visible.delete(id);
        for (const id of previous) this.#visible.add(id);
      };
    };
  }

  async refresh(ids: readonly string[]) {
    if (!this.authorize) return;
    const signal = this.signal;
    const request = Symbol();
    await Promise.all(
      [...new Set(ids)].map(async (id) => {
        this.#pendingReads.set(id, request);
        const allowed = await this.allows('read', [id]);
        this.checkpoint(signal);
        if (this.#pendingReads.get(id) !== request) return;
        this.#pendingReads.delete(id);
        if (allowed) this.#visible.add(id);
        else this.#visible.delete(id);
      }),
    );
  }

  forget(id: string) {
    this.#pendingReads.delete(id);
    this.#visible.delete(id);
  }

  invalidate() {
    const previous = this.#lifetime;
    this.#pendingReads.clear();
    this.#visible.clear();
    this.#lifetime = new AbortController();
    previous.abort();
  }

  close() {
    if (!this.#active) return;
    this.#active = false;
    this.#pendingReads.clear();
    this.#visible.clear();
    this.#lifetime.abort();
    this.detach();
  }
}

export class AccessPolicy extends EventDispatcher {
  readonly #callers = new Map<unknown, Caller>();
  constructor(private readonly authorize?: Authorize) {
    super();
  }

  attach(options: CallerOptions): Caller {
    if (options.instanceId)
      for (const entry of this.#callers.values()) {
        if (entry.options.instanceId === options.instanceId)
          throw new EmapError(
            'RESOURCE_IN_USE',
            'This instance identity is already attached to the workspace',
          );
      }
    const caller = new Caller(options, this.authorize, () => this.#callers.delete(caller.token));
    this.#callers.set(caller.token, caller);
    return caller;
  }

  caller(token: unknown): Caller {
    return this.#callers.get(token) ?? expired();
  }

  forget(ids: Iterable<string>) {
    for (const id of ids) for (const caller of this.#callers.values()) caller.forget(id);
  }

  async stagePublication(ids: readonly string[], signal: AbortSignal) {
    const readers = this.authorize
      ? await awaitWithSignal(
          Promise.all(
            [...this.#callers.values()].map(async (caller) => {
              const lifetime = caller.signal;
              try {
                return await caller.stageReads(ids);
              } catch (error) {
                if (!lifetime.aborted) throw error;
              }
            }),
          ),
          signal,
        )
      : [];
    return <T>(publish: () => T) => {
      signal.throwIfAborted();
      const undo = readers.map((install) => install?.());
      let result: T;
      try {
        result = publish();
      } catch (error) {
        for (const restore of undo) restore?.();
        throw error;
      }
      return result;
    };
  }

  async refresh(ids: readonly string[]) {
    if (this.authorize)
      await Promise.all(
        [...this.#callers.values()].map(async (caller) => {
          const signal = caller.signal;
          try {
            await caller.refresh(ids);
          } catch (error) {
            if (!signal.aborted) throw error;
          }
        }),
      );
    this.fire('refresh');
  }

  invalidate(ids: readonly string[]) {
    for (const caller of this.#callers.values()) caller.invalidate();
    this.fire('invalidate');
    return this.refresh(ids);
  }

  dispose() {
    for (const caller of this.#callers.values()) caller.close();
  }
}

export function copyFeatureRef({ sourceId, dataLayerId, featureId }: FeatureRef): FeatureRef {
  return { sourceId, dataLayerId, featureId };
}

function copyCRS({ type, coordinateSystem, aliases }: CRS): CRS {
  if (type === 'unknown') return { type, coordinateSystem };
  const copy: CRS =
    type === 'epsg'
      ? { type: 'epsg', coordinateSystem }
      : type === 'projjson'
        ? { type, coordinateSystem: structuredClone(coordinateSystem) }
        : { type, coordinateSystem };
  if (aliases) copy.aliases = aliases.slice();
  return copy;
}

function copyExtent({ generation, crs, bounds }: SpatialExtent): SpatialExtent {
  return { generation, crs: copyCRS(crs), bounds: [...bounds] };
}

function copyDatasetImpact({
  datasetId,
  before,
  after,
  fullRefresh,
}: DatasetImpact): DatasetImpact {
  return {
    datasetId,
    ...(before && { before: copyExtent(before) }),
    ...(after && { after: copyExtent(after) }),
    ...(fullRefresh !== undefined && { fullRefresh }),
  };
}

export function copyCommit({
  commitId,
  transactionId,
  runId,
  origin,
  before,
  after,
  impact,
}: CommitResult): CommitResult {
  return {
    commitId,
    transactionId,
    runId,
    origin,
    before: before.map(snapshotRef),
    after: after.map(snapshotRef),
    impact: {
      sourceIds: impact.sourceIds.slice(),
      dataLayerIds: impact.dataLayerIds.slice(),
      features:
        typeof impact.features === 'string' ? impact.features : impact.features.map(copyFeatureRef),
      changed: impact.changed.slice(),
      datasets: impact.datasets.map(copyDatasetImpact),
    },
  };
}

export function visibleCommit(change: CatalogCommit, caller: Caller): CommitResult | undefined {
  if (!caller.active) return;
  const { before, after, receipt } = change;
  const { impact } = receipt;
  const sourceIds = impact.sourceIds.filter((id) => caller.readable(id));
  if (impact.sourceIds.length && !sourceIds.length) return;
  const hiddenDatasets = new Set<string>();
  const hiddenLayers = new Set<string>();
  for (const { datasetId } of impact.datasets) {
    for (const state of [before, after]) {
      const slot = state.datasets.get(datasetId);
      if (!slot) continue;
      for (const layer of slot.dataset.layers) {
        if (caller.readable(layer.sourceId)) continue;
        hiddenLayers.add(layer.id);
        hiddenDatasets.add(datasetId);
      }
    }
  }
  if (sourceIds.length === impact.sourceIds.length && !hiddenDatasets.size)
    return copyCommit(receipt);
  return copyCommit({
    ...receipt,
    before: receipt.before.filter((ref) => !hiddenDatasets.has(ref.datasetId)),
    after: receipt.after.filter((ref) => !hiddenDatasets.has(ref.datasetId)),
    impact: {
      ...impact,
      sourceIds,
      dataLayerIds: impact.dataLayerIds.filter((id) => !hiddenLayers.has(id)),
      features:
        typeof impact.features === 'string'
          ? impact.features
          : impact.features.filter(
              (ref) => caller.readable(ref.sourceId) && !hiddenLayers.has(ref.dataLayerId),
            ),
      datasets: impact.datasets.filter((ref) => !hiddenDatasets.has(ref.datasetId)),
    },
  });
}
