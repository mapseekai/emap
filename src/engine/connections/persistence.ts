import type {
  PersistenceService,
  PersistenceStatus,
  SaveOptions,
  SaveReceipt,
  SaveTarget,
  WriteBundle,
} from '../../domain/connections/persistence';
import type { SnapshotRef } from '../../domain/data/references';
import type { CRS } from '../../domain/geo/crs/crs';
import type { ResourceLocator } from '../../domain/source/config';
import { EmapError } from '../../shared/emap-error';
import type { Caller } from '../workspace/access';
import {
  type Catalog,
  type CatalogState,
  type SourceRecord,
  conflict,
  snapshotRef,
} from '../workspace/catalog';
import type { SourceReaders } from '../workspace/import/decode';
import type { ConnectionSession } from './pool';
import { encodeSource, isGeoJSONFormat } from './export';
import { refreshSource } from './refresh';

interface WriteIntent {
  readonly crs?: CRS;
  readonly requestId: string;
  readonly target: SaveTarget;
  readonly sourceId: string;
  readonly version: SnapshotRef;
  readonly generation: string;
  readonly localRevision: number;
  readonly retarget: boolean;
  confirmedRevision?: string;
}

function vector(catalog: CatalogState, caller: Caller, id: string) {
  caller.assertRead(id);
  const source = catalog.sources.get(id);
  if (!source || (source.snapshot.type !== 'vector' && source.snapshot.type !== 'table')) {
    throw new EmapError(
      'READ_ONLY_DATASET',
      'Only vector and table sources support data persistence',
    );
  }
  const layer = catalog.layers.list(id)[0];
  if (!layer) throw new EmapError('RESOURCE_UNAVAILABLE', 'Unmaterialized vector source');
  const state = catalog.datasets.get(layer.dataset.id);
  if (!state) conflict();
  return { source, state };
}

function boundTarget(source: SourceRecord): SaveTarget | undefined {
  const { resources, format } = source.snapshot.config;
  if (resources?.length !== 1) return;
  const { connectionId, resourceId, externalRevision } = resources[0];
  return { connectionId, resourceId, externalRevision, format };
}

function unsupported(): never {
  throw new EmapError(
    'CAPABILITY_UNAVAILABLE',
    'Expected a single resource with conditional staging and a verifiable receipt',
  );
}

function unknownOutcome(intent: WriteIntent): never {
  throw new EmapError(
    'COMMIT_FAILED',
    'External outcome unknown. Reconcile the receipt before retrying',
    { requestId: intent.requestId },
  );
}

function verifyReceipt(intent: WriteIntent, receipt: SaveReceipt | undefined) {
  if (
    !receipt ||
    receipt.requestId !== intent.requestId ||
    receipt.resourceId !== intent.target.resourceId ||
    !receipt.externalRevision ||
    receipt.externalRevision === intent.target.externalRevision ||
    (intent.confirmedRevision !== undefined &&
      receipt.externalRevision !== intent.confirmedRevision)
  )
    unknownOutcome(intent);
  return receipt;
}

async function inspectWrite(session: ConnectionSession, intent: WriteIntent) {
  if (!session.inspect) unsupported();
  let receipt: SaveReceipt | undefined;
  try {
    receipt = await session.inspect(intent.requestId);
  } catch {
    unknownOutcome(intent);
  }
  if (!receipt && !intent.confirmedRevision) return;
  const verified = verifyReceipt(intent, receipt);
  intent.confirmedRevision = verified.externalRevision;
  return verified;
}

class Ledger {
  readonly busy = new Set<string>();
  readonly pending = new Map<string, WriteIntent & { release: () => void }>();
  begin(catalog: Catalog, intent: WriteIntent) {
    const pending = { ...intent, release: catalog.retain([intent.sourceId], 'unconfirmed write') };
    this.pending.set(intent.sourceId, pending);
    return pending;
  }
  settle(id: string) {
    const pending = this.pending.get(id);
    this.pending.delete(id);
    pending?.release();
  }
}

const ledgers = new WeakMap<Catalog, Ledger>();

export function assertWritesSettled(catalog: Catalog) {
  const ledger = ledgers.get(catalog);
  if (!ledger) return;
  for (const [id, source] of catalog.state.sources) {
    if (ledger.pending.get(id)?.generation === source.generation) {
      throw new EmapError(
        'COMMIT_FAILED',
        'Reconcile external writes before capturing the workspace',
        { sourceId: id },
      );
    }
    if (ledger.busy.has(id))
      throw new EmapError('RESOURCE_IN_USE', 'Source persistence is active', { sourceId: id });
  }
}

export class PersistenceController {
  private readonly ledger: Ledger;
  private readonly running = new Set<Promise<unknown>>();
  private closed = false;

  constructor(
    private readonly catalog: Catalog,
    private readonly readers: SourceReaders,
  ) {
    this.ledger = ledgers.get(catalog) ?? new Ledger();
    ledgers.set(catalog, this.ledger);
  }

  bind(caller: Caller): PersistenceService {
    return {
      status: (id) => this.status(caller, id),
      save: (id, options) => this.run(id, () => this.write(caller, id, undefined, { ...options })),
      saveAs: (id, target, options) =>
        this.run(id, () => this.write(caller, id, structuredClone(target), { ...options })),
      reconcile: (id) => this.run(id, () => this.reconcile(caller, id)),
      exportCopy: (id, options) =>
        this.run(id, async () => {
          const epoch = caller.signal;
          const base = this.catalog.state.sources.get(id);
          await caller.require('export', [id], 'source.exportCopy');
          caller.checkpoint(epoch);
          if (base !== this.catalog.state.sources.get(id)) conflict();
          const pin = this.catalog.pin([id], 'exportCopy');
          try {
            const { state } = vector(pin.value, caller, id);
            if (base?.resources && !base.resources.available)
              throw new EmapError('RESOURCE_UNAVAILABLE', 'Export requires all source layers');
            const result = await encodeSource(
              state.dataset,
              id,
              options?.format ?? 'geojson',
              this.readers,
              epoch,
            );
            caller.checkpoint(epoch);
            if (base?.resources && !base.resources.available)
              throw new EmapError('RESOURCE_UNAVAILABLE', 'Export requires all source layers');
            if (this.closed || options?.signal?.aborted)
              throw new EmapError('CANCELLED', 'Export cancelled');
            return result;
          } finally {
            pin.release();
          }
        }),
      refresh: (id, options) =>
        this.run(id, () => {
          this.requireConfirmed(id);
          return refreshSource(
            this.catalog,
            caller,
            id,
            this.readers,
            () => this.closed || !!options?.signal?.aborted,
          );
        }),
    };
  }

  private async run<T>(id: string, action: () => Promise<T>) {
    if (this.closed) throw new EmapError('SERVICE_DISPOSED', 'Persistence plugin disposed');
    if (this.ledger.busy.has(id)) throw new EmapError('RESOURCE_IN_USE', 'The source is busy');
    this.ledger.busy.add(id);
    let operation: Promise<T> | undefined;
    try {
      operation = action();
      this.running.add(operation);
      return await operation;
    } finally {
      if (operation) this.running.delete(operation);
      this.ledger.busy.delete(id);
    }
  }

  private currentIntent(id: string) {
    const intent = this.ledger.pending.get(id);
    const source = this.catalog.state.sources.get(id);
    if (
      intent &&
      intent.generation === source?.generation &&
      source.saved?.requestId !== intent.requestId
    )
      return intent;
  }

  private requireConfirmed(id: string) {
    const intent = this.currentIntent(id);
    if (intent) unknownOutcome(intent);
  }

  private status(caller: Caller, id: string): PersistenceStatus {
    const { source } = vector(this.catalog.state, caller, id);
    const { pendingWriteBack, origin, lineage } = source.snapshot;
    return structuredClone({
      pending: !!pendingWriteBack,
      target: boundTarget(source),
      unresolvedRequest: this.currentIntent(id)?.requestId,
      saved: source.saved?.version,
      origin,
      lineage: lineage ?? [],
    });
  }

  private async write(caller: Caller, id: string, target?: SaveTarget, options?: SaveOptions) {
    const epoch = caller.signal;
    const base = this.catalog.state;
    const original = base.sources.get(id);
    const operation = target ? 'sources.saveAs' : 'sources.save';
    const authorize = async () => {
      await caller.require('writeback', [id], operation);
      caller.checkpoint(epoch);
      if (target) await caller.require('manage', [id], operation);
      caller.checkpoint(epoch);
    };
    await authorize();
    if (
      this.catalog.state.sources.get(id) !== original ||
      base.layers.list(id)[0]?.dataset !== this.catalog.state.layers.list(id)[0]?.dataset
    )
      conflict();
    this.requireConfirmed(id);
    const pin = this.catalog.pin([id], 'writeback');
    try {
      const { source, state } = vector(pin.value, caller, id);
      const { config } = source.snapshot;
      if (source.resources && !source.resources.available)
        throw new EmapError('RESOURCE_UNAVAILABLE', 'Write-back requires all source layers');
      if (config.readOnly || (source.resources && !source.resources.complete)) {
        throw new EmapError('READ_ONLY_DATASET', 'Read-only or incomplete source');
      }
      const currentTarget = boundTarget(source);
      const destination = target ?? currentTarget;
      if (
        !destination?.connectionId ||
        !destination.resourceId ||
        (!target && !destination.externalRevision)
      )
        unsupported();
      const rebind =
        !currentTarget ||
        destination.connectionId !== currentTarget.connectionId ||
        destination.resourceId !== currentTarget.resourceId;
      const format = (
        options?.format ??
        destination.format ??
        config.format ??
        'geojson'
      ).toLowerCase();
      if (
        !isGeoJSONFormat(format) ||
        (destination.format !== undefined && !isGeoJSONFormat(destination.format.toLowerCase())) ||
        (!rebind && config.format !== undefined && !isGeoJSONFormat(config.format.toLowerCase()))
      ) {
        throw new EmapError(
          'LOSSY_CONVERSION',
          'Writeback requires a GeoJSON binding. Use exportCopy for detached format conversion.',
        );
      }
      const crs = rebind ? state.dataset.info.crs : (config.crs ?? state.dataset.info.crs);
      const intent: WriteIntent = {
        crs,
        sourceId: id,
        requestId: crypto.randomUUID(),
        version: snapshotRef(state),
        generation: source.generation,
        localRevision: source.contentRevision ?? 0,
        target: { ...destination, format },
        retarget: rebind,
      };
      const pool = this.readers.connections;
      if (!pool) unsupported();
      const check = () => {
        caller.checkpoint(epoch);
        if (this.closed || options?.signal?.aborted)
          throw new EmapError('CANCELLED', 'Write cancelled');
        const current = vector(this.catalog.state, caller, id);
        if (current.source.resources && !current.source.resources.available)
          throw new EmapError('RESOURCE_UNAVAILABLE', 'Write-back requires all source layers');
        if (
          current.source.generation !== intent.generation ||
          current.state !== state ||
          (current.source.contentRevision ?? 0) !== intent.localRevision
        )
          conflict();
      };
      check();
      const idField = config.options?.idField;
      const files = await encodeSource(state.dataset, id, format, this.readers, epoch, {
        crs,
        idField: !rebind && typeof idField === 'string' ? idField : undefined,
      });
      check();
      const bundle: WriteBundle = {
        requestId: intent.requestId,
        sourceId: id,
        target: { ...intent.target },
        snapshot: intent.version,
        files,
      };
      return await pool.withWriter(
        destination.connectionId,
        destination.resourceId,
        async (session, current) => {
          check();
          if (!session.prepare || !session.inspect) unsupported();
          const stage = await session.prepare(bundle);
          try {
            await authorize();
            check();
            if (!current()) throw new EmapError('CONNECTION_CLOSED', 'Write session changed');
          } catch (error) {
            await stage.rollback();
            throw error;
          }
          const pending = this.ledger.begin(this.catalog, intent);
          try {
            pending.confirmedRevision = verifyReceipt(
              pending,
              await stage.commit(),
            ).externalRevision;
          } catch (error) {
            if (error instanceof EmapError && error.code === 'VERSION_CONFLICT') {
              this.ledger.settle(id);
              await stage.rollback();
              throw error;
            }
            unknownOutcome(pending);
          }
          const receipt = await inspectWrite(session, pending);
          if (!receipt) unknownOutcome(pending);
          return this.accept(pending, receipt, () => caller.checkpoint(epoch));
        },
      );
    } finally {
      pin.release();
    }
  }

  private async accept(intent: WriteIntent, receipt: SaveReceipt, check: () => void) {
    check();
    const { sourceId: id, target } = intent;
    const pool = this.readers.connections;
    if (!pool) unsupported();
    const previous = this.catalog.state.sources.get(id);
    const currentLocator = previous?.snapshot.config.resources?.[0];
    const locator: ResourceLocator = {
      connectionId: target.connectionId,
      resourceId: target.resourceId,
      mode: intent.retarget ? 'cached' : (currentLocator?.mode ?? 'cached'),
      externalRevision: receipt.externalRevision,
    };
    const resources = intent.retarget ? await pool.acquire([locator]) : undefined;
    let committed = false;
    try {
      check();
      if (resources && (!resources.complete || !resources.available))
        throw new EmapError('RESOURCE_UNAVAILABLE', 'Cannot rebind incomplete output');
      const base = this.catalog.state;
      const current = base.sources.get(id);
      if (!current || current.generation !== intent.generation) conflict();
      const old = current.snapshot;
      let options = old.config.options;
      if (intent.retarget && isGeoJSONFormat(target.format) && options?.idField !== undefined) {
        const { idField: _idField, ...rest } = options;
        options = rest;
      }
      const next: SourceRecord = {
        ...current,
        saved: { requestId: intent.requestId, version: intent.version },
        resources: resources ?? current.resources,
        snapshot: {
          ...old,
          resourceByLayer: intent.retarget ? undefined : old.resourceByLayer,
          origin: old.origin ?? {
            format: old.config.format ?? 'geojson',
            resources: old.config.resources ?? [],
            time: new Date().toISOString(),
          },
          lineage: [
            ...(old.lineage ?? []),
            {
              operation: intent.retarget ? 'sources.saveAs' : 'sources.save',
              version: '1',
              parameters: { format: target.format ?? 'geojson' },
              inputs: base.layers.list(id).map(({ layer }) => ({
                sourceId: id,
                dataLayerId: layer.id,
                snapshot: intent.version,
              })),
            },
          ],
          config: {
            ...old.config,
            options,
            resources: [locator],
            format: target.format,
            crs: intent.crs,
          },
          pendingWriteBack: (current.contentRevision ?? 0) !== intent.localRevision,
        },
      };
      this.catalog.publish({
        base,
        origin: 'system',
        sourceIds: [id],
        sources: new Map([[id, next]]),
        datasets: new Map(),
      });
      if (!intent.retarget) current.resources?.confirmRevision?.(receipt.externalRevision);
      committed = true;
      this.ledger.settle(id);
      if (resources) {
        try {
          await current.resources?.release();
        } catch (error) {
          this.catalog.fire('error', { error });
        }
      }
      return receipt;
    } finally {
      if (!committed) await resources?.release();
    }
  }

  private async reconcile(caller: Caller, id: string) {
    const epoch = caller.signal;
    const pending = this.currentIntent(id);
    await caller.require('writeback', [id], 'sources.reconcile');
    if (pending?.retarget) await caller.require('manage', [id], 'sources.reconcile');
    caller.checkpoint(epoch);
    const source = vector(this.catalog.state, caller, id).source;
    if (!pending) return;
    if (pending.generation !== source.generation) conflict();
    const pool = this.readers.connections;
    if (!pool) unsupported();
    return pool.withWriter(
      pending.target.connectionId,
      pending.target.resourceId,
      async (session) => {
        const receipt = await inspectWrite(session, pending);
        caller.checkpoint(epoch);
        if (!receipt) {
          this.ledger.settle(id);
          return;
        }
        return this.accept(pending, receipt, () => caller.checkpoint(epoch));
      },
    );
  }

  async dispose() {
    this.closed = true;
    await Promise.allSettled(this.running);
  }
}
