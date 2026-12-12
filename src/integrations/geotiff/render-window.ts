import { colorizeRasterTile } from '../../engine/rendering/raster/tile';
import { rasterWarpLocator } from '../../engine/rendering/raster/warp';
import { validateRasterWindow } from '../../domain/raster/policy';
import { resolveRasterRanges, stretchRasterValue } from '../../domain/raster/statistics';
import type {
  RasterReadResult,
  RasterRenderRequest,
  RasterRenderResult,
  RasterTaskDiagnostics,
} from '../../domain/raster/types';
import type { GeoTIFFReader } from './reader';
import type { InterleavedRgb8Window } from './read-window';
import { planRasterRenderBatch, RGB8_SAMPLES, validateRasterRenderBytes } from './render-budget';

function colorizeInterleavedRgb8Into(
  source: GeoTIFFReader,
  request: RasterRenderRequest,
  bands: readonly number[],
  data: InterleavedRgb8Window,
  out: Uint8ClampedArray<ArrayBuffer>,
): void {
  const metadata = source.metadata,
    level = metadata.levels.find((value) => value.id === request.read.level)!,
    ranges = resolveRasterRanges(metadata, request.style, bands),
    identity = ranges.every(([min, max]) => min === 0 && max === 255),
    locate = rasterWarpLocator(request.warp, request.width),
    position: [number, number] = [0, 0],
    window = request.read.window,
    noData = metadata.noData,
    redBand = bands[0],
    greenBand = bands[1],
    blueBand = bands[2],
    rRange = ranges[0],
    gRange = ranges[1],
    bRange = ranges[2];
  for (let y = 0; y < request.height; y++)
    for (let x = 0; x < request.width; x++) {
      const p = locate(x + 0.5, y + 0.5, position);
      if (!p || p[0] < 0 || p[1] < 0 || p[0] >= level.width || p[1] >= level.height) continue;
      const sx = Math.floor(p[0]),
        sy = Math.floor(p[1]);
      if (sx < window[0] || sy < window[1] || sx >= window[2] || sy >= window[3]) continue;
      const sourceOffset = ((sy - window[1]) * data.width + sx - window[0]) * 3,
        rv = data.data[sourceOffset + redBand],
        gv = data.data[sourceOffset + greenBand],
        bv = data.data[sourceOffset + blueBand];
      if (noData !== null && (rv === noData || gv === noData || bv === noData)) continue;
      const target = (y * request.width + x) * 4;
      if (identity) {
        out[target] = rv;
        out[target + 1] = gv;
        out[target + 2] = bv;
      } else {
        out[target] = stretchRasterValue(rv, rRange);
        out[target + 1] = stretchRasterValue(gv, gRange);
        out[target + 2] = stretchRasterValue(bv, bRange);
      }
      out[target + 3] = 255;
    }
}

export function diagnostics(
  source: GeoTIFFReader,
  before: ReturnType<GeoTIFFReader['getTaskDiagnosticsSnapshot']>,
  workerStarted: number,
  readMs: number,
  colorizeMs: number,
  directRgb8Tiles: number,
): RasterTaskDiagnostics {
  const after = source.getTaskDiagnosticsSnapshot();
  const delta = (key: keyof typeof before) => after[key] - before[key];
  const blockLoadMs = delta('blockLoadMs');
  return {
    workerMs: performance.now() - workerStarted,
    fileReadMs: delta('fileReadMs'),
    fileReadBytes: delta('fileReadBytes'),
    fileReadOps: delta('fileReadOps'),
    pageCacheHits: delta('pageCacheHits'),
    pageCacheMisses: delta('pageCacheMisses'),
    blockCacheHits: delta('blockCacheHits'),
    blockCacheMisses: delta('blockCacheMisses'),
    blockCacheEvictions: delta('blockCacheEvictions'),
    blockCacheEvictedBytes: delta('blockCacheEvictedBytes'),
    blockCacheAdmittedBytes: delta('blockCacheAdmittedBytes'),
    blockCacheBytes: after.blockCacheBytes,
    blockCachePeakBytes: after.blockCachePeakBytes,
    blockCacheEntries: after.blockCacheEntries,
    blockCachePeakEntries: after.blockCachePeakEntries,
    blockCacheLimitBytes: after.blockCacheLimitBytes,
    blockCacheOversizeSkips: delta('blockCacheOversizeSkips'),
    nativeDeflateBlocks: delta('nativeDeflateBlocks'),
    nativeDeflateFallbacks: delta('nativeDeflateFallbacks'),
    nativeDeflateMs: delta('nativeDeflateMs'),
    fastLzwBlocks: delta('fastLzwBlocks'),
    fastLzwFallbacks: delta('fastLzwFallbacks'),
    fastLzwMs: delta('fastLzwMs'),
    deinterleaveMs: delta('deinterleaveMs'),
    directRgb8Tiles,
    blockLoadMs,
    assembleMs: Math.max(0, readMs - blockLoadMs - delta('directReadMs')),
    colorizeMs,
  };
}

export async function renderRasterBatch(
  source: GeoTIFFReader,
  requests: readonly RasterRenderRequest[],
  signal?: AbortSignal,
): Promise<readonly RasterRenderResult[]> {
  signal?.throwIfAborted();
  const workerStarted = performance.now();
  const before = source.getTaskDiagnosticsSnapshot();
  const plan = planRasterRenderBatch(source.metadata, requests);
  const { level, bandsByRequest } = plan;
  const directRgb8 = plan.rgb8 && source.supportsInterleavedRgb8(level.id);
  const chunks = source.splitRowStripedReadRequests(plan.read, plan.overlap);
  const samples = directRgb8 ? RGB8_SAMPLES : plan.read.samples;
  const readBytes = chunks.reduce(
    (largest, chunk) => Math.max(largest, validateRasterWindow(level, chunk.window, samples)),
    0,
  );
  validateRasterRenderBytes(plan, readBytes);
  const outputs = requests.map(
    (request) => new Uint8ClampedArray(request.width * request.height * 4),
  );
  let readMs = 0,
    colorizeMs = 0;
  for (const chunk of chunks) {
    signal?.throwIfAborted();
    const readStarted = performance.now();
    const data = directRgb8
      ? await source.readInterleavedRgb8Window(chunk, signal)
      : await source.readWindow(chunk, signal);
    readMs += performance.now() - readStarted;
    const colorStarted = performance.now();
    for (let index = 0; index < requests.length; index++) {
      const request = { ...requests[index], read: chunk };
      if (directRgb8)
        colorizeInterleavedRgb8Into(
          source,
          request,
          bandsByRequest[index],
          data as InterleavedRgb8Window,
          outputs[index],
        );
      else
        colorizeRasterTile(
          source.metadata,
          {
            request: chunk,
            warp: request.warp,
            level,
            bands: bandsByRequest[index],
            width: request.width,
            height: request.height,
            locate: rasterWarpLocator(request.warp, request.width),
          },
          data as RasterReadResult,
          request.style,
          outputs[index],
        );
    }
    colorizeMs += performance.now() - colorStarted;
  }
  signal?.throwIfAborted();
  const taskDiagnostics = diagnostics(
    source,
    before,
    workerStarted,
    readMs,
    colorizeMs,
    directRgb8 ? requests.length : 0,
  );
  return requests.map((request, index) => ({
    width: request.width,
    height: request.height,
    rgba: outputs[index],
    ...(source.metadata.alphaBand === null ? { canonicalBinaryAlpha: true as const } : {}),
    ...(index === 0 ? { diagnostics: taskDiagnostics } : {}),
  }));
}
