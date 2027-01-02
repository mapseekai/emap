import type { GeometryBuffer } from '../../../domain/geometry/mesh';
import { slicePathMembers } from './path-members';
import { COMPACT_STROKE_STRIDE, COMPACT_STROKE_XY_STRIDE } from './compact-stroke';
import { buildFillRanges, spatialFillGeometry } from './fill-ranges';
import { PATH_STRIDE } from './path-geometry';

const MAX_VERTICES = 65536;

/** Small dataset chunks are already tightly packed. Only oversized features need remapping. */
export function appendGeometry(out: GeometryBuffer[], geometry: GeometryBuffer): void {
  if (
    geometry.count <= MAX_VERTICES &&
    geometry.vertices.byteLength <= (MAX_VERTICES + 3) * PATH_STRIDE * 4
  )
    out.push(geometry);
  else for (const mesh of geometryMeshes(geometry)) out.push(mesh);
}

function polygonCounts(vertices: Float32Array, count: number) {
  let triangles = 0,
    segments = 0;
  for (let i = 1; i <= count; i++) {
    const flag = vertices[i * PATH_STRIDE + 6];
    if (flag < 4) segments++;
    else if (flag === 8) triangles++;
    else if (flag === 9) triangles += 2;
  }
  return { triangles, segments };
}

export function splitGeometry(geometry: GeometryBuffer): GeometryBuffer[] {
  return [...geometryMeshes(geometry)];
}
export function* geometryMeshes(geometry: GeometryBuffer): Generator<GeometryBuffer> {
  if (!geometry.count) return;
  if (geometry.kind !== 'fill') {
    const stride = geometry.compactStroke
      ? geometry.compactStrokeXY
        ? COMPACT_STROKE_XY_STRIDE
        : COMPACT_STROKE_STRIDE
      : geometry.kind === 'path'
        ? geometry.solidPath === 'xy'
          ? 3
          : geometry.solidPath
            ? 5
            : PATH_STRIDE
        : geometry.kind === 'point'
          ? 4
          : 10;
    const limit = geometry.compactStroke ? 28672 : MAX_VERTICES;
    const length =
      (geometry.count + (geometry.kind === 'path' && !geometry.compactStroke ? 3 : 0)) * stride;
    const input = geometry.vertices;
    const vertices =
      input.byteOffset === 0 && input.buffer.byteLength === length * 4
        ? input
        : input.slice(0, length);
    for (let first = 0; first < geometry.count; first += limit) {
      const count = Math.min(limit, geometry.count - first);
      const mesh: GeometryBuffer = {
        kind: geometry.kind,
        ...(geometry.compactStroke
          ? { compactStroke: true, compactStrokeXY: geometry.compactStrokeXY }
          : {}),
        ...(geometry.solidPath ? { solidPath: geometry.solidPath } : {}),
        count,
        ...(geometry.memberRanges
          ? { memberRanges: slicePathMembers(geometry.memberRanges, first, count) }
          : {}),
        vertices: vertices.subarray(
          first * stride,
          (first + count + (geometry.kind === 'path' && !geometry.compactStroke ? 3 : 0)) * stride,
        ),
        ...(geometry.pathRanges && first % geometry.pathRanges.blockSize === 0
          ? {
              pathRanges: {
                blockSize: geometry.pathRanges.blockSize,
                bounds: geometry.pathRanges.bounds.slice(
                  (first / geometry.pathRanges.blockSize) * 4,
                  Math.ceil((first + count) / geometry.pathRanges.blockSize) * 4,
                ),
                ...(geometry.pathRanges.envelopeHalfWidths
                  ? {
                      envelopeHalfWidths: geometry.pathRanges.envelopeHalfWidths,
                      uncullable: geometry.pathRanges.uncullable?.slice(
                        first / geometry.pathRanges.blockSize,
                        Math.ceil((first + count) / geometry.pathRanges.blockSize),
                      ),
                    }
                  : {}),
                segments: geometry.pathRanges.segments.slice(
                  first / geometry.pathRanges.blockSize,
                  Math.ceil((first + count) / geometry.pathRanges.blockSize),
                ),
              },
            }
          : {}),
      };
      if (geometry.polygon) {
        mesh.polygon = polygonCounts(mesh.vertices, count);
        mesh.segmentCount = mesh.polygon.segments;
      } else if (geometry.segmentCount !== undefined && mesh.pathRanges)
        mesh.segmentCount = mesh.pathRanges.segments.reduce((n, value) => n + value, 0);
      yield mesh;
    }
    return;
  }
  geometry = spatialFillGeometry(geometry);
  const source = geometry.indices!;
  const seen = new Uint32Array(geometry.vertices.length / 4),
    remap = new Uint32Array(seen.length);
  let generation = 0;
  for (let first = 0; first < source.length; ) {
    const end = Math.min(source.length, first + Math.floor(MAX_VERTICES / 3) * 3);
    const indices = new Uint16Array(end - first),
      storage = new Float32Array(Math.min(end - first, seen.length) * 4);
    let n = 0,
      k = 0;
    generation++;
    for (; first < end; first++) {
      const id = source[first];
      if (seen[id] !== generation) {
        seen[id] = generation;
        remap[id] = n;
        const from = id * 4,
          to = n++ * 4;
        storage[to] = geometry.vertices[from];
        storage[to + 1] = geometry.vertices[from + 1];
        storage[to + 2] = geometry.vertices[from + 2];
        storage[to + 3] = geometry.vertices[from + 3];
      }
      indices[k++] = remap[id];
    }
    const mesh: GeometryBuffer = {
      kind: 'fill',
      vertices: n * 4 === storage.length ? storage : storage.slice(0, n * 4),
      indices,
      count: indices.length,
    };
    mesh.fillRanges = buildFillRanges(mesh);
    yield mesh;
  }
}
