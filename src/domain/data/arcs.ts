import type { ArcCollection } from './dataset';

export function arcIndex(id: number): number {
  if (!Number.isInteger(id) || id < -0x80000000 || id > 0x7fffffff)
    throw new RangeError('Invalid signed arc ID');
  return id < 0 ? ~id : id;
}

export function findArcIdForVertex(
  vertexId: number,
  data: { readonly ii: ArrayLike<number>; readonly nn: ArrayLike<number> },
): number {
  if (!Number.isInteger(vertexId) || vertexId < 0) return -1;
  let low = 0;
  let high = data.ii.length - 1;
  while (low <= high) {
    const mid = low + ((high - low) >>> 1);
    const start = data.ii[mid];
    if (vertexId < start) high = mid - 1;
    else if (vertexId >= start + data.nn[mid]) low = mid + 1;
    else return mid;
  }
  return -1;
}

/** Move one absolute vertex in an owned column set. A shrinking extremum needs a new scan. */
export function moveArcVertex(
  arcs: ArcCollection,
  arc: number,
  vertex: number,
  x: number,
  y: number,
): void {
  const { ii, nn, xx, yy, bb } = arcs;
  if (
    !Number.isInteger(arc) ||
    arc < 0 ||
    arc >= nn.length ||
    !Number.isInteger(vertex) ||
    vertex < ii[arc] ||
    vertex >= ii[arc] + nn[arc]
  )
    throw new RangeError('Vertex does not belong to the arc');
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new RangeError('Non-finite vertex');
  const oldX = xx[vertex],
    oldY = yy[vertex];
  if (x === oldX && y === oldY) return;
  xx[vertex] = x;
  yy[vertex] = y;
  if (arcs.zz) delete arcs.zz;
  const offset = arc * 4;
  if (
    (oldX === bb[offset] && x > oldX) ||
    (oldX === bb[offset + 2] && x < oldX) ||
    (oldY === bb[offset + 1] && y > oldY) ||
    (oldY === bb[offset + 3] && y < oldY)
  ) {
    measureArc(arcs, arc);
    return;
  }
  if (x < bb[offset]) bb[offset] = x;
  if (x > bb[offset + 2]) bb[offset + 2] = x;
  if (y < bb[offset + 1]) bb[offset + 1] = y;
  if (y > bb[offset + 3]) bb[offset + 3] = y;
}

export function refreshArcBounds(arcs: ArcCollection, index: number): void {
  if (!Number.isInteger(index) || index < 0 || index >= arcs.nn.length)
    throw new RangeError('Invalid arc index');
  measureArc(arcs, index);
}

function measureArc({ nn, ii, xx, yy, bb }: ArcCollection, index: number): void {
  const end = ii[index] + nn[index];
  let xmin = Infinity;
  let ymin = Infinity;
  let xmax = -Infinity;
  let ymax = -Infinity;
  for (let i = ii[index]; i < end; i++) {
    const x = xx[i];
    const y = yy[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new RangeError('Non-finite vertex');
    if (x < xmin) xmin = x;
    if (x > xmax) xmax = x;
    if (y < ymin) ymin = y;
    if (y > ymax) ymax = y;
  }
  const offset = index * 4;
  bb[offset] = xmin;
  bb[offset + 1] = ymin;
  bb[offset + 2] = xmax;
  bb[offset + 3] = ymax;
}

export function createArcCollection(
  nn: Uint32Array,
  xx: Float64Array,
  yy: Float64Array,
  zz?: Float64Array,
): ArcCollection {
  if (
    !(nn instanceof Uint32Array) ||
    !(xx instanceof Float64Array) ||
    !(yy instanceof Float64Array) ||
    xx.length !== yy.length ||
    xx.length > 0xffffffff ||
    nn.length > 0x80000000
  )
    throw new RangeError('Invalid arc columns');
  if (zz !== undefined && (!(zz instanceof Float64Array) || zz.length !== xx.length))
    throw new RangeError('Invalid threshold column');
  const ii = new Uint32Array(nn.length);
  const arcs: ArcCollection = { nn, ii, xx, yy, bb: new Float64Array(4 * nn.length) };
  let total = 0;
  for (let i = 0; i < nn.length; i++) {
    ii[i] = total;
    total += nn[i];
    if (total > xx.length) throw new RangeError('Arc exceeds vertex storage');
    measureArc(arcs, i);
  }
  if (total !== xx.length) throw new RangeError('Unclaimed vertices');
  if (zz) arcs.zz = zz;
  return arcs;
}

export function replaceArc(
  arcs: ArcCollection,
  index: number,
  xx: Float64Array,
  yy: Float64Array,
): ArcCollection {
  if (!Number.isInteger(index) || index < 0 || index >= arcs.nn.length || xx.length !== yy.length)
    throw new RangeError('Invalid arc replacement');
  const nn = arcs.nn.slice();
  const start = arcs.ii[index];
  const end = start + nn[index];
  nn[index] = xx.length;
  const splice = (source: Float64Array, replacement: Float64Array) => {
    const result = new Float64Array(source.length - (end - start) + replacement.length);
    result.set(source.subarray(0, start));
    result.set(replacement, start);
    result.set(source.subarray(end), start + replacement.length);
    return result;
  };
  return createArcCollection(nn, splice(arcs.xx, xx), splice(arcs.yy, yy));
}
