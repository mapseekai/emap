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

// Each preview owns two RGBA bitmaps. 4K physical fits; neither can grow beyond 32 MiB of pixels.
export const MAX_DRAG_PIXELS = 8_388_608;

/** Compose on one continuous backing bitmap; two independently antialiased CSS masks leave seams. */
export class VertexDragPatch {
  private readonly canvas: HTMLCanvasElement;
  private readonly base: HTMLCanvasElement;
  private readonly painter: CanvasPainter;
  private previous?: { rects: DragRect[]; bounds: DragRect };
  private captured?: { view: AffineTransform; dpr: number; width: number; height: number };

  constructor(private readonly main: HTMLCanvasElement) {
    this.canvas = main.ownerDocument.createElement('canvas');
    this.base = main.ownerDocument.createElement('canvas');
    this.canvas.style.cssText = main.style.cssText;
    this.canvas.style.pointerEvents = 'none';
    this.canvas.setAttribute('aria-hidden', 'true');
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
    const { main, canvas, base, painter } = this;
    if (main.width * main.height > MAX_DRAG_PIXELS) return false;
    const state = this.captured;
    if (
      state &&
      (base.width !== main.width ||
        base.height !== main.height ||
        width !== state.width ||
        height !== state.height ||
        dpr !== state.dpr ||
        view.mx !== state.view.mx ||
        view.my !== state.view.my ||
        view.bx !== state.view.bx ||
        view.by !== state.view.by)
    )
      return false;
    const rects = region.damage(view, dpr, main.width, main.height, padding);
    if (!rects) return false;
    if (!rects.length) {
      this.hide();
      return true;
    }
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
    canvas.style.display = '';
    const ctx = canvas.getContext('2d')!;
    if (!state) {
      canvas.width = base.width = main.width;
      canvas.height = base.height = main.height;
      canvas.style.width = main.style.width;
      canvas.style.height = main.style.height;
      const background = base.getContext('2d');
      if (!background) return false;
      background.drawImage(main, 0, 0);
      ctx.drawImage(base, 0, 0);
      this.captured = { view: view.clone(), dpr, width, height };
    }
    // Both canvases inherit ancestor zoom/transforms. A host style that positions them differently
    // cannot use a viewport snapshot; do not approximate it with element-local coordinates.
    const a = main.getBoundingClientRect(),
      b = canvas.getBoundingClientRect();
    if (a.left !== b.left || a.top !== b.top || a.width !== b.width || a.height !== b.height)
      return false;
    if (this.previous) {
      const [x, y, r, b] = this.previous.bounds,
        w = r - x,
        h = b - y;
      ctx.save();
      clipRects(ctx, this.previous.rects);
      ctx.clearRect(x, y, w, h);
      ctx.drawImage(base, x, y, w, h, x, y, w, h);
      ctx.restore();
    }
    painter.setPixelRatio(dpr);
    painter.setTransform(view);
    ctx.save();
    try {
      clipRects(ctx, rects);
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
    } finally {
      ctx.restore();
    }
    this.previous = {
      rects,
      bounds: [
        Math.min(...rects.map((r) => r[0])),
        Math.min(...rects.map((r) => r[1])),
        Math.max(...rects.map((r) => r[2])),
        Math.max(...rects.map((r) => r[3])),
      ],
    };
    main.style.clipPath = 'inset(100%)';
    return true;
  }

  private hide(): void {
    this.main.style.clipPath = '';
    this.canvas.style.display = 'none';
  }

  dispose(): void {
    this.hide();
    this.painter.dispose();
    this.canvas.remove();
    this.canvas.width = this.canvas.height = this.base.width = this.base.height = 0;
  }
}

function clipRects(ctx: CanvasRenderingContext2D, rects: DragRect[]): void {
  ctx.beginPath();
  for (const [l, t, r, b] of rects) ctx.rect(l, t, r - l, b - t);
  ctx.clip();
}
