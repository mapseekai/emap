import type { ArcBounds, LayerBounds } from '../../../domain/data/spatial-rebuild';
import type { ArcCollection, DataLayer, PathShapes } from '../../../domain/data/dataset';

export type Box = readonly [xmin: number, ymin: number, xmax: number, ymax: number];

export function featureBox(
  layer: LayerBounds,
  arcs: ArcBounds | undefined,
  row: number,
  out: [number, number, number, number] = [0, 0, 0, 0],
): Box {
  let xmin = Infinity,
    ymin = Infinity,
    xmax = -Infinity,
    ymax = -Infinity;
  if (layer.geometry_type === 'point') {
    const { featureOffsets, xx, yy } = layer.shapes;
    for (let i = featureOffsets[row]; i < featureOffsets[row + 1]; i++) {
      xmin = Math.min(xmin, xx[i]);
      ymin = Math.min(ymin, yy[i]);
      xmax = Math.max(xmax, xx[i]);
      ymax = Math.max(ymax, yy[i]);
    }
  } else if (layer.shapes && arcs) {
    const { featureOffsets, partOffsets, arcIds } = layer.shapes;
    for (let i = partOffsets[featureOffsets[row]]; i < partOffsets[featureOffsets[row + 1]]; i++) {
      const signed = arcIds[i],
        id = signed < 0 ? ~signed : signed;
      if (!arcs.nn[id]) continue;
      const k = id * 4;
      xmin = Math.min(xmin, arcs.bb[k]);
      ymin = Math.min(ymin, arcs.bb[k + 1]);
      xmax = Math.max(xmax, arcs.bb[k + 2]);
      ymax = Math.max(ymax, arcs.bb[k + 3]);
    }
  }
  out[0] = xmin;
  out[1] = ymin;
  out[2] = xmax;
  out[3] = ymax;
  return out;
}

export function visitPart(
  arcs: ArcCollection,
  shapes: PathShapes,
  part: number,
  visit: (x: number, y: number, arcId: number, offset: number, first: boolean) => void,
  threshold = 0,
  omitted?: Uint8Array,
): void {
  let first = true;
  for (let i = shapes.partOffsets[part]; i < shapes.partOffsets[part + 1]; i++) {
    const signed = shapes.arcIds[i],
      id = signed < 0 ? ~signed : signed;
    const count = arcs.nn[id],
      start = arcs.ii[id];
    for (let j = first ? 0 : 1; j < count; j++) {
      const offset = signed < 0 ? count - j - 1 : j;
      const at = start + offset;
      if (omitted?.[at]) continue;
      if (threshold > 0 && arcs.zz && j > 0 && j + 1 < count && arcs.zz[at] < threshold) continue;
      visit(arcs.xx[at], arcs.yy[at], id, offset, first);
      first = false;
    }
  }
}

export interface SpatialHit {
  row: number;
  distance: number;
  arcId?: number;
  offset?: number;
  endpoint?: boolean;
  pointIndex?: number;
}

export function hitFeature(
  layer: DataLayer,
  arcs: ArcCollection | undefined,
  row: number,
  x: number,
  y: number,
  [unitX, unitY]: readonly [number, number] = [1, 1],
  includeInterior = true,
  omitted?: Uint8Array,
): SpatialHit {
  const hit: SpatialHit = { row, distance: Infinity };
  if (layer.geometry_type === 'point') {
    const { xx, yy, featureOffsets } = layer.shapes;
    for (let i = featureOffsets[row]; i < featureOffsets[row + 1]; i++) {
      const distance = Math.hypot((xx[i] - x) / unitX, (yy[i] - y) / unitY);
      if (distance < hit.distance) {
        hit.distance = distance;
        hit.pointIndex = i - featureOffsets[row];
      }
    }
    return hit;
  }
  if (!arcs || !layer.shapes) return hit;
  const { featureOffsets, partOffsets, arcIds } = layer.shapes;
  let inside = false;
  for (let p = featureOffsets[row]; p < featureOffsets[row + 1]; p++) {
    for (let i = partOffsets[p]; i < partOffsets[p + 1]; i++) {
      const signed = arcIds[i],
        id = signed < 0 ? ~signed : signed;
      const start = arcs.ii[id],
        count = arcs.nn[id];
      let a = start;
      for (let b = start + 1; b < start + count; b++) {
        if (omitted?.[b]) continue;
        const ax = arcs.xx[a],
          ay = arcs.yy[a],
          bx = arcs.xx[b],
          by = arcs.yy[b];
        const dx = bx - ax,
          dy = by - ay;
        if (layer.geometry_type === 'polygon' && ay > y !== by > y && x < ax + ((y - ay) * dx) / dy)
          inside = !inside;
        const px = dx / unitX,
          py = dy / unitY;
        const length = px * px + py * py;
        const fraction = length
          ? Math.max(0, Math.min(1, (((x - ax) / unitX) * px + ((y - ay) / unitY) * py) / length))
          : 0;
        const distance = Math.hypot(
          (x - (fraction === 1 ? bx : ax + fraction * dx)) / unitX,
          (y - (fraction === 1 ? by : ay + fraction * dy)) / unitY,
        );
        if (distance < hit.distance) {
          hit.distance = distance;
          hit.arcId = id;
          hit.offset = (fraction > 0.5 ? b : a) - start;
          hit.endpoint = hit.offset === 0 || hit.offset === count - 1;
        }
        a = b;
      }
    }
  }
  if (includeInterior && inside && hit.distance > 0) return { row, distance: 0 };
  return hit;
}
