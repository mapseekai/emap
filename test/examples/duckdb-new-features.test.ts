import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import viteConfig from '../../packages/examples/vite.config';

const duckDbExamples = [
  readExample('duckdb-buffer'),
  readExample('duckdb-geoparquet-query'),
  readExample('duckdb-overlay'),
  readExample('duckdb-query'),
  readExample('duckdb-spatial-aggregate-join'),
];
const geoParquetExamples = [readExample('export-formats'), readExample('geoparquet-viewer')];

function readExample(id: string): string {
  return readFileSync(
    resolve(__dirname, `../../packages/examples/examples/${id}/index.html`),
    'utf8',
  );
}

it('registers only the two split distance routes in the Vite build inputs', () => {
  const input = viteConfig.build?.rolldownOptions?.input;
  if (!input || Array.isArray(input) || typeof input === 'string') {
    throw new Error('Expected keyed example build inputs');
  }

  expect(Object.keys(input)).toEqual(
    expect.arrayContaining(['examples/duckdb/relation/spatial-relations/index']),
  );
  expect(Object.keys(input)).not.toContain('examples/duckdb-spatial-ops/index');
});
describe('DuckDB new feature examples', () => {
  it('lets Vite resolve DuckDB and Arrow dependencies', () => {
    for (const html of duckDbExamples) {
      expect(html).toContain("from '/src/duckdb-workbench.ts'");
      expect(html).not.toContain('<script type="importmap">');
      expect(html).not.toContain('Arrow.dom.mjs');
    }
  });

  it('initializes formats and parquet-wasm through the Vite-managed module', () => {
    for (const html of geoParquetExamples) {
      expect(html).toContain('loadExampleArrow');
      expect(html).toContain('emap.setParquetWasm(await emapArrow.initParquetWasm())');
      expect(html).not.toContain('parquet-wasm@');
      expect(html).not.toContain('emap-arrow.js');
    }
  });

  it('binds each DuckDB fixture route to its own native workbench', () => {
    for (const id of [
      'duckdb-toolbox',
      'duckdb-overlay',
      'duckdb-buffer',
      'duckdb-query',
      'duckdb-spatial-aggregate-join',
      'duckdb-geoparquet-query',
    ]) {
      const html = readExample(id);
      expect(html).toContain("mountDuckDbWorkbench('" + id + "')");
      expect(html).not.toContain('TopologySource');
      expect(html).not.toContain('mapop');
    }
  });
});
