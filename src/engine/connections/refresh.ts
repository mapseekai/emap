import { featureIdHighWater } from '../../domain/data/identity';
import { sameValue } from '../../domain/data/values';
import type { DataLayer } from '../../domain/data/dataset';
import type { SourceEntry } from '../../domain/source/config';
import { EmapError } from '../../shared/emap-error';
import { buildVectorDataset, projectStagedVector } from '../data/vector';
import type { Caller } from '../workspace/access';
import { type Catalog, conflict } from '../workspace/catalog';
import { closeRecords, decodeEntry, type SourceReaders } from '../workspace/import/decode';
import { isGeoJSONFormat } from './export';

function matchLayers(
  current: readonly DataLayer[],
  incoming: readonly DataLayer[],
  before?: Readonly<Record<string, number>>,
  after?: Readonly<Record<string, number>>,
) {
  if (current.length !== incoming.length) conflict();
  const used = new Set<string>();
  for (const layer of incoming) {
    const matches = current.filter(
      (item) =>
        (!before || !after || before[item.id] === after[layer.id]) &&
        item.name === layer.name &&
        item.geometry_type === layer.geometry_type &&
        item.layout === layer.layout,
    );
    const original = matches[0];
    if (
      matches.length !== 1 ||
      used.has(original.id) ||
      !sameValue(original.fields ?? [], layer.fields ?? [])
    )
      conflict();
    const high = Math.max(featureIdHighWater(original), featureIdHighWater(layer));
    if (high) layer.metadata = { ...layer.metadata, featureIdHighWater: high };
    layer.id = original.id;
    used.add(original.id);
  }
}

export async function refreshSource(
  catalog: Catalog,
  caller: Caller,
  id: string,
  readers: SourceReaders,
  cancelled: () => boolean,
) {
  const signal = caller.signal;
  const base = catalog.state;
  await caller.require('manage', [id], 'sources.refresh');
  caller.checkpoint(signal);
  caller.assertRead(id);
  if (catalog.state.sources.get(id) !== base.sources.get(id)) conflict();
  const record = base.sources.get(id);
  if (!record) throw new EmapError('NOT_FOUND', 'Source does not exist');
  const { config, name, type, pendingWriteBack } = record.snapshot;
  if (pendingWriteBack)
    throw new EmapError('WRITE_CONFLICT', 'Save or discard local changes before refreshing');
  if (!config.resources?.length || (type !== 'table' && type !== 'vector')) {
    throw new EmapError('CAPABILITY_UNAVAILABLE', 'Refresh requires an external vector or table');
  }
  const previous = base.layers.list(id)[0]?.dataset;
  if (!previous) conflict();
  if (previous.layers.some((layer) => layer.sourceId !== id)) {
    throw new EmapError('RESOURCE_IN_USE', 'Refresh the entire shared dataset together');
  }
  catalog.assertUnused(id, { instanceId: caller.options.instanceId });
  const check = () => {
    caller.checkpoint(signal);
    if (cancelled()) throw new EmapError('CANCELLED', 'Refresh cancelled');
    catalog.assertUnused(id, { instanceId: caller.options.instanceId });
    if (
      catalog.state.sources.get(id) !== record ||
      catalog.state.datasets.get(previous.id)?.dataset !== previous
    )
      conflict();
  };
  check();
  const entry: SourceEntry = {
    id,
    name,
    type,
    format: config.format,
    access: config.access,
    readOnly: config.readOnly,
    metadata: config.metadata,
    options: config.options,
    crs: config.crs,
    resources: config.resources.map(({ connectionId, resourceId, mode }) => ({
      connectionId,
      resourceId,
      mode,
    })),
  };
  const decoded = await decodeEntry(entry, {}, readers, signal);
  try {
    check();
    const incoming = decoded.parts.flatMap((part) => part.layers);
    if (isGeoJSONFormat(config.format) && previous.layers.length === 1 && incoming.length === 1) {
      incoming[0].name = previous.layers[0].name;
    }
    matchLayers(
      previous.layers,
      incoming,
      record.snapshot.resourceByLayer,
      decoded.record.snapshot.resourceByLayer,
    );
    const staged = [];
    for (const part of decoded.parts) {
      const input = { ...part, crs: part.crs ?? decoded.crs };
      const target = previous.info.crs;
      staged.push(
        target && target.type !== 'unknown'
          ? await projectStagedVector(input, target, signal, catalog.adapters)
          : input,
      );
      check();
    }
    const dataset = await buildVectorDataset({
      id: previous.id,
      adapters: catalog.adapters,
      name: previous.name,
      info: previous.info,
      staged,
      signal,
    });
    check();
    await caller.require('manage', [id], 'sources.refresh');
    check();
    if (!decoded.record.resources?.available || !decoded.record.resources.complete) {
      throw new EmapError('RESOURCE_UNAVAILABLE', 'The newly decoded session became unavailable');
    }
    const refreshed = {
      ...decoded.record,
      importer: record.importer,
      snapshot: { ...record.snapshot, config: decoded.record.snapshot.config },
    };
    catalog.publish({
      base,
      origin: 'system',
      contentChanged: true,
      sourceIds: [id],
      sources: new Map([[id, refreshed]]),
      datasets: new Map([
        [
          previous.id,
          {
            dataset,
            replace: true,
            changed: ['topology', 'geometry', 'rows', 'attributes', 'schema'],
          },
        ],
      ]),
    });
  } catch (error) {
    await closeRecords([decoded.record]);
    throw error;
  }
  try {
    await closeRecords([record]);
  } catch (error) {
    catalog.fire('error', { error });
  }
}
