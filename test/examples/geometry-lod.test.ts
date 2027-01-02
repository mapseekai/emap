// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { mountGeometryLodExample } from '../../packages/examples/src/geometry-lod';
import { fitExampleSource, unloadExampleSource } from '../../packages/examples/src/example-runtime';

vi.mock('../../packages/examples/src/example-runtime', () => ({
  autoLoadExampleFixtures: vi.fn(),
  fitExampleSource: vi.fn(),
  unloadExampleSource: vi.fn(),
}));

afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  vi.clearAllMocks();
});

describe('geometry LOD local GeoPackage import', () => {
  const lineLayerId = '0c1466ed-ab8a-4e56-a82c-d94c7ca4f280';
  const polygonLayerId = '0c1466ed-ab8a-4e56-a82c-d94c7ca4f281';

  async function setup(options: { enabled?: boolean } = {}) {
    document.body.innerHTML = readFileSync(
      'packages/examples/examples/geometry-lod/index.html',
      'utf8',
    );
    document.querySelector<HTMLInputElement>('#gpkg-layers')!.value = ' roads, landuse , ';
    const metrics = { original: 9, displayed: 9, threshold: 0, generation: 0 };
    const map = {
      addLayer: vi.fn(),
      addSource: vi.fn(async (_id: string, _data: unknown) => {}),
      getSource: vi.fn(() => ({
        getLayers: () => [
          { id: lineLayerId, name: 'roads', geometry_type: 'polyline' },
          { id: polygonLayerId, name: 'roads', geometry_type: 'polygon' },
        ],
      })),
      dispose: vi.fn(),
      geometryStats: vi.fn((_id: string) => metrics),
      setGeometryLod: vi.fn((setting: false | { pixelTolerance: number }) => {
        const threshold = setting ? setting.pixelTolerance : 0;
        if (threshold !== metrics.threshold) metrics.generation++;
        metrics.threshold = threshold;
        metrics.displayed = threshold ? 5 : 9;
      }),
      setScreenPathFiltering: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
    };
    const dataset = {
      layers: [
        { id: 'file-line', name: 'roads', geometry_type: 'polyline' },
        { id: 'file-polygon', name: 'roads', geometry_type: 'polygon' },
      ],
    };
    const readVector = vi.fn(async (_file: File, _options: { signal: AbortSignal }) => dataset);
    const enabled = document.querySelector<HTMLInputElement>('#geometry-lod')!;
    enabled.checked = options.enabled ?? enabled.checked;
    await mountGeometryLodExample(map as never, { readVector } as never);
    const input = document.querySelector<HTMLInputElement>('#file-input')!;
    const select = () => {
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: [{ name: 'berlin.gpkg', arrayBuffer: async () => new ArrayBuffer(8) }],
      });
      input.dispatchEvent(new Event('change'));
    };
    return { map, select, enabled, readVector, dataset, metrics };
  }

  it('starts with geometry simplification and screen filtering disabled in the actual example', async () => {
    const { map, enabled } = await setup();
    expect(enabled.checked).toBe(false);
    expect(document.querySelector<HTMLInputElement>('#screen-path-filtering')!.checked).toBe(false);
    expect(document.querySelector<HTMLInputElement>('#pixel-tolerance')!.disabled).toBe(true);
    expect(map.setGeometryLod).toHaveBeenLastCalledWith(false);
    expect(map.setScreenPathFiltering).toHaveBeenLastCalledWith(false);
    expect(map.geometryStats).not.toHaveBeenCalled();
  });

  it('restores disabled defaults after both controls are enabled', async () => {
    const { map, enabled } = await setup({ enabled: true });
    const screen = document.querySelector<HTMLInputElement>('#screen-path-filtering')!;
    screen.checked = true;
    screen.dispatchEvent(new Event('change'));
    expect(map.setScreenPathFiltering).toHaveBeenLastCalledWith(true);
    document.getElementById('reset-detail')!.click();
    await vi.waitFor(() => expect(map.setGeometryLod).toHaveBeenLastCalledWith(false));
    expect(enabled.checked).toBe(false);
    expect(screen.checked).toBe(false);
    expect(map.setScreenPathFiltering).toHaveBeenLastCalledWith(false);
    expect(document.querySelector<HTMLInputElement>('#pixel-tolerance')!.value).toBe('0.5');
    expect(document.querySelector<HTMLInputElement>('#pixel-tolerance')!.disabled).toBe(true);
  });

  it('passes selected tables to the native worker and binds same-name layers by ID', async () => {
    const { map, select, readVector, dataset } = await setup();
    select();
    await vi.waitFor(() => expect(map.addSource).toHaveBeenCalledOnce());
    expect(readVector).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'berlin.gpkg' }),
      expect.objectContaining({
        geoPackage: {
          layers: ['roads', 'landuse'],
          workerUrl: expect.stringMatching(/\/emap-geopackage-worker\.js$/),
          onProgress: expect.any(Function),
        },
        geoPackageWasmUrl: expect.stringMatching(/\/sql-wasm\.wasm$/),
        signal: expect.any(AbortSignal),
      }),
    );
    expect(map.addSource).toHaveBeenCalledWith('geometry-1', {
      type: 'vector',
      format: 'native',
      data: dataset,
    });
    expect(fitExampleSource).toHaveBeenCalledWith(map, 'geometry-1');
    await vi.waitFor(() => expect(document.getElementById('status')!.dataset.state).toBe('ready'));
    expect(map.addLayer).toHaveBeenCalledTimes(2);
    expect(map.addLayer).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'geometry-1', 'source-layer': lineLayerId, type: 'line' }),
    );
    expect(map.addLayer).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'geometry-1',
        'source-layer': polygonLayerId,
        type: 'fill',
      }),
    );
  });

  it('aborts a superseded worker import and ignores its late result', async () => {
    const { map, select, readVector, dataset } = await setup();
    const late = Promise.withResolvers<typeof dataset>();
    readVector.mockReturnValueOnce(late.promise);
    select();
    await vi.waitFor(() => expect(readVector).toHaveBeenCalledOnce());
    const signal = readVector.mock.calls[0][1].signal;
    select();
    await vi.waitFor(() => expect(map.addSource).toHaveBeenCalledOnce());
    expect(signal.aborted).toBe(true);
    late.resolve(dataset);
    await late.promise;
    expect(map.addSource).toHaveBeenCalledOnce();
    expect(map.addSource.mock.calls[0][0]).toBe('geometry-2');
  });

  function toggle(enabled: HTMLInputElement, checked: boolean) {
    enabled.checked = checked;
    enabled.dispatchEvent(new Event('change'));
  }
  const status = () => document.getElementById('status')!;
  const stats = () => document.getElementById('geometry-stats')!;
  it('keeps full detail until display simplification is enabled and reuses thresholds for identical tolerance', async () => {
    const { map, select, enabled, metrics } = await setup();
    select();
    await vi.waitFor(() => expect(status().dataset.state).toBe('ready'));
    expect(map.setGeometryLod).toHaveBeenLastCalledWith(false);
    expect(metrics.generation).toBe(0);
    await vi.waitFor(() => expect(stats().dataset.displayed).toBe('9'));
    toggle(enabled, true);
    expect(map.setGeometryLod).toHaveBeenLastCalledWith({ pixelTolerance: 0.5 });
    toggle(enabled, true);
    expect(metrics.generation).toBe(1);
    await vi.waitFor(() => expect(stats().dataset.displayed).toBe('5'));
    expect(stats().dataset.original).toBe('9');
    expect(map.addSource).toHaveBeenCalledOnce();
  });
  it('coalesces pending statistics and keeps disabled geometry at full detail', async () => {
    const { map, select, enabled } = await setup();
    select();
    await vi.waitFor(() => expect(status().dataset.state).toBe('ready'));
    toggle(enabled, true);
    toggle(enabled, true);
    toggle(enabled, false);
    await vi.waitFor(() => expect(stats().dataset.displayed).toBe('9'));
    expect(map.geometryStats).toHaveBeenCalledOnce();
    expect(map.setGeometryLod).toHaveBeenLastCalledWith(false);
  });
  it('reports a threshold failure and permits a retry while retaining the layer', async () => {
    const { map, select, enabled } = await setup();
    select();
    await vi.waitFor(() => expect(status().dataset.state).toBe('ready'));
    map.setGeometryLod.mockImplementationOnce(() => {
      throw new Error('generation failed');
    });
    toggle(enabled, true);
    expect(status().dataset.state).toBe('error');
    expect(status().textContent).toBe('generation failed');
    expect(enabled.checked).toBe(false);
    expect(map.setGeometryLod).toHaveBeenLastCalledWith(false);
    expect(unloadExampleSource).not.toHaveBeenCalled();
    toggle(enabled, true);
    expect(status().dataset.state).toBe('ready');
    expect(map.setGeometryLod).toHaveBeenLastCalledWith({ pixelTolerance: 0.5 });
    expect(map.addSource).toHaveBeenCalledOnce();
    expect(map.setGeometryLod.mock.calls.filter(([setting]) => !!setting)).toHaveLength(2);
  });
  it('samples only the replacement source when a frame was queued before replacement', async () => {
    const { map, select, enabled } = await setup();
    select();
    await vi.waitFor(() => expect(status().dataset.state).toBe('ready'));
    toggle(enabled, true);
    select();
    await vi.waitFor(() => expect(map.addSource).toHaveBeenCalledTimes(2));
    expect(unloadExampleSource).toHaveBeenCalledWith(map, 'geometry-1');
    expect(status().dataset.state).toBe('ready');
    expect(map.setGeometryLod).toHaveBeenLastCalledWith({ pixelTolerance: 0.5 });
    await vi.waitFor(() => expect(map.geometryStats).toHaveBeenCalledWith('geometry-2'));
    expect(map.geometryStats).not.toHaveBeenCalledWith('geometry-1');
  });
  it('aborts pending input and detaches all render callbacks before disposal', async () => {
    const { map, select, readVector, dataset } = await setup({ enabled: true });
    const late = Promise.withResolvers<typeof dataset>();
    readVector.mockReturnValueOnce(late.promise);
    select();
    await vi.waitFor(() => expect(readVector).toHaveBeenCalledOnce());
    window.dispatchEvent(new Event('pagehide'));
    map.setScreenPathFiltering.mockClear();
    late.resolve(dataset);
    await late.promise;
    expect(map.dispose).toHaveBeenCalledOnce();
    expect(readVector.mock.calls[0][1].signal.aborted).toBe(true);
    expect(map.off.mock.calls).toEqual(map.on.mock.calls);
    expect(map.addSource).not.toHaveBeenCalled();
    expect(map.setScreenPathFiltering).not.toHaveBeenCalled();
  });
  it.each([false, true])(
    'retains prior source and simplification intent on import failure (enabled before load %s)',
    async (before) => {
      const { map, select, readVector, dataset, enabled } = await setup();
      select();
      await vi.waitFor(() => expect(status().dataset.state).toBe('ready'));
      if (before) toggle(enabled, true);
      const failed = Promise.withResolvers<typeof dataset>();
      readVector.mockReturnValueOnce(failed.promise);
      select();
      await vi.waitFor(() => expect(readVector).toHaveBeenCalledTimes(2));
      if (!before) toggle(enabled, true);
      failed.reject(new Error('B import failed'));
      await vi.waitFor(() => expect(status().dataset.state).toBe('error'));
      expect(map.setGeometryLod).toHaveBeenLastCalledWith({ pixelTolerance: 0.5 });
      expect(status().textContent).toBe('B import failed');
      expect(unloadExampleSource).not.toHaveBeenCalled();
      expect(map.addSource).toHaveBeenCalledOnce();
    },
  );
});
