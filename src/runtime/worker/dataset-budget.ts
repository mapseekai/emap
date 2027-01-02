import type { VectorDataset } from '../../domain/data/dataset';
import {
  FRAME_ROWS,
  projectionLayout,
  type FieldProjection,
} from '../../engine/compute/worker-pages';
import { workerDataByteBound } from '../../integrations/mapshaper/worker-data';
import { IMPORT_BYTES } from '../../integrations/tasklane/runtime';

/** Reserve detached column spans, frame headers and the enclosing snapshot metadata. */
export function datasetBudget(input: VectorDataset, snapshot: string, options?: unknown): number {
  let extra = 18 * snapshot.length + 1024 * Math.ceil((input.arcs?.nn.length ?? 0) / FRAME_ROWS);
  const layers = input.layers.map(({ data, ...layer }) => {
    const ids = layer.featureIds;
    extra += Math.ceil(ids.length / FRAME_ROWS) * (1024 + 6 * layer.id.length);
    return { ...layer, records: data?.getRecords() };
  });
  const bytes = workerDataByteBound({ ...input, layers, options }, IMPORT_BYTES, 'page');
  return Math.min(IMPORT_BYTES, bytes + extra);
}

export function projectionBudget(
  packedBytes: number,
  snapshot: string,
  selection: FieldProjection,
) {
  const { width, rows } = projectionLayout(selection.columns);
  const count = selection.ids.length;
  const header = 1024 + width + 6 * (selection.layerId.length + snapshot.length);
  const inputBytes = workerDataByteBound({ snapshot, selection }, IMPORT_BYTES, 'page');
  const outputBytes = Math.min(
    IMPORT_BYTES,
    // Packed input already covers each present value. IDs expand to JSON and rows may be empty.
    packedBytes +
      4096 +
      6 * snapshot.length +
      count * (width + 64) +
      Math.ceil(count / rows) * header,
  );
  return { inputBytes, outputBytes, scratchBytes: Math.max(inputBytes, outputBytes) };
}
