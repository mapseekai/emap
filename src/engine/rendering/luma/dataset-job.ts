import { output, type HostContext } from '@mapseekai/tasklane/host';
import type { DatasetGeometryPacket } from '../../../domain/geometry/mesh';
import { collectTransferables } from '../../worker/transferables';
import { buildDatasetGeometry } from './dataset-geometry';

export function buildDatasetJob(payload: unknown, host: HostContext) {
  host.signal.throwIfAborted();
  const { datasetPacket } = payload as { datasetPacket: DatasetGeometryPacket };
  const result = buildDatasetGeometry(datasetPacket);
  host.signal.throwIfAborted();
  return output(result, collectTransferables(result));
}
