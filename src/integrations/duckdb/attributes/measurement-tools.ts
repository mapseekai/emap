import type { MapshaperDataset } from '../../../shared/types/mapshaper-types';
import {
  defineDuckDbTool,
  requireToolInput,
  toolParams,
  type DuckDbToolDefinition,
  type DuckDbToolInput,
} from '../core/tool-definition';
import type { DuckDbRuntime } from '../runtime';
import { ATTRIBUTE_OPERATIONS, runAttribute } from './_shared';
import type { AttributeOptions } from './types';

function defineMeasurementTool<
  const Id extends 'area' | 'length' | 'perimeter' | 'geometryType',
  const Input extends Pick<DuckDbToolInput, 'description' | 'geometry'>,
  const Output extends string,
  const Metadata extends Pick<
    DuckDbToolDefinition,
    'title' | 'description' | 'crs' | 'units' | 'agent'
  >,
>(id: Id, input: Input, outputDescription: Output, metadata: Metadata) {
  return defineDuckDbTool({
    ...metadata,
    id,
    category: 'attributes',
    inputs: [{ ...input, name: 'input', required: true }],
    parameters: [
      {
        name: 'outputColumn',
        description: outputDescription,
        type: 'string',
        default: ATTRIBUTE_OPERATIONS[id].defaultOutputColumn,
      },
    ],
    output: {
      geometry: 'preserve',
      cardinality: 'preserve',
      attributes: 'append',
      mutatesInput: false,
    },
    cost: 'low',
    execute: (context) =>
      runAttribute(
        id,
        requireToolInput(context, 'input'),
        toolParams<AttributeOptions>(context),
        context.runtime,
      ),
  });
}

/**
 * @example
 * const result = await area(polygons, { outputColumn: 'area_m2' });
 */
export function area(
  input: MapshaperDataset,
  options: AttributeOptions = {},
  runtime: DuckDbRuntime | null = null,
): Promise<MapshaperDataset> {
  return runAttribute('area', input, options, runtime);
}
export const areaTool = defineMeasurementTool(
  'area',
  { description: 'Polygon features to measure.', geometry: ['polygon'] },
  'Output area field.',
  {
    title: 'Area',
    description: 'Append geometry area as an attribute.',
    crs: 'projected',
    units: 'dataset',
    agent: {
      summary: 'Calculate polygon area into a new field.',
      whenToUse: ['Measure feature area for analysis or filtering.'],
      keywords: ['area', 'measure area', 'polygon area'],
    },
  },
);

/**
 * @example
 * const result = await length(lines, { outputColumn: 'length_m' });
 */
export function length(
  input: MapshaperDataset,
  options: AttributeOptions = {},
  runtime: DuckDbRuntime | null = null,
): Promise<MapshaperDataset> {
  return runAttribute('length', input, options, runtime);
}
export const lengthTool = defineMeasurementTool(
  'length',
  { description: 'Line or polygon features to measure.', geometry: ['polyline', 'polygon'] },
  'Output length field.',
  {
    title: 'Length',
    description: 'Append geometry length as an attribute.',
    crs: 'projected',
    units: 'dataset',
    agent: {
      summary: 'Calculate geometry length into a new field.',
      whenToUse: ['Measure line length or geometry length for analysis.'],
      keywords: ['length', 'measure length', 'distance'],
    },
  },
);

/**
 * @example
 * const result = await perimeter(polygons, { outputColumn: 'perimeter_m' });
 */
export function perimeter(
  input: MapshaperDataset,
  options: AttributeOptions = {},
  runtime: DuckDbRuntime | null = null,
): Promise<MapshaperDataset> {
  return runAttribute('perimeter', input, options, runtime);
}
export const perimeterTool = defineMeasurementTool(
  'perimeter',
  { description: 'Polygon features to measure.', geometry: ['polygon'] },
  'Output perimeter field.',
  {
    title: 'Perimeter',
    description: 'Append polygon perimeter as an attribute.',
    crs: 'projected',
    units: 'dataset',
    agent: {
      summary: 'Calculate polygon perimeter into a new field.',
      whenToUse: ['Measure polygon boundary length.'],
      keywords: ['perimeter', 'boundary length', 'measure'],
    },
  },
);

/**
 * @example
 * const result = await geometryType(dataset, { outputColumn: 'geometry_type' });
 */
export function geometryType(
  input: MapshaperDataset,
  options: AttributeOptions = {},
  runtime: DuckDbRuntime | null = null,
): Promise<MapshaperDataset> {
  return runAttribute('geometryType', input, options, runtime);
}
export const geometryTypeTool = defineMeasurementTool(
  'geometryType',
  { description: 'Features to inspect.', geometry: ['any'] },
  'Output type field.',
  {
    title: 'Geometry Type',
    description: 'Append the DuckDB geometry type as an attribute.',
    crs: 'any',
    units: 'none',
    agent: {
      summary: 'Add geometry type information to feature attributes.',
      whenToUse: ['Inspect mixed or uncertain geometry datasets.'],
      keywords: ['geometry type', 'type', 'inspect geometry'],
    },
  },
);
