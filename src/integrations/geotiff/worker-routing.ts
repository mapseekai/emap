import type {
  RasterMetadata,
  RasterReadRequest,
  RasterRenderRequest,
} from '../../domain/raster/types';
import type { GeoTIFFWorkerCommand } from './worker-protocol';

export const MIB = 1024 ** 2;
export const SOURCE_BLOCK_CACHE_BYTES = 8 * MIB;
const TILED_WORKING_SET_BLOCKS = 10;
const TILED_WORKER_CACHE_MAX_BYTES = 16 * MIB;
const STRIPED_WORKING_SET_BLOCKS = 384;
const STRIPED_PRIMARY_CACHE_MIN_BYTES = 32 * MIB;
const STRIPED_PRIMARY_CACHE_MAX_BYTES = 128 * MIB;

export function isRowStripedLevel(level: RasterMetadata['levels'][number]): boolean {
  return level.tileWidth >= level.width && level.tileHeight < level.height;
}

export function isTiledLevel(level: RasterMetadata['levels'][number]): boolean {
  return (
    !isRowStripedLevel(level) && (level.tileWidth < level.width || level.tileHeight < level.height)
  );
}

function decodedBlockBytes(level: RasterMetadata['levels'][number]): number {
  const bytesPerPixel = level.bits.reduce((sum, bits, band) => {
    const bytes = level.formats[band] === 3 && bits === 16 ? 4 : Math.max(1, Math.ceil(bits / 8));
    return sum + bytes;
  }, 0);
  return level.tileWidth * level.tileHeight * bytesPerPixel;
}

export function workerBlockCacheBytes(metadata: RasterMetadata, workers: number): number {
  const baseline = Math.floor(SOURCE_BLOCK_CACHE_BYTES / Math.max(1, workers));
  const largestTiledBlock = metadata.levels
    .filter(isTiledLevel)
    .reduce((largest, level) => Math.max(largest, decodedBlockBytes(level)), 0);
  if (!largestTiledBlock) return baseline;
  const workingSet = Math.ceil((largestTiledBlock * TILED_WORKING_SET_BLOCKS) / MIB) * MIB;
  return Math.min(TILED_WORKER_CACHE_MAX_BYTES, Math.max(baseline, workingSet));
}

export function stripedPrimaryCacheBytes(metadata: RasterMetadata, baseline: number): number {
  const largestStripedBlock = metadata.levels
    .filter(isRowStripedLevel)
    .reduce((largest, level) => Math.max(largest, decodedBlockBytes(level)), 0);
  if (!largestStripedBlock) return baseline;
  const workingSet = Math.ceil((largestStripedBlock * STRIPED_WORKING_SET_BLOCKS) / MIB) * MIB;
  return Math.min(
    STRIPED_PRIMARY_CACHE_MAX_BYTES,
    Math.max(STRIPED_PRIMARY_CACHE_MIN_BYTES, baseline, workingSet),
  );
}

export function commandLevel(command: GeoTIFFWorkerCommand): number | null {
  if (command.type === 'read' || command.type === 'texture') return command.request.level;
  if (command.type === 'render') return command.request.read.level;
  if (command.type === 'render-batch') return command.requests[0]?.read.level ?? null;
  return null;
}

function commandWindow(command: GeoTIFFWorkerCommand): RasterReadRequest['window'] | null {
  if (command.type === 'read' || command.type === 'texture') return command.request.window;
  if (command.type === 'render') return command.request.read.window;
  if (command.type === 'render-batch' && command.requests.length)
    return [
      Math.min(...command.requests.map((request) => request.read.window[0])),
      Math.min(...command.requests.map((request) => request.read.window[1])),
      Math.max(...command.requests.map((request) => request.read.window[2])),
      Math.max(...command.requests.map((request) => request.read.window[3])),
    ];
  return null;
}

export function commandRenderRequests(
  command: GeoTIFFWorkerCommand,
): readonly RasterRenderRequest[] {
  if (command.type === 'render') return [command.request];
  if (command.type === 'render-batch') return command.requests;
  return [];
}

interface SourceBlockFootprint {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly tileWidth: number;
  readonly tileHeight: number;
}

export function sourceBlockFootprint(
  level: RasterMetadata['levels'][number],
  command: GeoTIFFWorkerCommand,
): SourceBlockFootprint | null {
  const window = commandWindow(command);
  if (!window) return null;
  const tileWidth = Math.max(1, level.tileWidth);
  const tileHeight = Math.max(1, level.tileHeight);
  const left = Math.max(0, Math.min(level.width, window[0]));
  const right = Math.max(left, Math.min(level.width, window[2]));
  const top = Math.max(0, Math.min(level.height, window[1]));
  const bottom = Math.max(top, Math.min(level.height, window[3]));
  return {
    minX: Math.floor(Math.min(level.width - 1, left) / tileWidth),
    maxX: Math.floor(Math.max(0, Math.min(level.width - 1, Math.ceil(right) - 1)) / tileWidth),
    minY: Math.floor(Math.min(level.height - 1, top) / tileHeight),
    maxY: Math.floor(Math.max(0, Math.min(level.height - 1, Math.ceil(bottom) - 1)) / tileHeight),
    left,
    right,
    top,
    bottom,
    tileWidth,
    tileHeight,
  };
}

export function affinitySlotIndex(
  level: RasterMetadata['levels'][number],
  command: GeoTIFFWorkerCommand,
  slots: number,
): number | null {
  if (slots < 1) return null;
  const footprint = sourceBlockFootprint(level, command);
  if (!footprint) return 0;
  const weights = new Array<number>(slots).fill(0);
  const ownerFor = (blockX: number) => Math.floor((blockX + 1) / 2) % slots;
  for (let y = footprint.minY; y <= footprint.maxY; y++) {
    const blockTop = y * footprint.tileHeight;
    const blockBottom = Math.min(level.height, blockTop + footprint.tileHeight);
    const overlapY = Math.max(
      0,
      Math.min(footprint.bottom, blockBottom) - Math.max(footprint.top, blockTop),
    );
    for (let x = footprint.minX; x <= footprint.maxX; x++) {
      const blockLeft = x * footprint.tileWidth;
      const blockRight = Math.min(level.width, blockLeft + footprint.tileWidth);
      const overlapX = Math.max(
        0,
        Math.min(footprint.right, blockRight) - Math.max(footprint.left, blockLeft),
      );
      weights[ownerFor(x)] += overlapX * overlapY;
    }
  }
  const centerX = Math.max(0, Math.min(level.width - 1, (footprint.left + footprint.right) / 2));
  let owner = ownerFor(Math.floor(centerX / footprint.tileWidth));
  for (let index = 0; index < weights.length; index++)
    if (weights[index] > weights[owner]) owner = index;
  return owner;
}
