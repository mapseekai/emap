import { bindTables } from '../../domain/data/table';
import type { DataLayer, DatasetInfo, VectorDataset } from '../../domain/data/dataset';
import {
  assembleTopology,
  validateVectorDataset,
  validateLayerGeometry,
  validateArcs,
} from '../../domain/data/validate';
import { CRSError, equalsCRS, parseCRS, type CRS } from '../../domain/geo/crs/crs';
import type { TopologyInput, TopologyBuilder, DataAdapters } from '../../domain/data/adapters';
import type { StagedVector } from './geojson';

export {
  stageGeoJSON,
  layerToGeoJSON,
  featureGeometry,
  type StageOptions,
  type StagedVector,
} from './geojson';
export { projectVectorDataset, projectStagedVector } from './project';

export type { TopologyBuilder } from '../../domain/data/adapters';

export interface VectorBuildOptions {
  id: string;
  name: string;
  info: DatasetInfo;
  staged: readonly StagedVector[];
  /** The already validated, immutable target revision from the workspace. All new data goes in staged. */
  previous?: VectorDataset;
  signal?: AbortSignal;
  builder?: TopologyBuilder;
  adapters?: DataAdapters;
}

function checkStorageCRS(source: CRS | undefined, target: CRS | undefined): void {
  if (!source) return;
  if (
    !target ||
    (!equalsCRS(source, target) && !(source.type === 'unknown' && target.type === 'unknown'))
  )
    throw new CRSError('CRS_MISMATCH', 'Incompatible storage CRS');
}

export function hasPaths(layers: readonly DataLayer[]): boolean {
  return layers.some(
    (layer) =>
      (layer.geometry_type === 'polyline' || layer.geometry_type === 'polygon') &&
      layer.shapes.arcIds.length !== 0,
  );
}

export async function buildVectorDataset(options: VectorBuildOptions): Promise<VectorDataset> {
  const {
    id,
    name,
    info,
    staged,
    previous,
    signal,
    builder = options.adapters?.topology,
  } = options;
  signal?.throwIfAborted();
  if (previous && previous.id !== id) throw new Error('Append target identity mismatch');
  const target = info.crs
    ? parseCRS(info.crs)
    : (previous?.info.crs ?? staged.find((item) => item.crs)?.crs);
  if (previous) checkStorageCRS(previous.info.crs, target);
  const layers: DataLayer[] = [];
  const seen = new Set(previous?.layers.map((layer) => layer.id));
  let rebuild = false;
  for (const item of staged) {
    checkStorageCRS(item.crs, target);
    if (hasPaths(item.layers)) rebuild = true;
    for (const layer of item.layers) {
      if (seen.has(layer.id)) throw new RangeError('Duplicate layer ID');
      seen.add(layer.id);
      layers.push(layer);
    }
  }
  await bindTables(layers, options.adapters?.tables, signal);
  signal?.throwIfAborted();
  const result: VectorDataset = {
    kind: 'vector',
    id,
    name,
    info: target ? { ...info, crs: target } : info,
    layers,
  };
  if (!rebuild) {
    validateVectorDataset(result);
    if (previous) result.layers = previous.layers.concat(layers);
    if (previous?.arcs) result.arcs = previous.arcs;
    return result;
  }
  const inputs: TopologyInput[] = [];
  if (previous) {
    result.layers = previous.layers.concat(layers);
    for (const layer of previous.layers) {
      if (layer.geometry_type === 'polyline' || layer.geometry_type === 'polygon')
        inputs.push({ layer, arcs: previous.arcs });
    }
  }
  for (const { layers: batch, arcs, splitContacts } of staged) {
    if (arcs) validateArcs(arcs);
    for (const layer of batch) {
      if (layer.geometry_type === 'polyline' || layer.geometry_type === 'polygon') {
        validateLayerGeometry(layer, arcs);
        inputs.push({
          layer,
          arcs,
          splitContacts: layer.geometry_type === 'polygon' && splitContacts,
        });
      }
    }
  }
  signal?.throwIfAborted();
  if (!builder) throw new Error('Install a topology builder for paths');
  const built = await builder.build(inputs, signal);
  signal?.throwIfAborted();
  for (let i = 0; i < result.layers.length; i++) {
    const layer = result.layers[i];
    if (layer.geometry_type === 'polyline' || layer.geometry_type === 'polygon') {
      const shapes = built.shapesByLayer.get(layer.id);
      if (!shapes) throw new Error(`Missing rebuilt shapes: ${layer.id}`);
      result.layers[i] = { ...layer, shapes };
    }
  }
  return assembleTopology(result, built.arcs);
}
