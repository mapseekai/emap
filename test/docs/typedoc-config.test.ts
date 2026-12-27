import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { JSONOutput, TypeDocOptions } from 'typedoc';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../..');
const config = JSON.parse(readFileSync(resolve(root, 'typedoc.json'), 'utf8'));

describe('TypeDoc configuration', () => {
  it('emits declarations for every documented public entry point', () => {
    const build = JSON.parse(readFileSync(resolve(process.cwd(), 'tsconfig.build.json'), 'utf8'));
    expect(build.include).toEqual(expect.arrayContaining(config.entryPoints));
  });
  it('builds every supported public entry point and excludes @internal declarations', () => {
    expect(config.entryPoints).toEqual([
      'src/index.ts',
      'src/integrations/arrow/index.ts',
      'src/integrations/duckdb/index.ts',
      'src/runtime/context/index.ts',
      'src/runtime/services/index.ts',
      'src/runtime/providers/index.ts',
      'src/runtime/plugins/index.ts',
      'src/runtime/presets/index.ts',
      'src/runtime/ai/index.ts',
      'src/integrations/maplibre/index.ts',
      'src/integrations/geopackage/index.ts',
      'src/integrations/geotiff/index.ts',
    ]);
    expect(config.excludeInternal).toBe(true);
    expect(config.treatWarningsAsErrors).toBe(true);
    expect(config.plugin).toEqual(['./scripts/typedoc-hide-internals.mjs']);
  });

  it('preserves public summaries and runnable examples while hiding map host members', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'emap-typedoc-'));
    const entryPoint = 'src/engine/map/map.ts';
    const map = join(fixture, entryPoint);
    try {
      mkdirSync(dirname(map), { recursive: true });
      writeFileSync(
        map,
        [
          '/** Selects features by their `_featureId` attribute. */',
          'export class Emap {',
          '  _hostProperty = 0;',
          '  _hostMethod(): void {}',
          '}',
        ].join('\n'),
      );
      writeFileSync(join(fixture, 'tsconfig.json'), JSON.stringify({ files: [entryPoint] }));
      writeFileSync(join(fixture, 'example.md'), '---\napi: Emap\nexamples: box-select\n---\n');
      const options: TypeDocOptions = {
        entryPoints: [entryPoint],
        basePath: '.',
        plugin: [resolve(root, config.plugin[0])],
        outputs: [{ name: 'json', path: 'reflections.json' }],
      };
      writeFileSync(join(fixture, 'typedoc.json'), JSON.stringify(options));

      const result = spawnSync(
        process.execPath,
        [resolve(root, 'node_modules/typedoc/bin/typedoc')],
        {
          cwd: fixture,
          encoding: 'utf8',
          timeout: 15_000,
          env: { ...process.env, EMAP_DOCS_DIR: fixture },
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);

      const project: JSONOutput.ProjectReflection = JSON.parse(
        readFileSync(join(fixture, 'reflections.json'), 'utf8'),
      );
      const emap = project.children?.find((reflection) => reflection.name === 'Emap');
      expect(emap?.children?.map((member) => member.name)).toEqual(['constructor']);
      expect(emap?.comment?.blockTags).toContainEqual({
        tag: '@example',
        content: [{ kind: 'text', text: 'Runnable examples: box-select.' }],
      });
      expect(emap?.comment?.summary).toContainEqual({ kind: 'code', text: '`_featureId`' });
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }, 20_000);

  it('keeps intentionallyNotExported entries unique', () => {
    expect(config.intentionallyNotExported).toEqual([...new Set(config.intentionallyNotExported)]);
  });
});
