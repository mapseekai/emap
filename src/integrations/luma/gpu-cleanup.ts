import type { Device } from '@luma.gl/core';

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
  cleanupGpu([() => device.canvasContext?.destroy(), () => device.destroy()]);
}
