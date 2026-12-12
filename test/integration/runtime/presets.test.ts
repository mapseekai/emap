import { VertexEditHandler } from '../../../src/engine/core/handlers/vertex-edit';
import { createEditHandlerFixture } from '../../utils/edit-handler-host';
import { inspectContext, inspectServices } from '../../../src/runtime/context/inspection';
// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { Emap } from '../../../src/engine/map/map';
import { TopologySource } from '../../../src/engine/map/topology-source';
import type { Plugin } from '../../../src/runtime/context';
import type { CacheContract } from '../../../src/runtime/services';
describe('headless composition', () => {
  it('mounts a complete document and processing workspace without DOM or Canvas', async () => {
    expect(typeof document).toBe('undefined');
    const map = await Emap.create({ preset: 'headless' });
    expect(!!map.ctx.get('document')).toBe(true);
    expect(!!map.ctx.get('mapEvents')).toBe(true);
    expect(!!map.ctx.get('render')).toBe(false);
    expect(!!map.ctx.get('surface')).toBe(false);
    expect(inspectContext(map.ctx).every((plugin) => plugin.state === 'ACTIVE')).toBe(true);
    await map.dispose();
    expect(inspectServices(map.ctx)).toEqual([]);
  });
  it('can enable and disable a standalone vertex handler without DOM globals', () => {
    expect(typeof window).toBe('undefined');
    const vertex = new VertexEditHandler(createEditHandlerFixture());
    vertex.enable();
    expect(vertex.isEnabled()).toBe(true);
    vertex.disable();
    expect(vertex.isEnabled()).toBe(false);
  });

  it('isolates document and policy state across workspaces', async () => {
    const first = await Emap.create({ preset: 'headless' });
    const second = await Emap.create({ preset: 'headless' });
    first.setExpressionPolicy('trusted');
    expect(second.getExpressionPolicy()).toBe('disabled');
    expect(first.ctx.document).not.toBe(second.ctx.document);
    await first.dispose();
    expect(second.getCRS()).toBeTruthy();
    await second.dispose();
  });

  it('diagnoses an incomplete cache replacement during headless startup', async () => {
    const plugin: Plugin = {
      name: 'provider.cache',
      provide: ['cache'],
      apply(ctx) {
        ctx.provide('cache', { prebuildSpatialIndex() {}, clearSpatialIndex() {}, dispose() {} });
      },
    };
    await expect(Emap.create({ preset: 'headless', plugins: [plugin] })).rejects.toThrow(
      /provider\.cache.*missing.*_featureQuery\.setFeatureMaskProvider/,
    );
  });

  it('queries, invalidates, and disposes a structural cache replacement', async () => {
    const cache = {
      _featureQuery: {
        setFeatureMaskProvider: vi.fn(),
        setPointLodProvider: vi.fn(),
        prebuildForRendering: vi.fn(),
        getRenderCandidates: () => null,
        query: vi.fn(() => []),
        clear: vi.fn(),
      },
      _getLayerArcIds: () => null,
      prebuildSpatialIndex: vi.fn(),
      clearSpatialIndex: vi.fn(),
      _clearSpatialIndexesForSources: vi.fn(),
      _invalidateShapeCachesForSources: vi.fn(),
      _invalidateAllShapeCaches: vi.fn(),
      dispose: vi.fn(),
    } satisfies CacheContract;
    const plugin: Plugin = {
      name: 'provider.cache',
      provide: ['cache'],
      apply(ctx) {
        ctx.effect(function* () {
          yield ctx.effect(() => () => cache.dispose());
          yield ctx.provide('cache', cache);
        });
      },
    };
    const map = await Emap.create({ preset: 'headless', plugins: [plugin] });
    try {
      expect(cache._featureQuery.setFeatureMaskProvider).toHaveBeenCalledOnce();
      const source = new TopologySource('points');
      source.setDataset({
        layers: [{ name: 'points', geometry_type: 'point', shapes: [[[1, 1]]] }],
        info: { crs_string: 'EPSG:4326' },
      });
      await map.addSource('points', source);
      expect(cache._invalidateShapeCachesForSources).toHaveBeenCalledWith(['points']);
      expect(cache._featureQuery.prebuildForRendering).toHaveBeenCalledWith('points');

      expect(map.queryFeatures([0, 0])).toEqual([]);
      expect(cache._featureQuery.setPointLodProvider).toHaveBeenCalledOnce();
      expect(cache._featureQuery.query).toHaveBeenCalledExactlyOnceWith(
        [0, 0],
        undefined,
        expect.any(Map),
      );
      map.prebuildSpatialIndex('points');
      map.clearSpatialIndex('points');
      expect(cache.prebuildSpatialIndex).toHaveBeenCalledWith('points');
      expect(cache.clearSpatialIndex).toHaveBeenCalledWith('points');

      const undo = vi.fn();
      map.pushCommand({ do() {}, undo });
      expect(map.undo()).toBe(true);
      expect(undo).toHaveBeenCalledOnce();
      expect(cache._invalidateAllShapeCaches).toHaveBeenCalledOnce();
      await map.removeSource('points');
      expect(cache._featureQuery.clear).toHaveBeenCalledWith('points');
    } finally {
      await map.dispose();
    }
    expect(cache.dispose).toHaveBeenCalledOnce();
  });
});
