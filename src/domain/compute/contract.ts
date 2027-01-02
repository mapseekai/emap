import type { DataLayer, FeatureId, GeometryType, VectorDataset } from '../data/dataset';

/** A frozen dataset and operation semantics, independent of execution location. */
export interface ComputeRequest {
  operation: string;
  version: number;
  input: VectorDataset;
  layerId: string;
  backend?: string;
  location?: 'main' | 'worker';
  signal?: AbortSignal;
  params?: Readonly<Record<string, unknown>>;
  mask?: VectorDataset;
  topology?: 'preserve' | 'rebuild';
  precision?: 'float64' | 'exact';
}

export type ComputeResult =
  | { kind: 'dataset'; dataset: VectorDataset }
  | { kind: 'ids'; ids: readonly FeatureId[] }
  | { kind: 'scalar'; value: number };

export interface ComputeCapability {
  operation: string;
  version: number;
  semantics: string;
  geometry: readonly GeometryType[];
  topology: 'preserve' | 'rebuild';
  precision: 'float64' | 'exact';
  conversion: 'native' | 'arrow' | 'mapshaper' | 'wasm';
  location: 'main' | 'worker';
  validate?(request: ComputeRequest, layer: DataLayer): void;
}

export interface ComputeBackend {
  id: string;
  capabilities: readonly ComputeCapability[];
  execute(request: ComputeRequest, layer: DataLayer): Promise<ComputeResult>;
}

export interface ComputeService {
  register(backend: ComputeBackend): () => void;
  plan(request: ComputeRequest): ComputeCapability & { backend: string };
  run(request: ComputeRequest): Promise<ComputeResult>;
}

export type Bounds = readonly [number, number, number, number];

export function queryBounds(request: ComputeRequest): Bounds {
  const bounds = request.params?.bounds;
  if (
    !Array.isArray(bounds) ||
    bounds.length !== 4 ||
    !bounds.every(Number.isFinite) ||
    bounds[0] > bounds[2] ||
    bounds[1] > bounds[3]
  )
    throw new Error('Expected ordered finite bounds [xmin,ymin,xmax,ymax]');
  return [bounds[0], bounds[1], bounds[2], bounds[3]];
}

export const rangeQuery = Object.freeze({
  operation: 'range',
  version: 1,
  semantics: 'point-any-in-closed-bounds',
  geometry: Object.freeze(['point'] as const),
  topology: 'preserve',
  precision: 'exact',
  validate: queryBounds,
} as const);
