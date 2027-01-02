import type { GeometryBuffer } from '../../../domain/geometry/mesh';
import { PATH_STRIDE } from './path-geometry';
import { flatCompactStrokeParts } from './compact-stroke';
import { AffineTransform } from '../../../domain/geo/transform';
import {
  validateScreenPathRequest,
  emptyScreenPathStats,
  type ScreenPathRequest,
  type ScreenPathStats,
} from './screen-paths';
function segmentLength(dx: number, dy: number) {
  const x = Math.abs(dx);
  const y = Math.abs(dy);
  // Scale before squaring so the accumulated dash phase survives large and tiny segments.
  const scale = Math.max(x, y);
  if (scale === 0 || scale === Infinity) return scale;
  const ratio = Math.min(x, y) / scale;
  return scale * Math.sqrt(1 + ratio * ratio);
}
type Encoding = 'measured' | 'solid' | 'compact';
export interface TrackedPath extends GeometryBuffer {
  kind: 'path';
  segmentCount: number;
  memberRanges: Uint32Array;
}
export function flatPathGeometry(
  xy: Float64Array,
  offsets: Uint32Array,
  trackMembers: true,
  encoding?: Encoding,
): TrackedPath;
export function flatPathGeometry(
  xy: Float64Array,
  offsets: Uint32Array,
  trackMembers?: boolean,
  encoding?: Encoding,
): GeometryBuffer;
export function flatPathGeometry(
  xy: Float64Array,
  offsets: Uint32Array,
  trackMembers = false,
  encoding: Encoding = 'measured',
): GeometryBuffer {
  const members: number[] = [];
  let capacity = 0;
  for (let r = 0; r + 1 < offsets.length; r++) {
    const n = offsets[r + 1] - offsets[r];
    if (n >= 2) capacity += n + 2;
  }
  const compact = encoding === 'compact',
    measured = encoding === 'measured';
  const exact = compact && xy.every((v) => Math.fround(v) === v),
    stride = compact ? (exact ? 3 : 5) : PATH_STRIDE;
  const count = Math.max(0, capacity - 3),
    data = new Float32Array(capacity * stride),
    blockSize = 1024;
  const bounds = new Float64Array(Math.ceil(count / blockSize) * 4),
    segments = new Uint32Array(bounds.length / 4);
  for (let i = 0; i < segments.length; i++)
    bounds.set([Infinity, Infinity, -Infinity, -Infinity], i * 4);
  let cursor = 0,
    total = 0,
    first = 0;
  const put = (id: number, d: number, flags: number) => {
    const x = xy[id * 2],
      y = xy[id * 2 + 1],
      hx = Math.fround(x),
      hy = Math.fround(y);
    data[cursor++] = hx;
    data[cursor++] = hy;
    if (!exact) {
      data[cursor++] = x - hx;
      data[cursor++] = y - hy;
    }
    if (measured) {
      const hd = Math.fround(d);
      data[cursor++] = hd;
      data[cursor++] = d - hd;
    } else if (!compact) cursor += 2;
    data[cursor++] = flags;
  };
  for (let r = 0; r + 1 < offsets.length; r++) {
    const a = offsets[r],
      b = offsets[r + 1],
      n = b - a;
    if (n < 2) continue;
    if (trackMembers) members.push(r, first, n - 1);
    const closed = n > 2 && xy[a * 2] === xy[(b - 1) * 2] && xy[a * 2 + 1] === xy[(b - 1) * 2 + 1];
    put(closed ? b - 2 : a, 0, 4);
    let distance = 0;
    for (let start = a; start < b - 1; ) {
      const block = Math.floor((first + start - a) / blockSize);
      const end = Math.min(b - 1, a + (block + 1) * blockSize - first);
      const k = block * 4;
      let xmin = bounds[k],
        ymin = bounds[k + 1];
      let xmax = bounds[k + 2],
        ymax = bounds[k + 3];
      let active = 0;
      let tail = -1;
      for (let j = start; j < end; j++) {
        const x = xy[j * 2],
          y = xy[j * 2 + 1];
        const dx = xy[j * 2 + 2] - x,
          dy = xy[j * 2 + 3] - y;
        if (dx === 0 && dy === 0) {
          put(j, distance, 4);
          continue;
        }
        const flags = closed ? 0 : (j === a ? 1 : 0) + (j === b - 2 ? 2 : 0);
        put(j, distance, flags);
        if (measured) distance += segmentLength(dx, dy);
        // Interior neighbors are already in this range. Include one extra join at each end.
        if (active === 0) {
          const prev = j > a ? j - 1 : closed ? b - 2 : j;
          xmin = Math.min(xmin, xy[prev * 2]);
          xmax = Math.max(xmax, xy[prev * 2]);
          ymin = Math.min(ymin, xy[prev * 2 + 1]);
          ymax = Math.max(ymax, xy[prev * 2 + 1]);
        }
        xmin = Math.min(xmin, x);
        xmax = Math.max(xmax, x);
        ymin = Math.min(ymin, y);
        ymax = Math.max(ymax, y);
        active++;
        tail = j + 1;
      }
      if (active) {
        const next = tail + 1 < b ? tail + 1 : closed ? a + 1 : tail;
        bounds[k] = Math.min(xmin, xy[tail * 2], xy[next * 2]);
        bounds[k + 1] = Math.min(ymin, xy[tail * 2 + 1], xy[next * 2 + 1]);
        bounds[k + 2] = Math.max(xmax, xy[tail * 2], xy[next * 2]);
        bounds[k + 3] = Math.max(ymax, xy[tail * 2 + 1], xy[next * 2 + 1]);
        segments[block] += active;
        total += active;
      }
      start = end;
    }
    put(b - 1, distance, 4);
    put(closed ? a + 1 : b - 1, distance, 4);
    first += n + 2;
  }
  return {
    kind: 'path',
    ...(compact ? { solidPath: exact ? ('xy' as const) : ('high-low' as const) } : {}),
    vertices: data,
    count,
    segmentCount: total,
    pathRanges: { blockSize, bounds, segments },
    ...(trackMembers ? { memberRanges: Uint32Array.from(members) } : {}),
  };
}
export function flatPointGeometry(xy: Float64Array): GeometryBuffer {
  const vertices = new Float32Array(xy.length * 2);
  for (let i = 0; i < xy.length; i += 2) {
    const x = xy[i],
      y = xy[i + 1],
      hx = Math.fround(x),
      hy = Math.fround(y),
      k = i * 2;
    vertices[k] = hx;
    vertices[k + 1] = hy;
    vertices[k + 2] = x - hx;
    vertices[k + 3] = y - hy;
  }
  return { kind: 'point', vertices, count: xy.length / 2 };
}
function filterScreenPaths(
  xy: Float64Array,
  offsets: Uint32Array,
  r: ScreenPathRequest,
  trackMembers = false,
): {
  positions: Float64Array;
  offsets: Uint32Array;
  members?: number[];
  screenSpace: boolean;
  screenStats: ScreenPathStats;
} {
  validateScreenPathRequest(r);
  if (r.perspective || r.smallArcs || r.cull)
    throw new Error('Flat screen preparation requires preselected affine paths');
  const view = new AffineTransform(
    r.view[0] * r.pixelRatio,
    r.view[1] * r.pixelRatio,
    r.view[2] * r.pixelRatio,
    r.view[3] * r.pixelRatio,
  );
  const positions = new Float64Array(xy.length + (offsets.length - 1) * 2),
    starts = new Uint32Array(offsets.length),
    stats = emptyScreenPathStats();
  const members: number[] = [];
  let n = 0,
    path = 0;
  for (let j = 0; j + 1 < offsets.length; j++) {
    stats.originalArcs++;
    stats.originalVertices += offsets[j + 1] - offsets[j];
    if (offsets[j] === offsets[j + 1]) continue;
    const first = n;
    starts[path++] = n / 2;
    if (trackMembers) members.push(j);
    let lastX = NaN,
      lastY = NaN,
      x = NaN,
      y = NaN;
    for (let i = offsets[j]; i < offsets[j + 1]; i++) {
      [x, y] = view.project(xy[i * 2], xy[i * 2 + 1]);
      if (
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        (r.halfPixel &&
          (x * 2 < -2147483648 || x * 2 > 2147483647 || y * 2 < -2147483648 || y * 2 > 2147483647))
      )
        return {
          positions: xy,
          offsets,
          screenSpace: false,
          screenStats: { ...emptyScreenPathStats(), rawFallbackChunks: 1 },
        };
      if (r.halfPixel) {
        const cellX = (x * 2) | 0,
          cellY = (y * 2) | 0;
        if (n > first && cellX === lastX && cellY === lastY) {
          stats.duplicateVertices++;
          continue;
        }
        lastX = cellX;
        lastY = cellY;
      }
      positions[n++] = x / r.pixelRatio;
      positions[n++] = y / r.pixelRatio;
    }
    if (
      r.halfPixel &&
      (positions[n - 2] !== x / r.pixelRatio || positions[n - 1] !== y / r.pixelRatio)
    ) {
      positions[n++] = x / r.pixelRatio;
      positions[n++] = y / r.pixelRatio;
      stats.duplicateVertices--;
    }
    if (r.halfPixel && n - first === 2) {
      positions[n++] = (x + 0.1) / r.pixelRatio;
      positions[n++] = y / r.pixelRatio;
      stats.collapsedArcs++;
    }
  }
  starts[path] = n / 2;
  stats.outputVertices = n / 2;
  return {
    positions: positions.subarray(0, n),
    offsets: starts.subarray(0, path + 1),
    ...(trackMembers ? { members } : {}),
    screenSpace: true,
    screenStats: stats,
  };
}
function restoreScreenMembers(geometry: GeometryBuffer, members?: number[]) {
  if (members && geometry.memberRanges)
    for (let i = 0; i < geometry.memberRanges.length; i += 3)
      geometry.memberRanges[i] = members[geometry.memberRanges[i]];
}
export function flatScreenPathGeometry(
  xy: Float64Array,
  offsets: Uint32Array,
  r: ScreenPathRequest,
  trackMembers = false,
): { geometry: GeometryBuffer; screenSpace: boolean; screenStats: ScreenPathStats } {
  const filtered = filterScreenPaths(xy, offsets, r, trackMembers);
  const geometry = flatPathGeometry(filtered.positions, filtered.offsets, trackMembers);
  restoreScreenMembers(geometry, filtered.members);
  if (filtered.screenSpace) filtered.screenStats.outputSegments = geometry.segmentCount ?? 0;
  return { geometry, screenSpace: filtered.screenSpace, screenStats: filtered.screenStats };
}
export function flatScreenPathParts(
  xy: Float64Array,
  offsets: Uint32Array,
  r: ScreenPathRequest,
): {
  parts: GeometryBuffer[];
  inputCount: number;
  screenSpace: boolean;
  screenStats: ScreenPathStats;
} {
  const filtered = filterScreenPaths(xy, offsets, r, true);
  const compact = filtered.screenSpace
    ? flatCompactStrokeParts(filtered.positions, filtered.offsets, true)
    : undefined;
  const parts = compact?.parts ?? [
    flatPathGeometry(filtered.positions, filtered.offsets, true, 'compact'),
  ];
  for (const geometry of parts) restoreScreenMembers(geometry, filtered.members);
  if (filtered.screenSpace)
    filtered.screenStats.outputSegments = parts.reduce((n, g) => n + (g.segmentCount ?? 0), 0);
  return {
    parts,
    inputCount: compact?.inputCount ?? parts[0].count,
    screenSpace: filtered.screenSpace,
    screenStats: filtered.screenStats,
  };
}
