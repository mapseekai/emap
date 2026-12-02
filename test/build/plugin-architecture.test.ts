import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it('checks authored boundaries without treating ordinary layer arrays as datasets', () => {
  const root = mkdtempSync(join(tmpdir(), 'emap-architecture-'));
  const script = resolve('scripts/check-plugin-architecture.mjs');
  const write = (file: string, source: string) => {
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, source);
  };
  const run = () => spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });

  try {
    write('package.json', JSON.stringify({ dependencies: { cordis: '4.0.0-rc.10' } }));
    write(
      'tsconfig.browser.json',
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          verbatimModuleSyntax: true,
          paths: { '@/*': ['./src/*'] },
        },
        include: ['src'],
      }),
    );
    write('src/index.ts', "export { findLayer } from './engine/lookup';");
    write('src/domain/source/format-registry.ts', 'export {};');
    write('src/runtime/services/controls.ts', 'export type ControlContext = { layer: string };');
    write(
      'src/ui/control.ts',
      `
      import type { ControlContext } from '../runtime/services/controls';
      export type Control = ControlContext;
      const layers = [{ id: 'roads' }];
      export const layer = layers.find((layer) => layer.id === 'roads');
    `,
    );
    write('src/integrations/duckdb/runtime.ts', 'export {};');
    write('src/runtime/services/capabilities.ts', 'export interface InputSchema {}');
    write(
      'src/integrations/duckdb/capabilities.ts',
      "import type { InputSchema } from '../../runtime/services/capabilities'; export type Schema = InputSchema;",
    );
    write(
      'src/integrations/duckdb/schema-export.ts',
      "export type { InputSchema } from '../../runtime/services/capabilities';",
    );
    write('src/runtime/plugins/raster/plugin.ts', 'export const rasterPlugin = {};');
    write(
      'src/integrations/geotiff/index.ts',
      "export { rasterPlugin } from '../../runtime/plugins/raster/plugin';",
    );
    write(
      'src/integrations/geotiff/plugin.ts',
      "import type {} from '../../runtime/plugins/raster/plugin';",
    );
    write(
      'src/integrations/mapshaper/adapter.ts',
      'export { default } from "mapshaper"; export interface AppendedArc { xx: Float64Array }',
    );
    write('src/integrations/mapshaper/display-lod.ts', 'export {};');
    write('src/engine/worker/mapshaper-worker.ts', 'import "mapshaper";');
    write('src/shared/types/mapshaper.d.ts', 'declare module "mapshaper" {}');
    write(
      'src/shared/types/mapshaper-types.ts',
      `
      export interface MapshaperLayer { name: string; shapes: unknown[] }
      export interface ReadonlyMapshaperLayer { readonly name: string; readonly shapes: readonly unknown[] }
    `,
    );
    write(
      'src/engine/lookup.ts',
      `
      import type { MapshaperLayer } from '../shared/types/mapshaper-types';
      export function findLayer(layers: MapshaperLayer[], name: string) {
        // layers.find(layer => layer.name === name)
        const example = "import('mapshaper')";
        if (!example) return;
        for (const layer of layers) if (layer.name === name) return layer;
      }
    `,
    );
    write(
      'src/domain/raster.ts',
      'export const rasterWidth = (window: { width: number }) => window.width;',
    );

    const valid = run();
    expect(valid.stderr).toBe('');
    expect(valid.status).toBe(0);

    write(
      'src/shared/wrong-boundary.ts',
      `
      export type Device = import('@/ui/control').Control;
      export type { Control } from '../ui/control';
    `,
    );
    write(
      'src/domain/wrong-boundary.ts',
      `
      import type { ControlContext } from '@/runtime/services/controls';
      import type { Context } from 'cordis';
      export const root = document.body;
      export type Bridge = ControlContext & Context;
      import '../integrations/mapshaper/adapter';
      export const page = globalThis.location.href;
      export const dynamic = () => import('../integrations/mapshaper/' + 'adapter');
      export const required = () => require('../integrations/mapshaper/' + 'adapter');
    `,
    );
    write(
      'src/engine/lookup.ts',
      `
      import type { ReadonlyMapshaperLayer } from '@/shared/types/mapshaper-types';
      export function findLayer(layers: readonly ReadonlyMapshaperLayer[], name: string) {
        return layers['find'](layer => layer.name === name);
      }
      export const wrapper = () => import('mapshaper/internal');
    `,
    );
    write(
      'src/domain/source/display-arcs.ts',
      `import '../../integrations/mapshaper/adapter';
       import '../../integrations/mapshaper/display-lod';`,
    );
    write(
      'src/domain/edit/commands/split-shared-arcs.ts',
      `export type { AppendedArc } from '../../../integrations/mapshaper/adapter';`,
    );
    write(
      'src/integrations/duckdb/capabilities.ts',
      "import { type InputSchema } from '../../runtime/services/capabilities'; export type Schema = InputSchema;",
    );
    write(
      'src/integrations/duckdb/schema-export.ts',
      "export { type InputSchema } from '../../runtime/services/capabilities';",
    );
    write('src/integrations/geotiff/plugin.ts', "import '../../runtime/plugins/raster/plugin';");
    write('src/engine/map/layer-registry.ts', 'export {};');
    write('src/integrations/arrow/wrong-registry.ts', "import '../../engine/map/layer-registry';");
    write(
      'src/shared/inline-cycle-a.ts',
      "import { type B } from './inline-cycle-b'; export interface A { b?: B }",
    );
    write(
      'src/shared/inline-cycle-b.ts',
      "import { type A } from './inline-cycle-a'; export interface B { a?: A }",
    );
    const invalid = run();
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toMatch(
      /wrong-boundary\.ts:2: disallowed type dependency on src\/runtime\/services\/controls\.ts/,
    );
    expect(invalid.stderr).toMatch(
      /wrong-boundary\.ts:2: disallowed type dependency on src\/ui\/control\.ts/,
    );
    expect(invalid.stderr).toMatch(
      /wrong-boundary\.ts:3: disallowed type dependency on src\/ui\/control\.ts/,
    );
    expect(invalid.stderr).toContain('Cordis dependency cordis');
    expect(invalid.stderr).toContain(
      'disallowed runtime dependency on src/integrations/mapshaper/adapter.ts',
    );
    expect(invalid.stderr).toContain(
      'src/domain/source/display-arcs.ts:1: disallowed runtime dependency on src/integrations/mapshaper/adapter.ts',
    );
    expect(invalid.stderr).toContain(
      'src/domain/source/display-arcs.ts:2: disallowed runtime dependency on src/integrations/mapshaper/display-lod.ts',
    );
    expect(invalid.stderr).toContain(
      'src/domain/edit/commands/split-shared-arcs.ts:1: disallowed type dependency on src/integrations/mapshaper/adapter.ts',
    );
    expect(invalid.stderr).toContain('domain depends on DOM global document');
    expect(invalid.stderr).toContain('direct Mapshaper import mapshaper/internal');
    expect(invalid.stderr).toContain(
      'resolve dataset layers via LayerRegistry.resolve or resolveLayerInList',
    );
    expect.soft(invalid.stderr).toContain('domain depends on DOM global location');
    expect
      .soft(invalid.stderr)
      .toContain(
        'src/domain/wrong-boundary.ts:8: dynamic module loading requires a string literal',
      );
    expect
      .soft(invalid.stderr)
      .toContain(
        'src/domain/wrong-boundary.ts:9: dynamic module loading requires a string literal',
      );
    for (const file of ['capabilities', 'schema-export']) {
      expect
        .soft(invalid.stderr)
        .toContain(
          `src/integrations/duckdb/${file}.ts:1: disallowed runtime dependency on src/runtime/services/capabilities.ts`,
        );
    }
    expect
      .soft(invalid.stderr)
      .toContain(
        'src/integrations/geotiff/plugin.ts:1: disallowed runtime dependency on src/runtime/plugins/raster/plugin.ts',
      );
    expect
      .soft(invalid.stderr)
      .toContain(
        'src/integrations/arrow/wrong-registry.ts:1: disallowed runtime dependency on src/engine/map/layer-registry.ts',
      );
    expect
      .soft(invalid.stderr)
      .toMatch(
        /Runtime import cycle: [^\n]*src\/shared\/inline-cycle-a\.ts -> src\/shared\/inline-cycle-b\.ts/,
      );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
