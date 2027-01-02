import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

describe('published declaration graph', () => {
  let folder: string;
  function write(name: string, body: string) {
    const path = join(folder, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
  function prune() {
    return execFileSync(process.execPath, [resolve('scripts/prune-declarations.mjs')], {
      cwd: folder,
      encoding: 'utf8',
      stdio: 'pipe',
    });
  }
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'emap-declarations-'));
    write(
      'package.json',
      JSON.stringify({
        types: 'dist/index.d.ts',
        exports: {
          '.': { types: './dist/index.d.ts', import: './dist/sdk.mjs' },
          './contracts': { types: './dist/contracts.d.ts' },
          './style.css': { types: './dist/style.css.d.ts', default: './dist/emap.css' },
          './dist/loader.js': './dist/loader.js',
        },
        typesVersions: { '*': { fallback: ['dist/fallback.d.ts'] } },
      }),
    );
    write('dist/index.d.ts', "export type { Source } from './source.js';");
    write('dist/source.d.ts', 'export interface Source {id: string}');
    write('dist/contracts.d.ts', "export type Layer = import('./layer').Layer;");
    write('dist/layer.d.ts', "import './side'; export type Layer = string;");
    write('dist/side.d.ts', "/// <reference path='./env.d.ts'/>\nexport {};");
    write('dist/env.d.ts', 'export interface HostOptions{}');
    write('dist/style.css.d.ts', 'export {};');
    write('dist/loader.d.ts', 'export {};');
    write('dist/loader.js', 'self.onmessage = () => undefined;');
    write('dist/fallback.d.ts', 'export {};');
    write(
      'dist/internals/overrides.d.ts',
      "import type { Extra } from './extra'; declare module 'cordis' { interface Context { custom: Extra } }",
    );
    write('dist/internals/extra.d.ts', 'export type Extra=number;');
    write('dist/globals.d.ts', 'declare global { interface Window { demo: string } } export {};');
    write('dist/ambient.d.ts', "declare module 'asset:theme' { const name:string; }");
    write('dist/private/old-map.d.ts', 'export class Bridge {}');
    write('dist/private/old-map.d.ts.map', '{}');
    write('dist/private/old-map.js', 'export class Bridge {}');
    write('dist/private/worker.wasm', 'wasm');
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));
  it('follows public types and augmentations, keeping JS files, workers, and assets intact', () => {
    expect(prune()).toContain('removed 1 unreachable');
    expect(existsSync(join(folder, 'dist/private/old-map.d.ts'))).toBe(false);
    expect(existsSync(join(folder, 'dist/private/old-map.d.ts.map'))).toBe(false);
    for (const name of [
      'layer.d.ts',
      'env.d.ts',
      'source.d.ts',
      'style.css.d.ts',
      'loader.d.ts',
      'loader.js',
      'fallback.d.ts',
      'ambient.d.ts',
      'globals.d.ts',
      'internals/extra.d.ts',
      'private/worker.wasm',
      'private/old-map.js',
    ]) {
      expect(readFileSync(join(folder, 'dist', name), 'utf8'), name).not.toBe('');
    }
    expect(prune()).toContain('removed 0 unreachable');
  });
  it('refuses a broken public graph before deleting any files', () => {
    write('dist/layer.d.ts', "export type { Something } from './missing';");
    expect(prune).toThrow(/Unresolved declaration import/);
    expect(existsSync(join(folder, 'dist/private/old-map.d.ts'))).toBe(true);
  });
});
