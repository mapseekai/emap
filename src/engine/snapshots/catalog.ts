import { bindTables } from '../../domain/data/table';
import type { CRS } from '../../domain/geo/crs/crs';
import { equalsCRS } from '../../domain/geo/crs/crs';
import { describeRaster } from '../../domain/raster/dataset';
import type { RasterDatasetSnapshot, SourceSnapshot } from '../../domain/snapshots/workspace';
import { EmapError } from '../../shared/emap-error';
import type { ResourceLease } from '../connections/pool';
import { assertWritesSettled } from '../connections/persistence';
import type { AccessPolicy, Caller } from '../workspace/access';
import type { Catalog, CatalogState, SourceRecord } from '../workspace/catalog';
import { closeRecords, type SourceReaders } from '../workspace/import/decode';
import type { AssetStore } from './assets';
import { invalid } from './validation';
import type { WorkspaceArchive, WorkspacePersistence } from './workspace';

function defaultKey(crs: CRS) {
  if (crs.type === 'unknown') invalid('An unknown CRS cannot identify a default dataset');
  return typeof crs.coordinateSystem === 'string'
    ? crs.coordinateSystem
    : JSON.stringify(crs.coordinateSystem);
}

function assertEmpty(catalog: Catalog) {
  if (
    catalog.hasDisplays ||
    catalog.state.sources.size ||
    catalog.state.datasets.size ||
    catalog.state.directoryRevision
  ) {
    throw new EmapError('RESOURCE_IN_USE', 'Restore requires a fresh, empty workspace');
  }
}

async function materialize(input: unknown) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (input instanceof Blob) return new Uint8Array(await input.arrayBuffer());
  throw new EmapError(
    'LOSSY_CONVERSION',
    'Provide the original raster bytes or a versioned external resource',
  );
}

function rasterDescriptor(record: SourceRecord) {
  if (!record.raster || !record.rasterDatasetId) invalid('No live raster session');
  const { id } = record.snapshot;
  const raster = describeRaster(id, record.rasterDatasetId, record.raster.source.metadata);
  const { bounds, origin, resolution, levels, alphaBand, width, height, bands, palette, info } =
    raster;
  const metadata = {
    crs: info.crs ?? ({ type: 'unknown', coordinateSystem: null } as const),
    bounds,
    origin,
    resolution,
    levels,
    width,
    height,
    alphaBand,
    ...(palette && { palette }),
    bands: bands.map(({ noData, ...band }) => ({
      ...band,
      noData:
        noData === null
          ? ({ kind: 'unset' } as const)
          : Number.isNaN(noData)
            ? ({ kind: 'nan' } as const)
            : ({ kind: 'finite', value: noData } as const),
    })),
  };
  return { id: raster.id, metadata };
}

function sameGrid(expected: RasterDatasetSnapshot, record: SourceRecord) {
  const { crs: liveCrs, ...live } = rasterDescriptor(record).metadata;
  const { crs: savedCrs, ...saved } = expected.metadata;
  const sameCRS =
    (liveCrs.type === 'unknown' && savedCrs.type === 'unknown') || equalsCRS(liveCrs, savedCrs);
  if (!sameCRS || JSON.stringify(live, orderedKeys) !== JSON.stringify(saved, orderedKeys)) {
    throw new EmapError('VERSION_CONFLICT', 'Raster grid or band metadata changed since capture');
  }
}

function orderedKeys(_key: string, value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
}

async function reopen(
  snapshot: SourceSnapshot,
  archive: WorkspaceArchive,
  readers: SourceReaders,
  signal: AbortSignal,
): Promise<SourceRecord> {
  const { id, config } = snapshot;
  const raster = archive.rasters?.find((item) => item.sourceId === id);
  const bytes = archive.rasterInputs?.get(id);
  const required =
    config.resources &&
    !bytes &&
    (raster || config.resources.some((locator) => locator.mode === 'linked'));
  let resources: ResourceLease | undefined;
  let pool;
  try {
    if (required && readers.connections) {
      try {
        resources = await readers.connections.acquire(config.resources, signal);
        if (!raster && !resources.complete) {
          await resources.release();
          resources = undefined;
        }
      } catch (error) {
        if (
          !(
            error instanceof EmapError &&
            (error.code === 'NOT_FOUND' ||
              error.code === 'CONNECTION_CLOSED' ||
              error.code === 'RESOURCE_UNAVAILABLE')
          )
        )
          throw error;
      }
    }
    if (!resources && required && config.resources) {
      resources = {
        locators: config.resources,
        available: false,
        availableAt: (index) => !raster && config.resources?.[index]?.mode === 'cached',
        complete:
          !raster &&
          archive.datasets.some((dataset) => dataset.layers.some((layer) => layer.sourceId === id)),
        values: [],
        release: async () => {},
      };
    }
    signal.throwIfAborted();
    const input = bytes ?? resources?.values[0];
    if (raster && input !== undefined) {
      if (!readers.raster) throw new EmapError('SERVICE_UNAVAILABLE', 'Raster decoder unavailable');
      pool = await readers.raster(input, signal);
      signal.throwIfAborted();
    }
    const record = {
      snapshot: raster ? { ...snapshot, config: { ...config, readOnly: true } } : snapshot,
      generation: crypto.randomUUID(),
      resources,
      raster: pool,
      rasterDatasetId: raster?.id,
      rasterInput: raster && input,
    };
    if (raster && pool) sameGrid(raster, record);
    return record;
  } catch (error) {
    await closeRecords([{ snapshot, generation: id, resources, raster: pool }]);
    throw error;
  }
}

export function createWorkspacePersistence(
  catalog: Catalog,
  caller: Caller,
  assets: AssetStore,
  readers: SourceReaders,
  access: AccessPolicy,
): WorkspacePersistence {
  let extensions: WorkspaceArchive['extensions'];
  let profiles: WorkspaceArchive['connections'];
  const pins = new WeakMap<WorkspaceArchive, CatalogState>();

  return {
    assets,
    async authorize(action, ids) {
      const epoch = caller.signal;
      const base = catalog.state;
      const check = () => {
        caller.checkpoint(epoch);
        if (action === 'export') assertWritesSettled(catalog);
        if (action === 'manage') {
          assertEmpty(catalog);
          if (catalog.state !== base)
            throw new EmapError('VERSION_CONFLICT', 'Restore target has changed');
        } else {
          for (const id of ids) caller.assertRead(id);
        }
      };
      check();
      await caller.require(action, ids);
      check();
      for (const id of ids) {
        await caller.require('read', [id]);
        check();
      }
      return check;
    },

    read() {
      caller.checkpoint();
      assertWritesSettled(catalog);
      const state = catalog.state;
      const ids = [...state.sources.keys()];
      for (const id of ids) caller.assertRead(id);
      const defaults = new Map<string, string>();
      for (const { dataset, isDefault } of state.datasets.values()) {
        if (!isDefault) continue;
        if (!dataset.info.crs) invalid('Default dataset lacks a CRS');
        defaults.set(defaultKey(dataset.info.crs), dataset.id);
      }
      const sources = [...state.sources.values()].map((record) => {
        if (record.resources && !record.resources.complete) {
          throw new EmapError(
            'RESOURCE_UNAVAILABLE',
            'Cannot capture an incomplete cache as a native dataset',
          );
        }
        return record.snapshot;
      });
      const needed = new Set(
        sources.flatMap(
          (source) => source.config.resources?.map((locator) => locator.connectionId) ?? [],
        ),
      );
      const profilesById = new Map(profiles?.map((profile) => [profile.id, profile]));
      for (const config of readers.connections?.configurations() ?? [])
        profilesById.set(config.id, config);
      const connections = [...profilesById.values()].filter((config) => needed.has(config.id));
      const value: WorkspaceArchive = {
        crs: state.crs,
        ...(extensions && { extensions }),
        sources,
        datasets: [...state.datasets.values()].map((item) =>
          catalog.withFeatureFloor(item.dataset),
        ),
        defaultDatasets: Object.fromEntries(defaults),
        ...(connections.length ? { connections } : {}),
      };
      const lease = catalog.pin(ids, 'snapshot');
      pins.set(value, lease.value);
      return {
        value,
        release() {
          pins.delete(value);
          lease.release();
        },
      };
    },

    async collectRasters(archive, write) {
      const state = pins.get(archive);
      if (!state) throw new EmapError('STALE_REFERENCE', 'Snapshot read lease expired');
      const rasters: RasterDatasetSnapshot[] = [];
      for (const [sourceId, record] of state.sources) {
        if (!record.raster) {
          if (record.snapshot.type === 'raster' || record.snapshot.type === 'image') {
            throw new EmapError(
              'RESOURCE_UNAVAILABLE',
              'Restore the original raster before recapturing',
            );
          }
          continue;
        }
        const { id, metadata } = rasterDescriptor(record);
        const resource = record.snapshot.config.resources?.[0];
        const asset =
          resource?.mode === 'linked' && resource.externalRevision
            ? { kind: 'resource' as const, locator: resource, format: 'raster.v1' }
            : await write('raster.v1', await materialize(record.rasterInput));
        rasters.push({ kind: 'raster', sourceId, id, metadata, asset });
      }
      return rasters;
    },

    async restore(archive, check) {
      check();
      assertEmpty(catalog);
      const base = catalog.state;
      const signal = caller.signal;
      const defaults = new Set(Object.values(archive.defaultDatasets));
      const sources = new Map<string, SourceRecord>();
      const sourceIds = archive.sources.map((source) => source.id);
      try {
        for (const source of archive.sources) {
          check();
          sources.set(source.id, await reopen(source, archive, readers, signal));
        }
        check();
        await access.refresh(sourceIds);
        check();
        for (const id of sourceIds) caller.assertRead(id);
        for (const dataset of archive.datasets) {
          await bindTables(dataset.layers, catalog.adapters?.tables, signal);
          check();
        }
        const datasets = new Map(
          archive.datasets.map((dataset) => [
            dataset.id,
            {
              dataset,
              replace: true,
              isDefault: defaults.has(dataset.id),
              changed: ['topology'] as const,
            },
          ]),
        );
        catalog.publish({
          base,
          crs: archive.crs,
          origin: 'restore',
          sourceIds,
          sources,
          datasets,
        });
        extensions = archive.extensions;
        profiles = archive.connections;
      } catch (error) {
        access.forget(sourceIds.filter((id) => !catalog.state.sources.has(id)));
        await closeRecords(sources.values());
        throw error;
      }
    },
  };
}
