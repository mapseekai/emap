import type { RasterLeasePool } from '../../../domain/raster/dataset';
import { createAbortScope } from '../../../shared/abort-scope';
import { EmapError } from '../../../shared/emap-error';
import type { RasterWindow } from '../../../domain/raster/types';
import type { RasterPaint } from '../../../domain/style/specification';
import { createCRSService } from '../../../domain/geo/crs/crs';
import type { DatasetView } from '../geometry/dataset-painter';
import { colorizeRasterTile } from '../../../domain/raster/colorize';
import { planRasterTile } from '../../../domain/raster/tile';

export interface RasterTiles {
  tiles: readonly string[];
  tileSize?: number;
  minzoom?: number;
  maxzoom?: number;
  scheme?: 'xyz' | 'tms';
  generation?: string;
}

const WORLD = 2 * Math.PI * 6378137;
const EXTENT = WORLD / 2;
const transforms = createCRSService();

export function rasterTransform(from: string, to: string) {
  if (!from || !to || from === to) return (x: number, y: number): [number, number] => [x, y];
  const source = transforms.parse(from),
    target = transforms.parse(to);
  if (transforms.equals(source, target)) return (x: number, y: number): [number, number] => [x, y];
  if (source.coordinateSystem === 'EPSG:3857' && transforms.isGeographic(target))
    return (x: number, y: number): [number, number] => [
      (x * 360) / WORLD,
      (Math.atan(Math.sinh(y / 6378137)) * 180) / Math.PI,
    ];
  if (target.coordinateSystem === 'EPSG:3857' && transforms.isGeographic(source))
    return (x: number, y: number): [number, number] => [
      (x * WORLD) / 360,
      6378137 * Math.asinh(Math.tan((y * Math.PI) / 180)),
    ];
  throw new EmapError(
    'UNSUPPORTED_CRS',
    'Unsupported raster display transform ' + from + ' to ' + to,
  );
}

export async function readNativePixel(
  pool: RasterLeasePool,
  x: number,
  y: number,
  crs?: string,
  signal?: AbortSignal,
) {
  const metadata = pool.source.metadata;
  const base = metadata.levels[0];
  const [u, v] = rasterTransform(crs ?? '', metadata.crs)(x, y);
  const col = Math.floor((u - metadata.origin[0]) / metadata.resolution[0]);
  const row = Math.floor((v - metadata.origin[1]) / metadata.resolution[1]);
  if (col < 0 || row < 0 || col >= base.width || row >= base.height) return;
  const result = await pool.readWindow(
    {
      level: base.id,
      window: [col, row, col + 1, row + 1],
      samples: Array.from({ length: base.samples }, (_, i) => i),
    },
    signal,
  );
  return { col, row, samples: result.data.map((band) => band[0]) };
}

function applyPaint(pixels: Uint8ClampedArray<ArrayBuffer>, paint: RasterPaint, borrowed: boolean) {
  const min = paint['raster-brightness-min'] ?? 0,
    max = paint['raster-brightness-max'] ?? 1;
  const contrast = paint['raster-contrast'] ?? 0;
  if (!min && max === 1 && !contrast) return pixels;
  const rgba = borrowed ? new Uint8ClampedArray(pixels) : pixels;
  const gain = contrast > 0 ? 1 / Math.max(1 - contrast, 1 / 255) : 1 + contrast;
  for (let i = 0; i < rgba.length; i += 4)
    for (let c = i; c < i + 3; c++) {
      const adjusted = Math.max(0, Math.min(255, (rgba[c] - 127.5) * gain + 127.5));
      rgba[c] = min * 255 + adjusted * (max - min);
    }
  return rgba;
}

export interface RasterPlan {
  id: string;
  grid: [number, number];
  tiles: number;
  selectedLevel?: number;
}

export class RasterMeasurements {
  readonly levels = new Map<number, number>();
  readonly lifecycle = {
    queued: 0,
    loadTileStarted: 0,
    planSucceeded: 0,
    planEmpty: 0,
    loadTileFailed: 0,
  };
  readonly performance = {
    planningPasses: 0,
    plannedTiles: 0,
    planningMs: 0,
    canvasUploadMs: 0,
    presentationWaitMs: 0,
  };
  readonly plans = new Map<string, RasterPlan>();
  presentedAt?: number;
  snapshot() {
    return {
      readRequests: this.lifecycle.loadTileStarted,
      taskLifecycle: { ...this.lifecycle },
      performance: { ...this.performance },
      plannedLevels: Array.from(this.levels, ([level, count]) => ({ level, count })),
      planning: {
        layers: structuredClone([...this.plans.values()]),
        tileBudgetPerLayer: Math.max(0, ...Array.from(this.plans.values(), (item) => item.tiles)),
      },
    };
  }
}

export async function drawRasterFrame(
  ctx: CanvasRenderingContext2D,
  pool: RasterLeasePool,
  view: DatasetView,
  paint: RasterPaint,
  signal: AbortSignal,
  crs?: string,
  metrics?: RasterMeasurements,
  layerId?: string,
  onTile?: () => void,
): Promise<number> {
  let rendered = 0;
  const metadata = pool.source.metadata;
  const toSource = rasterTransform(crs ?? '', metadata.crs);
  const [xmin, ymin, xmax, ymax] = view.box;
  const dx = (xmax - xmin) / view.width,
    dy = (ymax - ymin) / view.height;
  const size = 256;
  const resampling =
    paint['raster-resampling'] === 'linear'
      ? 'bilinear'
      : (paint['raster-resampling'] ?? paint.resampling);
  const style = { ...paint, resampling };
  const across = Math.ceil(view.width / size),
    down = Math.ceil(view.height / size);
  const plan: RasterPlan = { id: layerId ?? '', grid: [across, down], tiles: across * down };
  const counters = metrics?.lifecycle;
  if (metrics) {
    metrics.performance.planningPasses++;
    metrics.performance.plannedTiles += plan.tiles;
    metrics.lifecycle.queued += plan.tiles;
    metrics.plans.set(plan.id, plan);
  }
  let next = 0;
  let failure: { error: unknown } | undefined;
  const read = async () => {
    while (next < plan.tiles) {
      signal.throwIfAborted();
      const cell = next++,
        px = (cell % across) * size,
        py = Math.floor(cell / across) * size;
      const start = performance.now();
      const bounds: RasterWindow = [
        xmin + px * dx,
        ymax - (py + size) * dy,
        xmin + (px + size) * dx,
        ymax - py * dy,
      ];
      const tile = planRasterTile(metadata, bounds, toSource, style, size);
      if (metrics) metrics.performance.planningMs += performance.now() - start;
      if (!tile) {
        if (counters) counters.planEmpty++;
        ctx.clearRect(px, py, size, size);
        continue;
      }
      if (metrics) {
        plan.selectedLevel = tile.level.id;
        metrics.levels.set(tile.level.id, (metrics.levels.get(tile.level.id) ?? 0) + 1);
        metrics.lifecycle.planSucceeded++;
        metrics.lifecycle.loadTileStarted++;
      }
      try {
        let rgba: Uint8ClampedArray<ArrayBuffer>;
        if (pool.source.renderTile) {
          const borrow = pool.acquire();
          const scope = createAbortScope([signal, borrow.signal]);
          try {
            const result = await borrow.wait(
              pool.source.renderTile(
                { read: tile.request, width: size, height: size, warp: tile.warp, style },
                scope.signal,
              ),
              scope.signal,
            );
            scope.signal.throwIfAborted();
            if (
              result.width !== size ||
              result.height !== size ||
              result.rgba.byteLength !== size * size * 4
            )
              throw new Error('Incomplete raster display tile');
            rgba = result.rgba;
          } finally {
            scope.dispose();
            borrow.release();
          }
        } else {
          const raw = await pool.readWindow(tile.request, signal);
          signal.throwIfAborted();
          rgba = colorizeRasterTile(metadata, tile, raw, style);
        }
        rgba = applyPaint(rgba, paint, !!pool.source.renderTile);
        const before = performance.now();
        ctx.putImageData(new ImageData(rgba, size, size), px, py);
        if (metrics) {
          metrics.performance.canvasUploadMs += performance.now() - before;
          metrics.presentedAt ??= performance.now();
        }
        rendered++;
        onTile?.();
      } catch (error) {
        signal.throwIfAborted();
        if (counters) counters.loadTileFailed++;
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, plan.tiles) }, read));
  if (failure) throw failure.error;
  return rendered;
}

export async function drawXyzFrame(
  ctx: CanvasRenderingContext2D,
  source: RasterTiles,
  view: DatasetView,
  signal: AbortSignal,
  crs = 'EPSG:3857',
  drawVector?: (url: string, project: (u: number, v: number) => [number, number]) => Promise<void>,
  onTile?: () => void,
): Promise<number> {
  const { tiles, tileSize = 256, minzoom = 0, maxzoom = 22 } = source;
  if (
    !tiles.length ||
    !Number.isSafeInteger(tileSize) ||
    tileSize <= 0 ||
    !Number.isInteger(minzoom) ||
    !Number.isInteger(maxzoom) ||
    minzoom < 0 ||
    maxzoom > 30 ||
    maxzoom < minzoom
  )
    throw new RangeError('Invalid raster tile pyramid');
  const [xmin, ymin, xmax, ymax] = view.box;
  const mercator = rasterTransform(crs, 'EPSG:3857'),
    display = rasterTransform('EPSG:3857', crs);
  const [a, b] = mercator(xmin, ymin),
    [c, d] = mercator(xmax, ymax);
  if (!(a < c) || !Number.isFinite(c - a))
    throw new Error('Tile viewport has an invalid horizontal span');
  const level = Math.min(
    maxzoom,
    Math.max(minzoom, Math.round(Math.log2((WORLD * view.width) / ((c - a) * tileSize)))),
  );
  const count = 2 ** level,
    span = WORLD / count;
  const left = Math.max(0, Math.floor((a + EXTENT) / span)),
    right = Math.min(count, Math.ceil((c + EXTENT) / span));
  const top = Math.max(0, Math.floor((EXTENT - d) / span)),
    bottom = Math.min(count, Math.ceil((EXTENT - b) / span));
  if ((right - left) * (bottom - top) > 2048)
    throw new RangeError('Raster tile viewport exceeds its budget');
  let cursor = 0,
    completed = 0;
  const width = right - left;
  const job = async () => {
    while (cursor < width * (bottom - top) && width > 0 && bottom > top) {
      signal.throwIfAborted();
      const slot = cursor++,
        x = left + (slot % width),
        y = top + Math.floor(slot / width);
      const url = tiles[(x + y) % tiles.length]
        .replaceAll('{z}', String(level))
        .replaceAll('{x}', String(x))
        .replaceAll('{y}', String(source.scheme === 'tms' ? count - 1 - y : y))
        .replaceAll('{-y}', String(count - y - 1));
      if (drawVector) {
        await drawVector(url, (u, v) => display(-EXTENT + (x + u) * span, EXTENT - (y + v) * span));
        signal.throwIfAborted();
        completed++;
        onTile?.();
        continue;
      }
      const response = await fetch(url, { signal });
      if (response.status === 204 || response.status === 404) continue;
      if (!response.ok)
        throw new Error('Raster tile request failed with status ' + response.status);
      const image = await createImageBitmap(await response.blob());
      try {
        signal.throwIfAborted();
        const [west, north] = display(-EXTENT + x * span, EXTENT - y * span);
        const [east, south] = display(-EXTENT + (x + 1) * span, EXTENT - (y + 1) * span);
        const sx = view.width / (xmax - xmin),
          sy = view.height / (ymax - ymin);
        if (crs === 'EPSG:3857')
          ctx.drawImage(
            image,
            (west - xmin) * sx,
            (ymax - north) * sy,
            (east - west) * sx,
            (north - south) * sy,
          );
        else {
          for (let i = 0; i < image.height; i++) {
            const [, topY] = display(0, EXTENT - (y + i / image.height) * span);
            const [, bottomY] = display(0, EXTENT - (y + (i + 1) / image.height) * span);
            ctx.drawImage(
              image,
              0,
              i,
              image.width,
              1,
              (west - xmin) * sx,
              (ymax - topY) * sy,
              (east - west) * sx,
              (topY - bottomY) * sy,
            );
          }
        }
      } finally {
        image.close();
      }
      completed++;
      onTile?.();
    }
  };
  await Promise.all(Array.from({ length: 4 }, () => job()));
  return completed;
}
