import { awaitWithSignal } from '../../../shared/await-with-signal';
import { crsKey, equalsCRS } from '../../../domain/geo/crs/crs';
import type { ReadySourceLoadPlan } from '../../../domain/source/config';
import { EmapError } from '../../../shared/emap-error';
import { topologyPeak } from '../../data/topology-budget';
import {
  buildVectorDataset,
  hasPaths,
  projectStagedVector,
  type StagedVector,
} from '../../data/vector';
import type { AccessPolicy, Caller } from '../access';
import {
  type Catalog,
  type CatalogState,
  conflict,
  type DatasetWrite,
  type SourceRecord,
} from '../catalog';
import {
  type CapturedRequest,
  closeRecords,
  type Decoded,
  decodeEntry,
  type SourceReaders,
  sourceParser,
} from './decode';
import { checkId, resolveTargets, type TargetGroup } from './targets';

interface Batch {
  readonly group: TargetGroup;
  readonly parts: StagedVector[];
  readonly key: string;
}

export interface ImportPlan {
  readonly release: () => void;
  readonly summary: ReadySourceLoadPlan;
  readonly base: CatalogState;
  readonly signal: AbortSignal;
  readonly owners: readonly string[];
  readonly sources: ReadonlyMap<string, SourceRecord>;
  readonly batches: readonly Batch[];
  readonly crs: CatalogState['crs'];
}

export async function prepareImport(
  catalog: Catalog,
  caller: Caller,
  request: CapturedRequest,
  readers: SourceReaders,
  signal: AbortSignal,
): Promise<ImportPlan> {
  const authorization = caller.signal;
  signal.throwIfAborted();
  const base = catalog.state;
  const { entries, options } = request;
  const defaults = {
    ...options,
    sourceCrs: options.sourceCrs && sourceParser(readers)(options.sourceCrs),
  };
  const owners = new Set<string>();
  for (const { id } of entries) {
    checkId(id);
    if (owners.has(id) || base.sources.has(id))
      throw new EmapError('INVALID_INPUT', 'A source ID is already in use');
    owners.add(id);
  }
  await awaitWithSignal(caller.require('manage', [...owners], 'sources.add'), signal);
  const inputs: Decoded[] = [];
  try {
    let bytes = 0;
    for (const [index, entry] of entries.entries()) {
      caller.checkpoint(authorization);
      signal.throwIfAborted();
      const item = await decodeEntry(entry, defaults, readers, signal, request.sizes[index]);
      inputs.push(item);
      bytes += item.estimatedBytes;
      if (readers.maxBytes !== undefined && bytes > readers.maxBytes)
        throw new EmapError('RESOURCE_LIMIT', 'The batch exceeds the import budget');
    }
    const targets = resolveTargets(catalog.directory(base), inputs, defaults);
    const groups = new Map<TargetGroup, Batch>();
    const sources = new Map<string, SourceRecord>();
    const items: ReadySourceLoadPlan['items'][number][] = [];
    for (const [i, input] of inputs.entries()) {
      const { group, transform, original } = targets.items[i];
      const { id, estimatedBytes, record } = input;
      sources.set(id, { ...record, importer: caller.initiator });
      if (!group) {
        items.push({ id, estimatedBytes, action: 'register', transform: false, affected: [] });
        continue;
      }
      let batch = groups.get(group);
      const action = group.datasetId || batch ? 'join' : 'create';
      if (!batch) {
        batch = { group, parts: [], key: 'group-' + (groups.size + 1) };
        groups.set(group, batch);
      }
      for (const owner of group.sourceIds) {
        const resource = base.sources.get(owner)?.resources;
        if (resource && (!resource.complete || !resource.available))
          throw new EmapError(
            'RESOURCE_UNAVAILABLE',
            'The import requires complete materialization',
          );
        owners.add(owner);
      }
      items.push({
        id,
        estimatedBytes,
        action,
        finalCrs: group.crs,
        transform,
        affected: group.sourceIds.filter((source) => caller.readable(source)),
        groupKey: batch.key,
      });
      for (const part of input.parts) {
        const staged = { ...part, crs: original ?? group.crs };
        batch.parts.push(
          transform && group.crs
            ? await projectStagedVector(staged, group.crs, signal, catalog.adapters)
            : staged,
        );
      }
    }
    const all = [...owners];
    if (all.length > entries.length)
      await awaitWithSignal(caller.require('manage', all, 'sources.add'), signal);
    caller.checkpoint(authorization);
    signal.throwIfAborted();
    const batches = [...groups.values()];
    const summary = { planId: crypto.randomUUID(), items, buildCount: targets.buildCount };
    let release: () => void;
    try {
      release = catalog.memory.pinDatasets(
        'message',
        batches.flatMap((batch) => batch.parts),
      );
    } catch (error) {
      if (error instanceof RangeError)
        throw new EmapError('RESOURCE_LIMIT', 'Import staging exceeds the workspace budget');
      throw error;
    }
    return {
      release,
      base,
      signal: authorization,
      sources,
      owners: all,
      batches,
      crs: targets.crs,
      summary,
    };
  } catch (error) {
    await closeRecords(inputs.map((item) => item.record));
    throw error;
  }
}

function importKeys(plan: ImportPlan) {
  const keys = plan.owners.map((id) => 'source:' + id);
  for (const { group } of plan.batches) {
    if (group.datasetId) keys.push('dataset:' + group.datasetId);
    if (group.isDefault && group.crs) keys.push('default:' + crsKey(group.crs));
  }
  return keys;
}

function current(catalog: Catalog, caller: Caller, plan: ImportPlan, signal: AbortSignal) {
  caller.checkpoint(plan.signal);
  signal.throwIfAborted();
  const state = catalog.state;
  if (state.crs !== plan.base.crs && (!state.crs || (plan.crs && !equalsCRS(plan.crs, state.crs))))
    conflict();
  for (const {
    group: { datasetId, isDefault, crs },
  } of plan.batches) {
    if (datasetId) {
      if (state.datasets.get(datasetId) !== plan.base.datasets.get(datasetId)) conflict();
    } else if (isDefault && crs && plan.base.directoryRevision !== state.directoryRevision) {
      for (const slot of state.datasets.values()) {
        const existing = slot.dataset.info.crs;
        if (slot.isDefault && existing && equalsCRS(crs, existing)) conflict();
      }
    }
  }
  for (const id of plan.owners) {
    const record = state.sources.get(id);
    if (plan.base.sources.get(id) !== record) conflict();
    if (record?.resources && (!record.resources.available || !record.resources.complete))
      conflict();
  }
  for (const record of plan.sources.values())
    if (record.resources && !record.resources.available) conflict();
  return state;
}

export async function commitImport(
  catalog: Catalog,
  caller: Caller,
  plan: ImportPlan,
  signal: AbortSignal,
  access: AccessPolicy,
) {
  try {
    const reservation = { reads: [], writes: importKeys(plan), bytes: 0 };
    await catalog.resources.run(reservation, signal, async () => {
      current(catalog, caller, plan, signal);
      await awaitWithSignal(caller.require('manage', plan.owners, 'sources.add'), signal);
      await buildAndPublish(catalog, caller, plan, signal, access);
    });
  } catch (error) {
    await closeRecords(plan.sources.values());
    throw error;
  } finally {
    plan.release();
  }
}

async function buildAndPublish(
  catalog: Catalog,
  caller: Caller,
  plan: ImportPlan,
  signal: AbortSignal,
  access: AccessPolicy,
) {
  const { base, batches, owners, sources, crs } = plan;
  const writes = new Map<string, DatasetWrite>();
  const candidates: (() => void)[] = [];
  try {
    current(catalog, caller, plan, signal);
    for (const { group, parts } of batches) {
      const previous = group.datasetId ? base.datasets.get(group.datasetId)?.dataset : undefined;
      const id = previous?.id ?? crypto.randomUUID();
      const bytes = parts.some((part) => hasPaths(part.layers))
        ? topologyPeak(previous ? [previous, ...parts] : parts)
        : 0;
      const finish = catalog.memory.claim('worker', bytes);
      const dataset = await buildVectorDataset({
        adapters: catalog.adapters,
        id,
        previous,
        staged: parts,
        signal,
        name: previous?.name ?? parts[0].layers[0].name,
        info: { ...previous?.info, crs: group.crs },
      }).finally(finish);
      current(catalog, caller, plan, signal);
      try {
        candidates.push(catalog.memory.pinDatasets('message', [dataset]));
      } catch (error) {
        if (error instanceof RangeError)
          throw new EmapError('RESOURCE_LIMIT', 'Topology candidate exceeds the workspace budget');
        throw error;
      }
      const layers = new Map(
        parts.flatMap((part) => part.layers.map((layer) => [layer.id, []] as const)),
      );
      const topology = dataset.arcs !== previous?.arcs;
      writes.set(id, {
        dataset,
        isDefault: group.isDefault,
        layers,
        changed: topology
          ? ['topology', 'geometry']
          : parts.some((part) => part.layers.some((layer) => layer.shapes))
            ? ['geometry']
            : ['metadata'],
      });
    }
    const publish = await access.stagePublication([...sources.keys()], signal);
    current(catalog, caller, plan, signal);
    await awaitWithSignal(caller.require('manage', owners, 'sources.add'), signal);
    const validated = current(catalog, caller, plan, signal);
    publish(() =>
      catalog.publish({
        base: validated,
        initiator: caller.initiator,
        origin: 'system',
        sourceIds: owners,
        sources,
        datasets: writes,
        crs: validated.crs ?? crs,
      }),
    );
  } finally {
    for (const release of candidates) release();
  }
}
