/** @module compute */
export { queryBounds, rangeQuery } from '../../../domain/compute/contract';
export { computePlugin, mapshaperRangeBackend } from './plugin';
export type {
  ComputeService,
  ComputeBackend,
  ComputeRequest,
  ComputeCapability,
  ComputeResult,
  Bounds,
} from '../../../domain/compute/contract';
export { ComputeRegistry } from '../../../engine/compute/registry';
export { ComputeMemory, datasetColumns } from '../../../engine/compute/memory';
export type { MemoryOwner } from '../../../engine/compute/memory';
export { datasetFrames, decodeDataset, projectFields } from '../../../engine/compute/exchange';
export type {
  DatasetFrame,
  DatasetHeader,
  LayerHeader,
  BatchOptions,
} from '../../../engine/compute/exchange';
export { DatasetCheckpoint, privateFiles } from '../../../engine/compute/checkpoint';
export type { CheckpointFiles, RecoveredDataset } from '../../../engine/compute/checkpoint';
export type { FieldProjection } from '../../../engine/compute/worker-pages';
export { retainDataset } from './resident';
