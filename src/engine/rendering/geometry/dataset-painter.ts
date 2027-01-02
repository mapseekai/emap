import type { DataLayer, XY } from '../../../domain/data/dataset';
import type { PointMarkerShape } from '../../../shared/types/mapshaper-types';
import { markerVertices } from '../luma/geometry';
import { visitPart, type Box } from '../../query/spatial/columns';
import type { DatasetSpatialIndex } from '../../query/spatial/dataset-index';
export type { DatasetSpatialIndex, SpatialChanges } from '../../query/spatial/dataset-index';
export { visitPart } from '../../query/spatial/columns';
export type { FeaturePartition } from '../../query/spatial/partition';

export interface DatasetView {
  box: Box;
  width: number;
  height: number;
}

/** Only the affected rows of a local edit receive this override. */
export interface PreviewVertex {
  readonly positions?: ReadonlyMap<number, readonly number[]>;
  readonly pointIndex?: number;
  readonly next: XY;
}

export interface DatasetStyle {
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  radius?: number;
  shape?: PointMarkerShape;
  rows?: readonly number[];
  pointParts?: ReadonlyMap<number, readonly number[] | null>;
  pointLodKey?: symbol;
  opacity?: number;
  filter?: (row: number) => boolean;
  threshold?: number;
  omitted?: Uint8Array;
  geometryGeneration?: number;
  dash?: readonly number[];
  arrow?: { spacing: number; size: number };
  cap?: CanvasLineCap;
  join?: CanvasLineJoin;
  strokeOpacity?: number;
}

export function visibleBox(view: DatasetView, style: DatasetStyle): Box {
  const [xmin, ymin, xmax, ymax] = view.box;
  const pixels =
    Math.max(style.radius ?? 4, style.arrow?.size ?? 0, 0) +
    Math.max(style.strokeWidth ?? 1, 0) / 2 +
    1;
  const dx = (pixels * (xmax - xmin)) / view.width;
  const dy = (pixels * (ymax - ymin)) / view.height;
  return [xmin - dx, ymin - dy, xmax + dx, ymax + dy];
}

export class DatasetPainter {
  private rows = 0;
  private vertices = 0;
  private draws = 0;
  constructor(private context: CanvasRenderingContext2D | undefined) {}
  /** Return the pre-filter candidate count to bound later local repaints. */
  draw(
    index: DatasetSpatialIndex,
    layer: DataLayer,
    view: DatasetView,
    style: DatasetStyle = {},
    prepared?: readonly Path2D[],
    preview?: PreviewVertex,
  ): number {
    const ctx = this.context;
    if (!ctx || !layer.shapes || (style.opacity === 0 && (style.strokeOpacity ?? 0) === 0))
      return 0;
    const [xmin, ymin, xmax, ymax] = view.box;
    const sx = view.width / (xmax - xmin),
      sy = view.height / (ymax - ymin);
    const rows = prepared ? [] : (style.rows ?? index.search(layer, visibleBox(view, style)));
    const arcs = prepared ? undefined : index.dataset.arcs;
    const { featureOffsets } = layer.shapes;
    const radius = style.radius ?? 4;
    const marker = style.shape ? markerVertices(style.shape) : undefined;
    const strokeWidth = style.strokeWidth ?? 1;
    const stroke = style.stroke ?? '#24465e';
    const fill = style.fill ?? '#4299db';
    ctx.save();
    try {
      ctx.fillStyle = fill;
      ctx.strokeStyle = stroke;
      ctx.globalAlpha = style.opacity ?? 1;
      ctx.lineJoin = style.join ?? 'round';
      ctx.lineCap = style.cap ?? 'round';
      if (strokeWidth > 0) ctx.lineWidth = strokeWidth;
      ctx.setLineDash(style.dash ? [...style.dash] : []);
      const drawPoint = layer.geometry_type === 'point';
      const drawFill = layer.geometry_type === 'polygon' || drawPoint;
      const drawStroke = strokeWidth > 0 && (!drawPoint || style.stroke !== undefined);
      const fillPath = (path?: Path2D) => {
        ctx.globalAlpha = style.opacity ?? 1;
        if (path) ctx.fill(path, 'evenodd');
        else ctx.fill('evenodd');
      };
      const paint = (path?: Path2D) => {
        if (drawFill && fill !== 'none' && !style.arrow) fillPath(path);
        if (drawStroke && stroke !== 'none') {
          ctx.globalAlpha = style.strokeOpacity ?? style.opacity ?? 1;
          if (path) ctx.stroke(path);
          else ctx.stroke();
        }
        this.draws++;
      };
      if (prepared) {
        for (const path of prepared) paint(path);
        return prepared.length;
      }
      for (const row of rows) {
        if (style.filter && !style.filter(row)) continue;
        this.rows++;
        if (layer.geometry_type === 'point') {
          const { xx, yy } = layer.shapes;
          if (radius <= 0) continue;
          const selected = style.pointParts?.get(row);
          const start = featureOffsets[row],
            count = selected?.length ?? featureOffsets[row + 1] - start;
          for (let i = 0; i < count; i++) {
            const point = selected ? selected[i] : start + i;
            const moved = preview && preview.pointIndex === point - start;
            const x = ((moved ? preview.next[0] : xx[point]) - xmin) * sx,
              y = (ymax - (moved ? preview.next[1] : yy[point])) * sy;
            ctx.beginPath();
            if (marker?.length) {
              ctx.moveTo(x + radius * marker[0], y + radius * marker[1]);
              for (let k = 2; k < marker.length; k += 2)
                ctx.lineTo(x + radius * marker[k], y + radius * marker[k + 1]);
              ctx.closePath();
            } else ctx.arc(x, y, radius, 0, 2 * Math.PI);
            this.vertices++;
            paint();
          }
        } else if (arcs) {
          if (style.arrow && drawFill && fill !== 'none') {
            ctx.beginPath();
            for (let part = featureOffsets[row]; part < featureOffsets[row + 1]; part++) {
              visitPart(
                arcs,
                layer.shapes,
                part,
                (x, y, arc, offset, first) => {
                  if (preview?.positions?.get(arc)?.includes(arcs.ii[arc] + offset)) {
                    x = preview.next[0];
                    y = preview.next[1];
                  }
                  const px = (x - xmin) * sx,
                    py = (ymax - y) * sy;
                  if (first) ctx.moveTo(px, py);
                  else ctx.lineTo(px, py);
                },
                style.threshold,
                style.omitted,
              );
              ctx.closePath();
            }
            fillPath();
          }
          ctx.beginPath();
          for (let part = featureOffsets[row]; part < featureOffsets[row + 1]; part++) {
            let lastX = 0,
              lastY = 0,
              length = 0;
            visitPart(
              arcs,
              layer.shapes,
              part,
              (x, y, arc, offset, first) => {
                if (preview?.positions?.get(arc)?.includes(arcs.ii[arc] + offset)) {
                  x = preview.next[0];
                  y = preview.next[1];
                }
                const px = (x - xmin) * sx,
                  py = (ymax - y) * sy;
                if (style.arrow) {
                  if (!first)
                    length = arrowSegment(ctx, view, style.arrow, lastX, lastY, px, py, length);
                  lastX = px;
                  lastY = py;
                } else if (first) ctx.moveTo(px, py);
                else ctx.lineTo(px, py);
                this.vertices++;
              },
              style.threshold,
              style.omitted,
            );
            if (layer.geometry_type === 'polygon' && !style.arrow) ctx.closePath();
          }
          paint();
        }
      }
    } finally {
      ctx.restore();
    }
    return rows.length;
  }
  stats() {
    return { rows: this.rows, vertices: this.vertices, draws: this.draws };
  }
  dispose(): void {
    this.context = undefined;
  }
}

function arrowSegment(
  ctx: CanvasRenderingContext2D,
  view: DatasetView,
  { size, spacing }: NonNullable<DatasetStyle['arrow']>,
  x: number,
  y: number,
  u: number,
  v: number,
  start: number,
): number {
  const dx = u - x,
    dy = v - y,
    length = Math.hypot(dx, dy);
  if (!length || !Number.isFinite(length)) return start;
  const tx = dx / length,
    ty = dy / length;
  const end = start + length;
  const visible = visibleSegment(x, y, tx, ty, length, view, size);
  if (!visible) return end;
  const [low, high] = visible;
  const dash = Math.min(spacing * 0.55, Math.max(spacing * 0.35, size * 1.5));
  const lateral = size * 0.45,
    back = Math.sqrt(size * size - lateral * lateral);
  const phase = start % spacing;
  const cycles = Math.ceil((high - low) / spacing) + 1;
  const first = low - ((phase + low) % spacing);
  for (let i = 0; i < cycles; i++) {
    const at = first + i * spacing;
    const a = Math.max(at, low),
      b = Math.min(at + dash, high);
    if (a < b) {
      ctx.moveTo(x + tx * a, y + ty * a);
      ctx.lineTo(x + tx * b, y + ty * b);
    }
    const tip = at + spacing * 0.78;
    if (tip < low || tip >= high) continue;
    const cx = x + tip * tx,
      cy = y + tip * ty;
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx - back * tx - lateral * ty, cy - back * ty + lateral * tx);
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx - back * tx + lateral * ty, cy - back * ty - lateral * tx);
  }
  return end;
}

export function visibleSegment(
  x: number,
  y: number,
  tx: number,
  ty: number,
  length: number,
  view: DatasetView,
  pad = 0,
): readonly [number, number] | undefined {
  let low = 0,
    high = length;
  for (const [origin, direction, limit] of [
    [x, tx, view.width],
    [y, ty, view.height],
  ]) {
    if (!direction) {
      if (origin < -pad || origin > limit + pad) return;
      continue;
    }
    const left = (-pad - origin) / direction,
      right = (limit + pad - origin) / direction;
    low = Math.max(low, Math.min(left, right));
    high = Math.min(high, Math.max(left, right));
  }
  if (low < high) return [low, high];
}
