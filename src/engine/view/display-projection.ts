import type { XYTransform } from '../../domain/data/adapters';
import { refreshArcBounds } from '../../domain/data/arcs';
import type { DataLayer, VectorDataset } from '../../domain/data/dataset';
import type { CRS } from '../../domain/geo/crs/crs';
import { EmapError } from '../../shared/emap-error';
import { projectVectorDataset } from '../data/project';
import { DatasetSpatialIndex } from '../query/spatial/dataset-index';
import type { Catalog, DatasetWrite } from '../workspace/catalog';
import { LayerRegistry } from '../workspace/layers';

export interface Projection {
  readonly source: VectorDataset;
  readonly index: DatasetSpatialIndex;
  readonly layers: LayerRegistry;
  readonly transform: XYTransform;
  readonly release: () => void;
}

function projectedBytes(dataset: VectorDataset, write?: DatasetWrite) {
  if (write && !write.changed.includes('geometry')) return 0;
  let bytes = 0;
  const { arcs } = dataset;
  if (arcs && (!write || write.spatial?.arcs?.length)) {
    bytes += arcs.xx.byteLength + arcs.yy.byteLength + arcs.bb.byteLength;
    if (!write) bytes += arcs.ii.byteLength + arcs.nn.byteLength;
  }
  for (const layer of dataset.layers)
    if (layer.geometry_type === 'point' && (!write || write.spatial?.rows?.get(layer.id)?.length))
      bytes += layer.shapes.xx.byteLength + layer.shapes.yy.byteLength;
  return bytes;
}

export async function projection(
  dataset: VectorDataset,
  target: CRS,
  signal: AbortSignal,
  catalog: Catalog,
): Promise<Projection> {
  if (!dataset.info.crs || !catalog.adapters)
    throw new EmapError('UNSUPPORTED_CRS', 'A display transform is required');
  const { createXYTransform } = await catalog.adapters.projection();
  signal.throwIfAborted();
  const transform = createXYTransform(dataset.info.crs, target);
  const done = catalog.memory.claim('geometry', projectedBytes(dataset));
  let view: VectorDataset;
  try {
    view = await projectVectorDataset(dataset, target, signal, catalog.adapters, transform);
    signal.throwIfAborted();
  } finally {
    done();
  }
  const release = catalog.memory.pinDatasets('geometry', [view]);
  try {
    const layers = new LayerRegistry([view]);
    const index = new DatasetSpatialIndex(view, { memory: catalog.memory });
    return { source: dataset, index, layers, transform, release };
  } catch (error) {
    release();
    throw error;
  }
}

export function discardProjection(view: Projection) {
  view.index.dispose();
  view.release();
}

/** Only map exact, stable row and arc ranges. Structural changes take the full projection path. */
export function updateProjection(
  old: Projection,
  write: DatasetWrite,
  catalog: Catalog,
): Projection | undefined {
  if (
    write.replace ||
    write.changed.some((kind) => kind !== 'attributes' && kind !== 'schema' && kind !== 'geometry')
  )
    return;
  const geometry = write.changed.includes('geometry');
  if (geometry && !write.spatial?.rows?.size) return;
  const source = write.dataset;
  const done = catalog.memory.claim('geometry', projectedBytes(source, write));
  let view: VectorDataset | undefined;
  try {
    view = patch(old, write);
  } finally {
    done();
  }
  if (!view) return;
  const registry = new LayerRegistry([view]);
  const release = catalog.memory.pinDatasets('geometry', [view]);
  try {
    old.index.update(view, geometry ? write.spatial : {});
  } catch (error) {
    release();
    throw error;
  }
  old.release();
  return { source, layers: registry, index: old.index, transform: old.transform, release };
}

function patch(old: Projection, write: DatasetWrite): VectorDataset | undefined {
  const source = write.dataset;
  const geometry = write.changed.includes('geometry');
  const previous = old.index.dataset;
  const { transform } = old;
  const layers: DataLayer[] = [];
  for (const layer of source.layers) {
    if (layer.geometry_type !== 'point') {
      layers.push(layer);
      continue;
    }
    const prior = old.layers.exact(layer.sourceId, layer.id).layer;
    if (prior.geometry_type !== 'point') return;
    const rows = geometry && write.spatial?.rows?.get(layer.id);
    let shapes = prior.shapes;
    if (rows && rows.length) {
      const { featureOffsets } = layer.shapes;
      const xx = shapes.xx.slice(),
        yy = shapes.yy.slice();
      for (const row of rows) {
        const first = featureOffsets[row],
          end = featureOffsets[row + 1];
        if (first !== shapes.featureOffsets[row] || end !== shapes.featureOffsets[row + 1]) return;
        xx.set(layer.shapes.xx.subarray(first, end), first);
        yy.set(layer.shapes.yy.subarray(first, end), first);
        transform(xx.subarray(first, end), yy.subarray(first, end));
      }
      shapes = { featureOffsets, xx, yy };
    }
    layers.push({ ...layer, shapes });
  }
  let arcs = previous.arcs;
  if (geometry && source.arcs !== old.source.arcs) {
    const changes = write.spatial?.arcs;
    const native = source.arcs;
    if (
      !native ||
      !arcs ||
      !changes?.length ||
      native.xx.length !== arcs.xx.length ||
      native.nn.length !== arcs.nn.length
    )
      return;
    const xx = arcs.xx.slice(),
      yy = arcs.yy.slice();
    arcs = { ...arcs, xx, yy, bb: arcs.bb.slice() };
    for (const id of changes) {
      const first = native.ii[id],
        end = first + native.nn[id];
      if (first !== arcs.ii[id] || native.nn[id] !== arcs.nn[id]) return;
      xx.set(native.xx.subarray(first, end), first);
      yy.set(native.yy.subarray(first, end), first);
      transform(xx.subarray(first, end), yy.subarray(first, end));
      refreshArcBounds(arcs, id);
    }
  }
  return { ...previous, layers, arcs };
}
