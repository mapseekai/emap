import { arcIndex } from './arcs';
import type { ArcCollection, PathShapes, XY } from './dataset';

type VertexVisitor = (x: number, y: number, index: number) => void;

export function vertexIndex(arcs: ArcCollection, id: number, local: number): number {
  const arc = arcIndex(id);
  if (arc >= arcs.nn.length || !Number.isInteger(local) || local < 0 || local >= arcs.nn[arc])
    throw new RangeError('Invalid arc vertex');
  return arcs.ii[arc] + (id < 0 ? arcs.nn[arc] - 1 - local : local);
}

export function forEachVertex(
  arcs: ArcCollection,
  id: number,
  visit: VertexVisitor,
  skipFirst = false,
): void {
  const arc = arcIndex(id);
  if (arc >= arcs.nn.length) throw new RangeError('Invalid arc reference');
  const step = id < 0 ? -1 : 1;
  let i = arcs.ii[arc] + (id < 0 ? arcs.nn[arc] - 1 : 0);
  if (skipFirst) i += step;
  for (let remaining = arcs.nn[arc] - (skipFirst ? 1 : 0); remaining > 0; remaining--, i += step)
    visit(arcs.xx[i], arcs.yy[i], i);
}

export function forEachPartVertex(
  arcs: ArcCollection,
  shapes: PathShapes,
  part: number,
  visit: VertexVisitor,
): void {
  if (!Number.isInteger(part) || part < 0 || part >= shapes.partOffsets.length - 1)
    throw new RangeError('Invalid part index');
  const start = shapes.partOffsets[part];
  const end = shapes.partOffsets[part + 1];
  for (let i = start; i < end; i++) forEachVertex(arcs, shapes.arcIds[i], visit, i > start);
}

export function readPart(arcs: ArcCollection, shapes: PathShapes, part: number): XY[] {
  const positions: XY[] = [];
  forEachPartVertex(arcs, shapes, part, (x, y) => {
    positions.push([x, y]);
  });
  return positions;
}

export function ringArea(ring: readonly XY[]): number {
  const [x, y] = ring[0];
  let twiceArea = 0;
  for (let i = 2; i < ring.length; i++) {
    const a = ring[i - 1];
    const b = ring[i];
    twiceArea += (a[0] - x) * (b[1] - y) - (a[1] - y) * (b[0] - x);
  }
  return twiceArea / 2;
}

function containsPoint(ring: readonly XY[], x: number, y: number): boolean {
  let inside = false;
  for (let i = 1; i < ring.length; i++) {
    const a = ring[i - 1];
    const b = ring[i];
    if (a[1] > y !== b[1] > y && x < a[0] + ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]))
      inside = !inside;
  }
  return inside;
}

export function groupRings(rings: XY[][]): XY[][][] {
  const polygons: XY[][][] = [];
  const holes: XY[][] = [];
  for (const ring of rings) {
    const area = ringArea(ring);
    if (!Number.isFinite(area) || area === 0) throw new RangeError('Degenerate polygon ring');
    if (area < 0) polygons.push([ring]);
    else holes.push(ring);
  }
  for (const hole of holes) {
    let owner: XY[][] | undefined;
    let minArea = Infinity;
    for (const polygon of polygons) {
      const shell = polygon[0];
      const area = -ringArea(shell);
      if (area < minArea && containsPoint(shell, hole[0][0], hole[0][1])) {
        owner = polygon;
        minArea = area;
      }
    }
    if (!owner) throw new RangeError('Hole outside polygon');
    owner.push(hole);
  }
  return polygons;
}
