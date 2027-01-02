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
  const run = () =>
    spawnSync(process.execPath, [script, '--declarations'], { cwd: root, encoding: 'utf8' });

  try {
    write('package.json', JSON.stringify({ dependencies: { cordis: '4.0.0-rc.15' } }));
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
    write('src/domain/source/reader.ts', 'export {};');
    write('src/domain/controls.ts', 'export type ControlContext = { layer: string };');
    write('src/runtime/services/controls.ts', 'export type ControlContext = { layer: string };');
    write(
      'src/ui/control.ts',
      `
      import type { ControlContext } from '../domain/controls';
      export type Control = ControlContext;
      const layers = [{ id: 'roads' }];
      export const layer = layers.find((layer) => layer.id === 'roads');
    `,
    );
    write('src/integrations/duckdb/runtime.ts', 'export {};');
    write('src/runtime/services/capabilities.ts', 'export interface InputSchema {}');
    write('src/runtime/services/formats.ts', 'export interface Registry {}');
    write('src/runtime/plugins/raster/plugin.ts', 'export const rasterPlugin = {};');
    write('src/integrations/geotiff/index.ts', "export { open } from './source';");
    write(
      'src/engine/rendering/luma/dataset-geometry.ts',
      "import type { Device } from '../../../domain/geometry/mesh';export type Driver=Device;",
    );
    write(
      'src/integrations/mapshaper/adapter.ts',
      'export { default } from "mapshaper"; export interface AppendedArc { xx: Float64Array }',
    );
    write('src/integrations/mapshaper/display-lod.ts', 'export {};');
    write('src/integrations/mapshaper/vendor-esm.ts', 'import "mapshaper";');
    write(
      'src/runtime/worker/mapshaper-worker.ts',
      "import '../../integrations/mapshaper/vendor-esm';",
    );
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

    write('src/runtime/presets/editor.ts', 'export const editor = {};');
    write('src/runtime/presets/viewer.ts', "export const optIn = () => import('./editor');");
    write('src/runtime/sdk/emap.ts', 'export class Emap {}');
    write('src/domain/geometry/mesh.ts', 'export interface Device {}');
    write('src/integrations/luma/types.ts', 'export interface Device {}');
    write('src/engine/query/spatial/feature-tree.ts', "import Flatbush from 'flatbush';");

    write('dist/runtime/sdk/runtime.d.ts', "export type { Scope } from '../composition/api';");
    write('dist/runtime/composition/api.d.ts', 'export interface Scope {}');
    write('dist/runtime/contracts/index.d.ts', "export type { Layer } from '../../domain/layer';");
    write('dist/domain/layer.d.ts', 'export interface Layer {}');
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
      'src/integrations/arrow/formats.ts',
      "export { type Registry } from '../../runtime/services/formats';",
    );
    write(
      'src/integrations/arrow/formats-type.ts',
      "export type { Registry } from '../../runtime/services/formats';",
    );
    write(
      'src/integrations/duckdb/capabilities-type.ts',
      "import type { InputSchema } from '../../runtime/services/capabilities';",
    );
    write(
      'src/integrations/geotiff/type.ts',
      "import type {} from '../../runtime/plugins/raster/plugin';",
    );
    write(
      'src/engine/rendering/luma/dataset-geometry.ts',
      "import { type Device } from '../../../integrations/luma/types';export type Driver=Device;",
    );
    write('src/integrations/geotiff/plugin.ts', "import '../../runtime/plugins/raster/plugin';");
    write(
      'src/integrations/geotiff/index.ts',
      "export { rasterPlugin } from '../../runtime/plugins/raster/plugin';",
    );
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
    write(
      'src/engine/workspace/wrong.ts',
      "const lazy = () => import('../../runtime/presets/editor');",
    );
    write('src/integrations/arrow/wrong.ts', "export type { Emap } from '../../runtime/sdk/emap';");
    write('test/fixtures/workbench/runtime/sdk/map.ts', 'export interface HiddenView {}');
    write(
      'src/engine/map/fixture.ts',
      "export type { HiddenView } from '../../../test/fixtures/workbench/runtime/sdk/map';",
    );
    write('src/runtime/plugins/invalid.ts', "import '../sdk/emap';");
    write('src/runtime/plugins/reverse-type.ts', "import type { Emap } from '../sdk/emap';");
    write('src/runtime/plugins/large.ts', "export * from '../presets/editor';");
    write('src/runtime/presets/viewer.ts', "export * from '../plugins/large';");
    write(
      'src/runtime/contracts/leak.ts',
      "export type { Device } from '../../integrations/luma/types';",
    );
    write('src/runtime/sdk/runtime.ts', "export * from '../plugins/raster/plugin';");
    write('src/runtime/contracts/private.d.ts', "export type Index = import('flatbush').default;");
    write(
      'src/domain/source/other-reader.ts',
      "export const registry = Symbol.for('emap.formatRegistry');",
    );
    write('src/runtime/sdk/workbench.ts', 'export {};');
    write('src/engine/providers/plugin.ts', 'export {};');
    write('src/engine/worker/mapshaper-worker.ts', 'import "mapshaper";');
    write(
      'src/runtime/plugins/compute/index.ts',
      "export * from '../../../integrations/mapshaper/adapter';",
    );
    write(
      'src/engine/map/ops/split-selected-line.ts',
      "import type { AppendedArc } from '../../../integrations/mapshaper/adapter'; export type Edit = AppendedArc;",
    );
    write(
      'src/integrations/luma/dataset-painter.ts',
      "import '../../engine/rendering/luma/dataset-geometry';",
    );
    write('src/engine/exposed.ts', "import '../../src/integrations/mapshaper/adapter';");
    write(
      'dist/domain/layer.d.ts',
      `/// <reference lib="dom" />
      export class PrivateRenderer {}
      export type { Device } from '@luma.gl/core';
      export type { Context } from 'cordis';
      export type { Scope } from '../runtime/composition/api';`,
    );
    const invalid = run();
    expect(invalid.stderr).toContain(
      'src/runtime/plugins/compute/index.ts eagerly imports src/integrations/mapshaper/adapter.ts',
    );
    expect(invalid.stderr).toContain(
      'src/engine/map/ops/split-selected-line.ts:1: disallowed type dependency on src/integrations/mapshaper/adapter.ts',
    );
    expect(invalid.stderr).toContain(
      'src/integrations/luma/dataset-painter.ts:1: disallowed runtime dependency on src/engine/rendering/luma/dataset-geometry.ts',
    );
    expect(invalid.stderr).toContain('format registry uses process-global mutable state');
    expect(invalid.stderr).toContain(
      'Removed provider path reintroduced: src/runtime/sdk/workbench.ts',
    );
    expect(invalid.stderr).toContain(
      'src/engine/rendering/luma/dataset-geometry.ts:1: disallowed runtime dependency on src/integrations/luma/types.ts',
    );
    for (const [source, target] of [
      ['arrow/formats-type', 'services/formats'],
      ['duckdb/capabilities-type', 'services/capabilities'],
      ['geotiff/type', 'plugins/raster/plugin'],
    ]) {
      expect(invalid.stderr).toContain(
        'src/integrations/' +
          source +
          '.ts:1: disallowed type dependency on src/runtime/' +
          target +
          '.ts',
      );
    }
    expect(invalid.stderr).toContain(
      'production module imports test code test/fixtures/workbench/runtime/sdk/map.ts',
    );
    expect(invalid.status).toBe(1);
    for (const message of [
      'src/engine/workspace/wrong.ts:1: disallowed runtime dependency on src/runtime/presets/editor.ts',
      'src/integrations/arrow/wrong.ts:1: disallowed type dependency on src/runtime/sdk/emap.ts',
      'plugin loads SDK or preset src/runtime/sdk/emap.ts',
      'src/runtime/plugins/reverse-type.ts:1: plugin loads SDK or preset src/runtime/sdk/emap.ts',
      'src/runtime/presets/viewer.ts eagerly imports src/runtime/presets/editor.ts',
      'public contract imports implementation src/integrations/luma/types.ts',
      'src/runtime/sdk/runtime.ts eagerly imports src/runtime/plugins/raster/plugin.ts',
      'private backend exposed by contract flatbush',
      'dist/domain/layer.d.ts: implementation class in public contract: PrivateRenderer',
      'dist/domain/layer.d.ts: backend in public declaration: @luma.gl/core',
      'dist/domain/layer.d.ts: backend in public declaration: cordis',
      'dist/domain/layer.d.ts: ambient library reference in a neutral contract',
      'dist/domain/layer.d.ts: implementation in public declaration: ../runtime/composition/api',
      'src/runtime/presets/viewer.ts -> src/runtime/plugins/large.ts -> src/runtime/presets/editor.ts',
      'Removed provider path reintroduced: src/engine/providers',
      'src/engine/exposed.ts:1: disallowed runtime dependency on src/integrations/mapshaper/adapter.ts',
    ])
      expect.soft(invalid.stderr).toContain(message);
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
    expect(invalid.stderr).toContain(
      'src/engine/worker/mapshaper-worker.ts:1: direct Mapshaper import mapshaper;',
    );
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
    for (const [file, contract] of [
      ['duckdb/capabilities', 'capabilities'],
      ['arrow/formats', 'formats'],
    ]) {
      expect
        .soft(invalid.stderr)
        .toContain(
          `src/integrations/${file}.ts:1: disallowed runtime dependency on src/runtime/services/${contract}.ts`,
        );
    }
    expect
      .soft(invalid.stderr)
      .toContain(
        'src/integrations/geotiff/index.ts:1: disallowed runtime dependency on src/runtime/plugins/raster/plugin.ts',
      );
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
