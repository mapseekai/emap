import type { MapshaperDataset } from '../../../shared/types/mapshaper-types';
import type { DuckDbRuntime } from '../runtime';
import { DuckDbOperationError } from '../errors';

/**
 * @example
 * const category: DuckDbToolCategory = 'overlay';
 */
export type DuckDbToolCategory =
  | 'overlay'
  | 'proximity'
  | 'aggregate'
  | 'join'
  | 'geometry'
  | 'transform'
  | 'selection'
  | 'dataManagement'
  | 'attributes';

export type DuckDbGeometryKind = 'point' | 'polyline' | 'polygon' | 'any';
export type DuckDbCrsRequirement = 'any' | 'known' | 'projected';
export type DuckDbToolCost = 'low' | 'medium' | 'high';
export type DuckDbParameterType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'enum'
  | 'string[]'
  | 'object[]';

/**
 * @example
 * const property: DuckDbToolObjectProperty = { name: 'field', description: 'Field name', type: 'string' };
 */
export interface DuckDbToolObjectProperty {
  name: string;
  description: string;
  type: Exclude<DuckDbParameterType, 'string[]' | 'object[]'>;
  required?: boolean;
  enumValues?: readonly string[];
}

/**
 * @example
 * const input: DuckDbToolInput = { name: 'input', description: 'Input dataset', required: true, geometry: ['any'] };
 */
export interface DuckDbToolInput {
  name: string;
  description: string;
  required: boolean;
  geometry: readonly DuckDbGeometryKind[];
  minCount?: number;
  maxCount?: number;
}

/**
 * @example
 * const parameter: DuckDbToolParameter = { name: 'distance', description: 'Distance', type: 'number', required: true };
 */
export interface DuckDbToolParameter {
  name: string;
  description: string;
  type: DuckDbParameterType;
  required?: boolean;
  default?: unknown;
  enumValues?: readonly string[];
  minimum?: number;
  exclusiveMinimum?: number;
  minItems?: number;
  itemProperties?: readonly DuckDbToolObjectProperty[];
}

/**
 * @example
 * const output: DuckDbToolOutput = { geometry: 'derived', cardinality: 'preserve', attributes: 'preserve', mutatesInput: false };
 */
export interface DuckDbToolOutput {
  geometry: 'preserve' | 'derived' | 'none';
  cardinality: 'preserve' | 'filter' | 'expand' | 'aggregate' | 'variable';
  attributes: 'preserve' | 'append' | 'replace' | 'merge';
  mutatesInput: false;
}

/**
 * @example
 * const agent: DuckDbAgentMetadata = { summary: 'Create buffers', whenToUse: ['Distance analysis'], keywords: ['buffer'] };
 */
export interface DuckDbAgentMetadata {
  summary: string;
  whenToUse: readonly string[];
  avoidWhen?: readonly string[];
  keywords: readonly string[];
  examples?: readonly string[];
}

/**
 * @example
 * const context: DuckDbToolExecutionContext = { inputs: { input: dataset }, params: { distance: 10 } };
 */
export interface DuckDbToolExecutionContext {
  inputs: Readonly<Record<string, MapshaperDataset>>;
  params?: Readonly<Record<string, unknown>>;
  runtime?: DuckDbRuntime | null;
  signal?: AbortSignal;
}

/**
 * @example
 * const tool: DuckDbToolDefinition = duckDbToolbox.require('buffer');
 */
export interface DuckDbToolDefinition<TResult = MapshaperDataset> {
  id: string;
  category: DuckDbToolCategory;
  title: string;
  description: string;
  aliases?: readonly string[];
  inputs: readonly DuckDbToolInput[];
  parameters: readonly DuckDbToolParameter[];
  crs: DuckDbCrsRequirement;
  units?: 'dataset' | 'meters-or-dataset' | 'none';
  output: DuckDbToolOutput;
  cost: DuckDbToolCost;
  agent: DuckDbAgentMetadata;
  execute(context: DuckDbToolExecutionContext): Promise<TResult>;
}

type ToolMetadata = Omit<DuckDbToolDefinition, 'execute'>;
type DeclaredParameter = DuckDbToolParameter | DuckDbToolObjectProperty;

interface ScalarParameterValues {
  string: string;
  number: number;
  boolean: boolean;
  'string[]': string[];
}

type ParameterValue<Parameter extends DeclaredParameter> = Parameter extends {
  type: 'enum';
  enumValues: readonly (infer Choice extends string)[];
}
  ? Choice
  : Parameter extends {
        type: 'object[]';
        itemProperties: readonly (infer Field extends DuckDbToolObjectProperty)[];
      }
    ? ParameterValues<Field>[]
    : Parameter['type'] extends keyof ScalarParameterValues
      ? ScalarParameterValues[Parameter['type']]
      : never;

type ParameterValues<Parameter extends DeclaredParameter> = {
  [Field in Parameter as Field extends { required: true }
    ? Field['name']
    : never]: ParameterValue<Field>;
} & {
  [Field in Parameter as Field extends { required: true }
    ? never
    : Field['name']]?: ParameterValue<Field>;
};

type ToolOptions<Parameters extends readonly DuckDbToolParameter[]> = ParameterValues<
  Parameters[number]
> & { signal?: AbortSignal };

type ValidatedToolContext<Parameters extends readonly DuckDbToolParameter[]> = Omit<
  DuckDbToolExecutionContext,
  'params'
> & { params: ToolOptions<Parameters> };

export function defineDuckDbTool<const Tool extends ToolMetadata>(tool: Tool) {
  return (
    execute: (context: ValidatedToolContext<Tool['parameters']>) => Promise<MapshaperDataset>,
  ): Tool & { readonly execute: DuckDbToolDefinition['execute'] } => ({
    ...tool,
    async execute(context) {
      context.signal?.throwIfAborted();
      const params = normalizeToolOptions(tool, context);
      const result = await execute({ ...context, params });
      context.signal?.throwIfAborted();
      return result;
    },
  });
}

export function requireToolInput(
  context: Pick<DuckDbToolExecutionContext, 'inputs'>,
  name: string,
): MapshaperDataset {
  const dataset = context.inputs[name];
  if (!dataset) throw new Error(`DuckDB tool input '${name}' is required`);
  return dataset;
}

function validationError(toolId: string, field: string, message: string): DuckDbOperationError {
  return new DuckDbOperationError('validation', `DuckDB tool '${toolId}' ${message}`, { field });
}

function validateParameter(
  toolId: string,
  value: unknown,
  parameter: DuckDbToolParameter,
  field = parameter.name,
): void {
  if (value === undefined) {
    if (parameter.required) throw validationError(toolId, field, `${field} is required`);
    return;
  }
  switch (parameter.type) {
    case 'string':
      if (typeof value !== 'string') {
        throw validationError(toolId, field, `${field} must be a string`);
      }
      break;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw validationError(toolId, field, `${field} must be a finite number`);
      }
      if (parameter.minimum !== undefined && value < parameter.minimum) {
        throw validationError(toolId, field, `${field} must be >= ${parameter.minimum}`);
      }
      if (parameter.exclusiveMinimum !== undefined && value <= parameter.exclusiveMinimum) {
        throw validationError(toolId, field, `${field} must be > ${parameter.exclusiveMinimum}`);
      }
      break;
    case 'boolean':
      if (typeof value !== 'boolean') {
        throw validationError(toolId, field, `${field} must be a boolean`);
      }
      break;
    case 'enum':
      if (typeof value !== 'string' || !parameter.enumValues?.includes(value)) {
        throw validationError(
          toolId,
          field,
          `${field} must be one of ${parameter.enumValues?.join(', ') ?? ''}`,
        );
      }
      break;
    case 'string[]':
    case 'object[]': {
      const strings = parameter.type === 'string[]';
      if (!Array.isArray(value) || (strings && value.some((entry) => typeof entry !== 'string'))) {
        throw validationError(
          toolId,
          field,
          `${field} must be an array of ${strings ? 'strings' : 'objects'}`,
        );
      }
      if (parameter.minItems !== undefined && value.length < parameter.minItems) {
        throw validationError(
          toolId,
          field,
          `${field} must contain at least ${parameter.minItems} item(s)`,
        );
      }
      if (strings) break;
      const properties = parameter.itemProperties ?? [];
      const knownProperties = new Set(properties.map((property) => property.name));
      value.forEach((entry: unknown, index) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          throw validationError(
            toolId,
            `${field}[${index}]`,
            `${field}[${index}] must be an object`,
          );
        }
        const record = entry as Record<string, unknown>;
        for (const name of Object.keys(record)) {
          if (!knownProperties.has(name)) {
            throw validationError(
              toolId,
              `${field}[${index}].${name}`,
              `${field}[${index}].${name} is not supported`,
            );
          }
        }
        for (const property of properties) {
          validateParameter(
            toolId,
            record[property.name],
            property,
            `${field}[${index}].${property.name}`,
          );
        }
      });
      break;
    }
  }
}

function normalizeToolOptions<Tool extends ToolMetadata>(
  tool: Tool,
  context: DuckDbToolExecutionContext,
): ToolOptions<Tool['parameters']> {
  for (const input of tool.inputs) {
    if (input.required && !context.inputs[input.name]) {
      throw validationError(tool.id, input.name, `input '${input.name}' is required`);
    }
  }
  const params: Record<string, unknown> = { ...(context.params ?? {}) };
  const known = new Set(tool.parameters.map((parameter) => parameter.name));
  for (const name of Object.keys(params)) {
    if (!known.has(name)) {
      throw validationError(tool.id, name, `parameter '${name}' is not supported`);
    }
  }
  for (const parameter of tool.parameters) {
    if (params[parameter.name] === undefined && parameter.default !== undefined) {
      params[parameter.name] = parameter.default;
    }
    validateParameter(tool.id, params[parameter.name], parameter);
  }
  if (context.signal) params.signal = context.signal;
  return params as ToolOptions<Tool['parameters']>;
}
