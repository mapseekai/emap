import type { RasterService } from '../../domain/raster/access';
import { describeRaster } from '../../domain/raster/dataset';
import { createAbortScope } from '../../shared/abort-scope';
import { EmapError } from '../../shared/emap-error';
import type { Caller } from './access';
import { type Catalog, conflict } from './catalog';

export function bindRasters(catalog: Catalog, caller: Caller): RasterService {
  const resolve = (id: string) => {
    caller.assertRead(id);
    const record = catalog.state.sources.get(id);
    if (
      !record?.raster ||
      !record.rasterDatasetId ||
      (record.resources && !record.resources.available)
    )
      throw new EmapError('RESOURCE_UNAVAILABLE', 'Expected an available raster source');
    return {
      reader: record.raster,
      datasetId: record.rasterDatasetId,
      generation: record.generation,
    };
  };
  return {
    describe(id) {
      const { reader, datasetId } = resolve(id);
      return describeRaster(id, datasetId, reader.source.metadata);
    },
    stats: (id) => resolve(id).reader.stats(),
    async readWindow(id, request, signal) {
      const { reader, generation } = resolve(id);
      const scope = createAbortScope([caller.signal, signal]);
      try {
        const output = await reader.readWindow(request, scope.signal);
        scope.signal.throwIfAborted();
        if (resolve(id).generation !== generation) conflict();
        return output;
      } finally {
        scope.dispose();
      }
    },
  };
}
