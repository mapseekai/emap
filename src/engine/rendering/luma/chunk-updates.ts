import type { DataLayer, VectorDataset } from '../../../domain/data/dataset';
import type { GeometryBuffer } from '../../../domain/geometry/mesh';
import type { FeaturePartition } from '../geometry/dataset-painter';
import { datasetGeometry, type MeshStyle } from './dataset-geometry';
import { PATH_STRIDE } from './path-geometry';

export interface RowPatch {
  slot: number;
  before: GeometryBuffer;
  after: GeometryBuffer;
  vertex: number;
  index: number;
}

/** Repack complete affected features, including all holes, joins and measured suffixes.
 * Changes in capacity or encoding must fall back before the first write. */
export function rowPatches(
  dataset: VectorDataset,
  layer: DataLayer,
  layout: FeaturePartition,
  chunk: number,
  style: MeshStyle,
  buffers: GeometryBuffer[],
  offsets: Uint32Array,
  dirty: Set<number>,
): RowPatch[] | undefined {
  const start = layout.offsets[chunk],
    end = layout.offsets[chunk + 1];
  if (!dirty.size || dirty.size >= end - start) return;
  const patches: RowPatch[] = [];
  for (const row of dirty) {
    const at = layout.order.subarray(start, end).indexOf(row);
    if (at < 0) return;
    const local = datasetGeometry(dataset, layer, layout, chunk, { ...style, rows: [row] });
    if (local.length !== buffers.length) return;
    for (const [slot, after] of local.entries()) {
      const packed = buffers[slot];
      if (packed.kind !== after.kind || after.solidPath !== packed.solidPath) return;
      const field = at * 3 + (after.kind === 'fill' ? 1 : 0);
      const vertex = offsets[field],
        limit = offsets[field + 3];
      if (limit - vertex !== after.vertices.length) return;
      const before = { ...after, vertices: packed.vertices.subarray(vertex, limit) };
      if (packed.polygon) {
        // Interleaved rows can exchange an outline record for a triangle at equal byte length.
        for (let i = 6; i < before.vertices.length; i += PATH_STRIDE)
          if (before.vertices[i] !== after.vertices[i]) return;
      }
      let index = 0;
      if (after.indices) {
        index = offsets[field + 1];
        const stop = offsets[field + 4];
        if (
          stop - index !== after.indices.length ||
          !packed.indices ||
          !(after.indices instanceof Uint32Array)
        )
          return;
        before.indices = packed.indices.subarray(index, stop);
        for (let i = 0; i < after.indices.length; i++) after.indices[i] += vertex / 4;
      }
      patches.push({ slot, before, after, vertex, index });
    }
  }
  return patches;
}
