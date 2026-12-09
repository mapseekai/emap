import { Bounds } from '../../domain/geo/bounds';
import { findArcIdForVertex } from '../../domain/edit/commands/_shared';
import type { AffineTransform } from '../../domain/geo/transform';
import type { ArcCollection, MapshaperLayer } from '../../shared/types/mapshaper-types';
import { EMAP_THEME_COLORS } from '../../shared/theme-colors';
import { resolveStrokeStyle, type LayerSpecification } from '../map/layer';
import { CanvasPainter } from './canvas-painter';

export class VertexDragRegion {
  readonly bounds = new Bounds();
  readonly sources = new Set<string>();
  phase: 'dragging' | 'committed' | 'cancelled' = 'dragging';
  private supported = true;

  include(
    source: string,
    arcs: ArcCollection,
    ids: readonly number[],
    to: readonly [number, number],
  ): void {
    this.sources.add(source);
    const data = arcs.getVertexData?.();
    if (!data || (arcs.getRetainedInterval?.() ?? 0) > 0 || !ids.length) {
      this.supported = false;
      return;
    }
    this.bounds.mergePoint(...to);
    for (const id of ids) {
      const arc = findArcIdForVertex(id, data);
      if (arc < 0) {
        this.supported = false;
        return;
      }
      const first = data.ii[arc],
        end = first + data.nn[arc];
      for (let i = Math.max(first, id - 1); i < Math.min(end, id + 2); i++) {
        this.bounds.mergePoint(data.xx[i], data.yy[i]);
      }
    }
  }

  get valid(): boolean {
    return this.supported && this.bounds.hasBounds();
  }
}

export function patchPadding(
  layers: readonly LayerSpecification[],
  lineScale: number,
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
    const width = resolveStrokeStyle(layer.paint, lineScale).width ?? 0;
    pad = Math.max(pad, 2 + 10 * width);
  }
  return pad;
}

export interface PatchLayer {
  spec: Exclude<LayerSpecification, { type: 'circle' }>;
  native: MapshaperLayer;
  arcs: ArcCollection;
  candidates: Uint32Array | null;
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
    bounds: Bounds,
    view: AffineTransform,
    width: number,
    height: number,
    dpr: number,
    padding: number,
    lineScale: number,
    layers: (box: readonly number[]) => Iterable<PatchLayer>,
  ): void {
    const a = view.project(bounds.xmin, bounds.ymin),
      b = view.project(bounds.xmax, bounds.ymax);
    const leftPixel = Math.max(0, Math.floor((Math.min(a[0], b[0]) - padding) * dpr));
    const x = leftPixel / dpr;
    const topPixel = Math.max(0, Math.floor((Math.min(a[1], b[1]) - padding) * dpr));
    const y = topPixel / dpr;
    const right =
      Math.min(this.main.width, Math.ceil((Math.max(a[0], b[0]) + padding) * dpr)) / dpr;
    const bottom =
      Math.min(this.main.height, Math.ceil((Math.max(a[1], b[1]) + padding) * dpr)) / dpr;
    if (right <= x || bottom <= y) {
      this.hide();
      return;
    }
    const c = this.canvas,
      painter = this.painter;
    painter.setPixelRatio(dpr);
    const w = Math.round(right * dpr) - leftPixel,
      h = Math.round(bottom * dpr) - topPixel;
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
    const p = view.unproject(x - padding, y - padding),
      q = view.unproject(right + padding, bottom + padding);
    const box = [
      Math.min(p[0], q[0]),
      Math.min(p[1], q[1]),
      Math.max(p[0], q[0]),
      Math.max(p[1], q[1]),
    ];
    for (const { spec, native, arcs, candidates } of layers(box)) {
      const shapes = native.shapes!;
      if (spec.type === 'fill') {
        const color = spec.paint?.['fill-color'];
        painter.drawPolygonFill(
          shapes,
          arcs,
          typeof color === 'string' ? color : EMAP_THEME_COLORS.muted,
          undefined,
          spec.paint?.['fill-opacity'],
          { shapeIndices: candidates ?? undefined },
        );
      }
      painter.drawPaths(
        shapes,
        resolveStrokeStyle(spec.paint, lineScale),
        arcs,
        undefined,
        candidates ?? undefined,
        0,
      );
    }
    c.style.display = '';
    this.main.style.clipPath = `polygon(evenodd, 0 0, ${width}px 0, ${width}px ${height}px, 0 ${height}px, 0 0, ${x}px ${y}px, ${x}px ${bottom}px, ${right}px ${bottom}px, ${right}px ${y}px, ${x}px ${y}px, 0 0)`;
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
