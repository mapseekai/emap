import { arcIndex } from '../../domain/data/arcs';
import { datasetColumns } from '../compute/memory';
import type { StagedVector } from './geojson';

export function topologyPeak(inputs: readonly StagedVector[]) {
  const buffers = new Set<ArrayBufferLike>();
  let vertices = 0;
  let paths = 0;
  let offsets = 0;
  for (const input of inputs) {
    for (const column of datasetColumns(input)) buffers.add(column.buffer);
    for (const layer of input.layers) {
      if (layer.geometry_type !== 'polygon' && layer.geometry_type !== 'polyline') continue;
      const { arcIds, partOffsets, featureOffsets } = layer.shapes;
      const parts = partOffsets.length - 1;
      paths += parts;
      offsets += partOffsets.byteLength + featureOffsets.byteLength;
      const { arcs } = input;
      if (!arcs) continue;
      vertices += parts;
      for (const ref of arcIds) vertices += arcs.nn[arcIndex(ref)] - 1;
    }
  }
  let retained = 0;
  for (const buffer of buffers) retained += buffer.byteLength;
  // Private XY, path lengths, native offsets and bounds. The kernel holds point chains,
  // path IDs, endpoint buckets and ring flags while writing the replacement collection.
  const staged = 16 * vertices + 40 * paths;
  const scratch = 12 * vertices + paths + 16;
  // A fully split path has one two-point arc and one signed reference per segment.
  const candidate = 76 * (vertices - paths) + offsets;
  return Math.max(2 * retained, staged + scratch + candidate);
}
