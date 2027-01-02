import type { XY, DataLayer, ArcCollection } from '../../../domain/data/dataset';
import { hitFeature, visitPart } from './columns';

export function side([x, y]: XY, [u, v]: XY, [p, q]: XY) {
  return (u - x) * (q - y) - (v - y) * (p - x);
}

function crosses(a: XY, b: XY, c: XY, d: XY) {
  if (
    Math.max(a[0], b[0]) < Math.min(c[0], d[0]) ||
    Math.max(c[0], d[0]) < Math.min(a[0], b[0]) ||
    Math.max(a[1], b[1]) < Math.min(c[1], d[1]) ||
    Math.max(c[1], d[1]) < Math.min(a[1], b[1])
  )
    return false;
  return side(a, b, c) * side(a, b, d) <= 0 && side(c, d, a) * side(c, d, b) <= 0;
}

function contains(path: readonly XY[], point: XY) {
  let inside = false;
  for (let i = 0, j = path.length - 1; i < path.length; j = i++) {
    const a = path[j],
      b = path[i];
    if (crosses(a, b, point, point)) return true;
    if (
      a[1] > point[1] !== b[1] > point[1] &&
      point[0] < a[0] + ((b[0] - a[0]) * (point[1] - a[1])) / (b[1] - a[1])
    )
      inside = !inside;
  }
  return inside;
}

export function overlaps(
  path: readonly XY[],
  layer: DataLayer,
  arcs: ArcCollection | undefined,
  row: number,
  pointParts?: readonly number[],
) {
  if (!layer.shapes) return false;
  const start = layer.shapes.featureOffsets[row],
    end = layer.shapes.featureOffsets[row + 1];
  if (layer.geometry_type === 'point') {
    const count = pointParts?.length ?? end - start;
    for (let part = 0; part < count; part++) {
      const i = pointParts ? pointParts[part] : start + part;
      if (contains(path, [layer.shapes.xx[i], layer.shapes.yy[i]])) return true;
    }
    return false;
  }
  if (!arcs) return false;
  for (let part = start; part < end; part++) {
    let previous: XY | undefined;
    let hit = false;
    visitPart(arcs, layer.shapes, part, (x, y) => {
      if (hit) return;
      const point: XY = [x, y];
      if (!previous) hit = contains(path, point);
      else
        for (let i = 0, j = path.length - 1; i < path.length; j = i++) {
          if (crosses(previous, point, path[j], path[i])) {
            hit = true;
            break;
          }
        }
      previous = point;
    });
    if (hit) return true;
  }
  return (
    layer.geometry_type === 'polygon' && hitFeature(layer, arcs, row, ...path[0]).distance === 0
  );
}
