import { makeTable, Table, Binary, vectorFromArray } from 'apache-arrow';
import type { ComputeBackend, ComputeRequest } from '../../domain/compute/contract';
import { queryBounds, rangeQuery } from '../../domain/compute/contract';
import type { DataLayer, FeatureId, VectorDataset } from '../../domain/data/dataset';
import { createDataTable } from '../../domain/data/table';
import { validateVectorDataset } from '../../domain/data/validate';
import { readPart, groupRings } from '../../domain/data/geometry';
import { WkbWriter } from '../arrow/wkb';
import { createCRSService } from '../../domain/geo/crs/crs';

import { quoteIdentifier, runPipeline } from './core/pipeline';
import type { DuckDbRuntime } from './runtime';

/** A single point feature per observation and a polygon layer in the same projected storage CRS. */
export interface DuckDbAnalysisOptions {
  layerId: string;
  field: string;
  minimum: number;
  distance: number;
  mask: VectorDataset;
  maskLayerId: string;
  signal?: AbortSignal;
}

/** Transport sizes exclude allocator capacity and temporary GEOS storage inside the worker. */
export interface DuckDbAnalysisMetrics {
  inputBytes: number;
  resultBytes: number;
  projectedBytes: number;
  preparationMs: number;
  firstOutputMs: number;
  wallMs: number;
}

function analysisLayers(input: VectorDataset, options: DuckDbAnalysisOptions) {
  const points = new Map(input.layers.map((layer) => [layer.id, layer])).get(options.layerId);
  const mask = new Map(options.mask.layers.map((layer) => [layer.id, layer])).get(
    options.maskLayerId,
  );
  if (
    points?.geometry_type !== 'point' ||
    !points.data ||
    mask?.geometry_type !== 'polygon' ||
    !options.mask.arcs
  )
    throw new Error('Expected attributed points and polygon mask');
  if (points.layout !== 'XY' || mask.layout !== 'XY') throw new Error('Only XY can be buffered');
  if (typeof options.field !== 'string' || !points.data.getFields().includes(options.field))
    throw new Error('Expected an existing numeric field');
  if (
    !Number.isFinite(options.minimum) ||
    !Number.isFinite(options.distance) ||
    options.distance <= 0
  )
    throw new Error('Expected finite minimum and positive distance');
  const crs = input.info.crs;
  const service = createCRSService();
  if (
    !crs ||
    !service.isProjected(crs) ||
    !options.mask.info.crs ||
    !service.equals(crs, options.mask.info.crs)
  )
    throw new Error('Expected matching projected coordinate systems');
  return { points, mask };
}

function maskColumns(dataset: VectorDataset, layer: DataLayer) {
  if (layer.geometry_type !== 'polygon' || !dataset.arcs) throw new Error('Missing polygon arcs');
  const writer = new WkbWriter();
  const { featureOffsets } = layer.shapes;
  for (let row = 0; row < layer.featureIds.length; row++) {
    const rings = [];
    let count = 0;
    for (let part = featureOffsets[row]; part < featureOffsets[row + 1]; part++) {
      const ring = readPart(dataset.arcs, layer.shapes, part);
      rings.push(ring);
      count += ring.length;
    }
    const x = new Float64Array(count);
    const y = new Float64Array(count);
    let cursor = 0;
    const polygons = groupRings(rings).map((polygon) =>
      polygon.map((ring) => {
        const start = cursor;
        for (const point of ring) {
          x[cursor] = point[0];
          y[cursor++] = point[1];
        }
        return [start, cursor] as const;
      }),
    );
    writer.writePolygons(x, y, polygons);
    writer.endRow();
  }
  const { bytes, valueOffsets } = writer.finish();
  const geometry = Array.from({ length: layer.featureIds.length }, (_, i) =>
    bytes.subarray(valueOffsets[i], valueOffsets[i + 1]),
  );
  return new Table({
    geometry: vectorFromArray(geometry, new Binary()),
    row_index: makeTable({
      row_index: Uint32Array.from({ length: geometry.length }, (_, i) => i),
    }).getChild('row_index')!,
  });
}

function pointColumns(layer: DataLayer) {
  if (layer.geometry_type !== 'point') throw new Error('Expected a point layer');
  const { xx, yy, featureOffsets } = layer.shapes;
  const rows = new Uint32Array(xx.length);
  for (let row = 0; row < layer.featureIds.length; ++row)
    rows.fill(row, featureOffsets[row], featureOffsets[row + 1]);
  return { x: xx, y: yy, row_index: rows };
}

function resultRows(table: Table, layer: DataLayer) {
  const indices = table.getChild('row_index');
  if (!indices) throw new Error('Missing source row index');
  const ids: FeatureId[] = [];
  let last = -1;
  for (let row = 0; row < table.numRows; row++) {
    const index: unknown = indices.get(row);
    if (
      typeof index !== 'number' ||
      !Number.isSafeInteger(index) ||
      index <= last ||
      index >= layer.featureIds.length
    )
      throw new Error('Duplicate, unordered or unknown source row');
    ids.push(layer.featureIds[index]!);
    last = index;
  }
  return ids;
}

/** Filters projected attributes, buffers, dissolves, intersects and measures in one SQL statement. */
export async function runDuckDbAnalysis(
  runtime: DuckDbRuntime,
  input: VectorDataset,
  options: DuckDbAnalysisOptions,
) {
  const started = performance.now();
  options.signal?.throwIfAborted();
  const { points, mask } = analysisLayers(input, options);
  const { xx, yy, featureOffsets } = points.shapes;
  const { distance, minimum } = options;
  let coordinateScale = 0;
  const values = new Float64Array(points.featureIds.length);
  for (let row = 0; row < values.length; row++) {
    if (featureOffsets[row] !== row || featureOffsets[row + 1] !== row + 1)
      throw new Error('Buffer analysis requires exactly one point per feature');
    const value = points.data!.getRecordAt(row)[options.field];
    if (typeof value !== 'number' || !Number.isFinite(value))
      throw new Error('Expected a finite numeric field at row ' + row);
    if (!Number.isFinite(xx[row]) || !Number.isFinite(yy[row]))
      throw new Error('Expected finite point coordinates at row ' + row);
    coordinateScale = Math.max(coordinateScale, Math.abs(xx[row]), Math.abs(yy[row]));
    values[row] = value;
  }
  const observations = makeTable({ x: xx, y: yy, score: values });
  const boundaries = maskColumns(options.mask, mask);
  const preparationMs = performance.now() - started;
  // Equal-radius XY buffers can share a constant ring. At low relative precision
  // vertex offsets can collapse after translation, so let GEOS buffer at each site.
  const buffer =
    coordinateScale * Math.sqrt(Number.EPSILON) < distance
      ? `ST_Translate(ST_Buffer(ST_Point(0,0), ${distance}),x,y)`
      : `ST_Buffer(ST_Point(x,y), ${distance})`;
  let firstOutputMs = 0;
  let resultBytes = 0;
  const dataset = await runPipeline<VectorDataset>({
    label: 'buffer-summary',
    runtime,
    signal: options.signal,
    inputs: [
      { table: observations, prefix: 'observations' },
      { table: boundaries, prefix: 'boundaries' },
    ],
    buildSql: ([source, target]) => `WITH selected AS (
       SELECT x,y FROM ${quoteIdentifier(source)} WHERE score >= ${minimum}
    ), buffered AS (
       SELECT ${buffer} AS geom FROM selected
    ), dissolved AS (
       SELECT ST_Union_Agg(geom) AS coverage FROM buffered
    ), clipped AS (
       SELECT row_index, ST_Intersection(ST_GeomFromWKB(geometry),coverage) AS shape
       FROM ${quoteIdentifier(target)}, dissolved
       WHERE coverage IS NOT NULL AND geometry IS NOT NULL
       -- Keep the empty-shape filter above the projection so GEOS clips each row once.
       OFFSET 0
    )
    SELECT row_index, ST_Area(shape) AS area FROM clipped
    WHERE NOT ST_IsEmpty(shape) ORDER BY row_index`,
    convertResult(table) {
      firstOutputMs = performance.now() - started;
      resultBytes = table.batches.reduce((n, b) => n + b.data.byteLength, 0);
      const ids = resultRows(table, mask);
      const areas = table.getChild('area');
      const rows = ids.map((_, i) => {
        const area: unknown = areas?.get(i);
        if (typeof area !== 'number' || !Number.isFinite(area) || area < 0)
          throw new Error('Invalid calculated area');
        return { area };
      });
      const id = options.mask.id + '/buffer-summary';
      const output: VectorDataset = {
        kind: 'vector',
        id,
        name: 'Buffer coverage',
        info: { crs: structuredClone(input.info.crs) },
        layers: [
          {
            id: mask.id + '/area',
            sourceId: id,
            name: 'Coverage area',
            layout: 'XY',
            geometry_type: 'table',
            shapes: null,
            featureIds: ids,
            fields: [{ name: 'area', type: 'float64', nullable: false }],
            data: createDataTable(rows),
            metadata: {
              inputId: input.id,
              inputLayer: points.id,
              maskId: options.mask.id,
              maskLayer: mask.id,
            },
          },
        ],
      };
      validateVectorDataset(output);
      return output;
    },
  });
  const metrics: DuckDbAnalysisMetrics = {
    inputBytes: [observations, boundaries].reduce(
      (n, table) => n + table.batches.reduce((sum, batch) => sum + batch.data.byteLength, 0),
      0,
    ),
    resultBytes,
    projectedBytes: values.byteLength,
    preparationMs,
    firstOutputMs,
    wallMs: performance.now() - started,
  };
  return { dataset, metrics };
}

function analysisOptions(request: ComputeRequest): DuckDbAnalysisOptions {
  const { field, minimum, distance, maskLayerId } = request.params ?? {};
  if (
    typeof field !== 'string' ||
    typeof minimum !== 'number' ||
    typeof distance !== 'number' ||
    typeof maskLayerId !== 'string' ||
    !request.mask
  )
    throw new Error('Expected field, minimum, distance, mask and maskLayerId');
  return {
    field,
    minimum,
    distance,
    maskLayerId,
    mask: request.mask,
    layerId: request.layerId,
    signal: request.signal,
  };
}

/** Staging outside the registry's snapshot copy: Arrow row indices, IPC payloads, and one
 * result per source row. Repeated polygon references each expand into the WKB column. */
function stagingBytes(request: ComputeRequest, layer: DataLayer) {
  if (layer.geometry_type !== 'point') throw new Error('Expected a point layer');
  const rows = layer.featureIds.length;
  if (request.operation === 'range') return 4096 + 24 * layer.shapes.xx.length + rows * 8;
  const { mask, maskLayerId } = analysisOptions(request);
  const boundaries = mask.layers.find((candidate) => candidate.id === maskLayerId);
  if (boundaries?.geometry_type !== 'polygon' || !mask.arcs)
    throw new Error('Expected a polygon mask');
  let bytes = 8192 + rows * 32 + boundaries.featureIds.length * 48;
  for (const ref of boundaries.shapes.arcIds) bytes += 48 * mask.arcs.nn[ref < 0 ? ~ref : ref];
  return bytes;
}

/** The caller owns the runtime. Each execution owns its connection and temporary relations. */
export function createDuckDbBackend(
  getRuntime: () => Promise<DuckDbRuntime>,
  memory?: { claim(owner: 'message', bytes: number): () => void },
): ComputeBackend {
  return {
    id: 'duckdb',
    capabilities: [
      { ...rangeQuery, location: 'worker', conversion: 'arrow' },
      {
        operation: 'buffer-summary',
        version: 1,
        semantics: 'projected-buffer-union-mask-area',
        geometry: ['point'],
        precision: 'float64',
        topology: 'rebuild',
        location: 'worker',
        conversion: 'arrow',
        validate(request) {
          analysisLayers(request.input, analysisOptions(request));
        },
      },
    ],
    async execute(request, layer) {
      const release = memory?.claim('message', stagingBytes(request, layer));
      try {
        const runtime = await getRuntime();
        request.signal?.throwIfAborted();
        if (request.operation === 'buffer-summary') {
          const { dataset } = await runDuckDbAnalysis(
            runtime,
            request.input,
            analysisOptions(request),
          );
          return { kind: 'dataset', dataset };
        }
        const [xmin, ymin, xmax, ymax] = queryBounds(request);
        const ids = await runPipeline({
          label: 'range',
          runtime,
          requiresSpatial: false,
          signal: request.signal,
          inputs: [{ prefix: 'positions', table: makeTable(pointColumns(layer)) }],
          buildSql: ([points]) =>
            `SELECT DISTINCT row_index FROM ${quoteIdentifier(points)} WHERE x BETWEEN ${xmin} AND ${xmax} AND y BETWEEN ${ymin} AND ${ymax} ORDER BY row_index`,
          convertResult: (table) => resultRows(table, layer),
        });
        return { kind: 'ids', ids };
      } finally {
        release?.();
      }
    },
  };
}
