import type { VectorDataset } from '../../../domain/data/dataset';
import type {
  RebuildInput,
  RebuildOutput,
  LayerBounds,
} from '../../../domain/data/spatial-rebuild';
import { ArcGroups } from './arc-groups';
import { FeatureTree } from './feature-tree';

export function rebuildInput(
  dataset: VectorDataset,
  features: ReadonlyMap<string, FeatureTree>,
  grouped: boolean,
) {
  const layers: LayerBounds[] = [];
  let bytes = 0;
  let working = 0;
  const buffers = new Set<ArrayBufferLike>();
  const include = (column: ArrayBufferView) => {
    if (!buffers.has(column.buffer)) bytes += column.buffer.byteLength;
    buffers.add(column.buffer);
  };
  let paths = grouped;
  for (const layer of dataset.layers) {
    if (!features.has(layer.id)) continue;
    const { id, geometry_type, shapes } = layer;

    working += 256 + layer.featureIds.length * 56;
    if (!shapes) {
      layers.push({ id, geometry_type, shapes });
      continue;
    }
    include(shapes.featureOffsets);
    if (geometry_type === 'point') {
      layers.push({ id, geometry_type, shapes });
      include(shapes.xx);
      include(shapes.yy);
    } else {
      layers.push({ id, geometry_type, shapes });
      paths = true;
      include(shapes.arcIds);
      include(shapes.partOffsets);
    }
  }
  const arcs = paths && dataset.arcs ? { nn: dataset.arcs.nn, bb: dataset.arcs.bb } : undefined;
  if (arcs) {
    include(arcs.nn);
    include(arcs.bb);
    if (grouped) working += 8192 + arcs.nn.length * 56;
  }
  const input: RebuildInput = { layers, arcs, grouped };
  return { input, bytes, working };
}

export function buildSpatial(input: RebuildInput): RebuildOutput {
  return {
    groups: input.grouped && input.arcs ? new ArcGroups(input.arcs).pack() : undefined,
    features: input.layers.map((layer) => [layer.id, new FeatureTree(layer, input.arcs).pack()]),
  };
}
