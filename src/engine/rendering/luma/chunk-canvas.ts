import type { LabelFrame } from '../../../domain/style/label-frame';
import { AffineTransform } from '../../../domain/geo/transform';
import { normalizePointShape } from '../../../domain/source/layer-utils';
import type { Box } from '../../query/spatial/columns';
import type { ArcIterator, PathShape } from '../../../shared/types/mapshaper-types';
import { CanvasSdfText } from '../canvas-sdf';
import { CanvasPointIcons } from '../icons/canvas';
import type { PointIcon } from '../../../shared/types/point-icon';
import type { DisplayChunk } from './spatial-chunks';

export class ChunkCanvas {
  private readonly icons = new CanvasPointIcons();
  private readonly text: CanvasSdfText;
  private readonly ctx: CanvasRenderingContext2D;
  private view = new AffineTransform();
  private ratio = 1;
  constructor(readonly canvas: HTMLCanvasElement) {
    const context = canvas.getContext('2d');
    if (!context) throw Error('Canvas 2D is unavailable');
    this.ctx = context;
    this.text = new CanvasSdfText(canvas.ownerDocument);
  }
  clear() {
    this.ctx.resetTransform();
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }
  begin(view: AffineTransform, pixelRatio: number) {
    this.view = view;
    this.ratio = pixelRatio;
    this.clear();
    this.ctx.scale(pixelRatio, pixelRatio);
  }
  drawImage(image: HTMLCanvasElement, [left, bottom, right, top]: Box) {
    const [x, y] = this.view.project(left, top);
    const [x2, y2] = this.view.project(right, bottom);
    this.ctx.drawImage(image, x, y, x2 - x, y2 - y);
  }
  draw(
    chunk: DisplayChunk,
    paint: { color: readonly [number, number, number, number]; radius?: number; width?: number },
    icon?: PointIcon,
  ) {
    const { view, ratio, ctx } = this;
    const { arcs, shapes } = chunk;
    const [r, g, b, a] = paint.color;
    if (!arcs && icon) {
      this.icons.draw(ctx, view, ratio, shapes, icon);
      return;
    }
    const color = `rgba(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)},${a})`;
    ctx.fillStyle = color;
    ctx.strokeStyle = color;
    ctx.lineJoin = ctx.lineCap = 'round';
    ctx.lineWidth = paint.width ?? 1;
    if (!arcs) {
      const radius = paint.radius ?? 3;
      if (radius <= 0) return;
      for (const shape of shapes)
        for (const [x, y] of normalizePointShape(shape)) {
          const [px, py] = view.project(x, y);
          ctx.beginPath();
          ctx.arc(px, py, radius, 0, 2 * Math.PI);
          ctx.fill();
        }
      return;
    }
    const trace = (iter: ArcIterator) => {
      if (!iter.hasNext()) return;
      ctx.moveTo(...view.project(iter.x, iter.y));
      while (iter.hasNext()) ctx.lineTo(...view.project(iter.x, iter.y));
    };
    if (chunk.chunk.kind === 'fill') {
      for (const shape of shapes as (PathShape | null)[]) {
        if (!shape) continue;
        ctx.beginPath();
        for (const part of shape) {
          trace(arcs.getShapeIter(part));
          ctx.closePath();
        }
        ctx.fill('evenodd');
      }
      return;
    }
    const count = arcs.size();
    for (let start = 0; start < count; start += 100) {
      ctx.beginPath();
      for (let id = start; id < Math.min(start + 100, count); id++) trace(arcs.getArcIter(id));
      ctx.stroke();
    }
  }
  drawLabels(frame: LabelFrame) {
    this.text.drawLabels(this.ctx, frame, this.ratio);
  }
  clearIcons() {
    this.icons.clear();
  }
  dispose() {
    this.clearIcons();
    this.text.clear();
  }
}
