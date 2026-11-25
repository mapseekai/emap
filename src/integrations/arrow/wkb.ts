import { WKB_HEADER_BYTES, WkbCursor, type WkbHeader } from '../../shared/wkb-reader';

/**
 * Minimal 2D WKB (Well-Known Binary, ISO/OGC Simple Features) codec for the
 * Arrow module's GeoParquet / GeoArrow support.
 *
 * Scope: geometry types 1–6 (Point, LineString, Polygon, MultiPoint,
 * MultiLineString, MultiPolygon), both byte orders on read, little-endian
 * on write. Z coordinates (ISO 1000-offset and EWKB flag forms) are read
 * and dropped with a one-time warning; M coordinates are rejected.
 */

/**
 * Decoded WKB grouped by mapshaper geometry class. Multi* variants flatten
 * into the same structure as their singular form (mapshaper shapes are
 * multi-part natively). Polygon ring roles are positional in WKB — the
 * first ring of each polygon is the shell, the rest are holes — captured
 * here per ring in `ringIsHole`.
 */
export type WkbGeometry =
  | { type: 'point'; points: Array<[number, number]> }
  | { type: 'polyline'; paths: Array<Array<[number, number]>> }
  | {
      type: 'polygon';
      rings: Array<Array<[number, number]>>;
      ringIsHole: boolean[];
    };

let warnedZ = false;

export function resetWkbWarnings(): void {
  warnedZ = false;
}

class WkbReader extends WkbCursor {
  sawZ = false;
  sawSrid = false;
  sawSingletonMulti = false;

  readGeometry(): WkbGeometry {
    const header = this.readArrowHeader();
    switch (header.type) {
      case 1:
      case 4: {
        const points: Array<[number, number]> = [];
        this.readParts(header, 1, (part) => {
          this.requireBytes(part.dimensions * 8);
          points.push(this.readCoordinate(part));
        });
        return { type: 'point', points };
      }
      case 2:
      case 5: {
        const paths: Array<Array<[number, number]>> = [];
        this.readParts(header, 2, (part) => paths.push(this.readPath(part)));
        return { type: 'polyline', paths };
      }
      case 3:
      case 6: {
        const rings: Array<Array<[number, number]>> = [];
        const ringIsHole: boolean[] = [];
        this.readParts(header, 3, (part) => {
          const count = this.readUint32(part.little);
          this.requireBytes(count * 4);
          for (let i = 0; i < count; i++) {
            rings.push(this.readPath(part));
            ringIsHole.push(i > 0);
          }
        });
        return { type: 'polygon', rings, ringIsHole };
      }
      default:
        throw new Error(`Unsupported WKB geometry type: ${header.type}`);
    }
  }

  private readArrowHeader(): WkbHeader {
    const header = this.readHeader();
    if (header.hasM) throw new Error('WKB geometries with M coordinates are not supported');
    this.sawZ ||= header.hasZ;
    this.sawSrid ||= header.srid !== undefined;
    return header;
  }

  private readParts(
    header: WkbHeader,
    childType: 1 | 2 | 3,
    append: (part: WkbHeader) => void,
  ): void {
    if (header.type === childType) {
      append(header);
      return;
    }

    const count = this.readUint32(header.little);
    this.requireBytes(count * WKB_HEADER_BYTES);
    this.sawSingletonMulti = count === 1;
    for (let i = 0; i < count; i++) {
      const child = this.readArrowHeader();
      if (child.type !== childType) {
        const name = ['MultiPoint', 'MultiLineString', 'MultiPolygon'][childType - 1];
        throw new Error(`Malformed WKB ${name}`);
      }
      append(child);
    }
  }

  private readCoordinate({ little, dimensions }: WkbHeader): [number, number] {
    const x = this.view.getFloat64(this.offset, little);
    const y = this.view.getFloat64(this.offset + 8, little);
    this.offset += dimensions * 8;
    return [x, y];
  }

  private readPath(header: WkbHeader): Array<[number, number]> {
    const count = this.readUint32(header.little);
    this.requireBytes(count * header.dimensions * 8);
    const points = new Array<[number, number]>(count);
    for (let i = 0; i < count; i++) points[i] = this.readCoordinate(header);
    return points;
  }
}

/** Decode one WKB buffer; returns null for empty input (null geometry). */
export function decodeWkb(bytes: Uint8Array): WkbGeometry | null {
  if (bytes.length === 0) return null;
  return decodeWkbForImport(bytes).geometry;
}

export function decodeWkbForImport(bytes: Uint8Array): {
  geometry: WkbGeometry;
  hasZ: boolean;
  hasSrid: boolean;
  hasSingletonMulti: boolean;
} {
  const reader = new WkbReader(bytes);
  const geometry = reader.readGeometry();
  if (reader.sawZ && !warnedZ) {
    warnedZ = true;
    console.warn('emap formats: WKB Z coordinates are not supported; Z values were dropped');
  }
  return {
    geometry,
    hasZ: reader.sawZ,
    hasSrid: reader.sawSrid,
    hasSingletonMulti: reader.sawSingletonMulti,
  };
}

/**
 * Streaming little-endian 2D WKB writer producing the exact buffer pair an
 * Arrow Binary `makeData` consumes: one concatenated `bytes` array plus
 * per-row `valueOffsets` (length = rowCount + 1).
 *
 * Coordinates come from shared `xs`/`ys` arrays addressed by [start, end)
 * runs — the coord-run model the export pipeline accumulates — so no
 * per-vertex array allocation happens on the write path.
 */
export class WkbWriter {
  private _buf: Uint8Array;
  private _view: DataView;
  private _pos = 0;
  private _offsets: number[] = [0];

  constructor(initialSize = 1024 * 64) {
    this._buf = new Uint8Array(initialSize);
    this._view = new DataView(this._buf.buffer);
  }

  /** Close the current row; call once per feature (including null/empty). */
  endRow(): void {
    this._offsets.push(this._pos);
  }

  writePoint(x: number, y: number): void {
    this._ensure(21);
    this._header(1);
    this._coord(x, y);
  }

  writeMultiPoint(points: ReadonlyArray<readonly [number, number]>): void {
    this._ensure(9 + points.length * 21);
    this._header(4);
    this._u32(points.length);
    for (const p of points) {
      this._header(1);
      this._coord(p[0], p[1]);
    }
  }

  writeLineString(xs: Float64Array, ys: Float64Array, start: number, end: number): void {
    const n = end - start;
    this._ensure(9 + n * 16);
    this._header(2);
    this._coordSeq(xs, ys, start, end);
  }

  writeMultiLineString(
    xs: Float64Array,
    ys: Float64Array,
    paths: ReadonlyArray<readonly [number, number]>,
  ): void {
    let total = 9;
    for (const [s, e] of paths) total += 9 + (e - s) * 16;
    this._ensure(total);
    this._header(5);
    this._u32(paths.length);
    for (const [s, e] of paths) {
      this._header(2);
      this._coordSeq(xs, ys, s, e);
    }
  }

  /**
   * `polygons`: one entry per polygon part; each lists its rings as
   * [start, end) runs into xs/ys (shell first, then holes). A single
   * polygon is written as WKB Polygon, multiple as MultiPolygon.
   */
  writePolygons(
    xs: Float64Array,
    ys: Float64Array,
    polygons: ReadonlyArray<ReadonlyArray<readonly [number, number]>>,
  ): void {
    const single = polygons.length === 1;
    let total = single ? 0 : 9;
    for (const rings of polygons) {
      total += 9;
      for (const [s, e] of rings) total += 4 + (e - s) * 16;
    }
    this._ensure(total);
    if (!single) {
      this._header(6);
      this._u32(polygons.length);
    }
    for (const rings of polygons) {
      this._header(3);
      this._u32(rings.length);
      for (const [s, e] of rings) {
        this._coordSeq(xs, ys, s, e);
      }
    }
  }

  finish(): { bytes: Uint8Array; valueOffsets: Int32Array } {
    return {
      bytes: this._buf.subarray(0, this._pos),
      valueOffsets: Int32Array.from(this._offsets),
    };
  }

  private _ensure(extra: number): void {
    const needed = this._pos + extra;
    if (needed <= this._buf.length) return;
    const next = new Uint8Array(Math.max(needed, this._buf.length * 2));
    next.set(this._buf.subarray(0, this._pos));
    this._buf = next;
    this._view = new DataView(next.buffer);
  }

  private _header(type: number): void {
    this._view.setUint8(this._pos, 1);
    this._view.setUint32(this._pos + 1, type, true);
    this._pos += 5;
  }

  private _u32(v: number): void {
    this._view.setUint32(this._pos, v, true);
    this._pos += 4;
  }

  private _coord(x: number, y: number): void {
    this._view.setFloat64(this._pos, x, true);
    this._view.setFloat64(this._pos + 8, y, true);
    this._pos += 16;
  }

  private _coordSeq(xs: Float64Array, ys: Float64Array, start: number, end: number): void {
    this._u32(end - start);
    for (let i = start; i < end; i++) {
      this._view.setFloat64(this._pos, xs[i], true);
      this._view.setFloat64(this._pos + 8, ys[i], true);
      this._pos += 16;
    }
  }
}
