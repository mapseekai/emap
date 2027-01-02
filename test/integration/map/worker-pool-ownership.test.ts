// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { output } from '@mapseekai/tasklane/host';
import { createEditor, composePresets, editorPreset, createRuntime } from '../../../src';
import { computePlugin } from '../../../src/runtime/plugins/compute';
import {
  createAnalysisPlugin,
  createEmapWorkerRuntime,
} from '../../../src/runtime/plugins/analysis';
import { TasklaneTestWorker } from '../../utils/tasklane-worker';
import { host, installCanvas, mount } from '../sdk/display-host';
import { startOperation } from '../../fixtures/compute/geometry-reservation';

afterEach(() => {
  vi.unstubAllGlobals();
  TasklaneTestWorker.instances.length = 0;
  TasklaneTestWorker.cloneMessages = true;
});

it.each([false, true])(
  'cancels only the map’s own work, leaving the host runtime usable (active %s)',
  async (enabled) => {
    vi.stubGlobal('Worker', TasklaneTestWorker);
    TasklaneTestWorker.cloneMessages = false;
    const runtime = createEmapWorkerRuntime();
    try {
      const plugins = enabled
        ? [computePlugin, createAnalysisPlugin({ workerRuntime: runtime })]
        : [];
      const map = await mount(
        { preset: composePresets(editorPreset, { workspace: plugins }), crs: 'EPSG:3857' },
        true,
      );
      if (enabled) {
        await map.addSource('sites', {
          type: 'vector',
          crs: { type: 'epsg', coordinateSystem: 'EPSG:3857' },
          data: {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [0, 0] },
            properties: {},
          },
        });
        const layer = { sourceId: 'sites', dataLayerId: map.getSource('sites')!.getLayers()[0].id };
        const task = map.operations.run('geometry.buffer', {
          input: { type: 'layer', ref: layer },
          options: { distance: 5, units: 'meters' },
        });
        const rejected = expect(task).rejects.toMatchObject({
          code: expect.stringMatching(/CANCELLED|SERVICE_DISPOSED|ACCESS_DENIED/),
        });
        await vi.waitFor(() => expect(TasklaneTestWorker.instances.at(-1)?.pending.length).toBe(1));
        await map.dispose();
        await rejected;
        expect(TasklaneTestWorker.instances[0].terminate).toHaveBeenCalledOnce();
        expect(runtime.stats.reserved.inputBytes).toBe(0);
      } else {
        await map.dispose();
        expect(TasklaneTestWorker.instances).toHaveLength(0);
      }
      const second = startOperation(runtime, new AbortController().signal);
      await vi.waitFor(() => expect(TasklaneTestWorker.instances).toHaveLength(enabled ? 2 : 1));
      const worker = TasklaneTestWorker.instances.at(-1)!;
      await vi.waitFor(() => expect(worker.pending).toHaveLength(1));
      const result = { geometryType: 'polygon', features: [] };
      worker.pending[0].resolve(output({ geometryType: result.geometryType, pages: [] }));
      await expect(second).resolves.toEqual(result);
    } finally {
      await runtime.dispose();
    }
    expect(TasklaneTestWorker.instances.at(-1)?.terminate).toHaveBeenCalledOnce();
  },
);

it('awaits a map-owned resource’s physical shutdown across repeated closes', async () => {
  const map = await mount();
  const workers = createEmapWorkerRuntime();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const dispose = vi.spyOn(workers, 'dispose');
  await map.use((ctx) => {
    ctx.effect(() => async () => {
      started.resolve();
      await finish.promise;
      await workers.dispose();
    });
  }).ready;
  const ended = vi.fn();
  const closing = map.dispose().then(ended);
  try {
    await Promise.race([started.promise, closing]);
    expect(ended).not.toHaveBeenCalled();
  } finally {
    finish.resolve();
    await Promise.all([closing, map.dispose()]);
  }
  expect(dispose).toHaveBeenCalledOnce();
  expect(ended).toHaveBeenCalledOnce();
});

it('reports a failing cleanup once and releases the borrowed runtime for its owner', async () => {
  const runtime = createRuntime({ plugins: editorPreset.runtime });
  await runtime.ready;
  installCanvas();
  const failed = vi.fn(() => {
    throw new Error('failed resource teardown');
  });
  const container = host().container;
  const map = await createEditor({
    container,
    runtime,
    renderer: 'canvas2d',
    autoResize: false,
    plugins: [
      (ctx) => {
        ctx.effect(() => failed);
      },
    ],
  });
  try {
    const closing = map.dispose();
    expect(map.dispose()).toBe(closing);
    await expect(closing).rejects.toThrow();
    expect(failed).toHaveBeenCalledOnce();
    expect(container.querySelector('canvas')).toBeNull();
    await runtime.use(() => {}).ready;
  } finally {
    await runtime.dispose();
  }
});
