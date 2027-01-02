import { packetByteLength, type TaskHandle, type WorkerRuntime } from '@mapseekai/tasklane';
import type { DatasetGeometryPacket, PackedDatasetGeometry } from '../../domain/geometry/mesh';
import { SessionOwner, taskValue } from './runtime';

/** A painter owns the session, while each request owns only the expanded chunk columns. */
export class DatasetGeometryWorker {
  private readonly owner: SessionOwner;
  constructor(runtime?: WorkerRuntime) {
    this.owner = new SessionOwner(
      'geometry',
      new URL(/* @vite-ignore */ 'emap-geometry-worker.js', import.meta.url),
      runtime,
    );
  }
  async pack(packet: DatasetGeometryPacket, bytes: number, signal: AbortSignal) {
    signal.throwIfAborted();
    const payload = { datasetPacket: packet };
    const task = this.owner.ensureSession().enqueue('geometry', {
      budget: {
        inputBytes: packetByteLength(payload),
        scratchBytes: bytes,
        outputBytes: bytes,
      },
      signal,
      cancellation: 'terminate',
      prepare: () => ({
        payload,
        transfer: [packet.coordinates.buffer, packet.offsets.buffer, packet.features.buffer],
      }),
    }) as TaskHandle<PackedDatasetGeometry>;
    return await taskValue(task);
  }
  close() {
    return this.owner.close();
  }
}
