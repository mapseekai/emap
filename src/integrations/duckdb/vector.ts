import type { MapshaperDataset } from '../../shared/types/mapshaper-types';
import { createDuckDbGeoParquetQuerySource } from './geoparquet';
import type { DuckDbGeoParquetQueryOptions } from './geoparquet/options';
import type { VectorDataset } from '../../domain/data/dataset';
import { validateVectorDataset } from '../../domain/data/validate';
import { createCRSService } from '../../domain/geo/crs/crs';
import { vectorInputs } from './core/vector-inputs';
import { resolveDatasetCRSMetadata } from '../mapshaper/adapter';
import { fromMapshaperDataset } from '../mapshaper/formats/decode';
import type { DuckDbToolId } from './registry';
import { duckDbToolbox } from './toolbox';
import type { DuckDbRuntime } from './runtime';

export interface DuckDbVectorOptions {
  readonly inputs: Readonly<Record<string, VectorDataset>>;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
}

/** Runs a declared tool on private copies. The caller owns both runtime and publication. */
export async function runDuckDbTool(
  runtime: DuckDbRuntime,
  id: DuckDbToolId,
  { inputs, params, signal }: DuckDbVectorOptions,
): Promise<VectorDataset> {
  signal?.throwIfAborted();
  const tool = duckDbToolbox.require(id);
  const adapters = vectorInputs(tool, inputs);
  const result = await duckDbToolbox.execute(id, { inputs: adapters, params, runtime, signal });
  signal?.throwIfAborted();
  return nativeResult(result, tool.title, inputs[tool.inputs[0]!.name]?.info.crs);
}

/** A reusable file registration owned by the caller. Close it before releasing the runtime. */
export interface DuckDbVectorQuery {
  query(options: DuckDbGeoParquetQueryOptions): Promise<VectorDataset>;
  close(): Promise<void>;
}

export async function openDuckDbVectorQuery(
  runtime: DuckDbRuntime,
  file: Uint8Array | ArrayBuffer,
): Promise<DuckDbVectorQuery> {
  const source = await createDuckDbGeoParquetQuerySource(file, runtime);
  return {
    async query(options) {
      return nativeResult(await source.query(options), options.layerName || 'GeoParquet');
    },
    close: () => source.close(),
  };
}

function nativeResult(
  result: MapshaperDataset,
  name: string,
  source?: VectorDataset['info']['crs'],
): VectorDataset {
  const sourceId = crypto.randomUUID();
  const { layers, arcs } = fromMapshaperDataset(result, {
    sourceId,
    layerId: crypto.randomUUID(),
    name,
  });
  const storage = resolveDatasetCRSMetadata(result);
  const crs = storage ? createCRSService().parse(storage) : structuredClone(source);
  const dataset: VectorDataset = {
    kind: 'vector',
    id: sourceId,
    name,
    layers,
    arcs,
    info: { crs },
  };
  validateVectorDataset(dataset);
  return dataset;
}
