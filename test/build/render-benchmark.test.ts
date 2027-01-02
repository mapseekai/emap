import { afterEach, expect, it, vi } from 'vitest';
import { createHeapSampler } from '../../scripts/benchmark-heap.mjs';
import {
  measureCanvasRaster,
  measureInteraction,
} from '../../scripts/benchmark-render-observations.mjs';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('charges input and settling to the same interaction clock', async () => {
  let now = 200;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const result = await measureInteraction(
    async () => {
      now += 350;
    },
    async () => {
      now += 20;
      return 'rendered';
    },
  );
  expect(result).toEqual({ ms: 370, inputMs: 350, settleMs: 20, observation: 'rendered' });
});

function rasterHarness(skipZoom: boolean) {
  let now = 0;
  let frames = 0;
  let camera = { center: [0, 0], scale: 1 };
  const render = () => {
    frames++;
  };
  const demo = {
    metadata: { filename: 'input.tif', levels: [{ width: 32, height: 32 }] },
    stats: () => ({ committedFrames: frames, presentedTiles: frames }),
    processing: () => null,
    load: render,
    map: {
      getCamera: () => camera,
      getRenderer: () => 'canvas2d',
      getCenter: () => camera.center,
      raster: { setStyle: render },
      jumpTo(next: typeof camera) {
        camera = next;
        if (!skipZoom) render();
      },
      easeTo({ offset }: { offset: number[] }) {
        camera = { ...camera, center: offset };
        render();
      },
    },
  };
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('window', { geotiffDemo: demo });
  vi.stubGlobal('document', { querySelector: () => ({ files: [{}] }) });
  vi.stubGlobal('innerWidth', 960);
  vi.stubGlobal('innerHeight', 640);
  vi.stubGlobal('devicePixelRatio', 1);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    queueMicrotask(() => {
      now += skipZoom ? 10000 : 16;
      cb(now);
    });
  });
}

it('charges only the first complete raster frame and separately times the stability check', async () => {
  rasterHarness(false);
  const result = await measureCanvasRaster();
  expect(result.records).toHaveLength(10);
  for (const row of result.records) {
    expect(row).toMatchObject({ firstCommittedMs: 16, totalMs: 16, verifiedMs: 48 });
  }
});

it('rejects a warm raster action when the only visible frame predates it', async () => {
  rasterHarness(true);
  await expect(measureCanvasRaster()).rejects.toThrow(/did not settle: zoom-4x/);
});

function browserHeap(failing: string) {
  const origin = 'http://127.0.0.1:4197';
  const calls: string[] = [];
  const sample = createHeapSampler(
    {
      async send(method: string, params: { targetId?: string }, session?: string) {
        if (method === 'Target.getTargets')
          return {
            targetInfos: [
              { type: 'page', targetId: 'app', url: origin + '/index.html' },
              { type: 'worker', targetId: 'worker', url: 'blob:' + origin + '/a' },
              { type: 'page', targetId: 'unrelated', url: origin + '0/other' },
            ],
          };
        if (method === 'Target.attachToTarget') return { sessionId: params.targetId };
        if (method === 'Runtime.getIsolateId') return { id: session };
        if (session === 'worker' && method === failing) throw Error('interrupted');
        if (method === 'HeapProfiler.collectGarbage') calls.push(String(session));
        return { usedSize: 2048 };
      },
    },
    origin,
  );
  return { sample, calls };
}

it('collects and reads the benchmark page and its blob worker', async () => {
  const { sample, calls } = browserHeap('');
  expect(await sample(true)).toMatchObject([
    { sessionId: 'app', kind: 'page', usedSize: 2048 },
    { sessionId: 'worker', kind: 'worker', usedSize: 2048 },
  ]);
  await sample();
  expect(calls).toEqual(['app', 'worker']);
});

it.each(['HeapProfiler.collectGarbage', 'Runtime.getHeapUsage'])(
  'rejects a partial memory checkpoint on %s failure',
  async (method) => {
    const { sample } = browserHeap(method);
    await expect(sample(true)).rejects.toThrow(/Incomplete worker sample.*interrupted/);
  },
);
