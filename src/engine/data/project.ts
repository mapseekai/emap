import type { DataAdapters, XYTransform } from '../../domain/data/adapters';
import { createArcCollection } from '../../domain/data/arcs';
import type { VectorDataset, XY } from '../../domain/data/dataset';
import { validateVectorDataset } from '../../domain/data/validate';
import { CRSError, equalsCRS, parseCRS, type CRS } from '../../domain/geo/crs/crs';
import type { StagedVector } from './geojson';

export async function projectStagedVector(
  input: StagedVector,
  target: CRS,
  signal?: AbortSignal,
  adapters?: DataAdapters,
  transform?: XYTransform,
): Promise<StagedVector> {
  signal?.throwIfAborted();
  const from = input.crs;
  if (!from || from.type === 'unknown' || target.type === 'unknown')
    throw new CRSError('UNKNOWN_CRS', 'Projection requires known input and output definitions');
  const to = parseCRS(target);
  if (equalsCRS(from, to)) return { ...input, crs: to };
  if (!adapters) throw new Error('Install the projection engine');
  const project = transform ?? (await adapters.projection()).createXYTransform(from, to);
  signal?.throwIfAborted();
  const result: StagedVector = {
    crs: to,
    layers: [],
    splitContacts: input.splitContacts,
    metadata: input.metadata,
  };
  if (input.arcs) {
    const xx = input.arcs.xx.slice();
    const yy = input.arcs.yy.slice();
    project(xx, yy, signal);
    result.arcs = createArcCollection(input.arcs.nn.slice(), xx, yy);
  }
  for (const layer of input.layers) {
    if (layer.geometry_type === 'point') {
      const xx = layer.shapes.xx.slice();
      const yy = layer.shapes.yy.slice();
      project(xx, yy, signal);
      result.layers.push({
        ...layer,
        shapes: { featureOffsets: layer.shapes.featureOffsets, xx, yy },
      });
    } else result.layers.push(layer);
  }
  signal?.throwIfAborted();
  return result;
}

export async function projectVectorDataset(
  dataset: VectorDataset,
  target: CRS,
  signal?: AbortSignal,
  adapters?: DataAdapters,
  transform?: XYTransform,
): Promise<VectorDataset> {
  const result = await projectStagedVector(
    { layers: dataset.layers, arcs: dataset.arcs, crs: dataset.info.crs },
    target,
    signal,
    adapters,
    transform,
  );
  const projected: VectorDataset = {
    ...dataset,
    layers: result.layers,
    info: { ...dataset.info, crs: result.crs },
  };
  if (result.arcs) projected.arcs = result.arcs;
  validateVectorDataset(projected);
  return projected;
}

export async function projectPositions(
  from: CRS,
  to: CRS,
  positions: readonly XY[],
  signal?: AbortSignal,
  adapters?: DataAdapters,
): Promise<XY[]> {
  signal?.throwIfAborted();
  if (from.type === 'unknown' || to.type === 'unknown')
    throw new CRSError('UNKNOWN_CRS', 'Cannot transform unknown CRS');
  const xx = new Float64Array(positions.length);
  const yy = new Float64Array(positions.length);
  for (let i = 0; i < positions.length; i++) {
    const xy = positions[i];
    if (xy.length !== 2 || !Number.isFinite(xy[0]) || !Number.isFinite(xy[1]))
      throw new RangeError('Expected finite XY');
    xx[i] = xy[0];
    yy[i] = xy[1];
  }
  if (!equalsCRS(from, to)) {
    if (!adapters) throw new Error('Install the projection engine');
    const { createXYTransform } = await adapters.projection();
    signal?.throwIfAborted();
    createXYTransform(from, to)(xx, yy, signal);
  }
  return Array.from(xx, (x, i): XY => [x, yy[i]]);
}
