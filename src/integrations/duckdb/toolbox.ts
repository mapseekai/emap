import type {
  DuckDbToolCategory,
  DuckDbToolDefinition,
  DuckDbToolExecutionContext,
} from './core/tool-definition';
import {
  clipTool,
  intersectTool,
  differenceTool,
  unionTool,
  symmetricDifferenceTool,
} from './overlay';
import { bufferTool, nearTool, nearestTool } from './proximity';
import { dissolveTool, collectTool } from './aggregate';
import { attributeJoinTool, spatialJoinTool, spatialSummaryJoinTool } from './join';
import {
  centroidTool,
  envelopeTool,
  convexHullTool,
  boundaryTool,
  simplifyTool,
  simplifyPreserveTopologyTool,
  densifyTool,
  multipartToSinglepartTool,
  extractVerticesTool,
} from './geometry';
import { pointToLineTool, lineToPolygonTool, polygonToLineTool } from './transform';
import { attributeFilterTool, spatialFilterTool, spatialRelationTool } from './selection';
import { mergeTool, appendTool, reprojectTool, repairGeometryTool } from './data-management';
import {
  areaTool,
  lengthTool,
  perimeterTool,
  geometryTypeTool,
  isValidTool,
  isEmptyTool,
  isSimpleTool,
  xTool,
  yTool,
  centroidXTool,
  centroidYTool,
} from './attributes';

const TOOLS = [
  clipTool,
  intersectTool,
  differenceTool,
  unionTool,
  symmetricDifferenceTool,
  bufferTool,
  nearTool,
  nearestTool,
  dissolveTool,
  collectTool,
  attributeJoinTool,
  spatialJoinTool,
  spatialSummaryJoinTool,
  centroidTool,
  envelopeTool,
  convexHullTool,
  boundaryTool,
  simplifyTool,
  simplifyPreserveTopologyTool,
  densifyTool,
  multipartToSinglepartTool,
  extractVerticesTool,
  pointToLineTool,
  lineToPolygonTool,
  polygonToLineTool,
  attributeFilterTool,
  spatialFilterTool,
  spatialRelationTool,
  mergeTool,
  appendTool,
  reprojectTool,
  repairGeometryTool,
  areaTool,
  lengthTool,
  perimeterTool,
  geometryTypeTool,
  isValidTool,
  isEmptyTool,
  isSimpleTool,
  xTool,
  yTool,
  centroidXTool,
  centroidYTool,
] as const satisfies readonly DuckDbToolDefinition[];

const TOOL_BY_ID = new Map<string, DuckDbToolDefinition>();
for (const tool of TOOLS as readonly DuckDbToolDefinition[]) {
  TOOL_BY_ID.set(tool.id, tool);
  for (const alias of tool.aliases ?? []) TOOL_BY_ID.set(alias, tool);
}

function listTools(category?: DuckDbToolCategory): readonly DuckDbToolDefinition[] {
  return category ? TOOLS.filter((tool) => tool.category === category) : TOOLS;
}

function getTool(idOrAlias: string): DuckDbToolDefinition | undefined {
  return TOOL_BY_ID.get(idOrAlias);
}

function requireTool(idOrAlias: string): DuckDbToolDefinition {
  const tool = getTool(idOrAlias);
  if (!tool) throw new Error(`Unknown DuckDB processing tool '${idOrAlias}'`);
  return tool;
}

function searchTools(
  query: string,
  category?: DuckDbToolCategory,
): readonly DuckDbToolDefinition[] {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const tools = listTools(category);
  if (terms.length === 0) return tools;
  return tools
    .map((tool) => {
      const haystack = [
        tool.id,
        tool.title,
        tool.description,
        ...(tool.aliases ?? []),
        ...tool.agent.keywords,
        ...tool.agent.whenToUse,
        ...(tool.agent.avoidWhen ?? []),
        ...(tool.agent.examples ?? []),
      ]
        .join(' ')
        .toLowerCase();
      const score = terms.reduce((sum, term) => sum + (haystack.includes(term) ? 1 : 0), 0);
      return { tool, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.tool.id.localeCompare(b.tool.id))
    .map((entry) => entry.tool);
}

async function executeTool(idOrAlias: string, context: DuckDbToolExecutionContext) {
  context.signal?.throwIfAborted();
  const tool = requireTool(idOrAlias);
  const result = await tool.execute(context);
  context.signal?.throwIfAborted();
  return result;
}

/**
 * Canonical Agent/UI/workflow entry point for DuckDB processing tools.
 *
 * @example
 * const candidates = duckDbToolbox.search('count points polygon');
 * const result = await duckDbToolbox.execute('buffer', {
 *   inputs: { input: dataset },
 *   params: { distance: 10 },
 * });
 */
export const duckDbToolbox = {
  tools: TOOLS,
  list: listTools,
  get: getTool,
  require: requireTool,
  search: searchTools,
  validate(idOrAlias: string, context: DuckDbToolExecutionContext) {
    context.signal?.throwIfAborted();
    return requireTool(idOrAlias).validate(context);
  },
  execute: executeTool,
} as const;
