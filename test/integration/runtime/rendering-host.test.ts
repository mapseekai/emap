// @vitest-environment jsdom
import { it, expect, vi } from 'vitest';
import { mount } from '../sdk/display-host';

import {
  canvasPainterPlugin,
  webglPainterPlugin,
  webgpuPainterPlugin,
} from '@mapseekai/emap/presets/viewer';
import { Emap, createWorkspace, editorPreset, viewerPreset, replacePlugin } from '@mapseekai/emap';
import { onTestFinished, afterEach } from 'vitest';
import { host, installCanvas } from '../sdk/display-host';
import * as providers from '../../../src/runtime/plugins/scene/gpu';
import type { DatasetGpuPainter } from '../../../src/engine/rendering/scene/backend';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function driver(): DatasetGpuPainter {
  return {
    available: true,
    begin: vi.fn(() => true),
    draw: vi.fn(),
    drawImage: vi.fn(),
    forgetImage: vi.fn(),
    end: vi.fn(),
    stats: () => ({}),
    enableTiming: vi.fn(),
    probeCompletion: () => ({ poll: () => 'complete', dispose: vi.fn() }),
    dispose: vi.fn(),
  };
}

it.each([
  ['webgl2', webglPainterPlugin],
  ['webgpu', webgpuPainterPlugin],
] as const)(
  'replaces the runtime painter with %s and isolates two editors using that factory',
  async (backend, plugin) => {
    installCanvas();
    const devices = [driver(), driver()];
    const create = vi
      .spyOn(providers, 'gpuFactory')
      .mockResolvedValueOnce(devices[0])
      .mockResolvedValueOnce(devices[1]);
    const preset = replacePlugin(editorPreset, canvasPainterPlugin, plugin, 'runtime');
    const workspace = await createWorkspace({ preset });
    const a = host(),
      b = host();
    const left = await Emap.create({ workspace, preset, container: a.container });
    const right = await Emap.create({ workspace, preset, container: b.container });
    try {
      expect(left.rendering.renderer).toBe(backend);
      expect(right.rendering.renderer).toBe(backend);
      expect(create.mock.calls.map((args) => args[1])).toEqual([backend, backend]);
      expect(create.mock.calls[0][0]).not.toBe(create.mock.calls[1][0]);
      await left.dispose();
      expect(devices[0].dispose).toHaveBeenCalledOnce();
      expect(devices[1].dispose).not.toHaveBeenCalled();
      expect(a.container.querySelector('canvas')).toBeNull();
      expect(b.container.querySelector('canvas')).not.toBeNull();
      await right.addSource('survey', {
        type: 'vector',
        data: { type: 'Point', coordinates: [2, 2] },
      });
      expect(right.getSource('survey')).toBeDefined();
      expect(right.tools.list().length).toBeGreaterThan(0);
    } finally {
      await left.dispose();
      await right.dispose();
      await workspace.dispose();
    }
    expect(devices[1].dispose).toHaveBeenCalledOnce();
  },
);

async function probeMap(renderer: 'webgpu' | 'webgl2', device: DatasetGpuPainter) {
  const { container } = host();
  vi.spyOn(providers, 'gpuFactory').mockResolvedValue(device);
  const map = new Emap({
    container,
    renderer,
    autoResize: false,
    preset: viewerPreset,
    readOnly: true,
  });
  onTestFinished(() => map.dispose());
  await map.ready;
  vi.useFakeTimers();
  return map;
}

it.each(['webgpu', 'webgl2'] as const)(
  'reports %s completion before the next display frame',
  async (renderer) => {
    const device = driver();
    const map = await probeMap(renderer, device);
    const submitted = Promise.withResolvers<void>();
    let complete = false;
    const poll = vi.fn<() => 'complete' | 'pending'>(() => (complete ? 'complete' : 'pending'));
    const dispose = vi.fn();
    device.probeCompletion = () => ({
      poll,
      dispose,
      submitted: renderer === 'webgpu' ? submitted.promise : undefined,
    });
    const result = map.rendering.probeCompletion();
    await vi.advanceTimersByTimeAsync(2);
    expect(dispose).not.toHaveBeenCalled();
    complete = true;
    submitted.resolve();
    await vi.advanceTimersByTimeAsync(3);
    expect(dispose).toHaveBeenCalledOnce();
    expect(await result).toBeLessThan(16);
    if (renderer === 'webgpu') expect(poll).toHaveBeenCalledTimes(2);
  },
);

it.each(['timeout', 'dispose', 'replace'] as const)(
  'releases an outstanding queue probe on %s',
  async (action) => {
    const device = driver();
    const submitted = Promise.withResolvers<void>();
    const dispose = vi.fn();
    const poll = vi.fn(() => 'pending' as const);
    device.probeCompletion = () => ({ submitted: submitted.promise, poll, dispose });
    const map = await probeMap('webgpu', device);
    const result = map.rendering.probeCompletion();
    if (action === 'timeout') await vi.advanceTimersByTimeAsync(5000);
    if (action === 'dispose') await map.dispose();
    if (action === 'replace') {
      vi.mocked(providers.gpuFactory).mockResolvedValueOnce(driver());
      await map.rendering.recoverDevice();
    }
    await expect(result).resolves.toBeUndefined();
    expect(dispose).toHaveBeenCalledOnce();
    expect(poll).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    submitted.resolve();
    await Promise.resolve();
    expect(poll).toHaveBeenCalledOnce();
  },
);

it.each([-1, 0.25, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
  'rejects an invalid mesh budget (%d) before creating a device',
  (gpuMeshBudgetBytes) => {
    const { container } = host();
    const open = vi.spyOn(providers, 'gpuFactory').mockResolvedValue(driver());
    expect(() => new Emap({ container, renderer: 'webgl2', gpuMeshBudgetBytes })).toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
    expect(open).not.toHaveBeenCalled();
    expect(container.querySelector('canvas')).toBeNull();
  },
);

it('keeps the per-map budget across device replacement and only announces submitted frames', async () => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
  const initial = driver(),
    replacement = driver();
  const factory = vi
    .spyOn(providers, 'gpuFactory')
    .mockResolvedValueOnce(initial)
    .mockResolvedValueOnce(replacement);
  const { container } = host();
  const map = new Emap({
    container,
    renderer: 'webgpu',
    gpuMeshBudgetBytes: 0,
    autoResize: false,
    readOnly: true,
    preset: viewerPreset,
  });
  onTestFinished(() => map.dispose());
  await map.ready;
  const render = vi.fn();
  map.on('render', render);
  vi.mocked(initial.begin).mockReturnValue(false);
  map.rendering.requestRender();
  vi.advanceTimersToNextFrame();
  expect(initial.begin).toHaveBeenCalled();
  expect(render).not.toHaveBeenCalled();
  expect(map.rendering.stats().frames).toBe(0);
  await map.rendering.recoverDevice();
  vi.advanceTimersToNextFrame();
  expect(factory.mock.calls.map((call) => call[4])).toEqual([0, 0]);
  expect(initial.dispose).toHaveBeenCalledOnce();
  expect(replacement.begin).toHaveBeenCalledOnce();
  expect(render).toHaveBeenCalledOnce();
  expect(map.rendering.stats().frames).toBe(1);
});

it.each(['webgl2', 'webgpu'] as const)(
  'gates navigation and painting on the asynchronous %s backend',
  async (renderer) => {
    const open = Promise.withResolvers<DatasetGpuPainter>();
    const activate = Promise.withResolvers<void>();
    const device = driver();
    const { container } = host();
    vi.spyOn(providers, 'gpuFactory').mockImplementationOnce(() => {
      activate.resolve();
      return open.promise;
    });
    const map = new Emap({
      container,
      renderer,
      autoResize: false,
      preset: viewerPreset,
      readOnly: true,
    });
    onTestFinished(() => map.dispose());
    await activate.promise;
    expect(map.services.has('rendering')).toBe(false);
    expect(map.services.has('interactions')).toBe(false);
    expect(device.begin).not.toHaveBeenCalled();
    open.resolve(device);
    await map.ready;
    expect(map.rendering.renderer).toBe(renderer);
    expect(map.tools.enabled('pan')).toBe(true);
    expect(map.tools.enabled('wheel')).toBe(true);
    expect(container.querySelectorAll('canvas[data-renderer]')).toHaveLength(1);
    const old = map.rendering;
    await map.dispose();
    expect(device.dispose).toHaveBeenCalledOnce();
    expect(container.querySelector('canvas')).toBeNull();
    expect(() => old.stats()).toThrowError(expect.objectContaining({ code: 'SERVICE_DISPOSED' }));
  },
);

it.each(['resolve', 'reject'])(
  'settles a cancelled map even when the GPU provider is late to %s',
  async (outcome) => {
    const open = Promise.withResolvers<DatasetGpuPainter>();
    const entered = Promise.withResolvers<void>();
    const driverInstance = driver();
    vi.spyOn(providers, 'gpuFactory').mockImplementationOnce(() => {
      entered.resolve();
      return open.promise;
    });
    const { container } = host();
    const workspace = await createWorkspace({ preset: editorPreset });
    onTestFinished(() => workspace.dispose());
    const map = new Emap({
      container,
      renderer: 'webgpu',
      workspace,
      autoResize: false,
      preset: viewerPreset,
    });
    const failure = expect(map.ready).rejects.toMatchObject({ code: 'SERVICE_DISPOSED' });
    await entered.promise;
    const closed = map.dispose();
    await failure;
    if (outcome === 'resolve') open.resolve(driverInstance);
    else open.reject(new Error('Device unavailable after host closure'));
    await closed;
    expect(driverInstance.dispose).toHaveBeenCalledTimes(outcome === 'resolve' ? 1 : 0);
    expect(driverInstance.begin).not.toHaveBeenCalled();
    expect(container.querySelector('canvas')).toBeNull();
    expect(workspace.services.has('sources')).toBe(true);
  },
);

it.each(['webgl2', 'webgpu'] as const)(
  'reports failed %s acquisition and removes the scene without silently mounting a software painter',
  async (renderer) => {
    const { container } = host();
    const failure = new Error('Driver rejected startup');
    vi.spyOn(providers, 'gpuFactory').mockRejectedValueOnce(failure);
    const map = new Emap({
      container,
      renderer,
      autoResize: false,
      preset: viewerPreset,
      readOnly: true,
    });
    await expect(map.ready).rejects.toThrow('Driver rejected startup');
    await map.dispose();
    expect(container.querySelector('canvas')).toBeNull();
  },
);

it('keeps full source geometry, selection and pick identity when changing display tolerance and filtering', async () => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
  const map = await mount({}, true);
  await map.addSource('road', {
    type: 'vector',
    data: {
      type: 'Feature',
      id: 0,
      properties: { name: 'road' },
      geometry: {
        type: 'LineString',
        coordinates: [
          [-10, 0],
          [0, 0.1],
          [10, 0],
        ],
      },
    },
  });
  map.addLayer({ type: 'line', id: 'route', source: 'road' });
  const native = map.getSource('road')?.getLayers()[0];
  if (!native) throw new Error('No road layer');
  const ref = { sourceId: 'road', dataLayerId: native.id, featureId: 0 };
  const before = map.features.get(ref, { geometry: true });
  map.selection.set([ref]);
  map.jumpTo({ center: [0, 0], scale: 10 });
  for (const tolerance of [false, 2, false] as const) {
    for (const filter of [false, true]) {
      map.setScreenPathFiltering(filter);
      map.setGeometryLod(tolerance === false ? false : { pixelTolerance: tolerance });
      vi.advanceTimersToNextFrame();
      expect(map.features.get(ref, { geometry: true })).toEqual(before);
      expect(map.selection.getAll()).toEqual([ref]);
      expect(map.queryRenderedFeatures(map.project(0, 0), 2)).toContainEqual(
        expect.objectContaining({ feature: ref }),
      );
      const stats = map.geometryStats('road');
      expect(stats?.original).toBe(3);
      expect(stats?.displayed).toBe(tolerance ? 2 : 3);
    }
  }
  expect(() => map.setGeometryLod({ pixelTolerance: NaN })).toThrow();
  expect(map.features.get(ref, { geometry: true })).toEqual(before);
});
