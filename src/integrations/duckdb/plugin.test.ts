import { CRSDefinitions } from '../../domain/geo/crs/crs';
import { createRuntime } from '../../runtime/sdk/runtime';
import { computePlugin } from '../../runtime/plugins/compute/plugin';
import { stageGeoJSON } from '../../engine/data/geojson';
import { describe, expect, it, vi } from 'vitest';
import { duckDbPlugin } from './plugin';
import { duckDbToolbox } from './registry';
import { DuckDbRuntimeScope } from './runtime-scope';
import type { DuckDbRuntime } from './runtime';
function fakeRuntime(): DuckDbRuntime {
  return { connect: vi.fn(), ensureSpatial: vi.fn(), close: vi.fn(async () => {}) };
}
describe('DuckDB provider lifecycle', () => {
  it('combines caller cancellation without AbortSignal.any and releases execution listeners', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'any')!;
    Object.defineProperty(AbortSignal, 'any', { ...descriptor, value: undefined });
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const { layers } = stageGeoJSON(
      { type: 'Feature', geometry: { type: 'Point', coordinates: [0, 0] }, properties: {} },
      { sourceId: 's', layerId: 'p', name: 'sites' },
    );
    const dataset = {
      kind: 'vector' as const,
      id: 's',
      name: 'sites',
      layers,
      info: { crs: CRSDefinitions.WebMercator },
    };
    const inputs = { input: dataset };
    const execute = vi.spyOn(duckDbToolbox, 'execute').mockResolvedValue(dataset);
    const map = createRuntime({
      plugins: [duckDbPlugin({ runtime: fakeRuntime() })],
    });
    try {
      await map.ready;
      await expect(
        map.ctx.duckDbProcessing.execute('buffer', {
          inputs,
          params: { distance: 1 },
          signal: controller.signal,
        }),
      ).resolves.toBe(dataset);
      expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
      const reason = new Error('cancel next execution');
      controller.abort(reason);
      await expect(
        map.ctx.duckDbProcessing.execute('buffer', {
          inputs,
          params: { distance: 1 },
          signal: controller.signal,
        }),
      ).rejects.toBe(reason);
      expect(execute).toHaveBeenCalledOnce();
    } finally {
      execute.mockRestore();
      await map.dispose();
      Object.defineProperty(AbortSignal, 'any', descriptor);
    }
  });
  it('does not initialize a runtime for an already cancelled caller', async () => {
    const create = vi.fn(async () => fakeRuntime());
    const map = createRuntime({ plugins: [duckDbPlugin({ create })] });
    const controller = new AbortController();
    controller.abort();
    try {
      await map.ready;
      await expect(
        map.ctx.duckDbProcessing.execute('buffer', { inputs: {}, signal: controller.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(create).not.toHaveBeenCalled();
    } finally {
      await map.dispose();
    }
  });
  it('registers a lazy worker backend and revokes its plans when the provider leaves', async () => {
    const create = vi.fn(async () => fakeRuntime());
    const host = createRuntime({ plugins: [computePlugin] });
    await host.ready;
    const plugin = host.use(duckDbPlugin({ create }));
    await plugin.ready;
    const { layers } = stageGeoJSON(
      { type: 'Point', coordinates: [1, 1] },
      { sourceId: 'source', layerId: 'sites', name: 'Sites' },
    );
    const request = {
      operation: 'range',
      version: 1,
      layerId: 'sites',
      input: { kind: 'vector' as const, id: 'test', name: 'Test', info: {}, layers },
      params: { bounds: [0, 0, 2, 2] },
      location: 'worker' as const,
    };
    try {
      expect(host.ctx.compute.plan(request)).toMatchObject({
        backend: 'duckdb',
        conversion: 'arrow',
      });
      expect(create).not.toHaveBeenCalled();
      await plugin.dispose();
      expect(() => host.ctx.compute.plan(request)).toThrow('Unsupported');
      expect(host.ctx.compute.plan({ ...request, location: 'main' })).toMatchObject({
        backend: 'mapshaper',
      });
      expect(create).not.toHaveBeenCalled();
    } finally {
      await host.dispose();
    }
  });
  it('isolates two databases and does not close borrowed runtimes', async () => {
    const a = fakeRuntime();
    const b = fakeRuntime();
    const first = createRuntime({
      plugins: [duckDbPlugin({ runtime: a, owned: true })],
    });
    const second = createRuntime({
      plugins: [duckDbPlugin({ runtime: b })],
    });
    await Promise.all([first.ready, second.ready]);
    expect(await first.ctx.duckDb.get()).toBe(a);
    expect(await second.ctx.duckDb.get()).toBe(b);
    await first.dispose();
    await first.dispose();
    expect(a.close).toHaveBeenCalledOnce();
    expect(await second.ctx.duckDb.get()).toBe(b);
    await second.dispose();
    expect(b.close).not.toHaveBeenCalled();
  });
  it('closes a late runtime after its owner was disposed', async () => {
    const value = fakeRuntime();
    let finish!: (runtime: DuckDbRuntime) => void;
    const scope = new DuckDbRuntimeScope({
      create: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    const pending = scope.get();
    await Promise.resolve();
    const stopped = scope.dispose();
    finish(value);
    await expect(pending).rejects.toThrow('disposed');
    await stopped;
    expect(value.close).toHaveBeenCalledOnce();
    await expect(scope.get()).rejects.toThrow('disposed');
  });
  it('shares only initialization within one owner and propagates cleanup failures', async () => {
    const value = fakeRuntime();
    const create = vi.fn(async () => value);
    const scope = new DuckDbRuntimeScope({ create });
    expect(await Promise.all([scope.get(), scope.get()])).toEqual([value, value]);
    expect(create).toHaveBeenCalledOnce();
    vi.mocked(value.close!).mockRejectedValue(new Error('database cleanup failed'));
    await expect(scope.dispose()).rejects.toThrow('database cleanup failed');
  });
});
