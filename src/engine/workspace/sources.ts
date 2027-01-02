import { awaitWithSignal } from '../../shared/await-with-signal';
import { createAbortScope } from '../../shared/abort-scope';
import type { FeatureRef, MapLayerRef, SourceLayerRef } from '../../domain/data/references';
import type {
  RemovePlan,
  Source,
  SourceLoadRequest,
  SourcePreflightResult,
  SourceService,
} from '../../domain/source/config';
import { EmapError } from '../../shared/emap-error';
import { extentOf } from './bounds';
import { encodeSource } from '../connections/export';
import type { AccessPolicy, Caller } from './access';
import {
  type Catalog,
  type CatalogState,
  conflict,
  type DatasetWrite,
  type SourceRecord,
} from './catalog';
import {
  captureRequest,
  type CapturedRequest,
  closeRecords,
  type SourceReaders,
} from './import/decode';
import { layerAvailable, requireSourceRead } from './import/availability';
import { leaseChange } from './changes';
import { type ImportPlan, prepareImport, commitImport } from './import/prepare';

function stale(): never {
  throw new EmapError('STALE_REFERENCE', 'This source or plan is no longer valid');
}
function isReadOnly(record: SourceRecord) {
  const { type, config } = record.snapshot;
  return (
    !!config.readOnly ||
    !(type === 'vector' || type === 'table') ||
    (!!record.resources && (!record.resources.complete || !record.resources.available))
  );
}

function sameRefs(first: readonly MapLayerRef[], second: readonly MapLayerRef[]) {
  return (
    first.length === second.length &&
    first.every(
      ({ instanceId, layerId }, i) =>
        instanceId === second[i].instanceId && layerId === second[i].layerId,
    )
  );
}
interface Removal {
  readonly sourceId: string;
  readonly record: SourceRecord;
  readonly base: CatalogState;
  readonly references: readonly MapLayerRef[];
}
interface Question {
  readonly request: CapturedRequest;
  readonly base: CatalogState;
}
type SourcePlan = ImportPlan | Removal | Question;
interface Pending {
  readonly signal: AbortSignal;
  readonly remove: () => void;
  readonly plan: SourcePlan;
}

export class SourceController {
  readonly #pending = new Map<string, Pending>();
  readonly #confirming = new Map<string, { owner: Caller; cancel: AbortController }>();
  readonly #lifetime = new AbortController();
  readonly #cleanup = new Set<Promise<void>>();
  constructor(
    readonly catalog: Catalog,
    private readonly access: AccessPolicy,
    private readonly readers: SourceReaders = {},
  ) {}

  bind(caller: Caller): SourceService {
    const run = <T>(operation: (signal: AbortSignal) => Promise<T>) => this.run(caller, operation);
    const add = (request: SourceLoadRequest) =>
      run(async (signal) => {
        const requestCopy = captureRequest(request, this.catalog.memory, this.readers.maxBytes);
        const plan = await prepareImport(
          this.catalog,
          caller,
          requestCopy,
          this.readers,
          signal,
        ).finally(requestCopy.release);
        await commitImport(this.catalog, caller, plan, signal, this.access);
      });
    return {
      addSource: (id, input, options) => add({ entry: { ...input, ...options, id } }),
      addSources: (entries, options) => add({ entries, options }),
      leaseChange: (id, ref) => leaseChange(this.catalog, caller, id, ref),
      getSource: (id) => this.view(caller, id),
      getSources: () => {
        const sources: Source[] = [];
        for (const id of this.catalog.state.sources.keys()) {
          const source = this.view(caller, id);
          if (source) sources.push(source);
        }
        return sources;
      },
      hasSource: (id) => caller.readable(id) && this.catalog.state.sources.has(id),
      getVersion: (sourceId) => {
        const { generation, contentRevision = 0 } = this.readable(caller, sourceId);
        return { sourceId, generation, contentRevision };
      },
      isCurrent: (versions) => {
        caller.checkpoint();
        const inputs = 'sourceId' in versions ? [versions] : versions;
        return (
          inputs.length > 0 &&
          inputs.every((version) => {
            const record = this.catalog.state.sources.get(version.sourceId);
            return (
              !!record &&
              caller.readable(version.sourceId) &&
              record.generation === version.generation &&
              (record.contentRevision ?? 0) === version.contentRevision &&
              (record.resources?.available ?? true)
            );
          })
        );
      },
      getProperties: (ref) => this.properties(caller, ref),
      getFields: (ref) => structuredClone(this.layer(caller, ref).layer.fields ?? []),
      preflightSource: (request) => run((signal) => this.preflight(caller, request, signal)),
      resumeSource: (requestId, answer) =>
        run(async (signal) => {
          const data = this.consume(caller, requestId, 'question');
          if (!('request' in data)) stale();
          if (data.base.directoryRevision !== this.catalog.state.directoryRevision) {
            data.request.release();
            conflict();
          }
          const { options } = data.request;
          let sourceCrs;
          try {
            sourceCrs = structuredClone(answer.sourceCrs);
          } catch (error) {
            data.request.release();
            throw error;
          }
          return this.prepare(
            caller,
            { ...data.request, options: { ...options, sourceCrs } },
            signal,
          );
        }),
      confirmSource: (plan) =>
        run(async (signal) => {
          const data = this.consume(caller, plan.planId, 'import');
          if (!('batches' in data)) stale();
          const cancel = new AbortController();
          const scope = createAbortScope([signal, cancel.signal]);
          this.#confirming.set(data.summary.planId, { owner: caller, cancel });
          try {
            await commitImport(this.catalog, caller, data, scope.signal, this.access);
          } finally {
            this.#confirming.delete(data.summary.planId);
            scope.dispose();
          }
        }),
      cancelPlan: (planId) => {
        if (this.#pending.get(planId)?.signal === caller.signal) this.discard(planId);
        const active = this.#confirming.get(planId);
        if (active?.owner === caller)
          active.cancel.abort(new EmapError('CANCELLED', 'Source confirmation was cancelled'));
      },
      removeSource: (id) =>
        run(async (scope) => {
          const signal = caller.signal;
          const removal = await this.removal(caller, id, scope);
          caller.checkpoint(signal);
          await this.remove(caller, removal, false, scope);
        }),
      preflightRemoveSource: (id) =>
        run(async (scope) => {
          const removal = await this.removal(caller, id, scope);
          const planId = crypto.randomUUID();
          this.save(caller, planId, removal);
          const visible = removal.references.filter(
            (ref) => !caller.options.instanceId || ref.instanceId === caller.options.instanceId,
          );
          return { planId, sourceId: id, visibleReferences: structuredClone(visible) };
        }),
      confirmRemoveSource: (plan: RemovePlan, options) =>
        run(async (scope) => {
          const data = this.consume(caller, plan.planId, 'remove');
          if (!('references' in data)) stale();
          await this.remove(caller, data, options.detachLayers === true, scope);
        }),
      exportSource: (id, options) => run((scope) => this.export(caller, id, scope, options)),
    };
  }
  private async run<T>(caller: Caller, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.active();
    caller.checkpoint();
    const done = Promise.withResolvers<void>();
    this.#cleanup.add(done.promise);
    const scope = createAbortScope([caller.signal, this.#lifetime.signal]);
    try {
      return await operation(scope.signal);
    } finally {
      scope.dispose();
      this.#cleanup.delete(done.promise);
      done.resolve();
    }
  }
  private active() {
    if (this.#lifetime.signal.aborted)
      throw new EmapError('SERVICE_DISPOSED', 'The source controller is closed');
  }
  private save(caller: Caller, key: string, plan: SourcePlan) {
    this.active();
    const signal = caller.signal;
    caller.checkpoint();
    const cancel = () => this.discard(key);
    signal.addEventListener('abort', cancel, { once: true });
    this.#pending.set(key, {
      signal,
      plan,
      remove: () => signal.removeEventListener('abort', cancel),
    });
  }

  private discard(key: string) {
    const pending = this.#pending.get(key);
    if (!pending) return;
    this.#pending.delete(key);
    pending.remove();
    if ('request' in pending.plan) pending.plan.request.release();
    if ('batches' in pending.plan) {
      pending.plan.release();
      const operation = closeRecords(pending.plan.sources.values()).catch((error: unknown) => {
        this.catalog.fire('error', { error });
      });
      this.#cleanup.add(operation);
      void operation.then(() => this.#cleanup.delete(operation));
    }
  }

  private consume(caller: Caller, key: string, kind: 'import' | 'remove' | 'question') {
    const pending = this.#pending.get(key);
    if (
      !pending ||
      pending.signal !== caller.signal ||
      ('batches' in pending.plan ? 'import' : 'request' in pending.plan ? 'question' : 'remove') !==
        kind
    )
      stale();
    pending.remove();
    this.#pending.delete(key);
    return pending.plan;
  }

  private async preflight(
    caller: Caller,
    request: SourceLoadRequest,
    signal: AbortSignal,
  ): Promise<SourcePreflightResult> {
    try {
      return await this.prepare(
        caller,
        captureRequest(request, this.catalog.memory, this.readers.maxBytes),
        signal,
      );
    } catch (error) {
      return {
        status: 'rejected',
        code: error instanceof EmapError ? error.code : 'INVALID_INPUT',
      };
    }
  }
  private async prepare(
    caller: Caller,
    request: CapturedRequest,
    signal: AbortSignal,
  ): Promise<SourcePreflightResult> {
    const original = caller.signal;
    const base = this.catalog.state;
    let waiting = false;
    try {
      const plan = await prepareImport(this.catalog, caller, request, this.readers, signal);
      try {
        caller.checkpoint(original);
        const summary = structuredClone(plan.summary);
        this.save(caller, plan.summary.planId, plan);
        return { status: 'ready', plan: summary };
      } catch (error) {
        plan.release();
        await closeRecords(plan.sources.values());
        throw error;
      }
    } catch (error) {
      if (error instanceof EmapError && error.code === 'CRS_REQUIRED') {
        caller.checkpoint(original);
        const requestId = crypto.randomUUID();
        this.save(caller, requestId, { request, base });
        waiting = true;
        return {
          status: 'needs-input',
          requestId,
          questions: ['Declare the input CRS using sourceCrs'],
        };
      }
      return {
        status: 'rejected',
        code: error instanceof EmapError ? error.code : 'INVALID_INPUT',
      };
    } finally {
      if (!waiting) request.release();
    }
  }
  private view(caller: Caller, id: string): Source | undefined {
    const record = this.catalog.state.sources.get(id);
    if (!record || !caller.readable(id)) return;
    const { catalog, readers } = this;
    const { generation } = record;
    const current = () => {
      caller.assertRead(id);
      const source = catalog.state.sources.get(id);
      if (!source || source.generation !== generation) stale();
      return source;
    };
    const readable = (source: SourceRecord) =>
      !source.resources ||
      source.resources.available ||
      catalog.state.layers.list(id).some(({ layer }) => layerAvailable(source, layer.id));
    return Object.freeze({
      id,
      get name() {
        return current().snapshot.name;
      },
      get type() {
        return current().snapshot.type;
      },
      get readOnly() {
        return isReadOnly(current()) || !caller.editing;
      },
      get config() {
        const {
          name,
          config: { access, format, readOnly },
        } = current().snapshot;
        return { name, access, format, readOnly };
      },
      get status() {
        const source = current();
        const { resources } = source;
        if (!readable(source)) return 'unavailable' as const;
        if (resources && (!resources.complete || !resources.available)) return 'partial' as const;
        return 'ready' as const;
      },
      get capabilities() {
        const source = current();
        const complete = source.resources?.available ?? true;
        const read = readable(source);
        const edit = read && caller.editing && !isReadOnly(source);
        const bindings = source.snapshot.config.resources;
        const writeBack =
          edit &&
          !!readers.canSave?.() &&
          !!bindings?.length &&
          bindings.every((binding) => readers.connections?.supportsWrite(binding.connectionId));
        return { read, edit, exportCopy: complete, writeBack, refresh: !!source.resources };
      },
      getCRS() {
        const source = current();
        return structuredClone(
          catalog.state.layers.list(id)[0]?.dataset.info.crs ?? source.snapshot.config.crs,
        );
      },
      getBounds() {
        const source = current();
        requireSourceRead(catalog, caller, id);
        return source.raster
          ? structuredClone(source.raster.source.metadata.bounds)
          : extentOf(catalog.state.layers.list(id));
      },
      getLayers() {
        const source = current();
        const visible = catalog.state.layers
          .list(id)
          .filter(({ layer }) => layerAvailable(source, layer.id));
        if (!visible.length) requireSourceRead(catalog, caller, id);
        return visible.map(({ layer }) => ({
          id: layer.id,
          name: layer.name,
          geometry_type: layer.geometry_type,
          featureCount: layer.featureIds.length,
        }));
      },
    });
  }
  private layer(caller: Caller, ref: SourceLayerRef) {
    this.readable(caller, ref.sourceId, ref.dataLayerId);
    return this.catalog.state.layers.exact(ref.sourceId, ref.dataLayerId);
  }
  private readable(caller: Caller, id: string, layerId?: string) {
    this.active();
    return requireSourceRead(this.catalog, caller, id, layerId);
  }
  private properties(caller: Caller, ref: FeatureRef) {
    this.readable(caller, ref.sourceId, ref.dataLayerId);
    const { layer, row } = this.catalog.state.layers.row(ref);
    const result = { ...layer.data?.getRecordAt(row) };
    for (const key in result) {
      const value = result[key];
      if (value !== null && typeof value === 'object') result[key] = structuredClone(value);
    }
    return result;
  }
  private async export(
    caller: Caller,
    id: string,
    scope: AbortSignal,
    { layer, format = 'geojson' }: { layer?: string; format?: string } = {},
  ) {
    const signal = caller.signal;
    await awaitWithSignal(caller.require('export', [id], 'sources.export'), scope);
    caller.checkpoint(signal);
    this.active();
    caller.assertRead(id);
    const lease = this.catalog.pin([id], 'export');
    try {
      const { layers } = lease.value;
      const selected = layer ? [layers.resolve(id, layer)] : layers.list(id);
      const selectedId = layer ? selected[0].layer.id : undefined;
      this.readable(caller, id, selectedId);
      if (!selected.length)
        throw new EmapError('CAPABILITY_UNAVAILABLE', 'No vector input to export');
      const { dataset } = selected[0];
      if ((format === 'geojson' || format === 'json') && selected.length !== 1)
        throw new EmapError('AMBIGUOUS_LAYER', 'Select one native layer for GeoJSON export');
      const files = await encodeSource(
        { ...dataset, layers: selected.map((item) => item.layer) },
        id,
        format,
        this.readers,
        scope,
      );
      if (files.length !== 1) throw new EmapError('AMBIGUOUS_LAYER', 'Select a single output');
      const result = files[0].content;
      caller.checkpoint(signal);
      this.active();
      this.readable(caller, id, selectedId);
      if (this.catalog.state.datasets.get(dataset.id) !== lease.value.datasets.get(dataset.id))
        conflict();
      return result;
    } finally {
      lease.release();
    }
  }
  private async removal(caller: Caller, id: string, scope: AbortSignal): Promise<Removal> {
    const signal = caller.signal;
    await awaitWithSignal(caller.require('manage', [id], 'sources.remove'), scope);
    caller.checkpoint(signal);
    this.active();
    caller.assertRead(id);
    const base = this.catalog.state;
    const record = base.sources.get(id);
    if (!record) throw new EmapError('NOT_FOUND', 'Source not available');
    this.catalog.assertUnused(id, { instanceId: caller.options.instanceId });
    return { base, sourceId: id, record, references: structuredClone(this.catalog.references(id)) };
  }
  private async remove(caller: Caller, plan: Removal, detach: boolean, scope: AbortSignal) {
    const { base, record, sourceId: id, references } = plan;
    if (!detach && references.length)
      this.catalog.assertUnused(id, {
        instanceId: caller.options.instanceId,
        includeDisplays: true,
      });
    if (
      references.some(
        (ref) => caller.options.instanceId && caller.options.instanceId !== ref.instanceId,
      )
    )
      throw new EmapError('ACCESS_DENIED', 'Multi-map detachment requires the workspace host');
    const writes = new Map<string, DatasetWrite | undefined>();
    const dataset = base.layers.list(id)[0]?.dataset;
    const owners = new Set([id]);
    if (dataset) {
      const layers = dataset.layers.filter((layer) => layer.sourceId !== id);
      for (const layer of layers) owners.add(layer.sourceId);
      const removed = dataset.layers.filter((layer) => layer.sourceId === id);
      const paths = removed.some(
        (layer) => layer.geometry_type === 'polygon' || layer.geometry_type === 'polyline',
      );
      const changed: DatasetWrite['changed'] = paths
        ? ['metadata', 'geometry', 'topology']
        : removed.some((layer) => layer.shapes)
          ? ['metadata', 'geometry']
          : ['metadata'];
      writes.set(
        dataset.id,
        layers.length
          ? {
              dataset: { ...dataset, layers },
              changed,
              layers: new Map(removed.map((layer) => [layer.id, changed])),
            }
          : undefined,
      );
    }
    const ids = [...owners];
    const signal = caller.signal;
    await awaitWithSignal(caller.require('manage', ids, 'sources.remove'), scope);
    caller.checkpoint(signal);
    this.active();
    if (!sameRefs(references, this.catalog.references(id))) conflict();
    this.catalog.assertUnused(id, { instanceId: caller.options.instanceId });
    this.catalog.publish({
      origin: 'system',
      initiator: caller.initiator,
      base,
      sourceIds: ids,
      sources: new Map([[id, undefined]]),
      datasets: writes,
      detach: references,
    });
    this.access.forget([id]);
    try {
      await closeRecords([record]);
    } catch (error) {
      this.catalog.fire('error', { error });
    }
  }
  async dispose() {
    this.#lifetime.abort(new EmapError('SERVICE_DISPOSED', 'The source controller is closed'));
    for (const key of this.#pending.keys()) this.discard(key);
    await Promise.all(this.#cleanup);
    await closeRecords(this.catalog.state.sources.values());
  }
}
