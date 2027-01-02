import { isBinary, isDate } from './values';
import { arcIndex, createArcCollection } from './arcs';
import type { ArcCollection, DataLayer, FieldSchema, PathShapes, VectorDataset } from './dataset';
import { indexFeatureIds } from './identity';
import { groupRings, readPart } from './geometry';

export function checkedOffset(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff)
    throw new RangeError('Uint32 offset overflow');
  return value;
}

function checkOffsets(offsets: Uint32Array, count: number, last: number, strict: boolean): void {
  if (
    !(offsets instanceof Uint32Array) ||
    offsets.length !== count + 1 ||
    offsets[0] !== 0 ||
    offsets[count] !== last
  )
    throw new RangeError('Offset length or terminal mismatch');
  for (let i = 1; i <= count; i++) {
    if (offsets[i] < offsets[i - 1] || (strict && offsets[i] === offsets[i - 1]))
      throw new RangeError('Invalid offset order');
  }
}

function checkColumns(xx: Float64Array, yy: Float64Array): void {
  if (!(xx instanceof Float64Array) || !(yy instanceof Float64Array) || xx.length !== yy.length)
    throw new RangeError('Invalid XY columns');
}

function checkCoordinates(xx: Float64Array, yy: Float64Array): void {
  checkColumns(xx, yy);
  for (let i = 0; i < xx.length; i++)
    if (!Number.isFinite(xx[i]) || !Number.isFinite(yy[i]))
      throw new RangeError('Non-finite coordinate');
}

export function validateArcs(arcs: ArcCollection): void {
  const { xx, yy, zz, nn, ii, bb } = arcs;
  if (
    !(nn instanceof Uint32Array) ||
    !(ii instanceof Uint32Array) ||
    !(bb instanceof Float64Array) ||
    nn.length !== ii.length ||
    nn.length > 0x80000000 ||
    bb.length !== nn.length * 4
  )
    throw new RangeError('Malformed arc columns');
  if (zz !== undefined && (!(zz instanceof Float64Array) || zz.length !== xx.length))
    throw new RangeError('Invalid simplification thresholds');
  checkColumns(xx, yy);
  let offset = 0;
  for (let a = 0; a < nn.length; a++) {
    if (ii[a] !== offset) throw new RangeError('Invalid vertex prefix');
    offset = checkedOffset(offset + nn[a]);
    if (offset > xx.length) throw new RangeError('Invalid arc length');
    let xmin = Infinity;
    let ymin = Infinity;
    let xmax = -Infinity;
    let ymax = -Infinity;
    for (let i = ii[a]; i < offset; i++) {
      const x = xx[i];
      const y = yy[i];
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new RangeError('Non-finite coordinate');
      if (x < xmin) xmin = x;
      if (x > xmax) xmax = x;
      if (y < ymin) ymin = y;
      if (y > ymax) ymax = y;
    }
    if (
      bb[a * 4] !== xmin ||
      bb[a * 4 + 1] !== ymin ||
      bb[a * 4 + 2] !== xmax ||
      bb[a * 4 + 3] !== ymax
    )
      throw new RangeError('Stale arc bounds');
  }
  if (offset !== xx.length) throw new RangeError('Vertex count mismatch');
}

function checkPart(
  shapes: PathShapes,
  arcs: ArcCollection,
  part: number,
  polygon: boolean,
  shell: boolean,
): void {
  const { partOffsets, arcIds } = shapes;
  let previous = -1;
  let first = -1;
  let vertices = 1;
  const { xx, yy } = arcs;
  let area = 0;
  let dx = 0;
  let dy = 0;
  for (let i = partOffsets[part]; i < partOffsets[part + 1]; i++) {
    const id = arcIds[i];
    const arc = arcIndex(id);
    if (arc >= arcs.nn.length || arcs.nn[arc] < 2) throw new RangeError('Invalid arc reference');
    const start = arcs.ii[arc];
    const end = start + arcs.nn[arc] - 1;
    const head = id < 0 ? end : start;
    if (previous < 0) first = head;
    else if (arcs.xx[previous] !== arcs.xx[head] || arcs.yy[previous] !== arcs.yy[head])
      throw new RangeError('Disconnected arcs');
    previous = id < 0 ? start : end;
    if (shell) {
      const step = id < 0 ? -1 : 1;
      const x0 = xx[first];
      const y0 = yy[first];
      for (let k = head; k !== previous; k += step) {
        const x = xx[k + step] - x0;
        const y = yy[k + step] - y0;
        area += dx * y - dy * x;
        dx = x;
        dy = y;
      }
    }
    vertices += arcs.nn[arc] - 1;
  }
  if (
    polygon &&
    (vertices < 4 || arcs.xx[first] !== arcs.xx[previous] || arcs.yy[first] !== arcs.yy[previous])
  )
    throw new RangeError('Polygon must be closed');
  if (shell && (!Number.isFinite(area) || area >= 0))
    throw new RangeError('Invalid exterior ring orientation');
}

function checkPaths(
  shapes: PathShapes,
  arcs: ArcCollection | undefined,
  rows: number,
  polygon: boolean,
): void {
  const { featureOffsets, partOffsets, arcIds } = shapes;
  if (!(arcIds instanceof Int32Array)) throw new TypeError('Expected signed arc references');
  checkOffsets(featureOffsets, rows, partOffsets.length - 1, false);
  checkOffsets(partOffsets, partOffsets.length - 1, arcIds.length, true);
  if (!arcIds.length) return;
  if (!arcs) throw new RangeError('Missing arc collection');
  for (let row = 0; row < rows; row++) validatePathRow(shapes, arcs, row, polygon);
}

/** For validated path offsets and references whose arc coordinates have changed. */
export function validatePathRow(
  shapes: PathShapes,
  arcs: ArcCollection,
  row: number,
  polygon: boolean,
): void {
  const first = shapes.featureOffsets[row];
  const last = shapes.featureOffsets[row + 1];
  const shell = polygon && last === first + 1;
  for (let part = first; part < last; part++) checkPart(shapes, arcs, part, polygon, shell);
  if (polygon && last - first > 1) {
    const rings = [];
    for (let part = first; part < last; part++) rings.push(readPart(arcs, shapes, part));
    groupRings(rings);
  }
}

function checkFieldValue(field: FieldSchema, value: unknown): void {
  if (value === null || value === undefined) {
    if (field.nullable === false) throw new RangeError(`Missing required field ${field.name}`);
    return;
  }
  let valid = true;
  switch (field.type) {
    case 'string':
      valid =
        typeof value === 'string' && (field.length === undefined || value.length <= field.length);
      break;
    case 'boolean':
      valid = typeof value === 'boolean';
      break;
    case 'int16':
    case 'int32': {
      const limit = field.type === 'int16' ? 32768 : 2147483648;
      valid =
        typeof value === 'number' && Number.isInteger(value) && value >= -limit && value < limit;
      break;
    }
    case 'int64':
    case 'decimal': {
      if (typeof value === 'number' && !Number.isSafeInteger(value))
        throw new RangeError('Lossy numeric value');
      valid =
        (typeof value === 'bigint' || typeof value === 'string' || typeof value === 'number') &&
        /^-?\d+(?:\.\d+)?$/.test(String(value));
      if (valid) {
        const [whole, fraction = ''] = String(value).replace(/^-/, '').split('.');
        if (field.type === 'int64')
          valid =
            !fraction && BigInt(String(value)) >= -(1n << 63n) && BigInt(String(value)) < 1n << 63n;
        else
          valid =
            (field.scale === undefined || fraction.length <= field.scale) &&
            (field.precision === undefined ||
              whole.replace(/^0+/, '').length + (field.scale ?? fraction.length) <=
                field.precision);
      }
      break;
    }
    case 'float32':
    case 'float64':
      valid = typeof value === 'number' && Number.isFinite(value);
      break;
    case 'binary':
      valid = isBinary(value);
      break;
    case 'timestamp':
    case 'date':
    case 'time':
      valid = isDate(value) || typeof value === 'string';
      break;
    case 'json':
    case 'unknown':
      break;
    default:
      throw new TypeError('Unsupported field type');
  }
  if (!valid) throw new TypeError(`Invalid field ${field.name}`);
}

const supportedFields: ReadonlySet<FieldSchema['type']> = new Set([
  'boolean',
  'int16',
  'int32',
  'int64',
  'float32',
  'float64',
  'decimal',
  'string',
  'date',
  'time',
  'timestamp',
  'binary',
  'json',
  'unknown',
]);

export function validateFields(
  fields: readonly FieldSchema[],
  rows: readonly Record<string, unknown>[],
): void {
  const names = new Set<string>();
  let optional: Map<string, FieldSchema> | undefined;
  for (const field of fields) {
    if (typeof field.name !== 'string' || !field.name || names.has(field.name))
      throw new RangeError('Invalid or duplicate field name');
    if (
      !supportedFields.has(field.type) ||
      (field.nullable !== undefined && typeof field.nullable !== 'boolean')
    )
      throw new TypeError('Invalid field schema');
    if (field.metadata !== undefined) {
      const annotations = field.metadata;
      if (!annotations || typeof annotations !== 'object')
        throw new TypeError('Expected a field annotation table');
      const prototype: unknown = Object.getPrototypeOf(annotations);
      if (
        (prototype !== null && prototype !== Object.prototype) ||
        Object.values(annotations).some((value) => typeof value !== 'string')
      )
        throw new TypeError('Expected string field annotations');
    }
    names.add(field.name);
    for (const n of [field.length, field.precision, field.scale])
      if (n !== undefined && (!Number.isSafeInteger(n) || n < 0))
        throw new RangeError('Invalid field dimensions');
    if (
      field.scale !== undefined &&
      (field.precision === undefined || field.scale > field.precision)
    )
      throw new RangeError('Invalid scale');
    if (field.defaultValue !== undefined) checkFieldValue(field, field.defaultValue);
    if (field.nullable !== false && fields.length > 8) {
      (optional ??= new Map()).set(field.name, field);
      continue;
    }
    for (const row of rows)
      checkFieldValue(field, Object.hasOwn(row, field.name) ? row[field.name] : undefined);
  }
  // Wide tables can have a different optional field on every row.
  if (optional)
    for (const row of rows) {
      for (const name of Object.getOwnPropertyNames(row)) {
        const field = optional.get(name);
        if (field) checkFieldValue(field, row[name]);
      }
    }
}

export function validateDataLayer(layer: DataLayer, arcs?: ArcCollection): void {
  if (!layer.id || !layer.sourceId || !layer.name || layer.layout !== 'XY')
    throw new TypeError('Invalid layer identity or unsupported layout');
  const count = layer.featureIds.length;
  for (let i = 0; i < count; i++) {
    if (layer.featureIds[i] !== i) {
      indexFeatureIds(layer.featureIds);
      break;
    }
  }
  const records = layer.data?.getRecords() ?? [];
  if (layer.data && (layer.data.size() !== count || records.length !== count))
    throw new RangeError('Record and feature counts differ');
  if (layer.fields) validateFields(layer.fields, records);
  validateLayerGeometry(layer, arcs);
}

export function validateLayerGeometry(layer: DataLayer, arcs?: ArcCollection): void {
  const count = layer.featureIds.length;
  switch (layer.geometry_type) {
    case 'table':
      if (layer.shapes !== null) throw new RangeError('Table has geometry');
      break;
    case 'point':
      checkCoordinates(layer.shapes.xx, layer.shapes.yy);
      checkOffsets(layer.shapes.featureOffsets, count, layer.shapes.xx.length, false);
      break;
    case 'polyline':
    case 'polygon':
      checkPaths(layer.shapes, arcs, count, layer.geometry_type === 'polygon');
      break;
    default:
      throw new TypeError('Unknown geometry type');
  }
}

function validateLayers(dataset: VectorDataset): void {
  if (dataset.kind !== 'vector' || !dataset.id || !dataset.name || !dataset.info)
    throw new TypeError('Invalid dataset header');
  const ids = new Set<string>();
  for (const layer of dataset.layers) {
    if (ids.has(layer.id)) throw new RangeError('Duplicate layer ID');
    ids.add(layer.id);
    validateDataLayer(layer, dataset.arcs);
  }
}

export function validateVectorDataset(dataset: VectorDataset): void {
  if (dataset.arcs) validateArcs(dataset.arcs);
  validateLayers(dataset);
}

export function assembleTopology(
  dataset: Omit<VectorDataset, 'arcs'>,
  { nn, xx, yy }: Pick<ArcCollection, 'nn' | 'xx' | 'yy'>,
): VectorDataset {
  const result = { ...dataset, arcs: createArcCollection(nn, xx, yy) };
  validateLayers(result);
  return result;
}
