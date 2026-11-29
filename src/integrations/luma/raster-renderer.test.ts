import type { DeviceProps, TextureProps } from '@luma.gl/core';
import { PerspectiveTransform } from '../../domain/geo/perspective-transform';
import { AffineTransform } from '../../domain/geo/transform';
import { describe, it, expect, vi } from 'vitest';
import { NumericRasterRenderer } from './raster-renderer';

const { createWebglDevice } = vi.hoisted(() => ({
  createWebglDevice: vi.fn<(props: DeviceProps) => object>(),
}));

vi.mock('@luma.gl/core/webgl', () => ({
  WebGLDevice: class {
    constructor(props: DeviceProps) {
      return createWebglDevice(props);
    }
  },
}));

function setup(backend: 'webgl' | 'webgpu' = 'webgl') {
  const copied: Uint16Array[] = [];
  const writes: unknown[] = [],
    copies: any[] = [];
  function makeTexture(options: TextureProps) {
    const sampler = { destroy: vi.fn() };
    const view = { destroy: vi.fn() };
    return {
      ...options,
      destroy: vi.fn(() => {
        try {
          sampler.destroy();
        } finally {
          view.destroy();
        }
      }),
      sampler,
      view,
      writeData: (a: Uint16Array, options: unknown) => {
        copied.push(a.slice());
        writes.push(options);
      },
    };
  }
  const textures: ReturnType<typeof makeTexture>[] = [];
  const canvasContext = { destroy: vi.fn() };
  const device = {
    commandEncoder: { copyTextureToTexture: (options: any) => copies.push(options) },
    submit: vi.fn(),
    isLost: false,
    lost: new Promise<void>(() => {}),
    limits: { maxTextureDimension2D: 16384 },
    canvasContext,
    destroy: vi.fn(function (this: { canvasContext: typeof canvasContext | null }) {
      this.canvasContext?.destroy();
    }),
    createTexture: vi.fn((options: TextureProps) => {
      const texture = makeTexture(options);
      textures.push(texture);
      return texture;
    }),
    createBuffer: vi.fn(() => ({ destroy: vi.fn() })),
  };
  const gpu = new (NumericRasterRenderer as any)(
    new EventTarget(),
    device,
    backend,
    vi.fn(),
  ) as NumericRasterRenderer;
  const tile: any = {
    key: '0:0:0',
    window: [0, 0, 2, 2],
    core: [0, 0, 2, 2],
    bounds: [0, 0, 2, 2],
  };
  return { gpu, device, canvasContext, copied, textures, tile, writes, copies };
}
it('rejects a WebGL wait when no completion fence can be created', async () => {
  const { gpu, device } = setup();
  Object.assign(device, {
    gl: { SYNC_GPU_COMMANDS_COMPLETE: 1, fenceSync: () => null },
  });

  await expect(gpu.waitForIdle()).rejects.toThrow('Unable to create GPU completion fence.');
});

describe('numeric raster upload memory ownership', () => {
  it('reuses one bounded scratch buffer and releases it with textures', () => {
    const { gpu, tile, copied, textures } = setup();
    const first = gpu.upload(tile, { width: 2, height: 2, data: [new Uint16Array(4).fill(65535)] });
    const second = gpu.upload(
      { ...tile, key: 'second' },
      { width: 2, height: 2, data: [new Uint16Array(4).fill(256)] },
    );
    expect(gpu.stats.packingAllocations).toBe(1);
    expect(gpu.stats.packingScratchBytes).toBe(32);
    expect(copied[0][0]).toBe(65535);
    expect(copied[1][0]).toBe(256);
    expect(copied[1][1]).toBe(0);
    expect(gpu.stats.liveTextureBytes).toBe(64);
    gpu.release(first);
    expect(textures[0].sampler.destroy).toHaveBeenCalledOnce();
    expect(textures[0].view.destroy).toHaveBeenCalledOnce();
    expect(gpu.stats.liveTextureBytes).toBe(32);
    gpu.dispose();
    gpu.dispose();
    for (const texture of textures) {
      expect(texture.destroy).toHaveBeenCalledOnce();
      expect(texture.sampler.destroy).toHaveBeenCalledOnce();
      expect(texture.view.destroy).toHaveBeenCalledOnce();
    }
    expect(gpu.stats.liveTextureBytes).toBe(0);
    expect(gpu.stats.packingScratchBytes).toBe(0);
    expect(() =>
      gpu.upload(second.tile, { width: 2, height: 2, data: [new Uint16Array(4)] }),
    ).toThrow();
  });
  it('releases the WebGL texture, sampler, and view after a partial upload fails', () => {
    const { gpu, tile, textures, device } = setup();
    const error = new Error('uniform creation failed');
    device.createBuffer.mockImplementationOnce(() => {
      throw error;
    });

    expect(() => gpu.upload(tile, { width: 2, height: 2, data: [new Uint16Array(4)] })).toThrow(
      error,
    );
    expect(gpu.stats.liveTextures).toBe(0);
    gpu.dispose();

    const [texture] = textures;
    expect(texture.destroy).toHaveBeenCalledOnce();
    expect(texture.sampler.destroy).toHaveBeenCalledOnce();
    expect(texture.view.destroy).toHaveBeenCalledOnce();
  });
  it('uses WebGPU texture destruction for its sampler and default view', () => {
    const { gpu, tile, textures } = setup('webgpu');
    const entry = gpu.upload(tile, { width: 2, height: 2, data: [new Uint16Array(4)] });
    gpu.release(entry);
    gpu.dispose();

    const [texture] = textures;
    expect(texture.destroy).toHaveBeenCalledOnce();
    expect(texture.sampler.destroy).toHaveBeenCalledOnce();
    expect(texture.view.destroy).toHaveBeenCalledOnce();
  });
  it('uploads UInt8 subwindows with row stride and copies exact integer halo borders', () => {
    const { gpu, tile, writes, copies, device } = setup();
    const a = { ...tile, key: 'a', level: { id: 0 }, core: [0, 0, 2, 2], window: [0, 0, 3, 2] };
    const b = { ...tile, key: 'b', level: { id: 0 }, core: [2, 0, 4, 2], window: [1, 0, 4, 2] };
    const data = new Uint8Array(4 * 2 * 4);
    const ta = gpu.uploadPrepared(a, { width: 4, height: 2, bits: 8, data }, [0, 0, 4, 2], true);
    const tb = gpu.uploadPrepared(b, { width: 4, height: 2, bits: 8, data }, [0, 0, 4, 2], true);
    expect(writes[1]).toMatchObject({
      x: 1,
      y: 0,
      width: 2,
      height: 2,
      byteOffset: 8,
      bytesPerRow: 16,
    });
    gpu.fillHalo(ta, [tb]);
    expect(copies[0]).toMatchObject({
      origin: [1, 0, 0],
      destinationOrigin: [2, 0, 0],
      width: 1,
      height: 2,
    });
    expect(device.submit).toHaveBeenCalledOnce();
    expect(gpu.stats.haloCopyBytes).toBe(8);
    expect(gpu.stats.packingScratchBytes).toBe(0);
    expect(gpu.stats.liveTextureBytes).toBe(48);
    gpu.dispose();
  });
  it('rejects an oversized window before allocating packing storage', () => {
    const { gpu, tile, device } = setup();
    expect(() =>
      gpu.upload(
        { ...tile, window: [0, 0, 4096, 4096] },
        { width: 1, height: 1, data: [new Uint16Array(1)] },
      ),
    ).toThrow();
    expect(gpu.stats.packingAllocations).toBe(0);
    expect(device.createTexture).not.toHaveBeenCalled();
    gpu.dispose();
  });
});

it('owns distinct deferred uniforms for disjoint perspective coverage and releases surplus slots', () => {
  const { gpu, device } = setup();
  const buffers: { destroy: ReturnType<typeof vi.fn>; write: ReturnType<typeof vi.fn> }[] = [];
  device.createBuffer = vi.fn(() => {
    const buffer = { destroy: vi.fn(), write: vi.fn() };
    buffers.push(buffer);
    return buffer;
  });
  const tile: any = {
    key: 'pose',
    core: [0, 0, 2, 2],
    window: [0, 0, 2, 2],
    bounds: [0, 0, 2, 2],
    level: { bits: [8, 8, 8], photometric: 2 },
  };
  const entry = gpu.upload(tile, {
    width: 2,
    height: 2,
    data: [new Uint8Array(4).fill(80), new Uint8Array(4).fill(160), new Uint8Array(4).fill(240)],
  });
  const pass = { setBindings: vi.fn(), draw: vi.fn(() => true) };
  const view = new PerspectiveTransform(new AffineTransform(20, -20, 100, 100), 200, 200, {
    pitch: 50,
    bearing: 35,
  });
  const method = Reflect.get(gpu, 'drawPerspectiveEntry');
  const draw = (regions: number[][]) =>
    method.call(
      gpu,
      pass,
      entry,
      view,
      200,
      200,
      250,
      250,
      { alphaBand: null, noData: null },
      { opacity: 0.5 },
      [0, 1, 2],
      [
        [0, 255],
        [0, 255],
        [0, 255],
      ],
      regions,
    );
  draw([
    [0, 0, 1, 2],
    [1, 0, 2, 2],
  ]);
  expect(gpu.stats.liveRegionUniforms).toBe(2);
  expect(pass.setBindings.mock.calls[0][0].rasterUniforms).not.toBe(
    pass.setBindings.mock.calls[1][0].rasterUniforms,
  );
  expect(buffers[1].write.mock.calls[0][0].byteLength).toBe(160);
  expect(buffers[2].write.mock.calls[0][0].slice(0, 4)).not.toEqual(
    buffers[1].write.mock.calls[0][0].slice(0, 4),
  );
  draw([[0, 0, 1, 2]]);
  expect(gpu.stats.liveRegionUniforms).toBe(1);
  expect(buffers[2].destroy).toHaveBeenCalledOnce();
  draw([
    [0, 0, 1, 2],
    [1, 0, 2, 2],
  ]);
  buffers[1].destroy.mockImplementationOnce(() => {
    throw new Error('region uniform destroy failed');
  });
  expect(() => gpu.release(entry)).toThrow('GPU resource cleanup failed');
  expect(gpu.stats.liveRegionUniforms).toBe(0);
  gpu.dispose();
  expect(buffers.every((b) => b.destroy.mock.calls.length === 1)).toBe(true);
});

it('releases the other tile resources and device when one texture destroy fails', () => {
  const { gpu, tile, textures, device, canvasContext } = setup();
  const data = { width: 2, height: 2, data: [new Uint16Array(4)] };
  const first = gpu.upload(tile, data);
  const second = gpu.upload({ ...tile, key: 'second' }, data);
  textures[0].sampler.destroy.mockImplementationOnce(() => {
    throw new Error('sampler destroy failed');
  });

  expect(() => gpu.dispose()).toThrow('GPU resource cleanup failed');
  gpu.dispose();

  expect(first.uniform.destroy).toHaveBeenCalledOnce();
  expect(second.uniform.destroy).toHaveBeenCalledOnce();
  for (const texture of textures) {
    expect(texture.destroy).toHaveBeenCalledOnce();
    expect(texture.sampler.destroy).toHaveBeenCalledOnce();
    expect(texture.view.destroy).toHaveBeenCalledOnce();
  }
  expect(canvasContext.destroy).toHaveBeenCalledOnce();
  expect(device.destroy).toHaveBeenCalledOnce();
  expect(gpu.stats).toMatchObject({
    liveTextures: 0,
    liveTextureBytes: 0,
    liveRegionUniforms: 0,
    packingScratchBytes: 0,
  });
});

function setupWebgl() {
  const loseContext = vi.fn();
  const gl = {
    getExtension: vi.fn(() => ({ loseContext })),
  } as unknown as WebGL2RenderingContext;
  const canvas = new EventTarget() as HTMLCanvasElement;
  function makeDevice() {
    const canvasContext = { destroy: vi.fn() };
    return {
      gl,
      isLost: false,
      isTextureFormatSupported: vi.fn(() => true),
      createShader: vi.fn(() => ({
        getCompilationInfo: vi.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
        destroy: vi.fn(),
      })),
      createRenderPipeline: vi.fn(() => ({ destroy: vi.fn() })),
      createBuffer: vi.fn(() => ({ destroy: vi.fn() })),
      createVertexArray: vi.fn(() => ({ setBuffer: vi.fn(), destroy: vi.fn() })),
      canvasContext,
      submit: vi.fn(),
      destroy: vi.fn(function (this: { canvasContext: typeof canvasContext | null }) {
        this.canvasContext?.destroy();
      }),
    };
  }

  const device = makeDevice();
  const replacement = makeDevice();
  createWebglDevice.mockReset().mockReturnValueOnce(device).mockReturnValueOnce(replacement);
  return { canvas, gl, device, replacement, loseContext };
}

it.each([
  { name: 'owned', borrowed: false },
  { name: 'borrowed', borrowed: true },
])('keeps a $name WebGL context across restoration', async ({ borrowed }) => {
  const { canvas, gl, device, replacement, loseContext } = setupWebgl();
  const gpu = await NumericRasterRenderer.create(
    canvas,
    'webgl',
    vi.fn(),
    borrowed ? gl : undefined,
  );
  device.isLost = true;

  const pending = gpu.recreate(new AbortController().signal);
  expect(device.destroy).toHaveBeenCalledOnce();
  expect(loseContext).not.toHaveBeenCalled();
  canvas.dispatchEvent(new Event('webglcontextrestored'));
  const next = await pending;

  expect(createWebglDevice).toHaveBeenLastCalledWith(expect.objectContaining({ _handle: gl }));
  expect(next.available).toBe(true);
  gpu.dispose();
  expect(loseContext).not.toHaveBeenCalled();
  next.dispose();
  next.dispose();
  expect(replacement.destroy).toHaveBeenCalledOnce();
  expect(loseContext).toHaveBeenCalledTimes(borrowed ? 0 : 1);
  if (!borrowed) expect(replacement.destroy).toHaveBeenCalledBefore(loseContext);
});

it('cancels a lost WebGL context wait without recreating a disposed device', async () => {
  const { canvas, device, loseContext } = setupWebgl();
  const gpu = await NumericRasterRenderer.create(canvas, 'webgl', vi.fn());
  device.isLost = true;
  const event = new Event('webglcontextlost', { cancelable: true });
  canvas.dispatchEvent(event);
  await gpu.lost;
  expect(event.defaultPrevented).toBe(true);
  expect(gpu.available).toBe(false);

  const controller = new AbortController();
  const pending = gpu.recreate(controller.signal);
  const reason = new Error('cancelled');
  const rejection = expect(pending).rejects.toBe(reason);
  controller.abort(reason);
  gpu.dispose();
  await rejection;
  canvas.dispatchEvent(new Event('webglcontextrestored'));

  expect(createWebglDevice).toHaveBeenCalledOnce();
  expect(device.destroy).toHaveBeenCalledOnce();
  expect(loseContext).toHaveBeenCalledOnce();
});

it('cleans up a replacement already initializing when recovery is cancelled', async () => {
  const { canvas, gl, replacement, loseContext } = setupWebgl();
  const gpu = await NumericRasterRenderer.create(canvas, 'webgl', vi.fn());
  const compiling = Promise.withResolvers<unknown[]>();
  const shaderRequested = Promise.withResolvers<void>();
  replacement.createShader.mockImplementationOnce(() => {
    shaderRequested.resolve();
    return { getCompilationInfo: vi.fn(() => compiling.promise), destroy: vi.fn() };
  });
  const controller = new AbortController();
  const reason = new Error('cancelled after restoration');
  const pending = gpu.recreate(controller.signal);
  const rejection = expect(pending).rejects.toBe(reason);
  canvas.dispatchEvent(new Event('webglcontextrestored'));
  await shaderRequested.promise;
  expect(createWebglDevice).toHaveBeenLastCalledWith(expect.objectContaining({ _handle: gl }));

  controller.abort(reason);
  gpu.dispose();
  expect(loseContext).not.toHaveBeenCalled();
  compiling.resolve([]);
  await rejection;

  expect(replacement.destroy).toHaveBeenCalledOnce();
  expect(loseContext).toHaveBeenCalledOnce();
  expect(replacement.destroy).toHaveBeenCalledBefore(loseContext);
});

it('keeps the initialization error and still loses the owned context after cleanup failure', async () => {
  const { canvas, device, loseContext } = setupWebgl();
  const initError = new Error('vertex array creation failed');
  const cleanupError = new Error('canvas context destroy failed');
  device.createVertexArray.mockImplementation(() => {
    throw initError;
  });
  device.canvasContext.destroy.mockImplementation(() => {
    throw cleanupError;
  });

  await expect(NumericRasterRenderer.create(canvas, 'webgl', vi.fn())).rejects.toMatchObject({
    message: 'Raster GPU initialization and cleanup failed',
    errors: [initError, expect.objectContaining({ message: 'GPU resource cleanup failed' })],
  });
  expect(device.createBuffer.mock.results[0].value.destroy).toHaveBeenCalledOnce();
  expect(device.destroy).toHaveBeenCalledOnce();
  expect(loseContext).toHaveBeenCalledOnce();
  expect(device.destroy).toHaveBeenCalledBefore(loseContext);
});
