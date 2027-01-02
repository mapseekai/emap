import type { VectorDataset } from '../../domain/data/dataset';
import { duckDbToolbox as registry } from './toolbox';
import { vectorInputs } from './core/vector-inputs';
import type { DuckDbToolMetadata, DuckDbToolCategory } from './core/metadata';
import { runDuckDbTool, type DuckDbVectorOptions } from './vector';
import type { DuckDbRuntime } from './runtime';

/** Canonical IDs in declaration order. Aliases are resolved by the toolbox. */
export const duckDbToolIds = Object.freeze(registry.tools.map((tool) => tool.id));
export type DuckDbToolId = (typeof duckDbToolIds)[number];

export interface DuckDbToolExecutionContext extends DuckDbVectorOptions {
  readonly runtime: DuckDbRuntime;
}

/** Native tool metadata and detached vector results. */
export interface DuckDbToolDefinition extends DuckDbToolMetadata {
  readonly id: DuckDbToolId;
  validate(options: DuckDbVectorOptions): Readonly<Record<string, unknown>>;
  execute(context: DuckDbToolExecutionContext): Promise<VectorDataset>;
}

const tools: readonly DuckDbToolDefinition[] = registry.tools.map((tool) => ({
  ...tool,
  validate({ inputs, params, signal }: DuckDbVectorOptions) {
    signal?.throwIfAborted();
    return tool.validate({ inputs: vectorInputs(tool, inputs), params, signal });
  },
  execute({ runtime, ...options }: DuckDbToolExecutionContext) {
    return runDuckDbTool(runtime, tool.id, options);
  },
}));
const byId = new Map<string, DuckDbToolDefinition>(tools.map((tool) => [tool.id, tool]));
function get(id: string) {
  const definition = registry.get(id);
  return definition && byId.get(definition.id);
}
function requireTool(id: string) {
  const tool = get(id);
  if (!tool) throw new Error('Unknown DuckDB tool ' + id);
  return tool;
}

/** Tool discovery and execution on native vector layers. */
export const duckDbToolbox = {
  tools,
  get,
  require: requireTool,
  list: (category?: DuckDbToolCategory) =>
    registry.list(category).map((tool) => byId.get(tool.id)!),
  search: (query: string, category?: DuckDbToolCategory) =>
    registry.search(query, category).map((tool) => byId.get(tool.id)!),
  validate: (id: string, options: DuckDbVectorOptions) => requireTool(id).validate(options),
  execute: async (id: string, context: DuckDbToolExecutionContext) =>
    requireTool(id).execute(context),
};
