import {
  getDefaultMapshaperAdapter,
  createWgs84CoordinateTransformer,
  projectCrsEqual,
  resolveProjectCrsDefinition,
  normalizeProjectCrsMetadata,
} from '../mapshaper/adapter';
import { bindLayerFields } from '../../domain/source/layer-fields';
import type {
  Coord2,
  GeometryType,
  LayerFieldDefinition,
  MapshaperLayer,
  PathShape,
} from '../../shared/types/mapshaper-types';
import { readGeoPackageGeometry, type GeometrySink } from './binary';
import {
  openGeoPackageSqlite,
  quoteIdentifier,
  readFeatureTables,
  type GeoPackageSqlite,
  type GeoPackageTable,
} from './sqlite';
import {
  assertNotAborted,
  geoPackageLimits,
  type GeoPackageDataset,
  type GeoPackageLimits,
  type GeoPackageTableMetadata,
  type ImportGeoPackageOptions,
} from './types';

const vectorFamilies = [1, 2, 4] as const;
type VectorFamily = (typeof vectorFamilies)[number];
type LayerFamily = VectorFamily | 0;
const families = {
  1: 'point',
  2: 'polyline',
  4: 'polygon',
} as const satisfies Record<VectorFamily, GeometryType>;
function declaredFamily(type: string): LayerFamily {
  if (type.endsWith('POINT')) return 1;
  if (type.endsWith('LINESTRING')) return 2;
  if (type.endsWith('POLYGON')) return 4;
  return 0;
}
const MAX_SAFE_INTEGER = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_INTEGER = BigInt(Number.MIN_SAFE_INTEGER);
function attribute(value: unknown, type: string): unknown {
  if (typeof value === 'bigint') {
    if (type === 'BOOLEAN' && (value === 0n || value === 1n)) return value === 1n;
    return value <= MAX_SAFE_INTEGER && value >= MIN_SAFE_INTEGER
      ? Number(value)
      : value.toString();
  }
  return value;
}
function fieldType(type: string): LayerFieldDefinition['type'] {
  if (type === 'BOOLEAN') return 'boolean';
  if (/INT|REAL|FLOA|DOUB|NUM|DEC/.test(type)) return 'number';
  return 'string';
}
type LayerBuilder = {
  name: string;
  records: Record<string, unknown>[];
  fields: LayerFieldDefinition[];
} & (
  | { family: 1; shapes: Array<number[] | null> }
  | { family: 0 | 2 | 4; shapes: Array<PathShape | null> }
);

type ProjectCoordinates = (x: number, y: number) => readonly [number, number];
type ReportProgress = (phase: 'scan' | 'decode', table: string, processed: number) => Promise<void>;
type FeatureTablePlan = GeoPackageTable & {
  families: number;
  rows: number;
  hasZ: boolean;
  hasM: boolean;
};
interface GeometryCounts {
  vertices: number;
  paths: number;
  points: number;
}
interface GeometryBuffers {
  xx: Float64Array;
  yy: Float64Array;
  nn: Int32Array;
  px: Float64Array;
  py: Float64Array;
}

async function resolveProjectors(
  tables: readonly GeoPackageTable[],
  targetCrs: string | undefined,
) {
  const target = targetCrs ? await resolveProjectCrsDefinition(targetCrs) : undefined;
  const projectors = new Map<string, ProjectCoordinates>();
  for (const table of tables) {
    if (!target || !table.crs) {
      if (!!target !== !!table.crs || table.srs !== tables[0].srs)
        throw new Error(
          `Cannot combine undefined and known/different CRS in ${table.name}; supply sourceCrs and targetCrs`,
        );
      continue;
    }
    const source = await resolveProjectCrsDefinition(table.crs);
    if (projectCrsEqual(source.definition, target.definition)) continue;
    const input = createWgs84CoordinateTransformer(source.definition);
    const output = createWgs84CoordinateTransformer(target.definition);
    projectors.set(table.name, (x, y) => {
      const geographic = input.inverse([x, y]);
      const projected = geographic && output.forward(geographic);
      if (!projected) throw new Error(`Coordinate outside supported CRS domain in ${table.name}`);
      return projected;
    });
  }
  return projectors;
}

async function scanGeometryTables(
  db: GeoPackageSqlite,
  tables: readonly GeoPackageTable[],
  limits: GeoPackageLimits,
  report: ReportProgress,
  signal?: AbortSignal,
): Promise<{ plans: FeatureTablePlan[]; counts: GeometryCounts }> {
  let vertices = 0;
  let paths = 0;
  let points = 0;
  let rows = 0;
  const plans = tables.map((table) => ({
    ...table,
    families: 0,
    rows: 0,
    hasZ: false,
    hasM: false,
  }));
  for (const table of plans) {
    const declared = declaredFamily(table.geometryType);
    for (const [blob] of db.rows(
      `SELECT ${quoteIdentifier(table.column)} FROM ${quoteIdentifier(table.name)} ORDER BY ${table.order}`,
    )) {
      assertNotAborted(signal);
      rows++;
      table.rows++;
      if (rows > limits.maxFeatures) throw new RangeError('GeoPackage feature limit exceeded');
      if (blob !== null) {
        if (!(blob instanceof Uint8Array))
          throw new Error(`Non-binary geometry in ${table.name}, row ${table.rows}`);
        let summary;
        try {
          summary = readGeoPackageGeometry(blob, table.srs, limits.maxGeometryDepth);
        } catch (error) {
          throw new Error(`${table.name}, row ${table.rows}: ${(error as Error).message}`, {
            cause: error,
          });
        }
        if (declared && summary.families & ~declared)
          throw new Error(`Geometry family differs from declared type in ${table.name}`);
        table.families |= summary.families;
        if (summary.hasZ || summary.hasM)
          throw new RangeError(
            'GeoPackage Z/M ordinates require a lossless coordinate layout. Only XY is supported.',
          );
        vertices += summary.vertices;
        paths += summary.paths;
        points += summary.points;
        if (
          (vertices + points) * 16 + paths * 4 > limits.maxDecodedBytes ||
          vertices > 0x7fffffff ||
          paths > 0x7fffffff
        )
          throw new RangeError('GeoPackage decoded coordinate budget exceeded');
      }
      if (rows % 4096 === 0) await report('scan', table.name, rows);
    }
    table.families ||= declared;
    await report('scan', table.name, rows);
  }
  return { plans, counts: { vertices, paths, points } };
}

function createGeometryWriter({ vertices, paths, points }: GeometryCounts, maxDepth: number) {
  const xx = new Float64Array(vertices);
  const yy = new Float64Array(vertices);
  const nn = new Int32Array(paths);
  const px = new Float64Array(points);
  const py = new Float64Array(points);
  let vertex = 0;
  let arc = 0;
  let point = 0;

  return {
    read(blob: Uint8Array, srs: number, project?: ProjectCoordinates) {
      const pointIds: number[] = [];
      const lines: PathShape = [];
      const rings: PathShape = [];
      let start = vertex;
      let polygon = false;
      let hole = false;
      const sink: GeometrySink = {
        point(x, y) {
          if (project) [x, y] = project(x, y);
          px[point] = x;
          py[point] = y;
          pointIds.push(point++);
        },
        startPath(count, isPolygon, isHole) {
          start = vertex;
          polygon = isPolygon;
          hole = isHole;
          nn[arc] = count;
          (polygon ? rings : lines).push([arc++]);
        },
        coordinate(x, y) {
          if (project) [x, y] = project(x, y);
          xx[vertex] = x;
          yy[vertex++] = y;
        },
        endPath() {
          if (!polygon) return;
          let area = 0;
          const originX = xx[start];
          const originY = yy[start];
          for (let i = start + 1; i < vertex; i++)
            area +=
              (xx[i - 1] - originX) * (yy[i] - originY) - (xx[i] - originX) * (yy[i - 1] - originY);
          // mapshaper uses clockwise shells and counter-clockwise holes.
          if ((!hole && area > 0) || (hole && area < 0)) {
            for (let left = start, right = vertex - 1; left < right; left++, right--) {
              [xx[left], xx[right]] = [xx[right], xx[left]];
              [yy[left], yy[right]] = [yy[right], yy[left]];
            }
          }
        },
      };
      const { families } = readGeoPackageGeometry(blob, srs, maxDepth, sink);
      return { families, pointIds, lines, rings };
    },
    finish(): GeometryBuffers {
      if (vertex !== vertices || arc !== paths || point !== points)
        throw new Error('GeoPackage geometry changed between count and decode');
      return { xx, yy, nn, px, py };
    },
  };
}

function readAttributes(
  values: readonly unknown[],
  columns: GeoPackageTable['columns'],
  geometryIndex: number,
) {
  const record: Record<string, unknown> = {};
  columns.forEach((column, index) => {
    if (index === geometryIndex) return;
    const value = attribute(values[index], column.type);
    // Only __proto__ invokes an inherited setter on an ordinary record.
    // Keep plain editable records and preserve the reserved field safely.
    if (column.name === '__proto__')
      Object.defineProperty(record, column.name, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    else record[column.name] = value;
  });
  return record;
}

async function decodeFeatureTables(
  db: GeoPackageSqlite,
  plans: readonly FeatureTablePlan[],
  projectors: ReadonlyMap<string, ProjectCoordinates>,
  writer: ReturnType<typeof createGeometryWriter>,
  report: ReportProgress,
  signal?: AbortSignal,
) {
  let decoded = 0;
  const builders: LayerBuilder[] = [];
  const usedNames = new Set(plans.map((table) => table.name));
  const metadata: GeoPackageTableMetadata[] = [];
  for (const table of plans) {
    const attributes = table.columns.filter((column) => column.name !== table.column);
    const fields = attributes.map((column) => ({
      name: column.name,
      type: fieldType(column.type),
    }));
    const active = vectorFamilies.filter((family) => table.families & family);
    const groups = new Map<LayerFamily, LayerBuilder>();
    const makeLayer = (family: LayerFamily): LayerBuilder => {
      const suffix = family === 0 ? 'null' : families[family];
      const mixed = active.length > 1;
      let name = mixed ? `${table.name}__${suffix}` : table.name;
      if (mixed) {
        const base = name;
        let index = 2;
        while (usedNames.has(name)) name = `${base}_${index++}`;
      }
      usedNames.add(name);
      const builder: LayerBuilder = {
        name,
        family,
        shapes: [],
        records: [],
        fields: fields.map((field) => ({ ...field })),
      };
      builders.push(builder);
      groups.set(family, builder);
      return builder;
    };
    const tableFamilies: readonly LayerFamily[] = active.length ? active : [0];
    for (const family of tableFamilies) makeLayer(family);
    const project = projectors.get(table.name);
    const columns = table.columns.map((column) => quoteIdentifier(column.name)).join(', ');
    const geometryIndex = table.columns.findIndex((column) => column.name === table.column);
    let tableRows = 0;
    for (const values of db.rows(
      `SELECT ${columns} FROM ${quoteIdentifier(table.name)} ORDER BY ${table.order}`,
    )) {
      assertNotAborted(signal);
      tableRows++;
      decoded++;
      const record = readAttributes(values, table.columns, geometryIndex);
      const blob = values[geometryIndex];
      if (blob !== null && !(blob instanceof Uint8Array))
        throw new Error(`Non-binary geometry in ${table.name}, row ${tableRows}`);
      const geometry = blob === null ? undefined : writer.read(blob, table.srs, project);
      let rowFamilies = geometry?.families ?? 0;
      if (!rowFamilies && active.length === 1) rowFamilies = active[0];
      const assigned: LayerFamily[] = vectorFamilies.filter((family) => rowFamilies & family);
      if (!assigned.length) assigned.push(0);
      for (const family of assigned) {
        const group = groups.get(family) ?? makeLayer(family);
        if (group.family === 1) {
          const shape = geometry?.pointIds;
          group.shapes.push(shape?.length ? shape : null);
        } else {
          const shape =
            group.family === 2 ? geometry?.lines : group.family === 4 ? geometry?.rings : undefined;
          group.shapes.push(shape?.length ? shape : null);
        }
        group.records.push(
          assigned.length === 1 ? record : Object.fromEntries(Object.entries(record)),
        );
      }
      if (decoded % 4096 === 0) await report('decode', table.name, decoded);
    }
    if (tableRows !== table.rows) throw new Error(`GeoPackage row count changed in ${table.name}`);
    metadata.push({
      table: table.name,
      geometryColumn: table.column,
      declaredType: table.geometryType,
      sourceSrsId: table.srs,
      sourceCrs: table.crs ?? null,
      rows: table.rows,
      outputLayers: [...groups.values()].map((group) => group.name),
      hasZ: table.hasZ,
      hasM: table.hasM,
      columns: table.columns,
    });
    await report('decode', table.name, decoded);
  }
  return { builders, metadata };
}

function assembleGeometry(builders: LayerBuilder[], { xx, yy, nn, px, py }: GeometryBuffers) {
  const adapter = getDefaultMapshaperAdapter();
  const layers: MapshaperLayer[] = builders.map((builder) => {
    const shapes =
      builder.family === 1
        ? builder.shapes.map((shape) => shape?.map((id): Coord2 => [px[id], py[id]]) ?? null)
        : builder.shapes;
    const layer: MapshaperLayer = {
      name: builder.name,
      geometry_type: builder.family === 0 ? undefined : families[builder.family],
      shapes,
      fields: builder.fields,
      data: adapter.createDataTable(builder.records),
    };
    bindLayerFields(layer);
    return layer;
  });
  const arcs = builders.some((builder) => builder.family & 6)
    ? adapter.createArcCollection([])
    : undefined;
  if (arcs) {
    if (!arcs.updateVertexData) throw new Error('Mapshaper cannot load GeoPackage geometry');
    arcs.updateVertexData(nn, xx, yy, null);
  }
  return { layers, ...(arcs ? { arcs } : {}) };
}

/**
 * Read feature tables with SQLite WASM, scan GP/WKB for exact buffer sizes, and
 * write XY directly into TypedArrays. All layers share one ArcCollection and
 * receive one topology build. Raster tables are never decoded or queried.
 *
 * Point coordinates are materialized as tuples only at the final mapshaper
 * boundary, because native mapshaper PointShape is an array of XY tuples.
 */
export async function importGeoPackage(
  content: ArrayBuffer | Uint8Array,
  options: ImportGeoPackageOptions = {},
): Promise<GeoPackageDataset> {
  const bytes = content instanceof Uint8Array ? content : new Uint8Array(content);
  const limits = geoPackageLimits(options);
  if (bytes.byteLength > limits.maxInputBytes)
    throw new RangeError('GeoPackage input byte limit exceeded');
  if (
    bytes.byteLength < 100 ||
    new TextDecoder().decode(bytes.subarray(0, 16)) !== 'SQLite format 3\0'
  )
    throw new Error('Invalid GeoPackage SQLite file header');
  assertNotAborted(options.signal);
  const db = await openGeoPackageSqlite(bytes, options);
  let dataset: GeoPackageDataset;
  // Message tasks yield to the browser without nested setTimeout's minimum delay.
  // One channel belongs to this import and is closed on success/cancellation/error.
  const channel = new MessageChannel();
  let sliceStarted = performance.now();
  try {
    const tables = readFeatureTables(db, options, limits.maxLayers);
    if (!tables.length) throw new Error('GeoPackage contains no selected vector feature tables');
    const targetCrs = options.targetCrs ?? tables[0].crs;
    const projectors = await resolveProjectors(tables, targetCrs);
    const report = async (phase: 'scan' | 'decode', table: string, processed: number) => {
      assertNotAborted(options.signal);
      options.onProgress?.({ phase, table, rows: processed });
      if (performance.now() - sliceStarted >= 8) {
        await new Promise<void>((resolve) => {
          channel.port1.onmessage = () => resolve();
          channel.port2.postMessage(null);
        });
        sliceStarted = performance.now();
      }
      assertNotAborted(options.signal);
    };
    const { plans, counts } = await scanGeometryTables(db, tables, limits, report, options.signal);
    const writer = createGeometryWriter(counts, limits.maxGeometryDepth);
    const { builders, metadata } = await decodeFeatureTables(
      db,
      plans,
      projectors,
      writer,
      report,
      options.signal,
    );
    dataset = {
      ...assembleGeometry(builders, writer.finish()),
      info: {
        input_formats: ['geopackage'],
        ...(targetCrs ? { crs_string: normalizeProjectCrsMetadata(targetCrs) ?? targetCrs } : {}),
        geopackage: {
          tables: metadata,
          dimensions: 'xy',
          integerEncoding: 'safe-number-or-decimal-string',
        },
      },
    };
  } finally {
    channel.port1.close();
    channel.port2.close();
    db.close();
  }
  assertNotAborted(options.signal);
  if (dataset.arcs && !options.noTopology) {
    options.onProgress?.({
      phase: 'topology',
      rows: dataset.layers.reduce((total, layer) => total + (layer.shapes?.length ?? 0), 0),
    });
    assertNotAborted(options.signal);
    getDefaultMapshaperAdapter().buildTopology(dataset);
  }
  assertNotAborted(options.signal);
  return dataset;
}
