import type { DataLayer } from '../../../domain/data/dataset';
import type { ComputeMemory } from '../../../engine/compute/memory';
import { disposeResources } from '../../../shared/settle-disposals';
import { markerVertices } from '../../../engine/rendering/luma/geometry';
import { AffineTransform } from '../../../domain/geo/transform';
import {
  DatasetPainter,
  visibleBox,
  type DatasetStyle,
  type DatasetView,
  type DatasetSpatialIndex,
} from '../../../engine/rendering/geometry/dataset-painter';
import { GpuColors } from '../../../integrations/luma/colors';
import { DatasetMeshes, type DatasetMesh } from '../../../engine/rendering/luma/dataset-meshes';
import { GpuRenderer, type GpuMesh } from '../../../integrations/luma/gpu-renderer';
import type { MeshPaint, Rgba } from '../../../domain/geometry/mesh';
import type { DatasetPackWorker } from '../../../engine/rendering/luma/geometry-jobs';
import type { DatasetGeometryWorker } from '../../../integrations/tasklane/dataset-geometry';

export class LumaDatasetPainter {
  private active = false;
  private restoring = false;
  private disposed = false;
  private readonly colors: GpuColors;
  private readonly meshes: DatasetMeshes<GpuMesh>;
  private readonly dimensions = [0, 0, 0];
  private readonly overlays: Array<() => void> = [];
  private prefetchWorker?: DatasetGeometryWorker;
  private constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly gpu: GpuRenderer,
    budget: number | undefined,
    private readonly memory: ComputeMemory | undefined,
    private readonly invalidate: () => void,
    private readonly report: (error: Error) => void = () => {},
  ) {
    this.colors = new GpuColors(canvas);
    const pack: DatasetPackWorker = async (packet, bytes, signal) => {
      if (!this.prefetchWorker) {
        const { DatasetGeometryWorker } = await import(
          '../../../integrations/tasklane/dataset-geometry'
        );
        signal.throwIfAborted();
        this.prefetchWorker ??= new DatasetGeometryWorker();
      }
      return this.prefetchWorker.pack(packet, bytes, signal);
    };
    this.meshes = new DatasetMeshes(
      gpu,
      budget,
      memory,
      typeof Worker === 'function' ? pack : undefined,
    );
  }
  static async create(
    canvas: HTMLCanvasElement,
    backend: 'webgl2' | 'webgpu',
    invalidate: (reason?: 'geometry') => void,
    report: (error: Error) => void,
    budget?: number,
    memory?: ComputeMemory,
    restoring = false,
  ): Promise<LumaDatasetPainter> {
    let owner: LumaDatasetPainter | undefined;
    const gpu = await GpuRenderer.create(
      canvas,
      () => {
        if (owner) {
          owner.restoring = true;
          owner.meshes.dispose();
        }
        invalidate();
      },
      report,
      backend === 'webgl2' ? 'webgl' : 'webgpu',
      'dataset',
    );
    try {
      owner = new LumaDatasetPainter(
        canvas,
        gpu,
        budget,
        memory,
        () => invalidate('geometry'),
        report,
      );
      owner.restoring = restoring;
      return owner;
    } catch (error) {
      gpu.dispose();
      throw error;
    }
  }
  get available(): boolean {
    return !this.disposed && this.gpu.available;
  }
  begin(view: DatasetView, pixelRatio = 1): boolean {
    if (!this.available) return false;
    this.end();
    const { gpu } = this;
    if (
      this.dimensions[0] !== view.width ||
      this.dimensions[1] !== view.height ||
      this.dimensions[2] !== pixelRatio
    ) {
      gpu.resize(view.width, view.height, pixelRatio);
      this.dimensions[0] = view.width;
      this.dimensions[1] = view.height;
      this.dimensions[2] = pixelRatio;
    }
    const [xmin, ymin, xmax, ymax] = view.box;
    const sx = view.width / (xmax - xmin),
      sy = -view.height / (ymax - ymin);
    this.active = gpu.begin(new AffineTransform(sx, sy, -sx * xmin, -sy * ymax));
    if (this.active) {
      this.meshes.begin();
      this.colors.reset();
    }
    return this.active;
  }
  draw(
    index: DatasetSpatialIndex,
    layer: DataLayer,
    view: DatasetView,
    style: DatasetStyle = {},
  ): void {
    if (!this.active || !layer.shapes || (style.opacity === 0 && (style.strokeOpacity ?? 0) === 0))
      return;
    const opacity = style.opacity ?? 1;
    const color = (css: string, alpha = opacity): Rgba => {
      const [r, g, b, a] = this.colors.resolve(css, 'primary');
      return [r, g, b, a * alpha];
    };
    const fill: MeshPaint = {
      color: style.fill === 'none' ? [0, 0, 0, 0] : color(style.fill ?? '#4299db'),
      radius: style.radius ?? 4,
      filled: true,
      marker: markerVertices(style.shape),
    };
    const line: MeshPaint = {
      color:
        style.stroke === 'none'
          ? [0, 0, 0, 0]
          : color(style.stroke ?? '#24465e', style.strokeOpacity),
      width: style.strokeWidth ?? 1,
      dash: style.dash,
      arrow: style.arrow,
    };
    const ordered =
      layer.geometry_type === 'polygon' ||
      (layer.geometry_type === 'point' && (fill.color[3] < 1 || Boolean(style.stroke))) ||
      (layer.geometry_type === 'polyline' &&
        (line.color[3] < 1 || Boolean(style.dash) || Boolean(style.arrow))) ||
      Boolean(style.rows);
    const point: MeshPaint =
      layer.geometry_type === 'point' && style.stroke && (line.width ?? 0) > 0 && line.color[3] > 0
        ? fill.color[3] > 0
          ? { ...fill, width: line.width, markerStroke: line.color }
          : { ...line, marker: fill.marker, radius: fill.radius, filled: false }
        : fill;
    const layout = index.partition(layer, ordered);
    const selected = new Map<number, number[]>();
    if (style.rows)
      for (const row of style.rows) {
        const chunk = layout.chunkForRow[row];
        const rows = selected.get(chunk);
        if (rows) rows.push(row);
        else selected.set(chunk, [row]);
      }
    const bounds = visibleBox(view, style);
    const visible = style.rows ? selected.keys() : layout.visible(bounds);
    const interleave =
      layer.geometry_type === 'polygon' &&
      (line.width ?? 0) > 0 &&
      fill.color[3] > 0 &&
      line.color[3] > 0 &&
      (fill.color[0] !== line.color[0] ||
        fill.color[1] !== line.color[1] ||
        fill.color[2] !== line.color[2]);
    if (interleave) line.polygonFill = fill.color;
    const options = interleave ? { ...style, interleave } : style;
    const batches: (readonly DatasetMesh<GpuMesh>[])[] = [];
    let pending = false;
    for (const id of visible) {
      const paint = style.rows ? { ...options, rows: selected.get(id) } : options;
      // A Canvas fallback changes coverage at translucent edges. Rebuild the
      // visible set on the replacement device before resuming incremental draws.
      const result = this.restoring
        ? this.meshes.get(index, layer, layout, id, paint)
        : this.meshes.visible(
            index,
            layer,
            layout,
            id,
            paint,
            bounds,
            this.invalidate,
            this.report,
          );
      if (!result) pending = true;
      else batches.push(result);
    }
    if (pending) {
      this.paintCurrent(index, layer, view, style);
      return;
    }
    for (const group of batches) {
      for (const mesh of group) {
        if (mesh.kind === 'point') {
          if ((fill.radius ?? 0) <= 0) continue;
          this.gpu.drawMesh(mesh, point);
        } else if (mesh.kind === 'fill')
          this.gpu.drawMesh(mesh, fill, undefined, mesh.fillIndex?.selectBounds(bounds).ranges);
        else this.gpu.drawMesh(mesh, line, mesh.pathIndex?.selectBounds(bounds).ranges);
      }
    }
    if (
      !this.restoring &&
      !style.rows &&
      Array.isArray(visible) &&
      visible.length &&
      visible.length < layout.versions.length
    ) {
      const [xmin, ymin, xmax, ymax] = bounds;
      const dx = (xmax - xmin) / 4,
        dy = (ymax - ymin) / 4;
      void this.meshes
        .prefetch(index, layer, layout, [xmin - dx, ymin - dy, xmax + dx, ymax + dy], options)
        .catch((error: unknown) => {
          if (!this.disposed)
            this.report(error instanceof Error ? error : new Error(String(error)));
        });
    }
  }
  /** Keep mixed opacity and feature order intact until all visible geometry is ready. */
  private paintCurrent(
    index: DatasetSpatialIndex,
    layer: DataLayer,
    view: DatasetView,
    style: DatasetStyle,
  ) {
    const [width, height, ratio] = this.dimensions;
    const canvas = this.canvas.ownerDocument.createElement('canvas');
    const w = Math.round(width * ratio),
      h = Math.round(height * ratio);
    const release = this.memory?.hold('geometry', w * h * 4);
    this.overlays.push(() => {
      try {
        this.gpu.forgetImage(canvas);
      } finally {
        canvas.width = canvas.height = 0;
        release?.();
      }
    });

    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('A 2D surface is required while visible geometry is queued');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    new DatasetPainter(ctx).draw(index, layer, view, style);
    const releaseTexture = this.memory?.hold('device', w * h * 4);
    if (releaseTexture) this.overlays.push(releaseTexture);
    this.drawImage(canvas, view);
  }
  drawImage(
    image: CanvasImageSource,
    view: DatasetView,
    opacity = 1,
    smoothing = true,
    immutable = false,
  ): void {
    if (this.active) this.gpu.drawImage(image, view.box, opacity, smoothing, undefined, immutable);
  }
  forgetImage(image: CanvasImageSource) {
    this.gpu.forgetImage(image);
  }
  end(): void {
    if (!this.active) return;
    this.active = false;
    try {
      this.gpu.end();
      this.restoring = false;
    } finally {
      try {
        this.meshes.end();
      } finally {
        disposeResources(this.overlays.splice(0));
      }
    }
  }
  stats() {
    const { gpu } = this;
    return {
      ...gpu.stats,
      ...this.meshes.stats(),
      backend: gpu.backend,
      memory: gpu.memoryStats,
      timestampSupported: gpu.timestampSupported,
      gpuTimings: [...gpu.gpuTimings],
      gpuTimingFailures: [...gpu.gpuTimingFailures],
    };
  }
  enableTiming(enabled: boolean): void {
    this.gpu.enableTiming(enabled);
  }
  probeCompletion() {
    return this.gpu.probeCompletion();
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    disposeResources([
      () => this.end(),
      () => this.meshes.dispose(),
      () => {
        void this.prefetchWorker
          ?.close()
          .catch((error: unknown) =>
            this.report(error instanceof Error ? error : new Error(String(error))),
          );
      },
      () => this.colors.dispose(),
      () => this.gpu.dispose(),
    ]);
  }
}
