import type {
  DataLayer,
  FeatureId,
  FeatureIdVector,
  VectorDataset,
} from '../../domain/data/dataset';
import { indexFeatureIds } from '../../domain/data/identity';
import type { FeatureRef } from '../../domain/data/references';
import { EmapError } from '../../shared/emap-error';

export interface LocatedLayer {
  readonly dataset: VectorDataset;
  readonly layer: DataLayer;
}

function outside(): never {
  throw new EmapError('TARGET_OUT_OF_SCOPE', 'The selected layer does not belong to this source');
}

const rowIndices = new WeakMap<FeatureIdVector, ReadonlyMap<FeatureId, number>>();

export function locateRow(ids: FeatureIdVector, id: FeatureId): number {
  if (typeof id === 'number') {
    if (ids[id] === id) return id;
    const first = ids[0];
    if (typeof first === 'number' && ids[id - first] === id) return id - first;
  }
  let rows = rowIndices.get(ids);
  if (!rows) {
    rows = indexFeatureIds(ids);
    rowIndices.set(ids, rows);
  }
  const row = rows.get(id);
  if (row === undefined)
    throw new EmapError('NOT_FOUND', 'Feature does not exist in the selected layer');
  return row;
}

export class LayerRegistry {
  readonly #bySource = new Map<string, LocatedLayer[]>();
  readonly #byId = new Map<string, LocatedLayer>();
  constructor(datasets: Iterable<VectorDataset>) {
    for (const dataset of datasets) {
      for (const layer of dataset.layers) {
        if (this.#byId.has(layer.id))
          throw new EmapError('INVALID_INPUT', 'Layer IDs must be unique throughout a workspace');
        const entry = { layer, dataset };
        this.#byId.set(layer.id, entry);
        const group = this.#bySource.get(layer.sourceId);
        if (!group) this.#bySource.set(layer.sourceId, [entry]);
        else if (group[0].dataset !== dataset)
          throw new EmapError(
            'INVALID_INPUT',
            'All layers of one source must have the same target',
          );
        else group.push(entry);
      }
    }
  }
  list(sourceId: string): readonly LocatedLayer[] {
    return this.#bySource.get(sourceId) ?? [];
  }
  resolve(sourceId: string, selector?: string): LocatedLayer {
    const candidates = this.list(sourceId);
    if (selector !== undefined) {
      const match = this.#byId.get(selector);
      if (match) return match.layer.sourceId === sourceId ? match : outside();
      const named = candidates.filter((item) => item.layer.name === selector);
      if (named.length === 1) return named[0];
      if (!named.length) return outside();
    } else if (candidates.length === 1) return candidates[0];
    if (!candidates.length)
      throw new EmapError('RESOURCE_UNAVAILABLE', 'Source has no available native layers');
    throw new EmapError('AMBIGUOUS_LAYER', 'A stable layer ID is required to select one layer');
  }
  owns(sourceId: string, dataLayerId: string): boolean {
    return this.#byId.get(dataLayerId)?.layer.sourceId === sourceId;
  }
  exact(sourceId: string, dataLayerId: string): LocatedLayer {
    const located = this.#byId.get(dataLayerId);
    return located?.layer.sourceId === sourceId ? located : outside();
  }
  row(ref: FeatureRef) {
    const { layer, dataset } = this.exact(ref.sourceId, ref.dataLayerId);
    return { layer, dataset, row: locateRow(layer.featureIds, ref.featureId) };
  }
}
