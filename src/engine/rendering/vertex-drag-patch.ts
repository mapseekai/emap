import type { DragRect, VertexDragRegion } from './vertex-drag-region';
import type { AffineTransform } from '../../domain/geo/transform';
import type { ArcCollection, MapshaperLayer } from '../../shared/types/mapshaper-types';
import { EMAP_THEME_COLORS } from '../../shared/theme-colors';
import { resolveStrokeStyle, type LayerSpecification } from '../map/layer';
import { CanvasPainter } from './canvas-painter';

export function patchPadding(
  layers: readonly LayerSpecification[],
  lineScale: number,
  opaqueStrokesOnly = false,
): number | null {
  let pad = 2;
  for (const layer of layers) {
    if (layer.layout?.visibility === 'none') continue;
    if (
      layer.type === 'circle' ||
      layer.label ||
      layer.styleSource ||
      layer.filter ||
      Object.values(layer.paint ?? {}).some((v) => typeof v === 'object') ||
      (layer.paint?.['line-dashstyle'] ?? 'solid') !== 'solid'
    )
      return null;
    const stroke = resolveStrokeStyle(layer.paint, lineScale);
    const width = stroke.width ?? 0;
    // A single Canvas stroke and independent GPU stroke instances blend crossings differently.
    if (
      opaqueStrokesOnly &&
      width > 0 &&
      !/^#(?:[\da-f]{3}f?|[\da-f]{6}(?:ff)?)$/i.test(stroke.color ?? '')
    )
      return null;
    pad = Math.max(pad, 2 + 10 * width);
  }
  return pad;
}

export interface PatchLayer {
  spec: Exclude<LayerSpecification, { type: 'circle' }>;
  native: MapshaperLayer;
  arcs: ArcCollection;
  candidates: Uint32Array;
}

/** A transparent replacement for this rectangle, not an overlay on the old polygon. */
export class VertexDragPatch {
  private readonly canvas: HTMLCanvasElement;
  private readonly painter: CanvasPainter;
  constructor(private readonly main: HTMLCanvasElement) {
    this.canvas = main.ownerDocument.createElement('canvas');
    this.canvas.style.position = 'absolute';
    this.canvas.style.pointerEvents = 'none';
    main.after(this.canvas);
    this.painter = new CanvasPainter(this.canvas);
  }

  paint(
    region: VertexDragRegion,
    view: AffineTransform,
    width: number,
    height: number,
    dpr: number,
    padding: number,
    lineScale: number,
    layers: (boxes: DragRect[]) => PatchLayer[] | null,
  ): boolean {
    const rects = region.damage(view, dpr, this.main.width, this.main.height, padding);
    if (!rects) return false;
    if (!rects.length) {
      this.hide();
      return true;
    }
    const leftPixel = Math.min(...rects.map((r) => r[0])),
      topPixel = Math.min(...rects.map((r) => r[1]));
    const w = Math.max(...rects.map((r) => r[2])) - leftPixel,
      h = Math.max(...rects.map((r) => r[3])) - topPixel;
    const x = leftPixel / dpr,
      y = topPixel / dpr;
    const boxes = rects.map(([left, top, right, bottom]): DragRect => {
      const p = view.unproject(left / dpr - padding, top / dpr - padding),
        q = view.unproject(right / dpr + padding, bottom / dpr + padding);
      return [
        Math.min(p[0], q[0]),
        Math.min(p[1], q[1]),
        Math.max(p[0], q[0]),
        Math.max(p[1], q[1]),
      ];
    });
    const plan = layers(boxes);
    if (!plan) return false;
    const c = this.canvas,
      painter = this.painter;
    painter.setPixelRatio(dpr);
    if (c.width !== w) c.width = w;
    if (c.height !== h) c.height = h;
    c.style.width = w / dpr + 'px';
    c.style.height = h / dpr + 'px';
    c.style.left = x + 'px';
    c.style.top = y + 'px';
    const transform = view.clone();
    transform.translate(-x, -y);
    painter.setTransform(transform);
    painter.clear();
    for (const { spec, native, arcs, candidates } of plan) {
      const shapes = native.shapes!;
      if (spec.type === 'fill') {
        const color = spec.paint?.['fill-color'];
        painter.drawPolygonFill(
          shapes,
          arcs,
          typeof color === 'string' ? color : EMAP_THEME_COLORS.muted,
          undefined,
          spec.paint?.['fill-opacity'],
          { shapeIndices: candidates },
        );
      }
      painter.drawPaths(
        shapes,
        resolveStrokeStyle(spec.paint, lineScale),
        arcs,
        undefined,
        candidates,
        0,
      );
    }
    c.style.display = '';
    const path = (ox: number, oy: number) =>
      rects
        .map(
          ([a, b, c, d]) =>
            `M${(a - ox) / dpr} ${(b - oy) / dpr}H${(c - ox) / dpr}V${(d - oy) / dpr}H${(a - ox) / dpr}Z`,
        )
        .join('');
    c.style.clipPath = `path("${path(leftPixel, topPixel)}")`;
    this.main.style.clipPath = `path(evenodd, "M0 0H${width}V${height}H0Z${path(0, 0)}")`;
    return true;
  }

  hide(): void {
    this.main.style.clipPath = '';
    this.canvas.style.display = 'none';
  }
  dispose(): void {
    this.hide();
    this.painter.dispose();
    this.canvas.remove();
    this.canvas.width = this.canvas.height = 0;
  }
}
