import type { RasterLevelProcessingStats, RasterTaskDiagnostics } from '../../domain/raster/types';

const emptyCounters = {
  workerMs: 0,
  fileReadMs: 0,
  fileReadBytes: 0,
  fileReadOps: 0,
  pageCacheHits: 0,
  pageCacheMisses: 0,
  blockCacheHits: 0,
  blockCacheMisses: 0,
  blockCacheEvictions: 0,
  blockCacheEvictedBytes: 0,
  blockCacheAdmittedBytes: 0,
  nativeDeflateBlocks: 0,
  nativeDeflateFallbacks: 0,
  nativeDeflateMs: 0,
  fastLzwBlocks: 0,
  fastLzwFallbacks: 0,
  fastLzwMs: 0,
  deinterleaveMs: 0,
  directRgb8Tiles: 0,
  blockLoadMs: 0,
  assembleMs: 0,
  colorizeMs: 0,
} satisfies Omit<RasterLevelProcessingStats, 'level' | 'submitted' | 'completed' | 'cancelled'>;

type RenderCounters = typeof emptyCounters;
const keys = Object.keys(emptyCounters) as (keyof RenderCounters)[];

export function createRenderCounters(): RenderCounters {
  return { ...emptyCounters };
}

export function addRenderCounters(
  counters: RenderCounters,
  diagnostics: RasterTaskDiagnostics,
): void {
  for (const key of keys) counters[key] += diagnostics[key];
}
