/** @module duckdb */
export { DuckDbOperationError } from './errors';
export type { DuckDbOperationErrorKind } from './errors';
export {
  closeDuckDbRuntime,
  quoteSqlString,
  createDuckDbRuntimeFromJsDelivr,
} from './runtime';
export type {
  DuckDbConnection,
  DuckDbRuntime,
  DuckDbWasmModule,
  DuckDbWasmWorkerBundle,
  DuckDbWasmConnectionLike,
  DuckDbWasmBundles,
  DuckDbWasmLogger,
  DuckDbWasmDatabaseLike,
  DuckDbSpatialExtensionUrls,
  CreateDuckDbRuntimeOptions,
} from './runtime';
export { validateDuckDbSelectSql } from './core/query-sql';
export type {
  ValidateDuckDbSelectSqlOptions,
  ValidatedDuckDbSelectSql,
  ValidatedDuckDbSelectSqlWithRowId,
  ValidatedDuckDbSelectSqlWithoutRowId,
} from './core/query-sql';
export type { DuckDbGeoParquetQueryOptions } from './geoparquet/options';

export { duckDbToolbox, duckDbToolIds } from './registry';
export type { DuckDbToolDefinition, DuckDbToolExecutionContext } from './registry';
export type { DuckDbToolId } from './registry';
export type {
  DuckDbToolMetadata,
  DuckDbToolInput,
  DuckDbToolParameter,
  DuckDbToolObjectProperty,
  DuckDbToolOutput,
  DuckDbAgentMetadata,
  DuckDbToolCategory,
  DuckDbToolCost,
  DuckDbCrsRequirement,
  DuckDbGeometryKind,
  DuckDbParameterType,
} from './core/metadata';

export { DuckDbRuntimeScope } from './runtime-scope';
export type { DuckDbRuntimeOptions } from './runtime-scope';
export { duckDbPlugin } from './plugin';
export type { DuckDbProcessing } from './plugin';

export { createDuckDbBackend, runDuckDbAnalysis } from './compute';
export type { DuckDbAnalysisOptions, DuckDbAnalysisMetrics } from './compute';

export { runDuckDbTool, openDuckDbVectorQuery } from './vector';
export type { DuckDbVectorOptions, DuckDbVectorQuery } from './vector';

export type { DuckDbPendingQueryBindings, DuckDbPendingQueryConnection } from './pending-query';
