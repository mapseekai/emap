import type { DataLayer, VectorDataset } from '../../../domain/data/dataset';
import type {
  GeometryBuffer,
  DatasetGeometryPacket,
  PackedDatasetGeometry,
} from '../../../domain/geometry/mesh';
import { visitPart, type DatasetStyle, type FeaturePartition } from '../geometry/dataset-painter';
import { flatPathGeometry, flatPointGeometry, type TrackedPath } from './flat-path';
import { flatPolygonGeometry, flatSingleRingIndices } from './flat-polygon';
import { appendGeometry } from './geometry-meshes';
import { PATH_STRIDE } from './path-geometry';

type Fill =
  | (GeometryBuffer & { indices: Uint16Array | Uint32Array })
  | { start: number; end: number; indices: number[]; quad: boolean };
export interface MeshStyle extends DatasetStyle {
  interleave?: boolean;
}

/** Offsets in the packed vertex and index columns, in partition order. */
export interface ChunkMembers {
  offsets?: Uint32Array;
}

/** Working allocation estimate before packing; actual retained columns are pinned separately. */
export function geometryJobBytes(
  dataset: VectorDataset,
  layer: DataLayer,
  layout: FeaturePartition,
  id: number,
  style: MeshStyle,
): number {
  if (!layer.shapes) return 0;
  const rows = style.rows ?? layout.order.subarray(layout.offsets[id], layout.offsets[id + 1]);
  const { featureOffsets } = layer.shapes;
  // Tasklane serializes the result envelope and typed-array descriptors even for one point.
  let bytes = 4096 + 12 * (rows.length + 1);
  if (layer.geometry_type === 'point') {
    for (const row of rows)
      bytes +=
        32 * (style.pointParts?.get(row)?.length ?? featureOffsets[row + 1] - featureOffsets[row]);
    return bytes;
  }
  const { partOffsets, arcIds } = layer.shapes;
  const { arcs } = dataset;
  if (!arcs) return 0;
  const stride = layer.geometry_type === 'polygon' ? 144 : 48;
  for (const row of rows) {
    bytes += 80 * (featureOffsets[row + 1] - featureOffsets[row]);
    for (let i = partOffsets[featureOffsets[row]]; i < partOffsets[featureOffsets[row + 1]]; i++) {
      const ref = arcIds[i];
      bytes += stride * arcs.nn[ref < 0 ? ~ref : ref];
    }
  }
  return bytes;
}

function polygonFill(
  xy: Float64Array,
  offsets: Uint32Array,
  first: number,
  part: number,
): Fill | undefined {
  if (first + 1 === part) {
    const start = offsets[first] * 2;
    const end = offsets[part] * 2;
    const indices = flatSingleRingIndices(xy.subarray(start, end));
    if (indices !== undefined) {
      if (!indices?.length) return;
      const quad =
        end - start === 10 &&
        xy[start] === xy[end - 2] &&
        xy[start + 1] === xy[end - 1] &&
        usesRingDiagonal(indices);
      return { start, end, indices, quad };
    }
  }
  const geometry = flatPolygonGeometry(xy, offsets, first, part);
  return geometry.indices?.length ? { ...geometry, indices: geometry.indices } : undefined;
}

// Only the diagonal shared by corners 1 and 3 can reuse the path's neighboring positions.
function usesRingDiagonal([a, b, c, d, e, f]: number[]): boolean {
  return (
    a === d &&
    c === e &&
    f === 2 &&
    ((a === 3 && b === 0 && c === 1) || (a === 1 && b === 4 && c === 3))
  );
}

function mergeFills(xy: Float64Array, fills: Fill[]): GeometryBuffer {
  if (fills.length === 1 && 'kind' in fills[0]) return fills[0];
  let size = 0,
    count = 0;
  for (const g of fills) {
    size += 'start' in g ? (g.end - g.start) * 2 : g.vertices.length;
    count += g.indices.length;
  }
  const vertices = new Float32Array(size),
    indices = new Uint32Array(count);
  let position = 0,
    at = 0;
  for (const g of fills) {
    for (let i = 0; i < g.indices.length; i++) indices[at++] = g.indices[i] + position / 4;
    if ('start' in g) {
      for (let k = g.start; k < g.end; k += 2) {
        const x = xy[k],
          y = xy[k + 1],
          hx = Math.fround(x),
          hy = Math.fround(y);
        vertices[position++] = hx;
        vertices[position++] = hy;
        vertices[position++] = x - hx;
        vertices[position++] = y - hy;
      }
    } else {
      vertices.set(g.vertices, position);
      position += g.vertices.length;
    }
  }
  return { kind: 'fill', vertices, indices, count };
}

/** Three path records hold one triangle. Only the middle flag enables the draw;
 * the neighboring windows stay disabled, including the boundary with the outline. */
function orderedPolygons(
  xy: Float64Array,
  fills: Fill[],
  firstParts: number[],
  path: TrackedPath,
): GeometryBuffer {
  const { memberRanges: members, segmentCount: segments } = path;
  let count = 0,
    triangles = 0;
  for (const fill of fills) {
    count += 'quad' in fill && fill.quad ? 1 : fill.indices.length;
    triangles += fill.indices.length / 3;
  }
  const vertices = new Float32Array(path.vertices.length + count * PATH_STRIDE);
  let src = 0,
    dest = 0,
    member = 0;
  for (let i = 0; i < fills.length; i++) {
    const fill = fills[i],
      indices = fill.indices;
    while (member < members.length && members[member] < firstParts[i]) member += 3;
    const end = members[member + 1] * PATH_STRIDE;
    vertices.set(path.vertices.subarray(src, end), dest);
    dest += end - src;
    src = end;
    if ('quad' in fill && fill.quad) {
      // Prepend C to the closed path's D, A, B window. The quad emits CDB and BDA.
      const c = src + 3 * PATH_STRIDE;
      for (let k = 0; k < 4; k++) vertices[dest + k] = path.vertices[c + k];
      vertices[dest + 6] = 4;
      dest += PATH_STRIDE;
      for (let k = 0; k < 4; k++) vertices[dest + k] = path.vertices[src + k];
      vertices[dest + 6] = 9;
      dest += PATH_STRIDE;
      src += PATH_STRIDE;
      continue;
    }
    for (let j = 0; j < indices.length; j++) {
      const id = indices[j];
      if ('start' in fill) {
        const offset = fill.start + id * 2;
        const x = xy[offset],
          y = xy[offset + 1];
        vertices[dest] = x;
        vertices[dest + 1] = y;
        vertices[dest + 2] = x - vertices[dest];
        vertices[dest + 3] = y - vertices[dest + 1];
      } else {
        const offset = id * 4;
        for (let k = 0; k < 4; k++) vertices[dest + k] = fill.vertices[offset + k];
      }
      vertices[dest + 6] = j % 3 === 1 ? 8 : 4;
      dest += PATH_STRIDE;
    }
  }
  vertices.set(path.vertices.subarray(src), dest);
  return {
    kind: 'path',
    vertices,
    count: path.count + count,
    segmentCount: segments,
    polygon: { triangles, segments },
  };
}

export function pathEncoding(style: DatasetStyle) {
  return style.dash?.length || style.arrow ? 'measured' : 'solid';
}

export function datasetGeometry(
  dataset: VectorDataset,
  layer: DataLayer,
  layout: FeaturePartition,
  id: number,
  style: MeshStyle,
  members?: ChunkMembers,
): GeometryBuffer[] {
  const packet = packDatasetGeometry(dataset, layer, layout, id, style, members !== undefined);
  if (!packet) return [];
  const mesh = buildDatasetGeometry(packet);
  if (members) members.offsets = mesh.members.offsets;
  return mesh.geometry;
}

/** Expand directed arcs once into private, transferable columns. No committed views are sent. */
export function packDatasetGeometry(
  dataset: VectorDataset,
  layer: DataLayer,
  layout: FeaturePartition,
  id: number,
  style: MeshStyle,
  track: boolean,
): DatasetGeometryPacket | undefined {
  if (!layer.shapes) return;
  const { featureOffsets } = layer.shapes;
  const begin = layout.offsets[id],
    end = layout.offsets[id + 1];
  const rows = style.rows ?? layout.order.subarray(begin, end);
  const features = new Uint32Array(rows.length + 1);
  const common = {
    features,
    track: track && !style.rows && !style.filter && !style.pointParts,
    interleave: Boolean(style.interleave),
    measured: pathEncoding(style) === 'measured',
  };
  if (layer.geometry_type === 'point') {
    const { xx, yy } = layer.shapes;
    let capacity = 0;
    for (const row of rows)
      capacity +=
        style.pointParts?.get(row)?.length ?? featureOffsets[row + 1] - featureOffsets[row];
    const xy = new Float64Array(capacity * 2);
    let cursor = 0;
    let entry = 0;
    for (const row of rows) {
      if (style.filter && !style.filter(row)) continue;
      const selected = style.pointParts?.get(row);
      const start = featureOffsets[row],
        count = selected?.length ?? featureOffsets[row + 1] - start;
      for (let j = 0; j < count; j++) {
        const i = selected ? selected[j] : start + j;
        xy[cursor++] = xx[i];
        xy[cursor++] = yy[i];
      }
      features[++entry] = cursor / 2;
    }
    return {
      ...common,
      point: true,
      fill: false,
      stroke: false,
      coordinates: xy.subarray(0, cursor),
      offsets: new Uint32Array(0),
      features: features.subarray(0, entry + 1),
    };
  }
  const { arcs } = dataset;
  if (!arcs) return;
  const { partOffsets, arcIds } = layer.shapes;
  let capacity = 0,
    parts = 0;
  for (const row of rows) {
    parts += featureOffsets[row + 1] - featureOffsets[row];
    for (let i = partOffsets[featureOffsets[row]]; i < partOffsets[featureOffsets[row + 1]]; i++) {
      const ref = arcIds[i];
      capacity += arcs.nn[ref < 0 ? ~ref : ref];
    }
  }
  const xy = new Float64Array(capacity * 2),
    offsets = new Uint32Array(parts + 1);

  let cursor = 0,
    part = 0;
  const append = (x: number, y: number) => {
    xy[cursor++] = x;
    xy[cursor++] = y;
  };
  let entry = 0;
  for (const row of rows) {
    if (style.filter && !style.filter(row)) continue;
    for (let p = featureOffsets[row]; p < featureOffsets[row + 1]; p++) {
      visitPart(arcs, layer.shapes, p, append, style.threshold, style.omitted);
      offsets[++part] = cursor / 2;
    }
    features[++entry] = part;
  }
  return {
    ...common,
    point: false,
    fill: layer.geometry_type === 'polygon' && style.fill !== 'none',
    stroke: style.stroke !== 'none' && (style.strokeWidth ?? 1) > 0,
    coordinates: xy.subarray(0, cursor),
    offsets: offsets.subarray(0, part + 1),
    features: features.subarray(0, entry + 1),
  };
}

export function buildDatasetGeometry(packet: DatasetGeometryPacket): PackedDatasetGeometry {
  const { coordinates: xy, offsets, features, point, fill, stroke, measured } = packet;
  const members: ChunkMembers = {};
  const geometry: GeometryBuffer[] = [];
  const ranges = packet.track ? new Uint32Array(features.length * 3) : undefined;
  if (point) {
    if (xy.length) appendGeometry(geometry, flatPointGeometry(xy));
    if (ranges && geometry.length === 1) {
      for (let i = 1; i < features.length; i++) ranges[i * 3] = features[i] * 4;
      members.offsets = ranges;
    }
    return { geometry, members };
  }
  const fills: Fill[] = [];
  const firstParts: number[] | undefined = packet.interleave ? [] : undefined;
  let entry = 0,
    pathLength = 0,
    fillLength = 0,
    indexLength = 0;
  for (let row = 0; row + 1 < features.length; row++) {
    const first = features[row],
      part = features[row + 1];
    if (ranges)
      for (let p = first; p < part; p++) {
        const n = offsets[p + 1] - offsets[p];
        if (n > 1) pathLength += (n + 2) * PATH_STRIDE;
      }
    if (fill && first < part) {
      const geometry = polygonFill(xy, offsets, first, part);
      if (geometry) {
        fills.push(geometry);
        firstParts?.push(first);
        if (ranges) {
          fillLength +=
            'start' in geometry ? (geometry.end - geometry.start) * 2 : geometry.vertices.length;
          indexLength += geometry.indices.length;
          if (firstParts && stroke)
            pathLength +=
              ('quad' in geometry && geometry.quad ? 1 : geometry.indices.length) * PATH_STRIDE;
        }
      }
    }
    if (ranges) {
      entry += 3;
      ranges[entry] = pathLength;
      ranges[entry + 1] = fillLength;
      ranges[entry + 2] = indexLength;
    }
  }
  if (fills.length && !(firstParts && stroke)) appendGeometry(geometry, mergeFills(xy, fills));
  if (offsets.length > 1 && stroke) {
    const path = flatPathGeometry(xy, offsets, true, measured ? 'measured' : 'solid');
    appendGeometry(
      geometry,
      firstParts && fills.length ? orderedPolygons(xy, fills, firstParts, path) : path,
    );
  }
  if (
    ranges &&
    geometry.every((g) =>
      g.kind === 'fill'
        ? !g.fillRanges && g.vertices.length === fillLength && g.count === indexLength
        : g.vertices.length === pathLength &&
          (!g.pathRanges || g.count <= g.pathRanges.blockSize * 4),
    )
  )
    members.offsets = ranges;
  return { geometry, members };
}
