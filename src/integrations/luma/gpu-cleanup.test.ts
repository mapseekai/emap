import { Resource } from '@luma.gl/core';
import { WebGLCanvasContext, WebGLDevice } from '@luma.gl/core/webgl';
import { WebGPUDevice } from '@luma.gl/core/webgpu';
import { expect, it, vi } from 'vitest';
import { destroyDevice } from './gpu-cleanup';

const { WebGPUCanvasContext } = await import(
  new URL('./adapter/webgpu-canvas-context.js', import.meta.resolve('@luma.gl/core/webgpu')).href
);

const { WebGPUCanvasAttachments } = await import(
  new URL('./adapter/webgpu-canvas-attachments.js', import.meta.resolve('@luma.gl/core/webgpu'))
    .href
);

class TestFramebuffer extends Resource {
  readonly destroyFramebuffer = vi.fn();

  protected override onDestroy(): void {
    this.destroyFramebuffer();
  }
}

function attachedDevice() {
  const framebuffer = new TestFramebuffer();
  const stopObservers = vi.fn();
  const canvasContext = Object.assign(Object.create(WebGLCanvasContext.prototype), {
    _framebuffer: framebuffer,
    destroyed: false,
    _stopObservers: stopObservers,
  }) as WebGLCanvasContext;
  const context = {
    device: null as WebGLDevice | null,
    extensions: { EXT_color_buffer_float: {} },
  };
  const gl = { luma: context } as unknown as WebGL2RenderingContext;
  const destroyCommandBuffer = vi.fn();
  const contextEvents = new AbortController();
  const device = Object.assign(Object.create(WebGLDevice.prototype), {
    gl,
    handle: gl,
    props: { ownsHandle: false },
    extensions: context.extensions,
    contextEvents,
    canvasContext,
    commandEncoder: { commandBuffer: { destroy: destroyCommandBuffer }, destroy: vi.fn() },
  }) as WebGLDevice;
  context.device = device;
  return { device, gl, framebuffer, stopObservers, destroyCommandBuffer, contextEvents };
}

it('detaches the WebGL device even if dropping queued commands fails', () => {
  const { device, gl, stopObservers, destroyCommandBuffer } = attachedDevice();
  const error = new Error('Pending command buffer cleanup failed');
  destroyCommandBuffer.mockImplementationOnce(() => {
    throw error;
  });

  expect(() => destroyDevice(device)).toThrow(expect.objectContaining({ errors: [error] }));
  expect(WebGLDevice.getDeviceFromContext(gl)).toBeNull();
  expect(stopObservers).toHaveBeenCalledOnce();
  expect(device.extensions).toEqual({});
});

it('detaches a reusable WebGL context even if its framebuffer cleanup fails', () => {
  const { device, gl, framebuffer, stopObservers, contextEvents } = attachedDevice();
  const error = new Error('Framebuffer cleanup failed');
  framebuffer.destroyFramebuffer.mockImplementationOnce(() => {
    throw error;
  });

  expect(() => destroyDevice(device)).toThrow(
    expect.objectContaining({ errors: [expect.objectContaining({ errors: [error] })] }),
  );
  expect(WebGLDevice.getDeviceFromContext(gl)).toBeNull();
  expect(contextEvents.signal.aborted).toBe(true);
  expect(framebuffer.destroyFramebuffer).toHaveBeenCalledOnce();
  expect(stopObservers).toHaveBeenCalledOnce();
  expect(device.extensions).toEqual({});
});

it.each(['succeeds', 'fails'] as const)(
  'destroys the WebGPU handle and unconfigures once when framebuffer cleanup %s',
  (outcome) => {
    const framebuffer = new TestFramebuffer();
    const unconfigure = vi.fn();
    const destroyHandle = vi.fn();
    const canvasContext = Object.assign(Object.create(WebGPUCanvasContext.prototype), {
      attachments: Object.assign(Object.create(WebGPUCanvasAttachments.prototype), { framebuffer }),
      destroyed: false,
      handle: { unconfigure },
      _stopObservers: vi.fn(),
    }) as NonNullable<WebGPUDevice['canvasContext']>;
    const device = Object.assign(Object.create(WebGPUDevice.prototype), {
      canvasContext,
      props: { ownsHandle: true },
      handle: { destroy: destroyHandle },
    }) as WebGPUDevice;

    if (outcome === 'fails') {
      const error = new Error('Framebuffer cleanup failed');
      framebuffer.destroyFramebuffer.mockImplementationOnce(() => {
        throw error;
      });
      expect(() => destroyDevice(device)).toThrow(
        expect.objectContaining({ errors: [expect.objectContaining({ errors: [error] })] }),
      );
    } else {
      destroyDevice(device);
    }

    expect(framebuffer.destroyFramebuffer).toHaveBeenCalledOnce();
    expect(unconfigure).toHaveBeenCalledOnce();
    expect(destroyHandle).toHaveBeenCalledOnce();
    expect(device.canvasContext).toBeNull();
  },
);
