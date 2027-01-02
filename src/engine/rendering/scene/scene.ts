import type { RasterLeasePool } from '../../../domain/raster/dataset';
import { Bounds } from '../../../domain/geo/bounds';
import { AffineTransform } from '../../../domain/geo/transform';
import type { ComputeMemory } from '../../compute/memory';
import { createAbortScope } from '../../../shared/abort-scope';
import { disposeResources } from '../../../shared/settle-disposals';
import {
  isVisible,
  type RasterLayerSpecification,
  type VectorLayerSpecification,
} from '../../../domain/style/specification';
import type { Box, SpatialHit } from '../../query/spatial/dataset-index';
import { hitFeature } from '../../query/spatial/columns';
import {
  DatasetPainter,
  type DatasetStyle,
  type DatasetView,
  type PreviewVertex,
} from '../geometry/dataset-painter';
import { markerVertices } from '../luma/geometry';
import {
  drawRasterFrame,
  drawXyzFrame,
  readNativePixel,
  type RasterTiles,
  RasterMeasurements,
} from '../raster/frame';
import type { DatasetGpuPainter, SceneGpuFactory, VectorTileDecoder } from './backend';
import { VectorTileCache } from './tiles';
import { SymbolPass, type TextRenderer } from './symbols';
import { PointLodCache, pickPoints } from './point-lod';
import { vectorStyle, type SceneVector } from './vector';
import { vertexPatch } from './vertex-patch';
import { previewPaths, type MovingGeometry } from './vertex-preview';
import type { CatalogCommit } from '../../workspace/catalog';

export type { SceneVector } from './vector';
export type { SceneGpuFactory, DatasetGpuPainter } from './backend';

export type SceneLayer =
  | SceneVector
  | { spec: RasterLayerSpecification; pool: RasterLeasePool }
  | ({ spec: RasterLayerSpecification | VectorLayerSpecification } & RasterTiles);

export interface SceneFrame extends DatasetView {
  damage?: Box;
  interacting?: boolean;
  pixelRatio?: number;
  zoom?: number;
  crs?: string;
  layers: readonly SceneLayer[];
}

export interface SceneHit extends SpatialHit {
  layerId: string;
  sourceId: string;
  dataLayerId: string;
}

interface LayerImage {
  key: string;
  preview?: HTMLCanvasElement;
  presented: number;
  committed: boolean;
  box: DatasetView['box'];
  crs?: string;
  complete: boolean;
  pool?: RasterLeasePool;
  controller: AbortController;
  canvas: HTMLCanvasElement;
  ready: boolean;
  tiles: number;
}

function canvasContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Cannot allocate a 2D rendering context');
  return context;
}

function visiblePaint(value: string | undefined): boolean {
  if (!value || value === 'none' || value === 'transparent') return false;
  if (value.startsWith('#'))
    return !(
      (value.length === 5 && value.endsWith('0')) ||
      (value.length === 9 && value.endsWith('00'))
    );
  if (!value.endsWith(')')) return true;
  const alpha = value.lastIndexOf('/') >= 0 ? value.lastIndexOf('/') : value.lastIndexOf(',');
  if (alpha < 0 || (value[alpha] === ',' && !/^(?:rgba?|hsla?)\([^,]+,[^,]+,[^,]+,/i.test(value)))
    return true;
  return Number.parseFloat(value.slice(alpha + 1)) !== 0;
}

function visibleGeometry(paint: DatasetStyle) {
  const fill = visiblePaint(paint.fill) && paint.opacity !== 0;
  const stroke = visiblePaint(paint.stroke) && (paint.strokeOpacity ?? paint.opacity) !== 0;
  const halfWidth = stroke ? (paint.strokeWidth ?? 1) / 2 : 0;
  if ((!fill && halfWidth <= 0) || (paint.radius ?? 4) <= 0) return;
  return { fill, halfWidth };
}

function markerDistance(vertices: readonly number[], radius: number, x: number, y: number) {
  if (!vertices.length) return Math.hypot(x, y) - radius;
  let inside = false;
  let squared = Infinity;
  let ax = vertices[vertices.length - 2] * radius,
    ay = vertices[vertices.length - 1] * radius;
  for (let i = 0; i < vertices.length; i += 2) {
    const bx = vertices[i] * radius,
      by = vertices[i + 1] * radius;
    const dx = bx - ax,
      dy = by - ay;
    const u = x - ax,
      v = y - ay;
    const t = Math.min(1, Math.max(0, (u * dx + v * dy) / (dx * dx + dy * dy)));
    squared = Math.min(squared, (u - t * dx) ** 2 + (v - t * dy) ** 2);
    if (ay > y !== by > y && u < (dx * v) / dy) inside = !inside;
    ax = bx;
    ay = by;
  }
  return Math.sqrt(squared) * (inside ? -1 : 1);
}

export class Scene {
  private surface: HTMLCanvasElement;
  get canvas(): HTMLCanvasElement {
    return this.surface;
  }
  private readonly symbols: SymbolPass;
  private readonly pointLod = new PointLodCache();
  installText(backend: TextRenderer) {
    if (this.closed) throw new Error('Cannot install a text provider after scene disposal');
    return this.symbols.installText(backend);
  }
  private readonly lifetime = new AbortController();
  private probes = new AbortController();
  private readonly rasters = new Map<string, LayerImage>();
  private readonly tileCache = new VectorTileCache();
  private readonly labels = new Map<string, HTMLCanvasElement>();
  private gpu?: DatasetGpuPainter;
  private context?: CanvasRenderingContext2D;
  private cpu?: DatasetPainter;
  private presented?: SceneFrame;
  private readonly submitted = new Map<
    SceneVector,
    {
      revision: number;
      style: ReturnType<typeof vectorStyle>;
      candidates: number;
      sprite?: NonNullable<ReturnType<SymbolPass['prepareIcon']>>['metrics'];
    }
  >();
  private closed = false;
  private frames = 0;
  private partialFrames = 0;
  private inFlight = 0;
  private aborts = 0;
  private uploads = 0;
  private presentedTiles = 0;
  private readonly metrics = new RasterMeasurements();
  private committedFrames = 0;
  private readonly rasterErrors = new Set<(event: { layerId: string; error: Error }) => void>();
  onRasterError(listener: (event: { layerId: string; error: Error }) => void) {
    this.rasterErrors.add(listener);
    return () => {
      this.rasterErrors.delete(listener);
    };
  }
  rasterStats() {
    return {
      ...this.metrics.snapshot(),
      cachedTiles: Array.from(this.rasters.values()).reduce(
        (sum, entry) => sum + (entry.pool ? entry.tiles : 0),
        0,
      ),
      presentedTiles: this.presentedTiles,
      committedFrames: this.committedFrames,
      pendingFrames: this.inFlight,
    };
  }
  private setup?: Promise<void>;
  private replacement?: Promise<void>;
  private timing = false;
  private recoveries = 0;
  constructor(
    container: HTMLElement,
    readonly renderer: 'canvas2d' | 'webgl2' | 'webgpu',
    private readonly invalidate: (reason?: 'geometry') => void,
    private readonly report: (error: Error) => void,
    private readonly gpuFactory?: SceneGpuFactory,
    private readonly decoder?: VectorTileDecoder,
    private readonly gpuMeshBudgetBytes?: number,
    private readonly memory?: ComputeMemory,
  ) {
    this.surface = container.ownerDocument.createElement('canvas');
    this.canvas.style.cssText = 'display:block;position:absolute;inset:0;width:100%;height:100%;';
    this.canvas.dataset.renderer = renderer;
    container.appendChild(this.canvas);
    this.symbols = new SymbolPass(invalidate, report);
  }
  initialize(): Promise<void> {
    return (this.setup ??= this.open());
  }
  recoverDevice(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('Map scene disposed'));
    if (this.renderer === 'canvas2d') return this.initialize();
    return (this.replacement ??= this.replaceDevice().finally(() => {
      this.replacement = undefined;
    }));
  }
  private createDevice(canvas: HTMLCanvasElement) {
    if (!this.gpuFactory || this.renderer === 'canvas2d')
      throw new Error('A GPU provider is required');
    return this.gpuFactory(
      canvas,
      this.renderer,
      (reason) => {
        if (this.closed || this.surface !== canvas) return;
        if (reason !== 'geometry') this.presented = undefined;
        this.invalidate(reason);
      },
      this.report,
      this.gpuMeshBudgetBytes,
      this.memory,
      canvas !== this.surface,
    );
  }
  private async replaceDevice(): Promise<void> {
    const previous = this.surface;
    const canvas = previous.ownerDocument.createElement('canvas');
    canvas.style.cssText = previous.style.cssText;
    canvas.dataset.renderer = this.renderer;
    const replacement = await this.createDevice(canvas);
    if (this.closed) {
      replacement.dispose();
      return;
    }
    try {
      if (this.timing) replacement.enableTiming(true);
      previous.replaceWith(canvas);
    } catch (error) {
      replacement.dispose();
      throw error;
    }
    const old = this.gpu;
    this.surface = canvas;
    this.presented = undefined;
    this.gpu = replacement;
    this.probes.abort();
    this.probes = new AbortController();
    this.setup = Promise.resolve();
    this.recoveries++;
    try {
      old?.dispose();
    } finally {
      previous.width = previous.height = 0;
      this.invalidate();
    }
  }
  private async open(): Promise<void> {
    if (this.closed) throw new Error('Map scene disposed');
    if (this.renderer === 'canvas2d') {
      this.context = canvasContext(this.canvas);
      this.cpu = new DatasetPainter(this.context);
      return;
    }
    const gpu = await this.createDevice(this.surface);
    if (this.closed || this.gpu) {
      gpu.dispose();
      return;
    }
    this.gpu = gpu;
  }
  private composite(
    canvas: HTMLCanvasElement,
    view: DatasetView,
    opacity = 1,
    smoothing = true,
    immutable = false,
  ): void {
    if (this.gpu) this.gpu.drawImage(canvas, view, opacity, smoothing, immutable);
    else if (this.context) {
      this.context.save();
      this.context.globalAlpha = opacity;
      this.context.imageSmoothingEnabled = smoothing;
      this.context.drawImage(canvas, 0, 0, view.width, view.height);
      this.context.restore();
    }
  }
  private release(image: LayerImage): void {
    if (!image.complete) this.aborts++;
    image.controller.abort();
    if (!this.closed) this.gpu?.forgetImage(image.canvas);
    image.canvas.width = image.canvas.height = 0;
    if (image.preview) image.preview.width = image.preview.height = 0;
  }
  private reproject(old: LayerImage, ctx: CanvasRenderingContext2D, frame: SceneFrame) {
    const [left, bottom, right, top] = old.box;
    const [xmin, ymin, xmax, ymax] = frame.box;
    const sx = frame.width / (xmax - xmin),
      sy = frame.height / (ymax - ymin);
    ctx.drawImage(
      old.canvas,
      (left - xmin) * sx,
      (ymax - top) * sy,
      (right - left) * sx,
      (top - bottom) * sy,
    );
  }
  private raster(item: Exclude<SceneLayer, SceneVector>, frame: SceneFrame): void {
    const { spec } = item,
      paint = spec.type === 'raster' ? (spec.paint ?? {}) : {};
    const pool = 'pool' in item ? item.pool : undefined;
    const { opacity, 'raster-opacity': override, ...pixels } = paint;
    const key = JSON.stringify([
      frame.box,
      frame.width,
      frame.height,
      frame.crs,
      pixels,
      'tiles' in item
        ? [
            item.generation,
            item.tiles,
            item.tileSize,
            item.minzoom,
            item.maxzoom,
            item.scheme,
            spec.type === 'raster' ? null : spec,
          ]
        : null,
    ]);
    const old = this.rasters.get(spec.id);
    if (old?.key === key && old.pool === pool) {
      if (old.ready)
        this.composite(
          old.canvas,
          frame,
          override ?? opacity,
          paint['raster-resampling'] !== 'nearest',
          old.complete,
        );
      return;
    }
    const reuse = !!(old?.ready && pool && old.pool === pool && old.crs === frame.crs);
    if (frame.interacting && reuse && old) {
      const preview = (old.preview ??= this.canvas.ownerDocument.createElement('canvas'));
      if (preview.width !== frame.width) preview.width = frame.width;
      if (preview.height !== frame.height) preview.height = frame.height;
      const ctx = canvasContext(preview);
      ctx.clearRect(0, 0, frame.width, frame.height);
      this.reproject(old, ctx, frame);
      this.composite(preview, frame, override ?? opacity, paint['raster-resampling'] !== 'nearest');
      return;
    }
    const canvas = this.canvas.ownerDocument.createElement('canvas');
    canvas.width = frame.width;
    canvas.height = frame.height;
    const ctx = canvasContext(canvas);
    // Reproject only a prior display of this same source. putImageData replaces, including transparent samples.
    if (old) {
      if (reuse) this.reproject(old, ctx, frame);
      this.release(old);
    }
    const controller = new AbortController();
    const image: LayerImage = {
      key,
      pool,
      canvas,
      controller,
      ready: reuse,
      tiles: 0,
      box: frame.box,
      crs: frame.crs,
      complete: false,
      presented: 0,
      committed: false,
    };
    this.rasters.set(spec.id, image);
    this.inFlight++;
    const onTile = () => {
      if (controller.signal.aborted || this.rasters.get(spec.id) !== image) return;
      image.ready = true;
      image.tiles++;
      this.invalidate();
    };
    if (reuse)
      this.composite(canvas, frame, override ?? opacity, paint['raster-resampling'] !== 'nearest');
    const task =
      'pool' in item
        ? drawRasterFrame(
            ctx,
            item.pool,
            frame,
            paint,
            controller.signal,
            frame.crs,
            this.metrics,
            spec.id,
            onTile,
          )
        : drawXyzFrame(
            ctx,
            { ...item, tileSize: item.tileSize ?? (spec.type === 'raster' ? 256 : 512) },
            frame,
            controller.signal,
            frame.crs,
            spec.type === 'raster'
              ? undefined
              : (url, project) =>
                  this.tileCache.draw(
                    ctx,
                    frame,
                    spec,
                    url,
                    item.generation,
                    this.decoder,
                    project,
                    controller.signal,
                  ),
            onTile,
          );
    void task
      .then(
        (tiles) => {
          if (this.rasters.get(spec.id) !== image || controller.signal.aborted) return;
          image.ready = true;
          image.complete = true;
          image.tiles = tiles ?? 0;
          this.uploads++;
          this.invalidate();
        },
        (error: unknown) => {
          if (!controller.signal.aborted && this.rasters.get(spec.id) === image) {
            image.complete = true;
            controller.abort();
            const failure = error instanceof Error ? error : new Error(String(error));
            for (const listener of this.rasterErrors)
              listener({ layerId: spec.id, error: failure });
            this.report(failure);
          }
        },
      )
      .finally(() => {
        this.inFlight--;
      });
  }
  private vector(entry: SceneVector, view: SceneFrame, ratio: number, repaint?: Box): void {
    const { layer, index, spec } = entry;
    const style = vectorStyle(entry, view, this.pointLod);
    const sprite = this.symbols.prepareIcon(style);
    const submitted = { revision: index.revision, style, sprite: sprite?.metrics, candidates: 0 };
    this.submitted.set(entry, submitted);
    const batches = sprite && !style.symbols.label ? [] : style.batches();
    const customJoins =
      this.gpu &&
      batches.some((p) => (p.cap && p.cap !== 'round') || (p.join && p.join !== 'round'));
    for (const paint of batches) {
      if (customJoins || sprite) break;
      if (this.gpu) this.gpu.draw(index, layer, view, paint);
      else if (this.cpu) {
        if (repaint && !paint.rows) paint.rows = index.search(layer, repaint);
        submitted.candidates += this.cpu.draw(index, layer, view, paint);
      }
    }
    if (!customJoins && !style.symbols.label && !style.symbols.icon) return;
    if (this.context) {
      this.symbols.draw(this.context, entry, style, view, ratio, sprite);
      return;
    }
    let text = this.labels.get(spec.id);
    if (!text) {
      text = this.canvas.ownerDocument.createElement('canvas');
      this.labels.set(spec.id, text);
    }
    text.width = Math.round(view.width * ratio);
    text.height = Math.round(view.height * ratio);
    const ctx = canvasContext(text);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    if (customJoins) {
      const paths = new DatasetPainter(ctx);
      for (const paint of batches) paths.draw(index, layer, view, paint);
      paths.dispose();
    }
    this.symbols.draw(ctx, entry, style, view, ratio, sprite);
    this.composite(text, view);
  }
  /** Replay only rows overlapping the moving edges, under the same clip for every backend. */
  paintVertexPreview(
    ctx: CanvasRenderingContext2D,
    transform: AffineTransform,
    bounds: Box,
    edit: MovingGeometry & PreviewVertex,
  ): Box | undefined {
    const frame = this.presented;
    if (!frame || this.closed || !ctx.clip || typeof Path2D === 'undefined') return;
    let pad = 8;
    for (const { style } of this.submitted.values())
      pad = Math.max(pad, Math.ceil(style.tolerance * 2) + 3);
    const ratio = frame.pixelRatio ?? 1;
    const x = Math.max(0, Math.floor((bounds[0] - pad) * ratio) / ratio);
    const y = Math.max(0, Math.floor((bounds[1] - pad) * ratio) / ratio);
    const right = Math.min(frame.width, Math.ceil((bounds[2] + pad) * ratio) / ratio);
    const bottom = Math.min(frame.height, Math.ceil((bounds[3] + pad) * ratio) / ratio);
    if (!(right > x && bottom > y)) return;
    const search: Box = [
      ...transform.unproject(x - pad, bottom + pad),
      ...transform.unproject(right + pad, y - pad),
    ];
    const painter = new DatasetPainter(ctx);
    ctx.save();
    try {
      ctx.beginPath();
      ctx.rect(x, y, right - x, bottom - y);
      ctx.clip();
      for (const entry of frame.layers) {
        if (!isVisible(entry.spec)) continue;
        if (!('index' in entry)) {
          const image = this.rasters.get(entry.spec.id);
          if (!image?.ready) continue;
          const paint = entry.spec.type === 'raster' ? entry.spec.paint : undefined;
          ctx.save();
          ctx.globalAlpha = paint?.['raster-opacity'] ?? paint?.opacity ?? 1;
          ctx.imageSmoothingEnabled = paint?.['raster-resampling'] !== 'nearest';
          ctx.drawImage(image.canvas, 0, 0, frame.width, frame.height);
          ctx.restore();
          continue;
        }
        const draw = this.submitted.get(entry);
        if (!draw) continue;
        const { style } = draw;
        const { layer, index } = entry;
        const owners = index.dataset.id === edit.datasetId ? edit.rows.get(layer.id) : undefined;
        const rows = index.search(layer, search);
        if (owners) {
          for (const row of owners) if (!rows.includes(row)) rows.push(row);
          rows.sort((a, b) => a - b);
        }
        const parts = style.points()?.parts;
        for (const row of rows) {
          if (!style.submitted(row) || draw.sprite) continue;
          const paint = style.paint(row);
          paint.rows = [row];
          paint.pointParts = parts;
          const moved = owners?.includes(row) ? edit : undefined;
          const paths = moved
            ? previewPaths(entry, row, transform, moved, paint, frame)
            : undefined;
          if (!paths) {
            painter.draw(index, layer, frame, paint, undefined, moved);
            continue;
          }
          if (paths.fill && paint.fill !== 'none') {
            painter.draw(index, layer, frame, { ...paint, strokeWidth: 0, arrow: undefined }, [
              paths.fill,
            ]);
          }
          const outline = { ...paint, fill: 'none', arrow: undefined };
          if (paint.arrow) {
            const { spacing, size } = paint.arrow;
            const length = Math.min(spacing * 0.55, Math.max(spacing * 0.35, size * 1.5));
            outline.dash = [length, spacing - length];
          }
          for (const { path, phase } of paths.outlines) {
            ctx.lineDashOffset = phase;
            painter.draw(index, layer, frame, outline, [path]);
          }
          ctx.lineDashOffset = 0;
          if (paths.tips)
            painter.draw(index, layer, frame, { ...outline, dash: undefined }, [paths.tips]);
        }
        if (style.symbols.icon || style.symbols.label) {
          const text = this.labels.get(entry.spec.id);
          if (text) ctx.drawImage(text, 0, 0, frame.width, frame.height);
          else this.symbols.draw(ctx, entry, style, frame, ratio, this.symbols.prepareIcon(style));
        }
      }
    } finally {
      painter.dispose();
      ctx.restore();
    }
    return [x, y, right, bottom];
  }

  prepareVertexPaint(commit: CatalogCommit) {
    const frame = this.presented;
    const ctx = this.context;
    if (!frame || this.closed || !ctx || this.renderer !== 'canvas2d') return;
    const paint = vertexPatch(ctx, frame, this.submitted, commit);
    if (!paint) return;
    const { width, height } = this.canvas;
    return () => {
      if (
        this.closed ||
        this.presented !== frame ||
        this.canvas.width !== width ||
        this.canvas.height !== height
      )
        return false;
      return paint();
    };
  }

  retainUnchangedLayers(change: CatalogCommit): boolean {
    for (const [entry, draw] of this.submitted) {
      if (entry.index.revision === draw.revision) continue;
      const { layer } = entry;
      if (!change.after.layers.owns(layer.sourceId, layer.id)) return false;
      const next = change.after.layers.exact(layer.sourceId, layer.id);
      const write = change.publication.datasets.get(next.dataset.id);
      if (
        !write ||
        write.replace ||
        next.layer !== layer ||
        write.changed.includes('topology') ||
        entry.index.revision !== draw.revision + 1
      )
        return false;
      draw.revision = entry.index.revision;
    }
    return true;
  }

  private adoptVertexPaint(frame: SceneFrame, commit: CatalogCommit): boolean {
    const old = this.presented;
    if (
      !old ||
      !this.context ||
      this.context.isContextLost?.() ||
      frame.interacting ||
      frame.width !== old.width ||
      frame.height !== old.height ||
      frame.zoom !== old.zoom ||
      frame.crs !== old.crs ||
      frame.pixelRatio !== old.pixelRatio ||
      frame.box.some((value, i) => value !== old.box[i]) ||
      frame.layers.length !== old.layers.length ||
      this.submitted.size !== old.layers.length ||
      this.canvas.width !== Math.round(frame.width * (frame.pixelRatio ?? 1)) ||
      this.canvas.height !== Math.round(frame.height * (frame.pixelRatio ?? 1))
    )
      return false;
    // Arc-only edits preserve the layer, its style closures and the visible candidate count.
    for (const [i, previous] of old.layers.entries()) {
      const next = frame.layers[i];
      if (
        !('index' in previous) ||
        !('index' in next) ||
        previous.spec !== next.spec ||
        previous.layer !== next.layer ||
        previous.index !== next.index ||
        next.threshold ||
        next.omitted ||
        next.geometryGeneration !== previous.geometryGeneration
      )
        return false;
      const { index } = next;
      const id = index.dataset.id;
      const submitted = this.submitted.get(previous);
      if (
        !submitted ||
        index.dataset !== commit.after.datasets.get(id)?.dataset ||
        index.revision !== submitted.revision + Number(commit.publication.datasets.has(id))
      )
        return false;
    }
    for (const [entry, draw] of this.submitted) draw.revision = entry.index.revision;
    this.frames++;
    return true;
  }

  private dirtyRect(frame: SceneFrame, ratio: number) {
    const { damage, width, height } = frame;
    const old = this.presented;
    if (
      !damage ||
      !old ||
      !this.context?.clip ||
      old.interacting ||
      this.submitted.size !== frame.layers.length ||
      old.layers.length !== frame.layers.length ||
      width !== old.width ||
      height !== old.height ||
      old.crs !== frame.crs ||
      old.pixelRatio !== ratio ||
      old.box.some((value, i) => frame.box[i] !== value) ||
      !damage.every(Number.isFinite)
    )
      return;
    let pad = 2;
    for (const [i, entry] of frame.layers.entries()) {
      const prior = old.layers[i];
      if (
        !('index' in prior) ||
        !('index' in entry) ||
        prior.spec !== entry.spec ||
        entry.omitted ||
        entry.threshold ||
        (entry.spec.type === 'circle' && entry.spec.pointLod) ||
        entry.spec.layout?.['line-join'] === 'miter' ||
        entry.spec.styleSource === 'mapshaper'
      )
        return;
      const style = this.submitted.get(prior)?.style;
      if (
        !style ||
        style.symbols.label ||
        style.symbols.icon ||
        style.paint(0).arrow ||
        (entry.spec.type !== 'circle' && Array.isArray(entry.spec.paint?.['line-dashstyle']))
      )
        return;
      pad = Math.max(pad, Math.ceil(style.tolerance * 2) + 3);
    }
    const transform = AffineTransform.fromBounds(
      new Bounds(...frame.box),
      new Bounds(0, 0, width, height),
      true,
    );
    const [x0, y0] = transform.project(damage[0], damage[3]);
    const [x1, y1] = transform.project(damage[2], damage[1]);
    const x = Math.max(0, Math.floor((x0 - pad) * ratio) / ratio);
    const y = Math.max(0, Math.floor((y0 - pad) * ratio) / ratio);
    const right = Math.min(width, Math.ceil((x1 + pad) * ratio) / ratio);
    const bottom = Math.min(height, Math.ceil((y1 + pad) * ratio) / ratio);
    if (x === 0 && y === 0 && right === width && bottom === height) return;
    const rect: Box = [x, y, Math.max(0, right - x), Math.max(0, bottom - y)];
    const box: Box = [
      ...transform.unproject(x - pad, bottom + pad),
      ...transform.unproject(right + pad, y - pad),
    ];
    return { rect, box };
  }

  render(frame: SceneFrame, painted?: CatalogCommit): boolean {
    if (this.closed) return false;
    if (painted && this.adoptVertexPaint(frame, painted)) return true;
    const ratio = frame.pixelRatio ?? globalThis.devicePixelRatio ?? 1;
    const dirty = frame.damage && this.context ? this.dirtyRect(frame, ratio) : undefined;
    this.presented = undefined;
    this.submitted.clear();
    if (
      !Number.isFinite(ratio) ||
      ratio <= 0 ||
      ![frame.width, frame.height].every((v) => v > 0 && Number.isFinite(v)) ||
      !frame.box.every(Number.isFinite) ||
      frame.box[0] >= frame.box[2] ||
      frame.box[1] >= frame.box[3]
    )
      throw new RangeError('Invalid display frame');
    if (this.gpu) {
      if (!this.gpu.begin(frame, ratio)) return false;
    } else if (this.context) {
      const width = Math.round(frame.width * ratio),
        height = Math.round(frame.height * ratio);
      if (this.canvas.width !== width) this.canvas.width = width;
      if (this.canvas.height !== height) this.canvas.height = height;
      this.context.setTransform(ratio, 0, 0, ratio, 0, 0);
      if (dirty) {
        this.context.save();
        this.context.beginPath();
        this.context.rect(...dirty.rect);
        this.context.clip();
        this.context.clearRect(...dirty.rect);
        this.partialFrames++;
      } else this.context.clearRect(0, 0, frame.width, frame.height);
    } else throw new Error('Scene has not initialized');
    const textures = new Set<string>(),
      overlays = new Set<string>();
    this.symbols.begin();
    this.pointLod.begin();
    try {
      for (const entry of frame.layers) {
        if (!isVisible(entry.spec)) continue;
        if ('index' in entry) {
          this.vector(entry, frame, ratio, dirty?.box);
          if (
            entry.spec.layout?.['line-cap'] ||
            entry.spec.layout?.['line-join'] ||
            entry.spec.symbol ||
            entry.spec.label ||
            (entry.spec.type === 'circle' && entry.spec.icon)
          )
            overlays.add(entry.spec.id);
        } else {
          textures.add(entry.spec.id);
          this.raster(entry, frame);
        }
      }
    } finally {
      if (dirty) this.context?.restore();
      this.gpu?.end();
      this.symbols.end();
    }
    for (const [id, texture] of this.rasters)
      if (!textures.has(id)) {
        this.release(texture);
        this.metrics.plans.delete(id);
        this.rasters.delete(id);
      }
    for (const [id, text] of this.labels)
      if (!overlays.has(id)) {
        text.width = text.height = 0;
        this.labels.delete(id);
      }
    if (textures.size > 0 && !frame.interacting) {
      let ready = true,
        changed = false;
      for (const id of textures) {
        const item = this.rasters.get(id);
        if (item?.ready) {
          this.presentedTiles += item.tiles - item.presented;
          item.presented = item.tiles;
        }
        if (!item?.committed) changed = true;
        if (!item?.complete) ready = false;
      }
      if (ready && changed) {
        this.committedFrames++;
        for (const id of textures) this.rasters.get(id)!.committed = true;
      }
      if (this.metrics.presentedAt !== undefined) {
        this.metrics.performance.presentationWaitMs += performance.now() - this.metrics.presentedAt;
        this.metrics.presentedAt = undefined;
      }
    }
    this.presented = frame;
    this.frames++;
    return true;
  }
  private get currentFrame() {
    return this.gpu && !this.gpu.available ? undefined : this.presented;
  }
  *searchVisible(box: Box, preview?: MovingGeometry) {
    const frame = this.currentFrame;
    if (!frame) return;
    for (let i = frame.layers.length - 1; i >= 0; i--) {
      const entry = frame.layers[i];
      if (!('index' in entry) || !isVisible(entry.spec)) continue;
      const { index, layer } = entry;
      const previous = this.submitted.get(entry);
      if (!previous || previous.revision !== index.revision) continue;
      const { style, sprite } = previous;
      if (sprite && layer.geometry_type === 'point' && (style.symbols.icon?.opacity ?? 1) <= 0)
        continue;
      const parts = style.points()?.parts;
      const moving =
        preview?.datasetId === index.dataset.id ? preview.rows.get(layer.id) : undefined;
      const rows = index.search(layer, box);
      if (moving) for (const row of moving) if (!rows.includes(row)) rows.push(row);
      for (const row of rows) {
        if (!style.submitted(row)) continue;
        if (!sprite && !visibleGeometry(style.paint(row))) continue;
        yield {
          layer,
          row,
          arcs: index.dataset.arcs,
          pointParts: parts?.get(row) ?? undefined,
          moving: moving?.includes(row),
        };
      }
    }
  }
  queryPixel(x: number, y: number, tolerance = 4): SceneHit[] {
    const frame = this.currentFrame;
    if (!frame || x < 0 || y < 0 || x > frame.width || y > frame.height) return [];
    const [xmin, ymin, xmax, ymax] = frame.box;
    const dx = (xmax - xmin) / frame.width,
      dy = (ymax - ymin) / frame.height;
    const hits: SceneHit[] = [];
    for (let i = frame.layers.length - 1; i >= 0; i--) {
      const entry = frame.layers[i];
      if (!('index' in entry) || !isVisible(entry.spec)) continue;
      const { index, layer, spec } = entry;
      const previous = this.submitted.get(entry);
      if (!previous || previous.revision !== index.revision) continue;
      const { style, sprite } = previous;
      const threshold = tolerance + (sprite?.radius ?? style.tolerance);
      const selection = style.points();
      const candidates =
        selection && layer.geometry_type === 'point'
          ? pickPoints(layer, selection, xmin + x * dx, ymax - y * dy, dx, dy, threshold)
          : index.pick(
              layer,
              xmin + x * dx,
              ymax - y * dy,
              threshold,
              style.submitted,
              [dx, dy],
              entry.omitted,
            );
      for (const candidate of candidates) {
        let hit = candidate;
        if (sprite && layer.geometry_type === 'point') {
          if ((style.symbols.icon?.opacity ?? 1) <= 0) continue;
          const { size, offset, anchor, angle } = sprite;
          const { xx, yy, featureOffsets } = layer.shapes;
          const start = featureOffsets[hit.row];
          let nearest = Infinity;
          const selected = selection?.parts.get(hit.row);
          const count = selected?.length ?? featureOffsets[hit.row + 1] - start;
          for (let i = 0; i < count; i++) {
            const at = selected ? selected[i] : start + i;
            const u = x - (xx[at] - xmin) / dx - offset[0],
              v = y - (ymax - yy[at]) / dy - offset[1];
            const du = Math.cos(angle) * u + Math.sin(angle) * v + anchor[0] * size[0];
            const dv = -Math.sin(angle) * u + Math.cos(angle) * v + anchor[1] * size[1];
            if (
              du < -tolerance ||
              du > size[0] + tolerance ||
              dv < -tolerance ||
              dv > size[1] + tolerance
            )
              continue;
            const distance = Math.hypot(du - size[0] / 2, dv - size[1] / 2);
            if (distance < nearest) {
              nearest = distance;
              hit = { row: hit.row, distance, pointIndex: at - start };
            }
          }
          if (Number.isFinite(nearest))
            hits.push({ ...hit, layerId: spec.id, sourceId: spec.source, dataLayerId: layer.id });
          continue;
        }
        const paint = style.paint(hit.row);
        const geometry = visibleGeometry(paint);
        if (!geometry) continue;
        const { fill, halfWidth } = geometry;
        if (layer.geometry_type === 'point') {
          const radius = paint.radius ?? 4;
          const width = halfWidth + tolerance;
          const marker = markerVertices(paint.shape);
          if (marker.length || (!fill && hit.distance < radius - width)) {
            const { xx, yy, featureOffsets } = layer.shapes;
            const start = featureOffsets[hit.row];
            let nearest = Infinity;
            const selected = selection?.parts.get(hit.row);
            const count = selected?.length ?? featureOffsets[hit.row + 1] - start;
            for (let i = 0; i < count; i++) {
              const at = selected ? selected[i] : start + i;
              const u = x - (xx[at] - xmin) / dx,
                v = y - (ymax - yy[at]) / dy;
              const edge = markerDistance(marker, radius, u, v);
              if (edge > width || (!fill && edge < -width)) continue;
              const distance = Math.hypot(u, v);
              if (distance < nearest) {
                nearest = distance;
                hit = { row: hit.row, distance, pointIndex: at - start };
              }
            }
            if (!Number.isFinite(nearest)) continue;
          } else if (hit.distance > radius + width) continue;
        }
        if (layer.geometry_type === 'polygon' && !fill && hit.arcId === undefined) {
          hit = hitFeature(
            layer,
            index.dataset.arcs,
            hit.row,
            xmin + x * dx,
            ymax - y * dy,
            [dx, dy],
            false,
            entry.omitted,
          );
        }
        if (layer.geometry_type !== 'point' && hit.distance > tolerance + halfWidth) continue;
        hits.push({
          ...hit,
          layerId: spec.id,
          sourceId: spec.source,
          dataLayerId: layer.id,
        });
      }
    }
    return hits;
  }
  async readPixel(pool: RasterLeasePool, x: number, y: number, crs: string, signal: AbortSignal) {
    if (this.gpu && !this.gpu.available) return;
    const scope = createAbortScope([signal, this.lifetime.signal]);
    try {
      return await readNativePixel(pool, x, y, crs, scope.signal);
    } finally {
      scope.dispose();
    }
  }
  stats() {
    return {
      ...this.cpu?.stats(),
      ...this.tileCache.stats(),
      ...this.gpu?.stats(),
      renderer: this.renderer,
      recoveries: this.recoveries,
      frames: this.frames,
      partialFrames: this.partialFrames,
      pointLod: this.pointLod.stats(),
      pending:
        this.inFlight +
        this.symbols.pending +
        Number(this.replacement !== undefined || this.gpu?.available === false),
      rasterFrames: this.uploads,
      cancelled: this.aborts,
    };
  }
  enableTiming(enabled: boolean): void {
    this.timing = enabled;
    this.gpu?.enableTiming(enabled);
  }
  probeCompletion() {
    if (this.closed || !this.gpu) return;
    return { probe: this.gpu.probeCompletion(), signal: this.probes.signal };
  }
  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.probes.abort();
    this.lifetime.abort();
    this.pointLod.clear();
    this.presented = undefined;
    this.submitted.clear();
    for (const image of this.rasters.values()) this.release(image);
    this.rasters.clear();
    this.metrics.plans.clear();
    this.tileCache.clear();
    this.rasterErrors.clear();
    for (const text of this.labels.values()) text.width = text.height = 0;
    this.labels.clear();
    disposeResources([
      () => this.symbols.dispose(),
      () => this.cpu?.dispose(),
      () => this.gpu?.dispose(),
      () => {
        this.canvas.width = this.canvas.height = 0;
      },
      () => this.canvas.remove(),
    ]);
  }
}
