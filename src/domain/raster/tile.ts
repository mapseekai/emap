import { rasterBands, validateRasterStyle } from './paint';
import { makeRasterWarp } from './warp';
import { AffineTransform } from '../geo/transform';
import { RasterError, validateRasterWindow } from './policy';
import type {
  RasterLevel,
  RasterMetadata,
  RasterReadRequest,
  RasterStyle,
  RasterWindow,
  RasterWarpMesh,
} from './types';

type RasterCoordinateTransform = (x: number, y: number) => [number, number] | null;

export const RASTER_TILE_SIZE = 256;
const TILED_OVERVIEW_MAX_UPSAMPLING = 1.4;

function isSpatiallyTiled(level: RasterLevel): boolean {
  return level.tileWidth < level.width && level.tileHeight < level.height;
}
function isRowStriped(level: RasterLevel): boolean {
  return level.tileWidth >= level.width && level.tileHeight < level.height;
}
export interface RasterLevelSelection {
  readonly level: RasterLevel;
  readonly sourcePixelsPerDisplayPixel: number;
}
interface RasterLevelContext extends RasterLevelSelection {
  readonly base: RasterLevel;
  readonly locateBase: (x: number, y: number) => [number, number] | null;
}
function rasterLevelContext(
  metadata: RasterMetadata,
  bounds: RasterWindow,
  toSource: RasterCoordinateTransform,
  size: number,
): RasterLevelContext {
  const base = metadata.levels[0];
  const pixelTransform = new AffineTransform(
    metadata.resolution[0],
    metadata.resolution[1],
    metadata.origin[0],
    metadata.origin[1],
  );
  const screen = new AffineTransform(
    (bounds[2] - bounds[0]) / size,
    (bounds[1] - bounds[3]) / size,
    bounds[0],
    bounds[3],
  );
  const locateBase = (x: number, y: number): [number, number] | null => {
    const world = screen.project(x, y),
      source = toSource(world[0], world[1]);
    if (!source || !source.every(Number.isFinite)) return null;
    return pixelTransform.unproject(source[0], source[1]);
  };
  const center = locateBase(size / 2, size / 2),
    dx = locateBase(size / 2 + 1, size / 2),
    dy = locateBase(size / 2, size / 2 + 1);
  let sourcePixelsPerDisplayPixel = 1;
  if (center && dx && dy)
    sourcePixelsPerDisplayPixel = Math.min(
      Math.hypot(dx[0] - center[0], dx[1] - center[1]),
      Math.hypot(dy[0] - center[0], dy[1] - center[1]),
    );
  let level = base;
  for (const candidate of metadata.levels.slice(1)) {
    const reduction = Math.max(base.width / candidate.width, base.height / candidate.height);
    const oversampling =
      isSpatiallyTiled(candidate) && (isSpatiallyTiled(base) || isRowStriped(base))
        ? TILED_OVERVIEW_MAX_UPSAMPLING
        : 1;
    if (reduction <= sourcePixelsPerDisplayPixel * oversampling && candidate.width < level.width)
      level = candidate;
  }
  return { base, level, locateBase, sourcePixelsPerDisplayPixel };
}

export function selectRasterLevel(
  metadata: RasterMetadata,
  bounds: RasterWindow,
  toSource: RasterCoordinateTransform,
  size = RASTER_TILE_SIZE,
): RasterLevelSelection {
  if (!Number.isInteger(size) || size < 1 || size > 1024)
    throw new RasterError('INVALID_RASTER_RENDER', 'Display tile edge must be 1–1024 pixels.');
  const { level, sourcePixelsPerDisplayPixel } = rasterLevelContext(
    metadata,
    bounds,
    toSource,
    size,
  );
  return { level, sourcePixelsPerDisplayPixel };
}
export interface RasterTilePlan {
  readonly request: RasterReadRequest;
  readonly warp: RasterWarpMesh;
  readonly level: RasterLevel;
  readonly width: number;
  readonly height: number;
  readonly locate: (x: number, y: number, output?: [number, number]) => [number, number] | null;
  readonly bands: readonly number[];
}
export function planRasterTile(
  metadata: RasterMetadata,
  bounds: RasterWindow,
  toSource: RasterCoordinateTransform,
  style: RasterStyle = {},
  size = RASTER_TILE_SIZE,
): RasterTilePlan | null {
  if (!Number.isInteger(size) || size < 1 || size > 1024)
    throw new RasterError('INVALID_RASTER_RENDER', 'Display tile edge must be 1–1024 pixels.');
  validateRasterStyle(metadata, style);
  const { base, level, locateBase } = rasterLevelContext(metadata, bounds, toSource, size);
  const rx = level.width / base.width,
    ry = level.height / base.height;
  const exact = (x: number, y: number): [number, number] | null => {
    const p = locateBase(x, y);
    return p ? [p[0] * rx, p[1] * ry] : null;
  };
  let step = 16,
    grid: Array<[number, number] | null> = [],
    columns = 0;
  while (true) {
    columns = Math.ceil(size / step) + 1;
    grid = [];
    for (let row = 0; row < columns; row++)
      for (let col = 0; col < columns; col++) grid.push(exact(col * step, row * step));
    if (step === 1) break;
    let refine = false;
    for (let row = 0; row < columns - 1 && !refine; row++)
      for (let col = 0; col < columns - 1; col++) {
        const corners = [
          grid[row * columns + col],
          grid[row * columns + col + 1],
          grid[(row + 1) * columns + col],
          grid[(row + 1) * columns + col + 1],
        ];
        const middle = exact((col + 0.5) * step, (row + 0.5) * step);
        if (!middle || corners.some((p) => !p)) {
          if (middle || corners.some((p) => p)) refine = true;
          continue;
        }
        const x = corners.reduce((sum, p) => sum + p![0], 0) / 4,
          y = corners.reduce((sum, p) => sum + p![1], 0) / 4;
        if (Math.hypot(x - middle[0], y - middle[1]) > 0.2) {
          refine = true;
          break;
        }
      }
    if (!refine) break;
    step /= 2;
  }
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const p of grid)
    if (p) {
      minX = Math.min(minX, p[0]);
      minY = Math.min(minY, p[1]);
      maxX = Math.max(maxX, p[0]);
      maxY = Math.max(maxY, p[1]);
    }
  if (
    maxX <= 0 ||
    maxY <= 0 ||
    minX >= level.width ||
    minY >= level.height ||
    !Number.isFinite(minX)
  )
    return null;
  const window: RasterWindow = [
    Math.max(0, Math.floor(minX) - 1),
    Math.max(0, Math.floor(minY) - 1),
    Math.min(level.width, Math.ceil(maxX) + 1),
    Math.min(level.height, Math.ceil(maxY) + 1),
  ];
  const bands = rasterBands(metadata, style);
  const samples = [
    ...new Set([...bands, ...(metadata.alphaBand === null ? [] : [metadata.alphaBand])]),
  ];
  validateRasterWindow(level, window, samples);
  const locate = (x: number, y: number, output?: [number, number]): [number, number] | null => {
    const col = Math.min(columns - 2, Math.floor(x / step)),
      row = Math.min(columns - 2, Math.floor(y / step));
    const u = x / step - col,
      v = y / step - row;
    const a = grid[row * columns + col],
      b = grid[row * columns + col + 1],
      c = grid[(row + 1) * columns + col],
      d = grid[(row + 1) * columns + col + 1];
    if (!a || !b || !c || !d) return exact(x, y);
    const result = output ?? [0, 0];
    result[0] = (a[0] * (1 - u) + b[0] * u) * (1 - v) + (c[0] * (1 - u) + d[0] * u) * v;
    result[1] = (a[1] * (1 - u) + b[1] * u) * (1 - v) + (c[1] * (1 - u) + d[1] * u) * v;
    return result;
  };
  return {
    request: { level: level.id, window, samples },
    warp: makeRasterWarp(grid, columns, step, size, locate),
    level,
    width: size,
    height: size,
    locate,
    bands,
  };
}
