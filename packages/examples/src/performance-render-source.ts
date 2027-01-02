import type { MapInstance } from '@mapseekai/emap';
import type { GpuRenderer } from '../../../src/integrations/luma/gpu-renderer';
import { registerPerformanceSource, type ExampleRenderMetrics } from './performance-monitor';

export function gpuMetrics(gpu: GpuRenderer): ExampleRenderMetrics {
  const stats = gpu.stats,
    text = gpu.textStats;
  return {
    backend: gpu.backend === 'webgpu' ? 'WebGPU' : 'WebGL2',
    frames: stats.frames,
    drawCalls: stats.drawCalls,
    uploadedBytes:
      stats.uploadedBytes +
      stats.pixelTextureUploadedBytes +
      ('bufferUploadedBytes' in text && typeof text.bufferUploadedBytes === 'number'
        ? text.bufferUploadedBytes
        : 0) +
      ('textureUploadedBytes' in text && typeof text.textureUploadedBytes === 'number'
        ? text.textureUploadedBytes
        : 0),
    gpuBytes: gpu.memoryStats.nominalKnownGpuBytes,
  };
}

export function monitorExampleMap(map: MapInstance, root: Document): void {
  const unregister = registerPerformanceSource(() => {
    const rendering = map.services.get('rendering');
    if (!rendering) return null;
    const stats = rendering.stats();
    return {
      backend:
        stats.renderer === 'webgl2'
          ? 'WebGL2'
          : stats.renderer === 'webgpu'
            ? 'WebGPU'
            : 'Canvas2D',
      frames: stats.frames,
      drawCalls: stats.drawCalls ?? stats.draws,
      uploadedBytes:
        stats.uploadedBytes === undefined
          ? undefined
          : stats.uploadedBytes + (stats.pixelTextureUploadedBytes ?? 0),
      gpuBytes: stats.memory?.nominalKnownGpuBytes,
      cpuMs: stats.cpuSubmitMs,
      gpuMs: stats.gpuTimings?.at(-1),
      pending: stats.pending,
    };
  }, root);
  map.once('dispose', unregister);
}
