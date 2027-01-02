import {
  getDuckDbSpatialOperationDefinition,
  spatialRequest,
  type DuckDbSpatialOperation,
} from '../../packages/examples/src/duckdb-spatial-example';
import { pageRequest } from '../../packages/examples/src/duckdb-workbench';
// @vitest-environment jsdom
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { duckDbToolbox } from '../../src/integrations/duckdb/toolbox';

const examplesRoot = resolve(__dirname, '../../packages/examples/examples');
function collectExampleHtmls(dir: string, prefix = ''): Map<string, string> {
  const result = new Map<string, string>();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      for (const [id, html] of collectExampleHtmls(
        resolve(dir, entry.name),
        `${prefix}${entry.name}/`,
      )) {
        result.set(id, html);
      }
    } else if (entry.name === 'index.html') {
      result.set(prefix.replace(/\/$/, ''), readFileSync(resolve(dir, entry.name), 'utf8'));
    }
  }
  return result;
}

const exampleHtmls = collectExampleHtmls(examplesRoot);
const mountedOperations = new Set<string>();
for (const html of exampleHtmls.values()) {
  if (!html.includes('mountDuckDbSpatialExample(')) continue;
  for (const match of html.matchAll(/operation:\s*'(\w+)'/g)) mountedOperations.add(match[1]!);
  const operationOptions =
    html.match(/<select\b[^>]*\bid=["']spatial-operation["'][^>]*>([\s\S]*?)<\/select>/)?.[1] ?? '';
  for (const match of operationOptions.matchAll(/<option\b[^>]*\bvalue=["'](\w+)["']/g))
    mountedOperations.add(match[1]!);
}

describe('DuckDB example coverage', () => {
  it('resolves every registered tool through its mounted page and active controls', () => {
    const covered = new Set<string>();
    for (const op of mountedOperations) {
      const definition = getDuckDbSpatialOperationDefinition(op as DuckDbSpatialOperation);
      covered.add(spatialRequest(definition, {}).tool);
    }
    for (const route of [
      'duckdb-overlay',
      'duckdb-buffer',
      'duckdb-query',
      'duckdb-spatial-aggregate-join',
    ]) {
      const html = exampleHtmls.get(route)!;
      expect(html).toContain("mountDuckDbWorkbench('" + route + "')");
      document.body.innerHTML = html;
      const operations = document.querySelector<HTMLSelectElement>('#operation');
      if (operations) {
        for (const option of Array.from(operations.options)) {
          operations.value = option.value;
          covered.add(pageRequest(route).tool);
        }
      } else covered.add(pageRequest(route).tool);
    }
    expect([...covered].sort()).toEqual(duckDbToolbox.tools.map((t) => t.id).sort());
  });
});
