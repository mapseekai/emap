import { WKB_HEADER_BYTES, WkbCursor } from '../../shared/wkb-reader';

export interface GeometrySink {
  point(x: number, y: number): void;
  startPath(count: number, polygon: boolean, hole: boolean): void;
  coordinate(x: number, y: number): void;
  endPath(): void;
}
export interface GeometrySummary {
  families: number;
  paths: number;
  vertices: number;
  points: number;
  hasZ: boolean;
  hasM: boolean;
  type: number;
}

export function readGeoPackageGeometry(
  bytes: Uint8Array,
  expectedSrs: number,
  maxDepth: number,
  sink?: GeometrySink,
): GeometrySummary {
  const fail = (message: string): never => {
    throw new Error(`Invalid GeoPackage geometry: ${message}`);
  };
  if (bytes.length < 8 + WKB_HEADER_BYTES || bytes[0] !== 0x47 || bytes[1] !== 0x50)
    fail('missing GP binary header or WKB');
  if (bytes[2] !== 0) fail('unsupported binary version');
  const flags = bytes[3];
  if (flags & 0xc0) fail('reserved header bits are set');
  if (flags & 0x20) fail('extended user-defined geometry is not supported');
  const envelope = (flags >> 1) & 7;
  const envelopeDoubles = [0, 4, 6, 6, 8][envelope];
  if (envelopeDoubles === undefined) fail('invalid envelope indicator');
  const cursor = new WkbCursor(bytes, fail);
  const { view } = cursor;
  if (view.getInt32(4, !!(flags & 1)) !== expectedSrs)
    fail('SRS id differs from gpkg_geometry_columns');
  cursor.offset = 8 + envelopeDoubles * 8;
  const summary: GeometrySummary = {
    families: 0,
    paths: 0,
    vertices: 0,
    points: 0,
    hasZ: false,
    hasM: false,
    type: 0,
  };
  const geometry = (depth: number, requiredType?: number): void => {
    if (depth > maxDepth) fail('geometry nesting exceeds limit');
    const { type, little, hasZ, hasM, dimensions, srid } = cursor.readHeader();
    if (type < 1 || type > 7) fail(`unsupported geometry type ${type}; curves are not linearized`);
    if (requiredType !== undefined && type !== requiredType)
      fail('invalid child type in multi-geometry');
    if (depth === 0) summary.type = type;
    summary.hasZ ||= hasZ;
    summary.hasM ||= hasM;
    if (srid !== undefined && srid !== expectedSrs) fail('embedded EWKB SRID differs from header');
    const stride = dimensions * 8;
    if (type === 1) {
      summary.families |= 1;
      cursor.requireBytes(stride);
      const x = view.getFloat64(cursor.offset, little);
      const y = view.getFloat64(cursor.offset + 8, little);
      cursor.offset += stride;
      if (Number.isNaN(x) && Number.isNaN(y)) return;
      if (!Number.isFinite(x) || !Number.isFinite(y)) fail('non-finite XY coordinate');
      summary.points++;
      sink?.point(x, y);
      return;
    }
    const path = (polygon: boolean, hole = false): void => {
      const count = cursor.readUint32(little);
      cursor.requireBytes(count * stride);
      if (count === 0 && !polygon) return;
      if (count < (polygon ? 4 : 2))
        fail(
          polygon
            ? 'polygon ring needs at least four vertices'
            : 'line needs at least two vertices',
        );
      summary.paths++;
      summary.vertices += count;
      sink?.startPath(count, polygon, hole);
      let firstX = 0;
      let firstY = 0;
      let lastX = 0;
      let lastY = 0;
      let offset = cursor.offset;
      for (let i = 0; i < count; i++) {
        const x = view.getFloat64(offset, little);
        const y = view.getFloat64(offset + 8, little);
        offset += stride;
        if (!Number.isFinite(x) || !Number.isFinite(y)) fail('non-finite XY coordinate');
        if (i === 0) {
          firstX = x;
          firstY = y;
        }
        lastX = x;
        lastY = y;
        sink?.coordinate(x, y);
      }
      cursor.offset = offset;
      if (polygon && (firstX !== lastX || firstY !== lastY)) fail('polygon ring is not closed');
      sink?.endPath();
    };
    if (type === 2) {
      summary.families |= 2;
      path(false);
      return;
    }
    if (type === 3) {
      summary.families |= 4;
      const rings = cursor.readUint32(little);
      cursor.requireBytes(rings * 4);
      for (let ring = 0; ring < rings; ring++) path(true, ring > 0);
      return;
    }
    if (type === 4) summary.families |= 1;
    if (type === 5) summary.families |= 2;
    if (type === 6) summary.families |= 4;
    const children = cursor.readUint32(little);
    cursor.requireBytes(children * WKB_HEADER_BYTES);
    for (let child = 0; child < children; child++)
      geometry(depth + 1, type === 7 ? undefined : type - 3);
  };
  geometry(0);
  if (cursor.offset !== bytes.length) fail('unexpected trailing bytes');
  if (flags & 0x10 && (summary.points || summary.vertices))
    fail('empty header flag with non-empty WKB');
  return summary;
}
