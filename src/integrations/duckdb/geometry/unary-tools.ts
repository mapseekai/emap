import type { MapshaperDataset } from '../../../shared/types/mapshaper-types';
import { runUnaryGeometryTool } from '../core/runners/geometry';
import {
  defineDuckDbTool,
  requireToolInput,
  type DuckDbToolDefinition,
  type DuckDbToolInput,
} from '../core/tool-definition';
import type { DuckDbRuntime } from '../runtime';
import type { GeometryOptions } from './types';

const operations = {
  centroid: { id: 'centroid', duckDbFunction: 'ST_Centroid' },
  envelope: { id: 'envelope', duckDbFunction: 'ST_Envelope' },
  convexHull: { id: 'convexHull', duckDbFunction: 'ST_ConvexHull' },
  boundary: { id: 'boundary', duckDbFunction: 'ST_Boundary' },
};

function runUnary(
  id: keyof typeof operations,
  input: MapshaperDataset,
  options: GeometryOptions,
  runtime: DuckDbRuntime | null = null,
): Promise<MapshaperDataset> {
  return runUnaryGeometryTool(input, options, operations[id], runtime);
}

function defineUnaryTool<
  const Id extends keyof typeof operations,
  const Geometry extends DuckDbToolInput['geometry'],
  const Metadata extends Pick<DuckDbToolDefinition, 'title' | 'description' | 'agent'>,
>(id: Id, geometry: Geometry, metadata: Metadata) {
  return defineDuckDbTool({
    ...metadata,
    id,
    category: 'geometry',
    inputs: [{ name: 'input', description: 'Input features.', required: true, geometry }],
    parameters: [],
    crs: 'any',
    units: 'none',
    output: {
      geometry: 'derived',
      cardinality: 'preserve',
      attributes: 'preserve',
      mutatesInput: false,
    },
    cost: 'low',
  })((context) =>
    runUnary(id, requireToolInput(context, 'input'), context.params, context.runtime),
  );
}

/**
 * @example
 * const result = await centroid(polygons, { outputLayer: 'centroids' }, runtime);
 * @see {@link duckdb!createDuckDbRuntimeFromJsDelivr | Create and close a caller-owned runtime}
 */
export function centroid(
  input: MapshaperDataset,
  options: GeometryOptions = {},
  runtime: DuckDbRuntime | null = null,
): Promise<MapshaperDataset> {
  return runUnary('centroid', input, options, runtime);
}
export const centroidTool = defineUnaryTool('centroid', ['any'], {
  title: 'Centroid',
  description: 'Create centroid points for input geometries.',
  agent: {
    summary: 'Create one centroid point per feature.',
    whenToUse: ['Represent features by center points.'],
    keywords: ['centroid', 'center point'],
  },
});

/**
 * @example
 * const result = await envelope(dataset, { outputLayer: 'envelopes' }, runtime);
 * @see {@link duckdb!createDuckDbRuntimeFromJsDelivr | Create and close a caller-owned runtime}
 */
export function envelope(
  input: MapshaperDataset,
  options: GeometryOptions = {},
  runtime: DuckDbRuntime | null = null,
): Promise<MapshaperDataset> {
  return runUnary('envelope', input, options, runtime);
}
export const envelopeTool = defineUnaryTool('envelope', ['any'], {
  title: 'Envelope',
  description: 'Create bounding rectangles for input geometries.',
  agent: {
    summary: 'Create axis-aligned bounding rectangles.',
    whenToUse: ['Approximate features by bounding boxes.'],
    keywords: ['envelope', 'bounding box', 'bbox'],
  },
});

/**
 * @example
 * const result = await convexHull(dataset, { outputLayer: 'hulls' }, runtime);
 * @see {@link duckdb!createDuckDbRuntimeFromJsDelivr | Create and close a caller-owned runtime}
 */
export function convexHull(
  input: MapshaperDataset,
  options: GeometryOptions = {},
  runtime: DuckDbRuntime | null = null,
): Promise<MapshaperDataset> {
  return runUnary('convexHull', input, options, runtime);
}
export const convexHullTool = defineUnaryTool('convexHull', ['any'], {
  title: 'Convex Hull',
  description: 'Create the convex hull of each input geometry.',
  agent: {
    summary: 'Wrap each feature in the smallest convex polygon.',
    whenToUse: ['Generalize irregular geometry to a convex footprint.'],
    keywords: ['convex hull', 'hull', 'footprint'],
  },
});

/**
 * @example
 * const result = await boundary(polygons, { outputLayer: 'boundaries' }, runtime);
 * @see {@link duckdb!createDuckDbRuntimeFromJsDelivr | Create and close a caller-owned runtime}
 */
export function boundary(
  input: MapshaperDataset,
  options: GeometryOptions = {},
  runtime: DuckDbRuntime | null = null,
): Promise<MapshaperDataset> {
  return runUnary('boundary', input, options, runtime);
}
export const boundaryTool = defineUnaryTool('boundary', ['polyline', 'polygon'], {
  title: 'Boundary',
  description: 'Extract geometry boundaries.',
  agent: {
    summary: 'Extract the boundary of each geometry.',
    whenToUse: [
      'Convert polygon shells to lines.',
      'Extract endpoints/boundaries where supported.',
    ],
    keywords: ['boundary', 'outline', 'edge'],
  },
});
