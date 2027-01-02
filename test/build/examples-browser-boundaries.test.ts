import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { upstreamBrowserBuiltinsPlugin } from '../../packages/examples/build/upstream-browser-builtins-plugin';

const root = process.cwd();

describe('examples browser build boundaries', () => {
  it('guards Node-only branches only for upstream GeoPackage SQL.js wrappers', () => {
    const plugin = upstreamBrowserBuiltinsPlugin();
    const adapter = '/repo/node_modules/@ngageoint/geopackage/dist/lib/db/sqljsAdapter.js';
    const sqlWasm = '/repo/node_modules/rtree-sql.js/dist/sql-wasm.js';

    expect(plugin.resolveId('fs', adapter)).toBe('\0emap-browser-upstream-builtin:fs');
    expect(plugin.resolveId('crypto', sqlWasm)).toBe('\0emap-browser-upstream-builtin:crypto');
    expect(plugin.resolveId('fs', '/repo/src/application.ts')).toBeNull();
    const shimId = plugin.resolveId('path', sqlWasm);
    if (shimId === null) throw new Error('Missing path shim ID');
    const shim = plugin.load(shimId);
    expect(shim).toContain('Node-only fallback');
    expect(shim).not.toMatch(/node:(?:fs|http|path|crypto)/);
  });
  it('has no unresolved root stylesheet references in authored examples', () => {
    for (const relative of [
      'packages/examples/examples/getting-started/vector-file/index.html',
      'packages/examples/examples/export-formats/index.html',
    ]) {
      expect(readFileSync(resolve(root, relative), 'utf8')).not.toContain('href="/style.css"');
    }
  });

  it('requires MapLibre and non-empty eMAP Worker files at the artifact gate', () => {
    const fixture = mkdtempSync(resolve(tmpdir(), 'emap-example-artifacts-'));
    const dist = resolve(fixture, 'packages/examples/dist');
    const script = resolve(root, 'scripts/check-example-artifacts.mjs');
    const check = () =>
      spawnSync(process.execPath, [script, '--root', fixture], { encoding: 'utf8' });

    try {
      expect(check()).toMatchObject({ status: 1, stderr: expect.stringContaining('ENOENT') });
      const assets = resolve(dist, 'assets');
      mkdirSync(assets, { recursive: true });
      writeFileSync(resolve(assets, 'maplibre-gl-123.js'), 'new URL("./maplibre-gl-worker.mjs")');
      expect(check()).toMatchObject({
        status: 1,
        stderr: expect.stringContaining('maplibre-gl-worker.mjs'),
      });
      writeFileSync(resolve(assets, 'maplibre-gl-worker.mjs'), 'self.onmessage = () => {};');
      writeFileSync(resolve(dist, 'emap.js'), 'new URL("./maplibre-gl-worker.mjs")');
      expect(check()).toMatchObject({
        status: 1,
        stderr: expect.stringContaining('maplibre-gl-worker.mjs'),
      });
      writeFileSync(
        resolve(dist, 'maplibre-gl-worker.mjs'),
        'import {} from "./maplibre-gl-shared.mjs"',
      );
      expect(check()).toMatchObject({
        status: 1,
        stderr: expect.stringContaining('maplibre-gl-shared.mjs'),
      });
      writeFileSync(resolve(dist, 'maplibre-gl-worker.mjs'), '');
      expect(check()).toMatchObject({
        status: 1,
        stderr: expect.stringContaining('maplibre-gl-worker.mjs is empty'),
      });
      writeFileSync(resolve(dist, 'maplibre-gl-worker.mjs'), 'self.onmessage = () => {};');
      expect(check()).toMatchObject({
        status: 1,
        stderr: expect.stringContaining('emap-worker.js'),
      });

      const workers = [
        'emap-worker.js',
        'emap-geometry-worker.js',
        'emap-geotiff-worker.js',
        'emap-geopackage-worker.js',
      ];
      for (const name of workers) writeFileSync(resolve(dist, name), 'self.onmessage = () => {};');
      expect(check()).toMatchObject({ status: 0, stderr: '' });

      for (const name of workers) {
        const file = resolve(dist, name);
        writeFileSync(file, '');
        expect(check()).toMatchObject({ status: 1, stderr: expect.stringContaining(name) });
        writeFileSync(file, 'self.onmessage = () => {};');
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('marks the packaged sibling GeoTIFF worker as an intentional runtime URL', () => {
    const source = readFileSync(resolve(root, 'src/integrations/geotiff/source.ts'), 'utf8');
    expect(source).toContain(
      "new URL(/* @vite-ignore */ './emap-geotiff-worker.js', import.meta.url)",
    );
  });
});
