import type { Feature, FeatureCollection, Geometry, Position } from 'geojson';
import type {
  ArcCollection,
  DataLayer,
  DataLayerBase,
  FeatureId,
  FeatureIdVector,
  FieldSchema,
  GeometryType,
  XY,
} from '../../domain/data/dataset';
import { importedFeatureIds } from '../../domain/data/identity';
import { groupRings, readPart } from '../../domain/data/geometry';
import { type CRS, parseCRS, equalsCRS, CRSError } from '../../domain/geo/crs/crs';
import { createDataTable, inferFields } from './table';
import type { DataAdapters } from '../../domain/data/adapters';

export interface StageOptions {
  adapters?: DataAdapters;
  sourceId: string;
  layerId: string;
  name: string;
  idField?: string;
  featureIds?: FeatureIdVector;
  geometryType?: GeometryType;
  fields?: FieldSchema[];
  crs?: CRS;
  metadata?: Record<string, unknown>;
}

export interface StagedVector {
  splitContacts?: boolean;
  layers: DataLayer[];
  metadata?: Record<string, unknown>;
  arcs?: ArcCollection;
  crs?: CRS;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readFeatures(input: unknown): unknown[] {
  if (!object(input)) throw new TypeError('Expected GeoJSON object');
  if (input.type === 'FeatureCollection') {
    if (!Array.isArray(input.features)) throw new TypeError('Expected features array');
    return input.features;
  }
  if (input.type === 'Feature') return [input];
  return [{ type: 'Feature', geometry: input, properties: {} }];
}

function geometryType(type: unknown): GeometryType {
  switch (type) {
    case 'Point':
    case 'MultiPoint':
      return 'point';
    case 'LineString':
    case 'MultiLineString':
      return 'polyline';
    case 'Polygon':
    case 'MultiPolygon':
      return 'polygon';
    default:
      throw new TypeError('Unsupported geometry type');
  }
}

function positionXY(position: unknown): position is XY {
  return (
    Array.isArray(position) &&
    position.length === 2 &&
    Number.isFinite(position[0]) &&
    Number.isFinite(position[1])
  );
}

function readXY(position: unknown): XY {
  if (!positionXY(position)) throw new RangeError('Expected finite XY coordinates');
  return position;
}

function positions(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new TypeError('Expected coordinate array');
  return value;
}

function readPath(input: unknown, polygon: boolean, hole: boolean): XY[] {
  const path = positions(input);
  if (path.length < (polygon ? 4 : 2)) throw new RangeError('Insufficient vertices');
  const first = readXY(path[0]);
  const x0 = first[0];
  const y0 = first[1];
  let dx = 0,
    dy = 0,
    area = 0;
  let different = false;
  for (let i = 1; i < path.length; i++) {
    const point = readXY(path[i]);
    const x = point[0] - x0;
    const y = point[1] - y0;
    area += dx * y - dy * x;
    dx = x;
    dy = y;
    if (point[0] !== x0 || point[1] !== y0) different = true;
  }
  const checked = path as XY[];
  const end = checked[checked.length - 1];
  if (polygon) {
    if (end[0] !== x0 || end[1] !== y0) throw new RangeError('Open ring');
    if (!Number.isFinite(area) || area === 0) throw new RangeError('Degenerate ring');
    if (area > 0 !== hole) return checked.slice().reverse();
  } else if (!different) throw new RangeError('Degenerate line');
  return checked;
}

function appendGeometry(geometry: Record<string, unknown>, paths: XY[][], points: XY[]): void {
  const coords = positions(geometry.coordinates);
  if (!coords.length) return;
  switch (geometry.type) {
    case 'Point':
      points.push(readXY(coords));
      break;
    case 'MultiPoint':
      for (const p of coords) points.push(readXY(p));
      break;
    case 'LineString':
      paths.push(readPath(coords, false, false));
      break;
    case 'MultiLineString':
      for (const path of coords) paths.push(readPath(path, false, false));
      break;
    case 'Polygon':
    case 'MultiPolygon': {
      if (geometry.type === 'Polygon' && coords.length === 1) {
        paths.push(readPath(coords[0], true, false));
        break;
      }
      for (const polygon of geometry.type === 'Polygon' ? [coords] : coords) {
        const rings = positions(polygon).map((ring, index) => readPath(ring, true, index > 0));
        if (!rings.length) throw new RangeError('Empty polygon part');
        if (rings.length > 1) groupRings(rings);
        for (const ring of rings) paths.push(ring);
      }
      break;
    }
    default:
      throw new TypeError('Unsupported geometry');
  }
}

function rawPaths(paths: XY[][]): ArcCollection {
  let length = 0;
  for (let j = 0; j < paths.length; j++) length += paths[j].length;
  if (length > 0xffffffff || paths.length > 0x80000000)
    throw new RangeError('Too many path vertices');
  const nn = new Uint32Array(paths.length);
  const ii = new Uint32Array(paths.length);
  const xx = new Float64Array(length);
  const yy = new Float64Array(length);
  const bb = new Float64Array(paths.length * 4);
  let cursor = 0;
  for (let part = 0; part < paths.length; part++) {
    const path = paths[part];
    nn[part] = path.length;
    ii[part] = cursor;
    let xmin = Infinity;
    let ymin = Infinity;
    let xmax = -Infinity;
    let ymax = -Infinity;
    for (let vertex = 0; vertex < path.length; vertex++) {
      const x = path[vertex][0];
      const y = path[vertex][1];
      xx[cursor] = x;
      yy[cursor++] = y;
      if (x < xmin) xmin = x;
      if (x > xmax) xmax = x;
      if (y < ymin) ymin = y;
      if (y > ymax) ymax = y;
    }
    bb[part * 4] = xmin;
    bb[part * 4 + 1] = ymin;
    bb[part * 4 + 2] = xmax;
    bb[part * 4 + 3] = ymax;
  }
  return { nn, ii, xx, yy, bb };
}

function buildLayer(
  base: DataLayerBase,
  type: GeometryType,
  featureOffsets: Uint32Array,
  points: XY[],
  paths: XY[][],
): DataLayer {
  if (type === 'table') return { ...base, geometry_type: type, shapes: null };
  if (type === 'point') {
    const xx = new Float64Array(points.length);
    const yy = new Float64Array(points.length);
    for (let i = 0; i < points.length; i++) {
      xx[i] = points[i][0];
      yy[i] = points[i][1];
    }
    return { ...base, geometry_type: type, shapes: { featureOffsets, xx, yy } };
  }
  const partOffsets = new Uint32Array(featureOffsets[featureOffsets.length - 1] + 1);
  const arcIds = new Int32Array(partOffsets.length - 1);
  const start = paths.length - arcIds.length;
  for (let i = 0; i < arcIds.length; i++) {
    partOffsets[i] = i;
    arcIds[i] = start + i;
  }
  partOffsets[arcIds.length] = arcIds.length;
  return { ...base, geometry_type: type, shapes: { featureOffsets, partOffsets, arcIds } };
}

export function geoJSONStorageCRS(input: unknown, explicit?: CRS): CRS | undefined {
  if (!object(input) || input.crs === undefined) return explicit;
  const declared = input.crs;
  const value =
    object(declared) && declared.type === 'name' && object(declared.properties)
      ? declared.properties.name
      : declared;
  const crs: CRS = value === null ? { type: 'unknown', coordinateSystem: null } : parseCRS(value);
  if (explicit && !equalsCRS(explicit, crs))
    throw new CRSError('CRS_MISMATCH', 'Conflicting GeoJSON storage CRS');
  return explicit ?? crs;
}

function namedGeoJSONCRS(crs?: CRS) {
  if (!crs || crs.coordinateSystem === 'EPSG:4326') return {};
  return {
    crs:
      crs.type === 'unknown' ? null : { type: 'name', properties: { name: crs.coordinateSystem } },
  };
}

export function stageGeoJSON(input: unknown, options: StageOptions): StagedVector {
  const features = readFeatures(input);
  if (options.featureIds && options.featureIds.length !== features.length)
    throw new RangeError('Feature ID count mismatch');
  const paths: XY[][] = [];
  const layer = stageLayer(features, options, paths);
  let layers: DataLayer[];
  if (typeof layer !== 'string') layers = [layer];
  else {
    paths.length = 0;
    layers = stageMixed(features, options, paths, layer);
  }
  const staged: StagedVector = { layers };
  if (paths.length) staged.arcs = rawPaths(paths);
  const crs = geoJSONStorageCRS(input, options.crs);
  if (crs) staged.crs = crs;
  return staged;
}

function stageMixed(
  features: readonly unknown[],
  options: StageOptions,
  paths: XY[][],
  first: GeometryType,
): DataLayer[] {
  const groups = new Map<GeometryType, { features: unknown[]; rows: number[] }>();
  for (let row = 0; row < features.length; row++) {
    const feature = features[row];
    if (!object(feature) || feature.type !== 'Feature')
      throw new TypeError('Expected GeoJSON feature');
    const geometry = feature.geometry;
    const type =
      geometry === null ? first : geometryType(object(geometry) ? geometry.type : undefined);
    let group = groups.get(type);
    if (!group) {
      group = { features: [], rows: [] };
      groups.set(type, group);
    }
    group.features.push(feature);
    group.rows.push(row);
  }
  const layers: DataLayer[] = [];
  for (const [type, group] of groups) {
    const layer = stageLayer(
      group.features,
      {
        ...options,
        geometryType: type,
        layerId: type === first ? options.layerId : options.layerId + ':' + type,
        name: options.name + '-' + type,
      },
      paths,
      group.rows,
    );
    if (typeof layer === 'string') throw new TypeError('Incompatible geometry types');
    layers.push(layer);
  }
  return layers;
}

function stageLayer(
  features: readonly unknown[],
  options: StageOptions,
  paths: XY[][],
  inputRows?: readonly number[],
): DataLayer | GeometryType {
  const partStart = paths.length;
  const featureOffsets = new Uint32Array(features.length + 1);
  const ids: FeatureId[] = [];
  let seen: Set<FeatureId> | undefined;
  const rows: Record<string, unknown>[] = [];
  let simple: { xx: Float64Array; yy: Float64Array } | undefined;
  let pointCount = 0;
  const points: XY[] = [];
  const generatedId = importedFeatureIds();
  let type = options.geometryType;
  for (let i = 0; i < features.length; i++) {
    const feature = features[i];
    if (!object(feature) || feature.type !== 'Feature')
      throw new TypeError('Expected GeoJSON feature');
    const properties = feature.properties ?? {};
    if (!object(properties)) throw new TypeError('Expected feature properties');
    rows.push(properties);
    const geometry = feature.geometry;
    if (geometry !== null) {
      if (!object(geometry)) throw new TypeError('Expected GeoJSON geometry');
      const current = geometryType(geometry.type);
      if (type && type !== current) {
        if (options.geometryType) throw new TypeError('Incompatible geometry types');
        return type;
      }
      if (!paths.length && (current === 'polygon' || current === 'polyline'))
        options.adapters?.topology.prefetch?.();
      type = current;
      if (geometry.type === 'Point' && !points.length) {
        const coords = positions(geometry.coordinates);
        if (coords.length) {
          const point = readXY(coords);
          simple ??= {
            xx: new Float64Array(features.length),
            yy: new Float64Array(features.length),
          };
          simple.xx[pointCount] = point[0];
          simple.yy[pointCount++] = point[1];
        }
      } else {
        if (simple) {
          for (let j = 0; j < pointCount; j++) points.push([simple.xx[j], simple.yy[j]]);
          simple = undefined;
          pointCount = 0;
        }
        appendGeometry(geometry, paths, points);
      }
    }
    const row = inputRows?.[i] ?? i;
    const id = options.featureIds
      ? options.featureIds[row]
      : options.idField !== undefined
        ? properties[options.idField]
        : feature.id === undefined
          ? generatedId(row)
          : feature.id;
    if (typeof id !== 'string' && (typeof id !== 'number' || !Number.isSafeInteger(id)))
      throw new RangeError('Invalid feature ID');
    if (seen || id !== i) {
      seen ??= new Set(ids);
      if (seen.has(id)) throw new RangeError('Duplicate feature ID');
      seen.add(id);
    }
    ids.push(id);
    featureOffsets[i + 1] = pointCount + points.length + paths.length - partStart;
  }
  const base: DataLayerBase = {
    id: options.layerId,
    name: options.name,
    sourceId: options.sourceId,
    layout: 'XY',
    featureIds: ids,
    data: createDataTable(rows),
    fields: options.fields ?? inferFields(rows),
  };
  if (options.metadata) base.metadata = options.metadata;
  const layer: DataLayer = simple
    ? {
        ...base,
        geometry_type: 'point',
        shapes: {
          featureOffsets,
          xx: simple.xx.subarray(0, pointCount),
          yy: simple.yy.subarray(0, pointCount),
        },
      }
    : buildLayer(base, type ?? 'table', featureOffsets, points, paths);
  return layer;
}

export function featureGeometry(
  layer: DataLayer,
  row: number,
  arcs?: ArcCollection,
): Geometry | null {
  if (!Number.isInteger(row) || row < 0 || row >= layer.featureIds.length)
    throw new RangeError('Invalid row');
  if (!layer.shapes) return null;
  const start = layer.shapes.featureOffsets[row];
  const end = layer.shapes.featureOffsets[row + 1];
  if (start === end) return null;
  if (layer.geometry_type === 'point') {
    const { xx, yy } = layer.shapes;
    if (end === start + 1) return { type: 'Point', coordinates: [xx[start], yy[start]] };
    const coordinates: Position[] = [];
    for (let i = start; i < end; i++) coordinates.push([xx[i], yy[i]]);
    return { type: 'MultiPoint', coordinates };
  }
  if (!arcs) throw new RangeError('Missing native arcs');
  const parts: XY[][] = [];
  for (let part = start; part < end; part++) parts.push(readPart(arcs, layer.shapes, part));
  if (layer.geometry_type === 'polyline')
    return parts.length === 1
      ? { type: 'LineString', coordinates: parts[0] }
      : { type: 'MultiLineString', coordinates: parts };
  const polygons = groupRings(parts);
  for (const polygon of polygons) for (const ring of polygon) ring.reverse();
  return polygons.length === 1
    ? { type: 'Polygon', coordinates: polygons[0] }
    : { type: 'MultiPolygon', coordinates: polygons };
}

/** Exports native coordinates in XY order and transfers stable identity into Feature.id. */
export function layerToGeoJSON(
  layer: DataLayer,
  arcs?: ArcCollection,
  crs?: CRS,
): FeatureCollection<Geometry | null> {
  const rows = layer.data?.getRecords();
  const features: Feature<Geometry | null>[] = [];
  for (let row = 0; row < layer.featureIds.length; row++) {
    features.push({
      type: 'Feature',
      id: layer.featureIds[row],
      properties: rows ? { ...rows[row] } : null,
      geometry: featureGeometry(layer, row, arcs),
    });
  }
  return { type: 'FeatureCollection', features, ...namedGeoJSONCRS(crs) };
}
