import type { XY } from '../../domain/data/dataset';
import type { FeatureRef } from '../../domain/data/references';
import { visitPart } from '../query/spatial/columns';
import { LayerRegistry } from '../workspace/layers';
import type { MapSurface } from './surface';

type PaintBounds = readonly [left: number, top: number, right: number, bottom: number];

export class Overlay {
  readonly #canvas: HTMLCanvasElement;
  readonly #ctx: CanvasRenderingContext2D;
  #frame?: number;
  #closed = false;
  #blank = true;
  #painted?: PaintBounds;
  constructor(
    readonly surface: MapSurface,
    private readonly paint: (ctx: CanvasRenderingContext2D) => PaintBounds | void,
    private readonly hasContent?: () => boolean,
  ) {
    const { container } = surface.options;
    this.#canvas = container.ownerDocument.createElement('canvas');
    this.#canvas.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;';
    const ctx = this.#canvas.getContext('2d');
    if (!ctx) throw new Error('Cannot initialize overlay');
    this.#ctx = ctx;
    container.appendChild(this.#canvas);
    surface.on('render', this.#render).on('access-changed', this.clear);
  }
  get #ratio() {
    return (
      this.surface.options.pixelRatio ??
      this.#canvas.ownerDocument.defaultView?.devicePixelRatio ??
      1
    );
  }
  readonly #render = () => {
    if (this.#blank && this.hasContent?.() === false) {
      const { view } = this.surface.camera;
      const ratio = this.#ratio;
      if (
        this.#canvas.width === Math.round(view.width * ratio) &&
        this.#canvas.height === Math.round(view.height * ratio)
      )
        return;
    }
    this.invalidate();
  };
  readonly clear = () => {
    if (this.#frame !== undefined) cancelAnimationFrame(this.#frame);
    this.#frame = undefined;
    if (this.#blank) return;
    this.#ctx.resetTransform();
    this.#ctx.clearRect(0, 0, this.#canvas.width, this.#canvas.height);
    this.#blank = true;
    this.#painted = undefined;
  };
  readonly invalidate = () => {
    if (this.#frame !== undefined || this.#closed) return;
    this.#frame = requestAnimationFrame(() => {
      this.#frame = undefined;
      if (this.#closed) return;
      const { view } = this.surface.camera;
      const ratio = this.#ratio;
      const width = Math.round(view.width * ratio),
        height = Math.round(view.height * ratio);
      if (this.#canvas.width !== width) this.#canvas.width = width;
      if (this.#canvas.height !== height) this.#canvas.height = height;
      const ctx = this.#ctx;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      if (this.#painted) {
        const [x, y, right, bottom] = this.#painted;
        ctx.clearRect(x, y, right - x, bottom - y);
      } else ctx.clearRect(0, 0, view.width, view.height);
      this.#painted = undefined;
      ctx.save();
      try {
        this.#blank = this.hasContent?.() === false;
        const bounds = this.paint(ctx);
        if (bounds) this.#painted = bounds;
      } catch (error) {
        this.#blank = false;
        this.surface.fire('error', { error });
      } finally {
        ctx.restore();
      }
    });
  };
  dispose() {
    this.#closed = true;
    this.surface.off('render', this.#render).off('access-changed', this.clear);
    this.clear();
    this.#canvas.remove();
    this.#canvas.width = this.#canvas.height = 0;
  }
}

export type VertexVisitor = (
  coordinate: XY,
  arcId: number | undefined,
  offset: number,
  first: boolean,
) => void;

export function visitFeature(
  surface: MapSurface,
  feature: FeatureRef,
  visit: VertexVisitor,
  pointIndex?: number,
) {
  surface.caller.assertRead(feature.sourceId);
  const { dataset, row, layer: original } = surface.catalog.state.layers.row(feature);
  const display = surface.displayOf(dataset);
  const layer =
    display === dataset
      ? original
      : new LayerRegistry([display]).exact(feature.sourceId, feature.dataLayerId).layer;
  if (!layer.shapes) return;
  const start = layer.shapes.featureOffsets[row],
    end = layer.shapes.featureOffsets[row + 1];
  if (layer.geometry_type === 'point') {
    if (pointIndex !== undefined) {
      const i = start + pointIndex;
      if (i >= start && i < end)
        visit([layer.shapes.xx[i], layer.shapes.yy[i]], undefined, pointIndex, true);
      return;
    }
    for (let i = start; i < end; i++)
      visit([layer.shapes.xx[i], layer.shapes.yy[i]], undefined, i - start, true);
  } else if (display.arcs) {
    for (let part = start; part < end; part++)
      visitPart(display.arcs, layer.shapes, part, (x, y, id, offset, first) =>
        visit([x, y], id, offset, first),
      );
  }
}

export function marker(ctx: CanvasRenderingContext2D, pixel: XY, radius: number) {
  ctx.beginPath();
  ctx.arc(pixel[0], pixel[1], radius, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
}
