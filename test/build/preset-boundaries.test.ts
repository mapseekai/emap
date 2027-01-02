import { describe, it, expect } from 'vitest';
import { verifyEntryGraph } from '../../scripts/preset-boundaries.mjs';

const chunk = (imports: string[] = [], modules: string[] = [], dynamicImports: string[] = []) => ({
  imports,
  dynamicImports,
  moduleIds: modules,
  code: 'export const ready=true;',
  type: 'chunk',
});

describe('production chunk ownership', () => {
  it('reports the shortest eager dependency chain through shared chunks', () => {
    const main = 'emap-viewer.mjs';
    const files = {
      [main]: chunk(['long.mjs', 'short.mjs']),
      'long.mjs': chunk(['one-more.mjs']),
      'one-more.mjs': chunk(['bad.mjs']),
      'short.mjs': chunk(['bad.mjs']),
      'bad.mjs': chunk([], ['/checkout/src/runtime/plugins/editing/mutation.ts']),
    };
    expect(() => verifyEntryGraph(files, main)).toThrow(
      'emap-viewer.mjs → short.mjs → bad.mjs → src/runtime/plugins/editing/mutation.ts',
    );
  });
  it.each([
    'src/engine/rendering/scene/scene.ts',
    'src/engine/view/surface.ts',
    'src/integrations/luma/gpu-renderer.ts',
    'src/runtime/plugins/scene/gpu.ts',
  ])('rejects display module %s from a headless shared chunk', (source) => {
    const main = 'emap-headless.mjs';
    const bundle = { [main]: chunk(['shared.mjs']), 'shared.mjs': chunk([], ['/repo/' + source]) };
    expect(() => verifyEntryGraph(bundle, main)).toThrow(source);
  });
  it.each(['display', 'controls'])('keeps changes and history out of %s', (profile) => {
    const main = 'emap-' + profile + '.mjs';
    const files = {
      [main]: chunk(['selection.mjs']),
      'selection.mjs': chunk([], ['/repo/src/engine/view/selection.ts']),
    };
    expect(verifyEntryGraph(files, main).files).toHaveLength(2);
    files['selection.mjs'].moduleIds.push('/repo/src/engine/editing/history.ts');
    expect(() => verifyEntryGraph(files, main)).toThrow('editing/history.ts');
  });
  it.each(['analysis', 'compute', 'persistence', 'geotiff'])(
    'keeps the map renderer out of %s',
    (profile) => {
      const main = 'emap-' + profile + '.mjs';
      const files = {
        [main]: chunk(['shared.mjs']),
        'shared.mjs': chunk([], ['/repo/src/engine/rendering/scene/scene.ts']),
      };
      expect(() => verifyEntryGraph(files, main)).toThrow('rendering/scene');
    },
  );
  it('allows a lazy codec, rejects the identical static import and checks missing files', () => {
    const main = 'emap-headless.mjs';
    const files = {
      [main]: chunk(['workspace.mjs']),
      'workspace.mjs': chunk([], [], ['codec.mjs']),
      'codec.mjs': chunk(['mapshaper']),
    };
    expect(verifyEntryGraph(files, main).files).toEqual([main, 'workspace.mjs']);
    files['workspace.mjs'] = chunk(['codec.mjs']);
    expect(() => verifyEntryGraph(files, main)).toThrow('workspace.mjs → codec.mjs → mapshaper');
    files['workspace.mjs'] = chunk(['missing.mjs']);
    expect(() => verifyEntryGraph(files, main)).toThrow('missing.mjs');
  });
  it('does not let a side effect into the type-only entry or GIS into runtime', () => {
    expect(() => verifyEntryGraph({ 'emap-contracts.mjs': chunk() }, 'emap-contracts.mjs')).toThrow(
      'type-only',
    );
    const graph = { 'emap-runtime.mjs': chunk([], ['/checkout/src/domain/data/arcs.ts']) };
    expect(() => verifyEntryGraph(graph, 'emap-runtime.mjs')).toThrow('src/domain/data/arcs.ts');
  });
  it('requires the declared entry itself to exist', () => {
    expect(() => verifyEntryGraph({}, 'emap-editor.mjs')).toThrow('emap-editor.mjs');
  });
});
