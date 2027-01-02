import { parseCRS, equalsCRS } from '../../domain/geo/crs/crs';
import type { XY } from '../../domain/data/dataset';
import type { RasterDisplayService, RasterOpenOptions } from '../../domain/raster/view';
import type { RasterReference } from '../../domain/raster/types';
import type { RasterLayerSpecification } from '../../domain/style/specification';
import type { SourceService, BinaryFile } from '../../domain/source/config';
import { rasterBands, validateRasterStyle } from '../../domain/raster/paint';
import { projectPositions } from '../data/project';
import { EmapError } from '../../shared/emap-error';
import type { MapSurface } from './surface';

export function rasterDisplay(
  surface: MapSurface,
  sources: SourceService,
  prepare: (file: BinaryFile, options: RasterOpenOptions) => Promise<BinaryFile>,
) {
  const { catalog, layers, caller, scene, importedRasters } = surface;
  const lifetime = new AbortController();
  const checkpoint = () => {
    if (lifetime.signal.aborted)
      throw new EmapError('SERVICE_DISPOSED', 'Raster display has closed');
    caller.checkpoint();
  };
  const layer = (id: string) => {
    checkpoint();
    const spec = layers.require(id);
    if (spec.type !== 'raster')
      throw new EmapError('INVALID_INPUT', 'Expected a raster display layer');
    return spec;
  };
  const pool = (spec: RasterLayerSpecification) => {
    caller.assertRead(spec.source);
    const record = catalog.state.sources.get(spec.source);
    if (!record?.raster || (record.resources && !record.resources.available))
      throw new EmapError('RESOURCE_UNAVAILABLE', 'Native raster is unavailable');
    return record.raster;
  };
  const release = async (source: string) => {
    const raster = catalog.state.sources.get(source)?.raster;
    if (!raster || !importedRasters.has(raster)) return;
    const plan = await sources.preflightRemoveSource(source);
    if (catalog.state.sources.get(source)?.raster !== raster) {
      sources.cancelPlan(plan.planId);
      return;
    }
    await sources.confirmRemoveSource(plan, { detachLayers: false });
  };
  const all = () =>
    layers.list().filter((spec): spec is RasterLayerSpecification => spec.type === 'raster');
  const service: RasterDisplayService = {
    async addFile(id, file, options = {}) {
      checkpoint();
      options.signal?.throwIfAborted();
      if (layers.get(id)) throw new EmapError('INVALID_INPUT', 'Raster display ID is in use');
      const data = await prepare(file, options);
      checkpoint();
      options.signal?.throwIfAborted();
      await sources.addSource(id, {
        type: 'raster',
        data,
        access: 'file',
        name: file.name ?? id,
        format: 'geotiff',
      });
      const record = catalog.state.sources.get(id);
      if (!record?.raster || record.rasterInput !== data)
        throw new EmapError('STALE_REFERENCE', 'Imported raster was replaced');
      importedRasters.add(record.raster);
      try {
        checkpoint();
        options.signal?.throwIfAborted();
        const spec: RasterLayerSpecification = {
          id,
          source: id,
          type: 'raster',
          paint: options.style,
        };
        const metadata = structuredClone(pool(spec).source.metadata);
        const installed = layers.get(id);
        if (installed?.type === 'raster' && installed.source === id)
          layers.update(id, (layer) => {
            if (layer.type === 'raster') layer.paint = spec.paint;
          });
        else layers.add(spec);
        return metadata;
      } catch (error) {
        if (caller.active && catalog.state.sources.get(id)?.raster === record.raster)
          await release(id);
        throw error;
      }
    },
    getLayers() {
      checkpoint();
      return all();
    },
    async getBounds(id) {
      const spec = layer(id);
      const raster = pool(spec);
      const { crs, bounds } = raster.source.metadata;
      const from = parseCRS(crs),
        to = surface.camera.crs;
      if (equalsCRS(from, to)) return [...bounds];
      const positions: XY[] = [];
      const [xmin, ymin, xmax, ymax] = bounds;
      for (let i = 0; i <= 16; i++) {
        const x = xmin + ((xmax - xmin) * i) / 16,
          y = ymin + ((ymax - ymin) * i) / 16;
        positions.push([x, ymin], [x, ymax], [xmin, y], [xmax, y]);
      }
      const projected = await projectPositions(
        from,
        to,
        positions,
        caller.signal,
        catalog.adapters,
      );
      if (pool(layer(id)) !== raster || !equalsCRS(to, surface.camera.crs))
        throw new EmapError('STALE_REFERENCE', 'Raster or display changed');
      let left = Infinity,
        right = -Infinity,
        bottom = Infinity,
        top = -Infinity;
      for (const [x, y] of projected) {
        left = Math.min(left, x);
        right = Math.max(right, x);
        bottom = Math.min(bottom, y);
        top = Math.max(top, y);
      }
      return [left, bottom, right, top];
    },
    getStats() {
      checkpoint();
      let cachedBytes = 0,
        activeReads = 0,
        queuedReads = 0;
      const diagnostics = scene.rasterStats();
      const performance: Record<string, number> = { ...diagnostics.performance };
      const seen = new Set<string>();
      for (const spec of all()) {
        if (seen.has(spec.source)) continue;
        seen.add(spec.source);
        const reader = catalog.state.sources.get(spec.source)?.raster;
        if (!reader) continue;
        const state = reader.stats(),
          metrics = reader.source.getProcessingStats?.();
        cachedBytes += state.bytes + (metrics?.blockCacheBytes ?? 0);
        activeReads += state.leases;
        queuedReads += metrics?.queuedTasks ?? 0;
        if (metrics)
          for (const [key, value] of Object.entries(metrics))
            if (typeof value === 'number') performance[key] = (performance[key] ?? 0) + value;
      }
      return {
        ...diagnostics,
        performance,
        activeReads,
        queuedReads,
        cachedBytes,
        interacting: surface.interacting,
      };
    },
    getProcessingStats(id) {
      return structuredClone(pool(layer(id)).source.getProcessingStats?.());
    },
    setStyle(id, change) {
      const spec = layer(id);
      const paint = { ...spec.paint, ...change };
      if ('opacity' in change) delete paint['raster-opacity'];
      if ('resampling' in change) delete paint['raster-resampling'];
      const { metadata } = pool(spec).source;
      if ('bands' in change && !('ranges' in change) && paint.ranges) {
        const previous = rasterBands(metadata, spec.paint ?? {});
        const next = rasterBands(metadata, paint);
        if (previous.length !== next.length || previous.some((band, i) => next[i] !== band))
          delete paint.ranges;
      }
      validateRasterStyle(metadata, paint);
      layers.update(id, (current) => {
        if (current.type === 'raster') current.paint = paint;
      });
    },
    async remove(id) {
      const spec = layer(id);
      layers.remove(id);
      if (!layers.references(spec.source).length) await release(spec.source);
    },
    toReferences() {
      checkpoint();
      const refs = new Map<string, RasterReference>();
      for (const spec of all()) {
        if (refs.has(spec.source) || !catalog.state.sources.get(spec.source)?.raster) continue;
        refs.set(spec.source, structuredClone(pool(spec).source.toReference()));
      }
      return [...refs.values()];
    },
  };
  const detach = scene.onRasterError((event) => {
    if (layers.get(event.layerId)?.type === 'raster') surface.fire('rastererror', event);
  });
  return {
    service,
    dispose() {
      lifetime.abort();
      detach();
    },
  };
}
