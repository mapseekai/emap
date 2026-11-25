import type { AffineTransform } from '../../domain/geo/transform';
import type { LayerSpecification } from '../map/layer';

type Rect = readonly [number, number, number, number];

export interface CanvasDirtyRegion {
  clipRect: Rect;
  queryBounds: Rect;
}

interface DirtyRegionOptions {
  bounds: Rect;
  transform: AffineTransform;
  layers: readonly LayerSpecification[];
  pixelRatio: number;
  canvasWidth: number;
  canvasHeight: number;
}

export function planCanvasDirtyRegion({
  bounds,
  transform,
  layers,
  pixelRatio: ratio,
  canvasWidth,
  canvasHeight,
}: DirtyRegionOptions): CanvasDirtyRegion | null {
  let padding = 2;
  for (const layer of layers) {
    if (layer.layout?.visibility === 'none') continue;
    if (
      layer.label ||
      layer.filter ||
      layer.styleSource ||
      Object.values(layer.paint ?? {}).some((value) => typeof value === 'object')
    )
      return null;
    if (layer.type === 'fill' && layer.paint?.['line-width'] === 0) continue;
    if (layer.type !== 'circle') return null;
    const color = layer.paint?.['circle-color'];
    const translucent =
      typeof color === 'string' &&
      ((/^#[\da-f]{8}$/i.test(color) && color.slice(-2).toLowerCase() !== 'ff') ||
        /^rgba\([^()]+,\s*(?:0(?:\.\d+)?|\.\d+)\s*\)$/i.test(color));
    if (layer.icon || layer.pointLod || layer.paint?.['circle-fill'] === false || !translucent)
      return null;
    const radius = layer.paint?.['circle-radius'] ?? 4;
    if (!Number.isFinite(radius) || radius < 0) return null;
    padding = Math.max(padding, radius + 2);
  }

  const [ax, ay] = transform.project(bounds[0], bounds[1]);
  const [bx, by] = transform.project(bounds[2], bounds[3]);
  const x0 = Math.max(0, Math.floor((Math.min(ax, bx) - padding) * ratio));
  const y0 = Math.max(0, Math.floor((Math.min(ay, by) - padding) * ratio));
  const x1 = Math.min(canvasWidth, Math.ceil((Math.max(ax, bx) + padding) * ratio));
  const y1 = Math.min(canvasHeight, Math.ceil((Math.max(ay, by) + padding) * ratio));
  if (x1 <= x0 || y1 <= y0) return null;
  const first = transform.unproject(x0 / ratio - padding, y0 / ratio - padding);
  const last = transform.unproject(x1 / ratio + padding, y1 / ratio + padding);
  return {
    clipRect: [x0, y0, x1 - x0, y1 - y0],
    queryBounds: [
      Math.min(first[0], last[0]),
      Math.min(first[1], last[1]),
      Math.max(first[0], last[0]),
      Math.max(first[1], last[1]),
    ],
  };
}
