import type { RebuildInput, RebuildOutput } from '../../domain/data/spatial-rebuild';
import type { TaskHandle } from '@mapseekai/tasklane';

export async function rebuildSpatial(
  payload: RebuildInput,
  workingBytes: number,
  signal: AbortSignal,
) {
  const [{ SessionOwner, taskValue }, { packetByteLength }] = await Promise.all([
    import('./runtime'),
    import('@mapseekai/tasklane'),
  ]);
  signal.throwIfAborted();
  const owner = new SessionOwner(
    'geometry',
    new URL(/* @vite-ignore */ 'emap-geometry-worker.js', import.meta.url),
  );
  try {
    const task = owner.ensureSession().enqueue('spatial', {
      budget: {
        inputBytes: packetByteLength(payload),
        scratchBytes: workingBytes,
        outputBytes: workingBytes,
      },
      signal,
      cancellation: 'terminate',
      prepare: () => ({ payload }),
    }) as TaskHandle<RebuildOutput>;
    return await taskValue(task);
  } finally {
    await owner.close();
  }
}
