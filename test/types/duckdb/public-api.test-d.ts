import {
  type DuckDbToolId,
  type DuckDbRuntime,
  type DuckDbVectorQuery,
  type DuckDbVectorOptions,
  runDuckDbTool,
  openDuckDbVectorQuery,
} from '../../../src/integrations/duckdb/index';
import type { VectorDataset } from '../../../src/runtime/plugins/data/io';

const knownTools: DuckDbToolId[] = [
  'buffer',
  'x',
  'isValid',
  'repairGeometry',
  'spatialSummaryJoin',
];
const idsAreNotWidened: string extends DuckDbToolId ? true : false = false;
// @ts-expect-error Unknown tools must not satisfy the public ID type.
const unknownTool: DuckDbToolId = 'not-a-real-tool';

declare const runtime: DuckDbRuntime;
declare const dataset: VectorDataset;
declare const options: DuckDbVectorOptions;
const result: Promise<VectorDataset> = runDuckDbTool(runtime, 'attributeFilter', {
  inputs: { input: dataset },
  params: { sql: 'SELECT * FROM input' },
});
const file: Promise<DuckDbVectorQuery> = openDuckDbVectorQuery(runtime, new Uint8Array(0));
// @ts-expect-error A source ID alone does not grant access to an input dataset.
runDuckDbTool(runtime, 'buffer', { inputs: { input: 'roads' } });
// @ts-expect-error Publishing a result is the responsibility of the caller.
runDuckDbTool(runtime, 'area', { ...options, output: { sourceId: 'published' } });
// @ts-expect-error An input dictionary is required.
runDuckDbTool(runtime, 'area', { params: {} });
void [knownTools, idsAreNotWidened, unknownTool, result, file];
