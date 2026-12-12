import {
  RASTER_MAX_DECODE_BYTES,
  RASTER_MAX_WINDOW_PIXELS,
  RasterError,
  estimateRasterReadBytes,
  rowStripedChunkLimits,
  validateRasterWindow,
} from '../../domain/raster/policy';
import type {
  RasterMetadata,
  RasterReadRequest,
  RasterRenderRequest,
} from '../../domain/raster/types';
import { rasterBands, validateRasterStyle } from '../../engine/rendering/raster/tile';
import { validateRasterRender } from '../../engine/rendering/raster/warp';
import { isRowStripedLevel } from './worker-routing';

export function planRasterRenderBatch(
  metadata: RasterMetadata,
  requests: readonly RasterRenderRequest[],
) {
  if (!requests.length || requests.length > 16)
    throw new RasterError('INVALID_RASTER_BATCH', 'Raster render batches must contain 1–16 tiles.');

  let meshBytes = 0;
  let outputBytes = 0;
  for (const request of requests) {
    validateRasterStyle(metadata, request.style);
    validateRasterRender(metadata, request);
    meshBytes += request.warp.points.byteLength;
    outputBytes += request.width * request.height * 4;
  }

  const first = requests[0].read;
  if (
    requests.some(
      ({ read }) =>
        read.level !== first.level ||
        read.samples.length !== first.samples.length ||
        read.samples.some((sample, index) => sample !== first.samples[index]),
    )
  )
    throw new RasterError(
      'INVALID_RASTER_BATCH',
      'Batched raster tiles must use one level and sample set.',
    );
  const read: RasterReadRequest = {
    ...first,
    window: [
      Math.min(...requests.map((request) => request.read.window[0])),
      Math.min(...requests.map((request) => request.read.window[1])),
      Math.max(...requests.map((request) => request.read.window[2])),
      Math.max(...requests.map((request) => request.read.window[3])),
    ],
  };
  const bandsByRequest = requests.map(({ style }) => {
    const bands = rasterBands(metadata, style);
    if (
      bands.some((band) => !read.samples.includes(band)) ||
      (metadata.alphaBand !== null && !read.samples.includes(metadata.alphaBand))
    )
      throw new RasterError(
        'INVALID_BANDS',
        'Display request omits a selected color or alpha band.',
      );
    return bands;
  });
  const level = metadata.levels.find((item) => item.id === read.level)!;
  const bilinear = requests.some(({ style }) => style.resampling === 'bilinear');
  const rgb8 =
    !bilinear &&
    metadata.alphaBand === null &&
    !metadata.palette &&
    level.photometric === 2 &&
    level.samples === 3 &&
    bandsByRequest.every((bands) => bands.length === 3) &&
    level.bits.every((bits) => bits === 8) &&
    level.formats.every((format) => format === 1);
  return { read, level, bandsByRequest, meshBytes, outputBytes, rgb8, overlap: bilinear ? 1 : 0 };
}

type RenderBatchPlan = ReturnType<typeof planRasterRenderBatch>;
export const RGB8_SAMPLES = [0, 1, 2] as const;

export function estimateRasterRenderReadBytes({ read, level, rgb8, overlap }: RenderBatchPlan) {
  const samples = rgb8 ? RGB8_SAMPLES : read.samples;
  const [left, top, right, bottom] = read.window;
  const width = right - left;
  if (!isRowStripedLevel(level) || (level.decodedBlockConcurrency ?? 0) <= 0)
    return validateRasterWindow(level, read.window, samples);

  const stripRows = level.tileHeight;
  const { maxBlocks, maxRows } = rowStripedChunkLimits(level, width);
  // Physical strip sizes can shorten a chunk. Bound its rows and strips even when the
  // Worker splits at a different row, including the overlap used by bilinear sampling.
  const coreRows = Math.min(maxBlocks * stripRows, Math.max(maxRows, stripRows));
  const rows = Math.min(bottom - top, coreRows + 2 * overlap);
  const touchedBlocks = Math.min(
    Math.ceil(bottom / stripRows) - Math.floor(top / stripRows),
    maxBlocks + 2 * overlap,
    Math.ceil((rows + stripRows - 1) / stripRows),
  );
  const pixels = Math.min(RASTER_MAX_WINDOW_PIXELS, width * rows);
  return estimateRasterReadBytes(level, samples, pixels, touchedBlocks);
}

export function validateRasterRenderBytes(
  { meshBytes, outputBytes }: RenderBatchPlan,
  readBytes: number,
): number {
  const bytes = meshBytes + outputBytes + readBytes;
  if (bytes > RASTER_MAX_DECODE_BYTES)
    throw new RasterError(
      'RASTER_READ_BUDGET',
      'Batched raster decode, warp and display request exceeds 64MiB.',
    );
  return bytes;
}
