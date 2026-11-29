import type { Device } from '@luma.gl/core';
import { WebGLDevice } from '@luma.gl/core/webgl';

export function cleanupGpu(actions: Iterable<() => void>): void {
  const errors: unknown[] = [];
  for (const action of actions) {
    try {
      action();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'GPU resource cleanup failed');
}
export function destroyDevice(device: Device): void {
  if (!(device instanceof WebGLDevice)) {
    cleanupGpu([
      () => {
        device.canvasContext?.destroy();
        // Leave a failed canvas cleanup attached for device.destroy() to retry.
        device.canvasContext = null;
      },
      () => device.destroy(),
    ]);
    return;
  }

  // luma.gl 10.0.0 leaves the pending command buffer and WebGL extension cache behind.
  cleanupGpu([
    () => device.commandEncoder.commandBuffer.destroy(),
    // A cached framebuffer failure must not prevent the device from detaching the context.
    () => device.canvasContext.destroy(),
    () => device.destroy(),
    () => {
      for (const name of Object.keys(device.extensions)) {
        Reflect.deleteProperty(device.extensions, name);
      }
    },
  ]);
}
