import type { LabelOptions } from '../../../domain/style/specification';
import { labelText } from '../../map/label';
import { iconMetrics } from '../../map/icon';
import { featureBox, hitFeature, visitPart } from '../../query/spatial/columns';
import { type DatasetView, visibleSegment } from '../geometry/dataset-painter';
import type { SceneVector, vectorStyle } from './vector';

const CELL = 48;
type Rectangle = readonly [number, number, number, number];

export interface TextRenderer {
  readonly pending: number;
  begin(): void;
  lookup(
    text: string,
    options: LabelOptions,
    ratio: number,
  ):
    | {
        width: number;
        height: number;
        draw(ctx: CanvasRenderingContext2D, x: number, y: number, angle: number): void;
      }
    | undefined;
  end(): void;
  dispose(): void;
}

export class SymbolPass {
  private text?: TextRenderer;
  installText(backend: TextRenderer) {
    if (this.text) throw new Error('This map already owns a text provider');
    this.text = backend;
    this.invalidate();
    return () => {
      if (this.text !== backend) return;
      this.text = undefined;
      backend.dispose();
      this.invalidate();
    };
  }
  private readonly cells = new Map<number, Rectangle[]>();
  private readonly images = new Map<string, HTMLImageElement>();
  private readonly loading = new Set<HTMLImageElement>();
  private readonly tinted = new Map<string, HTMLCanvasElement>();
  private readonly used = new Set<string>();
  constructor(
    private readonly invalidate: () => void,
    private readonly report: (error: Error) => void,
  ) {}
  get pending() {
    return this.loading.size + (this.text?.pending ?? 0);
  }
  begin(): void {
    this.text?.begin();
    this.cells.clear();
    this.used.clear();
  }
  private reserve(rect: Rectangle, allow = false): boolean {
    if (allow) return true;
    const keys: number[] = [];
    for (let y = Math.floor(rect[1] / CELL); y <= Math.floor(rect[3] / CELL); y++) {
      for (let x = Math.floor(rect[0] / CELL); x <= Math.floor(rect[2] / CELL); x++) {
        const key = x + y * 65536;
        for (const b of this.cells.get(key) ?? [])
          if (b[0] < rect[2] && b[1] < rect[3] && b[2] > rect[0] && b[3] > rect[1]) return false;
        keys.push(key);
      }
    }
    for (const key of keys) {
      const bucket = this.cells.get(key);
      if (bucket) bucket.push(rect);
      else this.cells.set(key, [rect]);
    }
    return true;
  }
  private image(url: string, tint?: string): HTMLImageElement | HTMLCanvasElement | undefined {
    this.used.add(url);
    let image = this.images.get(url);
    if (!image) {
      image = new Image();
      image.crossOrigin = 'anonymous';
      this.images.set(url, image);
      const icon = image;
      image.onload = () => {
        if (this.loading.delete(icon)) this.invalidate();
      };
      image.onerror = () => {
        if (this.images.get(url) !== icon) return;
        this.loading.delete(icon);
        this.report(new Error('Symbol image failed to load'));
      };
      image.src = url;
      if (!image.complete) this.loading.add(image);
    }
    if (!image.complete || !image.naturalWidth) return;
    if (!tint) return image;
    const key = JSON.stringify([url, tint]);
    this.used.add(key);
    let recolored = this.tinted.get(key);
    if (!recolored) {
      recolored = document.createElement('canvas');
      recolored.width = image.naturalWidth;
      recolored.height = image.naturalHeight;
      const context = recolored.getContext('2d');
      if (!context) throw new Error('Cannot create icon mask');
      context.drawImage(image, 0, 0);
      context.globalCompositeOperation = 'source-in';
      context.fillStyle = tint;
      context.fillRect(0, 0, recolored.width, recolored.height);
      this.tinted.set(key, recolored);
    }
    return recolored;
  }
  prepareIcon(style: ReturnType<typeof vectorStyle>) {
    const { icon } = style.symbols;
    if (!icon || icon.enabled === false) return;
    const image = this.image(icon.url, icon.tint);
    if (!image) return;
    const width = image instanceof HTMLCanvasElement ? image.width : image.naturalWidth;
    const height = image instanceof HTMLCanvasElement ? image.height : image.naturalHeight;
    const metrics = iconMetrics(icon, width, height);
    style.expandSymbols(metrics.radius);
    return { image, metrics };
  }
  draw(
    ctx: CanvasRenderingContext2D,
    entry: SceneVector,
    style: ReturnType<typeof vectorStyle>,
    view: DatasetView,
    ratio = 1,
    sprite?: ReturnType<SymbolPass['prepareIcon']>,
  ): void {
    const { label, icon } = style.symbols;
    const { layer, index } = entry;
    if (!layer.shapes) return;
    const [xmin, ymin, xmax, ymax] = view.box;
    const sx = view.width / (xmax - xmin),
      sy = view.height / (ymax - ymin);
    const { image, metrics } = sprite ?? {};
    const textVisible =
      label &&
      label.enabled !== false &&
      sx >= (label.minScale ?? 0) &&
      sx <= (label.maxScale ?? Infinity);
    if (!textVisible && !image) return;
    const { readText, priority } = style;
    const rows = priority ? style.candidates().slice() : style.candidates();
    const parts = style.points()?.parts;
    if (priority) {
      const scores = new Map<number, number>();
      for (const row of rows) {
        const value = priority(layer.data?.getRecordAt(row));
        scores.set(row, typeof value === 'number' && Number.isFinite(value) ? value : 0);
      }
      rows.sort((a, b) => (scores.get(b) ?? 0) - (scores.get(a) ?? 0) || a - b);
    }
    let count = 0;
    const { arcs } = index.dataset;
    const size = label?.fontSize ?? 14;
    ctx.save();
    try {
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font =
        size +
        'px ' +
        (label?.fontStack?.map((font) => JSON.stringify(font)).join(',') ?? 'sans-serif');
      ctx.fillStyle = label?.color ?? '#1a202c';
      ctx.strokeStyle = label?.haloColor ?? 'white';
      ctx.lineJoin = 'round';
      ctx.lineWidth = Math.max(1, (label?.haloWidth ?? 0) * 2);
      for (const row of rows) {
        const box = layer.geometry_type === 'point' ? view.box : featureBox(layer, arcs, row);
        let x = (box[0] + box[2]) / 2,
          y = (box[1] + box[3]) / 2;
        let angle = 0;
        if (layer.geometry_type === 'point') {
          const at = layer.shapes.featureOffsets[row];
          const selected = parts?.get(row);
          const first = selected?.[0] ?? at;
          x = layer.shapes.xx[first];
          y = layer.shapes.yy[first];
          if (image && metrics && icon) {
            const { size, rect, anchor, offset } = metrics;
            const count = selected?.length ?? layer.shapes.featureOffsets[row + 1] - at;
            for (let j = 0; j < count; j++) {
              const i = selected ? selected[j] : at + j;
              ctx.save();
              ctx.translate(
                (layer.shapes.xx[i] - xmin) * sx + offset[0],
                (ymax - layer.shapes.yy[i]) * sy + offset[1],
              );
              ctx.rotate(metrics.angle);
              ctx.globalAlpha = icon.opacity ?? 1;
              ctx.drawImage(image, ...rect, -size[0] * anchor[0], -size[1] * anchor[1], ...size);
              ctx.restore();
            }
          }
        } else if (arcs && layer.geometry_type === 'polygon') {
          const left = Math.max(box[0], xmin),
            right = Math.min(box[2], xmax);
          const bottom = Math.max(box[1], ymin),
            top = Math.min(box[3], ymax);
          if (left >= right || bottom >= top) continue;
          x = (left + right) / 2;
          y = (bottom + top) / 2;
          if (hitFeature(layer, arcs, row, x, y).distance !== 0) {
            let widest = 0;
            const { featureOffsets } = layer.shapes;
            for (const fraction of [0.5, 0.25, 0.75]) {
              const cross = bottom + (top - bottom) * fraction;
              const cuts: number[] = [];
              for (let part = featureOffsets[row]; part < featureOffsets[row + 1]; part++) {
                let priorX = 0,
                  priorY = 0;
                visitPart(arcs, layer.shapes, part, (px, py, _id, _offset, first) => {
                  if (!first && priorY > cross !== py > cross)
                    cuts.push(priorX + ((px - priorX) * (cross - priorY)) / (py - priorY));
                  priorX = px;
                  priorY = py;
                });
              }
              cuts.sort((a, b) => a - b);
              for (let i = 0; i + 1 < cuts.length; i += 2) {
                const begin = Math.max(left, cuts[i]),
                  end = Math.min(right, cuts[i + 1]);
                if (end - begin <= widest) continue;
                widest = end - begin;
                x = (begin + end) / 2;
                y = cross;
              }
            }
            if (!widest) continue;
          }
        } else if (arcs && layer.geometry_type === 'polyline') {
          let best = 0,
            lastX = 0,
            lastY = 0;
          const { featureOffsets } = layer.shapes;
          for (let part = featureOffsets[row]; part < featureOffsets[row + 1]; part++) {
            visitPart(arcs, layer.shapes, part, (px, py, _arc, _offset, first) => {
              const dx = (px - lastX) * sx,
                dy = (lastY - py) * sy;
              if (!first && dx * dx + dy * dy > best * best) {
                const length = Math.hypot(dx, dy);
                const span = visibleSegment(
                  (lastX - xmin) * sx,
                  (ymax - lastY) * sy,
                  dx / length,
                  dy / length,
                  length,
                  view,
                );
                if (span && span[1] - span[0] > best) {
                  best = span[1] - span[0];
                  const t = (span[0] + span[1]) / (2 * length);
                  x = lastX + t * (px - lastX);
                  y = lastY + t * (py - lastY);
                  if (label?.placement !== 'horizontal')
                    angle = dx < 0 ? Math.atan2(-dy, -dx) : Math.atan2(dy, dx);
                }
              }
              lastX = px;
              lastY = py;
            });
          }
          if (!best) continue;
        }
        if (!textVisible || !label || count >= (label.maxLabels ?? 10000)) continue;
        const record = layer.data?.getRecordAt(row);
        const text = labelText(
          readText ? readText(record) : label.field ? record?.[label.field] : undefined,
        );
        if (!text) continue;
        const cx = (x - xmin) * sx + (label.offset?.[0] ?? 0);
        const cy =
          (ymax - y) * sy + (label.offset?.[1] ?? (layer.geometry_type === 'point' ? -size : 0));
        const raster = this.text?.lookup(text, label, ratio);
        const hw = (raster?.width ?? ctx.measureText(text).width) / 2,
          hh = (raster?.height ?? size) / 2,
          pad = (label.padding ?? 2) + (label.haloWidth ?? 0);
        const width = Math.abs(Math.cos(angle)) * hw + Math.abs(Math.sin(angle)) * hh + pad,
          height = Math.abs(Math.sin(angle)) * hw + Math.abs(Math.cos(angle)) * hh + pad;
        if (!this.reserve([cx - width, cy - height, cx + width, cy + height], label.allowOverlap))
          continue;
        if (raster) {
          raster.draw(ctx, cx, cy, angle);
          count++;
          continue;
        }
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(angle);
        if (label.haloWidth) ctx.strokeText(text, 0, 0);
        ctx.fillText(text, 0, 0);
        ctx.restore();
        count++;
      }
    } finally {
      ctx.restore();
    }
  }
  end(): void {
    this.text?.end();
    for (const [url, image] of this.images)
      if (!this.used.has(url)) {
        image.onload = null;
        image.onerror = null;
        image.removeAttribute('src');
        this.loading.delete(image);
        this.images.delete(url);
      }
    for (const [key, image] of this.tinted)
      if (!this.used.has(key)) {
        image.width = image.height = 0;
        this.tinted.delete(key);
      }
  }
  dispose(): void {
    const text = this.text;
    this.text = undefined;
    this.begin();
    this.end();
    text?.dispose();
  }
}
