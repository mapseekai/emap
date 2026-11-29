import { DataType, type Table } from 'apache-arrow';
import {
  ARROW_EXTENSION_METADATA,
  ARROW_EXTENSION_NAME,
  encodingFromExtensionName,
  parseGeoMetadata,
  projjsonToCrsString,
  type GeoEncoding,
} from './geoparquet-metadata';

/** Resolved geometry column of an Arrow table. */
export interface GeometryColumnInfo {
  fieldIndex: number;
  name: string;
  encoding: GeoEncoding;
  /** emap crs_string ('EPSG:nnnn') or null when unknown/unset. */
  crsString: string | null;
  /** The geometry metadata specified an unknown or unrecognized CRS. */
  crsUnknown?: true;
}

const GEOMETRY_NAME_HINTS = ['geometry', 'geom', 'wkb_geometry', 'wkb'];
const GEOMETRY_LIST_DEPTH = {
  point: 0,
  linestring: 1,
  multipoint: 1,
  polygon: 2,
  multilinestring: 2,
  multipolygon: 3,
} satisfies Record<Exclude<GeoEncoding, 'WKB'>, number>;

/**
 * Locate the geometry column. Detection precedence:
 * 1. GeoParquet `geo` schema metadata (`primary_column` + per-column encoding)
 * 2. A field whose `ARROW:extension:name` starts with `geoarrow.`
 * 3. Heuristic: a Binary-typed column named geometry/geom/wkb_geometry/wkb —
 *    the shape DuckDB's `ST_AsWKB(...)` results arrive in.
 *
 * `geometryColumn` (when supplied) overrides the column *name* but encoding
 * detection still runs against that field.
 */
export function detectGeometryColumn(
  table: Table,
  geometryColumn?: string,
): GeometryColumnInfo | null {
  const fields = table.schema.fields;
  const geo = parseGeoMetadata(table.schema.metadata);

  const findIndex = (name: string) => fields.findIndex((f) => f.name === name);

  if (geometryColumn) {
    const idx = findIndex(geometryColumn);
    if (idx === -1) {
      throw new Error(`Geometry column '${geometryColumn}' not found in table`);
    }
    return describeField(table, idx, geo?.columns[geometryColumn]);
  }

  if (geo) {
    const idx = findIndex(geo.primary_column);
    if (idx !== -1) {
      return describeField(table, idx, geo.columns[geo.primary_column]);
    }
  }

  for (let i = 0; i < fields.length; i++) {
    const extName = fields[i].metadata.get(ARROW_EXTENSION_NAME);
    if (extName?.startsWith('geoarrow.')) {
      return describeField(table, i, undefined);
    }
  }

  for (const hint of GEOMETRY_NAME_HINTS) {
    const idx = fields.findIndex((f) => f.name.toLowerCase() === hint);
    if (idx !== -1 && isVariableBinary(fields[idx].type)) {
      return {
        fieldIndex: idx,
        name: fields[idx].name,
        encoding: 'WKB',
        crsString: null,
      };
    }
  }

  return null;
}

function isVariableBinary(type: unknown): boolean {
  return DataType.isBinary(type) || DataType.isLargeBinary(type);
}

function storedValueType(type: unknown): unknown {
  return DataType.isDictionary(type) ? type.dictionary : type;
}

function isNumericCoordinate(type: unknown): boolean {
  const valueType = storedValueType(type);
  return DataType.isFloat(valueType) || DataType.isInt(valueType);
}

function matchesGeometryEncoding(type: unknown, encoding: GeoEncoding): boolean {
  let valueType = storedValueType(type);
  if (DataType.isNull(valueType)) return true;
  if (encoding === 'WKB') {
    return isVariableBinary(valueType) || DataType.isFixedSizeBinary(valueType);
  }
  for (let depth = GEOMETRY_LIST_DEPTH[encoding]; depth > 0; depth--) {
    if (!DataType.isList(valueType) && !DataType.isFixedSizeList(valueType)) return false;
    valueType = storedValueType(valueType.valueType);
  }
  if (DataType.isFixedSizeList(valueType)) {
    return valueType.listSize >= 2 && isNumericCoordinate(valueType.valueType);
  }
  if (DataType.isList(valueType)) return isNumericCoordinate(valueType.valueType);
  if (!DataType.isStruct(valueType)) return false;
  const { children } = valueType;
  return ['x', 'y'].every((axis) => {
    const field = children.find((child) => child.name === axis);
    return field !== undefined && isNumericCoordinate(field.type);
  });
}

function describeField(
  table: Table,
  idx: number,
  geoColumn: { encoding?: unknown; crs?: unknown } | undefined,
): GeometryColumnInfo {
  const field = table.schema.fields[idx];

  let encoding: GeoEncoding | null = null;
  const declaredEncoding = geoColumn?.encoding;
  if (declaredEncoding !== undefined) {
    if (
      declaredEncoding === 'WKB' ||
      declaredEncoding === 'point' ||
      declaredEncoding === 'linestring' ||
      declaredEncoding === 'polygon' ||
      declaredEncoding === 'multipoint' ||
      declaredEncoding === 'multilinestring' ||
      declaredEncoding === 'multipolygon'
    ) {
      encoding = declaredEncoding;
    } else {
      throw new Error(
        `Unsupported geometry encoding '${String(declaredEncoding)}' for column '${field.name}'`,
      );
    }
  }
  if (!encoding) {
    const extName = field.metadata.get(ARROW_EXTENSION_NAME);
    encoding = encodingFromExtensionName(extName);
    if (!encoding && extName?.startsWith('geoarrow.')) {
      throw new Error(`Unsupported GeoArrow extension '${extName}' for column '${field.name}'`);
    }
  }
  if (!encoding && isVariableBinary(field.type)) {
    encoding = 'WKB';
  }
  if (!encoding) {
    throw new Error(
      `Cannot determine geometry encoding for column '${field.name}' ` +
        `(no geo metadata, no geoarrow extension type, not a Binary column)`,
    );
  }
  if (!matchesGeometryEncoding(field.type, encoding)) {
    throw new Error(
      `Invalid Arrow storage type '${field.type}' for '${encoding}' geometry column '${field.name}'`,
    );
  }

  const crs = geoColumn ? geoColumn.crs : readExtensionCrs(field.metadata);
  const crsString = geoColumn || crs !== undefined ? projjsonToCrsString(crs) : null;
  return {
    fieldIndex: idx,
    name: field.name,
    encoding,
    crsString,
    ...(crs !== undefined && crsString === null ? { crsUnknown: true } : {}),
  };
}

function readExtensionCrs(metadata: ReadonlyMap<string, string>): unknown {
  const raw = metadata.get(ARROW_EXTENSION_METADATA);
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && 'crs' in parsed) return parsed.crs;
  } catch {
    // Malformed optional extension metadata leaves the CRS unset.
  }
  return undefined;
}
