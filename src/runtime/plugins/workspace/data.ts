import type { ProjectionService } from '../../contracts';
import { Context, defineComponent } from 'cordis';
import type { DatasetResolver } from '../../../domain/data/replacements';
import { type CRS, type CRSService, createCRSService } from '../../../domain/geo/crs/crs';
import { ConnectionPool } from '../../../engine/connections/pool';
import { ComputeMemory } from '../../../engine/compute/memory';
import { rebuildSpatial } from '../../../integrations/tasklane/spatial';
import { WorkspaceValidators } from '../../../engine/validators/service';
import { VectorFormats } from '../../../engine/data/vector-formats';
import { bindIndexes } from '../../../engine/query/spatial/service';
import { bindFeatures, bindQuery, bindTopology } from '../../../engine/data/queries';
import type { SpatialOptions } from '../../../engine/query/spatial/dataset-index';
import type { AssetStore } from '../../../engine/snapshots/assets';
import { visibleCommit, type AccessPolicy, type Caller } from '../../../engine/workspace/access';
import { Catalog, type CatalogCommit } from '../../../engine/workspace/catalog';
import type { SourceReaders } from '../../../engine/workspace/import/decode';
import { SourceController } from '../../../engine/workspace/sources';
import { bindRasters } from '../../../engine/workspace/rasters';
import { resolveImportResourceLimits } from '../../../shared/import-resource-limits';
import { emitLocal, localEventName } from '../../composition/events';
import { EmapError } from '../../../shared/emap-error';
import { beforeUnload } from '../../composition/scope';
import { composePresets } from '../../composition/presets';
import { publish, publishFor } from '../../composition/services';
import { createDataAdapters, defaultDataAdapters } from '../data/adapters';

export interface WorkspaceHost {
  readonly caller: Caller;
  readonly access: AccessPolicy;
  readonly crs?: CRS;
  readonly assets?: AssetStore;
  readonly datasetResolver?: DatasetResolver;
  readonly geoPackageWasmUrl?: string;
  readonly spatial?: SpatialOptions;
  readonly limits?: { maxInputBytes?: number; maxMemoryBytes?: number };
}

export interface WorkspaceData extends WorkspaceHost {
  readonly formats: VectorFormats;
  readonly catalog: Catalog;
  readonly sources: SourceController;
  readonly readers: SourceReaders;
  closeSources(): Promise<void>;
}

declare module 'cordis' {
  interface Context {
    /** @internal */
    workspaceHost: WorkspaceHost;
    crsService: CRSService;
    projection: ProjectionService;
    /** @internal */
    workspaceData: WorkspaceData;
    /** @internal */
    connectionPool: ConnectionPool;
    /** @internal */
    openRaster: NonNullable<SourceReaders['raster']>;
  }
}

/** An in-memory directory with independent read services. External providers are optional. */
export const dataPlugin = defineComponent({
  name: 'workspace.data',
  provides: ['workspaceData', 'sources'],
  inject: ['workspaceHost'],
  apply(ctx) {
    const host = ctx.workspaceHost;
    const { access } = host;
    const builtins = host.geoPackageWasmUrl
      ? createDataAdapters({ geoPackageWasmUrl: host.geoPackageWasmUrl })
      : defaultDataAdapters;
    const adapters = {
      ...builtins,
      projection: () => {
        const provider = ctx.get('projection');
        return provider ? Promise.resolve(provider) : builtins.projection();
      },
    };
    const memory = new ComputeMemory(host.limits?.maxMemoryBytes ?? 512 * 1024 ** 2);
    const spatial = {
      ...host.spatial,
      rebuild: typeof Worker === 'function' ? rebuildSpatial : undefined,
    };
    const catalog = new Catalog(host.crs, spatial, adapters, memory);
    const formats = new VectorFormats();
    const readers: SourceReaders = {
      adapters,
      get crsService() {
        return ctx.get('crsService');
      },
      get connections() {
        return ctx.get('connectionPool');
      },
      get raster() {
        return ctx.get('openRaster');
      },
      canSave: () => !!ctx.get('persistence'),
      maxBytes: resolveImportResourceLimits(host.limits).maxInputBytes,
      files: async (files, options) =>
        formats.read(files, options) ??
        (await import('../../../engine/data/formats')).decodeVectorFiles(files, {
          ...options,
          adapters,
        }),
      write: async (dataset, options) =>
        formats.write(dataset, options) ??
        (await import('../../../engine/data/formats')).exportVectorFiles(dataset, {
          ...options,
          adapters,
        }),
    };
    const sources = new SourceController(catalog, access, readers);
    let closing: Promise<void> | undefined;
    const closeSources = () => (closing ??= sources.dispose());
    const data: WorkspaceData = { ...host, catalog, readers, sources, formats, closeSources };
    const committed = (change: CatalogCommit) => {
      const name = localEventName(ctx, 'commit');
      if (!name) return;
      const receipt = visibleCommit(change, host.caller);
      if (receipt) ctx.emit(name, receipt);
    };
    const failed = ({ error }: { error: unknown }) => emitLocal(ctx, 'error', { error });
    catalog.on<CatalogCommit>('commit', committed);
    catalog.on<{ error: unknown }>('error', failed);
    ctx.effect(() => async () => {
      catalog.off<CatalogCommit>('commit', committed);
      catalog.off<{ error: unknown }>('error', failed);
      try {
        await closeSources();
      } finally {
        catalog.dispose();
      }
    });
    ctx.provide('workspaceData', data);
    publishFor(ctx, 'sources', (token) => sources.bind(access.caller(token)));
  },
});

export const crsPlugin = defineComponent({
  name: 'workspace.crs',
  provides: ['crsService'],
  apply(ctx) {
    publish(ctx, 'crsService', createCRSService());
  },
});

export const queryPlugin = defineComponent({
  name: 'workspace.query',
  provides: ['query'],
  inject: ['workspaceData'],
  apply(ctx) {
    const { catalog, access } = ctx.workspaceData;
    publishFor(ctx, 'query', (token) => bindQuery(catalog, access.caller(token)));
  },
});

export const featuresPlugin = defineComponent({
  name: 'workspace.features',
  provides: ['features'],
  inject: ['workspaceData'],
  apply(ctx) {
    const { catalog, access } = ctx.workspaceData;
    publishFor(ctx, 'features', (token) => bindFeatures(catalog, access.caller(token)));
  },
});

export const topologyPlugin = defineComponent({
  name: 'workspace.topology',
  provides: ['topology'],
  inject: ['workspaceData'],
  apply(ctx) {
    const { catalog, access } = ctx.workspaceData;
    publishFor(ctx, 'topology', (token) => bindTopology(catalog, access.caller(token)));
  },
});

export const indexPlugin = defineComponent({
  name: 'workspace.indexes',
  provides: ['indexes'],
  inject: ['workspaceData'],
  apply(ctx) {
    const { catalog, access } = ctx.workspaceData;
    publishFor(ctx, 'indexes', (token) => bindIndexes(catalog, access.caller(token)));
  },
});

export const validationPlugin = defineComponent({
  name: 'workspace.validators',
  provides: ['validators'],
  inject: ['workspaceData'],
  apply(ctx) {
    const { catalog, caller, access } = ctx.workspaceData;
    const validators = new WorkspaceValidators(catalog, caller);
    ctx.effect(() => () => validators.dispose());
    publishFor(ctx, 'validators', (token) => validators.bind(access.caller(token)));
  },
});

export const rasterPlugin = defineComponent({
  name: 'workspace.rasters',
  provides: ['rasters', 'openRaster'],
  inject: ['workspaceData'],
  apply(ctx) {
    const { catalog, access } = ctx.workspaceData;
    let sessions = 0;
    const release = () => {
      sessions--;
    };
    beforeUnload(ctx, () => {
      for (const [sourceId, record] of catalog.state.sources)
        if (record.raster)
          throw new EmapError(
            'RESOURCE_IN_USE',
            'Remove the active raster source before unloading',
            { sourceId },
          );
      if (sessions) throw new EmapError('RESOURCE_IN_USE', 'A raster import or restore is pending');
    });
    ctx.provide('openRaster', async (input, signal) => {
      sessions++;
      try {
        const { openRasterInput } = await import('../../../integrations/geotiff/raster-input');
        const pool = await openRasterInput(input, signal);
        pool.signal.addEventListener('abort', release, { once: true });
        return pool;
      } catch (error) {
        release();
        throw error;
      }
    });
    publishFor(ctx, 'rasters', (token) => bindRasters(catalog, access.caller(token)));
  },
});

export const connectionPlugin = defineComponent({
  name: 'workspace.connections',
  provides: ['connections', 'connectionPool'],
  inject: ['workspaceData'],
  apply(ctx) {
    const data = ctx.workspaceData;
    const connections = new ConnectionPool();
    const changed = ({ id }: { id: string }) => data.catalog.fire('availability', { id });
    connections.on<{ id: string }>('availability', changed);
    const failed = ({ error }: { error: unknown }) => emitLocal(ctx, 'error', { error });
    connections.on<{ error: unknown }>('error', failed);
    beforeUnload(ctx, () => connections.assertIdle());
    ctx.effect(() => async () => {
      connections.off<{ error: unknown }>('error', failed);
      connections.off<{ id: string }>('availability', changed);
      try {
        if (!ctx[Context.root].fiber.isRunning) await data.closeSources();
      } finally {
        await connections.dispose();
      }
    });
    ctx.provide('connectionPool', connections);
    publish(ctx, 'connections', connections);
  },
});

export const dataPreset = composePresets({
  workspace: [crsPlugin, dataPlugin, featuresPlugin, queryPlugin, topologyPlugin],
});
