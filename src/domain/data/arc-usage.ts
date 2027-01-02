import { arcIndex } from './arcs';
import type { DataLayer, VectorDataset } from './dataset';
import { sameColumn } from './values';
import { checkedOffset } from './validate';

type PathLayer = Extract<DataLayer, { geometry_type: 'polygon' | 'polyline' }>;

export interface ArcUsageBase {
  offsets: Uint32Array;
  refs: Int32Array;
  layerIds: readonly string[];
  layerOffsets: Uint32Array;
}

export interface UsageChange {
  layerId: string;
  row: number;
  before: Int32Array;
  after: Int32Array;
}

function pathLayers(dataset: VectorDataset): PathLayer[] {
  return dataset.layers.filter(
    (layer): layer is PathLayer =>
      layer.geometry_type === 'polygon' || layer.geometry_type === 'polyline',
  );
}

export function buildArcUsage(dataset: VectorDataset): ArcUsageBase {
  const count = dataset.arcs?.nn.length ?? 0;
  const layers = pathLayers(dataset);
  const offsets = new Uint32Array(count + 1);
  const layerOffsets = new Uint32Array(layers.length + 1);
  const layerIds = layers.map((layer) => layer.id);
  let total = 0;
  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i];
    if (layerOffsets[i] + layer.featureIds.length > 0x80000000)
      throw new RangeError('Feature ID space exhausted');
    layerOffsets[i + 1] = layerOffsets[i] + layer.featureIds.length;
    total = checkedOffset(total + layer.shapes.arcIds.length);
    const { arcIds } = layer.shapes;
    for (let j = 0; j < arcIds.length; j++) {
      const arc = arcIndex(arcIds[j]);
      if (arc >= count) throw new RangeError('Unknown arc');
      offsets[arc + 1]++;
    }
  }
  for (let i = 1; i < offsets.length; i++) offsets[i] += offsets[i - 1];
  const refs = new Int32Array(total);
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i];
    const { featureOffsets, partOffsets, arcIds } = layer.shapes;
    for (let row = layer.featureIds.length - 1; row >= 0; row--) {
      const feature = layerOffsets[i] + row;
      const start = partOffsets[featureOffsets[row]];
      for (let j = partOffsets[featureOffsets[row + 1]] - 1; j >= start; j--) {
        const id = arcIds[j];
        const arc = arcIndex(id);
        if (arc >= count) throw new RangeError('Invalid arc');
        refs[--offsets[arc + 1]] = id < 0 ? ~feature : feature;
      }
    }
  }
  offsets.copyWithin(0, 1);
  offsets[count] = total;
  return { offsets, refs, layerOffsets, layerIds };
}

function layerAt(offsets: Uint32Array, feature: number): number {
  let low = 0;
  let high = offsets.length - 1;
  while (low + 1 < high) {
    const mid = Math.floor((high + low) / 2);
    if (offsets[mid] <= feature) low = mid;
    else high = mid;
  }
  return low;
}

export function createArcUsage(dataset: VectorDataset) {
  return bindUsage(dataset, buildArcUsage(dataset));
}

interface UsageColumns {
  base: ArcUsageBase;
  count: number;
  changed?: Uint32Array;
  overrides: Map<number, Int32Array>;
}

type UsageView = Pick<
  ReturnType<typeof bindUsage>,
  'base' | 'isShared' | 'forEachFeature' | 'hasReferences' | 'hasOverrides'
>;
const views = new WeakMap<VectorDataset, ReturnType<typeof bindUsage>>();
const bases = new WeakMap<VectorDataset['layers'], UsageColumns>();

export function usageOf(dataset: VectorDataset): UsageView {
  const existing = views.get(dataset);
  if (existing) return existing;
  let columns = bases.get(dataset.layers);
  const count = dataset.arcs?.nn.length ?? 0;
  if (!columns || columns.count !== count) {
    columns = { base: buildArcUsage(dataset), count, overrides: new Map() };
    bases.set(dataset.layers, columns);
  }
  const view = bindUsage(dataset, columns.base, columns);
  views.set(dataset, view);
  return view;
}

export function usageBuffers(dataset: VectorDataset) {
  const columns = views.get(dataset)?.columns;
  if (!columns) return [];
  const { base, changed, overrides } = columns;
  const viewsList: ArrayBufferView[] = [base.offsets, base.layerOffsets, base.refs];
  if (changed) viewsList.push(changed);
  for (const list of overrides.values()) viewsList.push(list);
  return viewsList;
}

export function usageBytes(dataset: VectorDataset) {
  return usageBuffers(dataset).reduce((sum, column) => sum + column.byteLength, 0);
}

function rowArcs(layer: PathLayer, row: number) {
  const { featureOffsets, partOffsets, arcIds } = layer.shapes;
  return arcIds.subarray(partOffsets[featureOffsets[row]], partOffsets[featureOffsets[row + 1]]);
}

/** Stable row addresses allow private overrides. Reorders require a new directory. */
export function retainUsage(
  before: VectorDataset,
  after: VectorDataset,
  allowChanges = false,
): boolean {
  const prior = views.get(before)?.columns;
  const count = after.arcs?.nn.length ?? 0;
  if (!prior || count < prior.count || (!allowChanges && count !== prior.count)) return false;
  if (views.has(after)) return views.get(after)?.columns === prior;
  let columns = prior;
  if (before.layers !== after.layers || count !== prior.count) {
    const left = pathLayers(before);
    const right = pathLayers(after);
    if (left.length !== right.length) return false;
    const patches: UsageChange[] = [];
    // A correction stores a map slot and a typed-array object even for an empty list.
    // Count both directions of the edit and cap accumulated overrides separately.
    const overrideLimit = Math.max(128, prior.count / 128);
    const referenceLimit = Math.min(overrideLimit * 2, Math.max(128, prior.base.refs.length / 128));
    let touched = 0;
    for (let i = 0; i < left.length; i++) {
      const a = left[i],
        b = right[i];
      if (
        a.id !== b.id ||
        (a.featureIds !== b.featureIds &&
          (!allowChanges || !sameColumn(a.featureIds, b.featureIds)))
      )
        return false;
      if (a.shapes === b.shapes) continue;
      if (!allowChanges) return false;
      // Coordinate-only writes often replace path wrappers. Compare packed ranges before
      // allocating row views, which would otherwise create two objects per unchanged row.
      const { featureOffsets, partOffsets, arcIds } = a.shapes;
      const aligned =
        sameColumn(featureOffsets, b.shapes.featureOffsets) &&
        sameColumn(partOffsets, b.shapes.partOffsets);
      for (let row = 0; row < a.featureIds.length; row++) {
        if (aligned) {
          let j = partOffsets[featureOffsets[row]];
          const end = partOffsets[featureOffsets[row + 1]];
          while (j < end && arcIds[j] === b.shapes.arcIds[j]) j++;
          if (j === end) continue;
        }
        const oldIds = rowArcs(a, row);
        const newIds = rowArcs(b, row);
        if (!aligned && sameColumn(oldIds, newIds)) continue;
        touched += oldIds.length + newIds.length;
        if (touched > referenceLimit) return false;
        patches.push({ layerId: a.id, row, before: oldIds, after: newIds });
      }
    }
    if (patches.length || prior.count !== count) {
      if (prior.overrides.size > overrideLimit) return false;
      columns = { base: prior.base, count, overrides: new Map(prior.overrides) };
      if (prior.changed) {
        columns.changed = new Uint32Array(Math.ceil(count / 32));
        columns.changed.set(prior.changed);
      }
      const view = bindUsage(after, columns.base, columns);
      for (const patch of patches) {
        view.update(patch);
        if (columns.overrides.size > overrideLimit) return false;
      }
      bases.set(after.layers, columns);
      views.set(after, view);
      return false;
    }
  }
  bases.set(after.layers, columns);
  views.set(after, bindUsage(after, columns.base, columns));
  return true;
}
export function clearUsage(dataset: VectorDataset) {
  views.delete(dataset);
  bases.delete(dataset.layers);
}

function bindUsage(
  dataset: VectorDataset,
  base: ArcUsageBase,
  columns: UsageColumns = { base, count: base.offsets.length - 1, overrides: new Map() },
) {
  const { offsets, refs, layerOffsets, layerIds } = base;
  const layers = pathLayers(dataset);
  const bindings = layers.map((layer) => layer.featureIds);
  const owner = dataset.arcs;
  const { count, overrides } = columns;
  let valid = true;
  const assertCurrent = () => {
    if (!valid || dataset.arcs !== owner) throw new Error('Stale arc usage');
  };
  const references = (id: number): Int32Array => {
    assertCurrent();
    const arc = arcIndex(id);
    if (arc >= count) throw new RangeError('Invalid usage slot');
    const { changed } = columns;
    if (changed && changed[arc >>> 5] & (1 << (arc & 31))) {
      const list = overrides.get(arc);
      if (!list) throw new Error('Missing usage override');
      return list;
    }
    if (arc >= offsets.length - 1) return refs.subarray(0, 0);
    return refs.subarray(offsets[arc], offsets[arc + 1]);
  };
  const forEachFeature = (id: number, visit: (layer: DataLayer, row: number) => void) => {
    let previous = -1;
    for (const ref of references(id)) {
      const feature = arcIndex(ref);
      if (feature === previous) continue;
      const index = layerAt(layerOffsets, feature);
      const layer = layers[index];
      if (layer.featureIds !== bindings[index]) throw new Error('Stale row mapping');
      visit(layer, feature - layerOffsets[index]);
      previous = feature;
    }
  };
  const update = (change: UsageChange) => {
    assertCurrent();
    const index = layerIds.indexOf(change.layerId);
    if (
      index < 0 ||
      !Number.isInteger(change.row) ||
      change.row < 0 ||
      change.row >= layers[index].featureIds.length ||
      layers[index].featureIds !== bindings[index]
    )
      throw new RangeError('Unknown usage row');
    const feature = layerOffsets[index] + change.row;
    const touched = new Set<number>();
    const additions = new Map<number, number[]>();
    for (const id of change.before) touched.add(arcIndex(id));
    for (const id of change.after) {
      const arc = arcIndex(id);
      touched.add(arc);
      let list = additions.get(arc);
      if (!list) {
        list = [];
        additions.set(arc, list);
      }
      list.push(id < 0 ? ~feature : feature);
    }
    const replacements = new Map<number, Int32Array>();
    for (const arc of touched) {
      const current = references(arc);
      let start = 0;
      while (start < current.length && arcIndex(current[start]) < feature) start++;
      let end = start;
      while (end < current.length && arcIndex(current[end]) === feature) end++;
      const insert = additions.get(arc) ?? [];
      const next = new Int32Array(current.length - (end - start) + insert.length);
      next.set(current.subarray(0, start));
      next.set(insert, start);
      next.set(current.subarray(end), start + insert.length);
      replacements.set(arc, next);
    }
    if (!replacements.size) return;
    const changed = (columns.changed ??= new Uint32Array(Math.ceil(count / 32)));
    for (const [arc, list] of replacements) {
      overrides.set(arc, list);
      changed[arc >>> 5] |= 1 << (arc & 31);
    }
  };
  return {
    base,
    columns,
    get hasOverrides() {
      return columns.changed !== undefined || count !== base.offsets.length - 1;
    },
    hasReferences(id: number) {
      return references(id).length > 0;
    },
    references,
    forEachFeature,
    update,
    isShared(id: number) {
      const values = references(id);
      return values.length > 1 && arcIndex(values[0]) !== arcIndex(values[values.length - 1]);
    },
    invalidate() {
      valid = false;
      overrides.clear();
      columns.changed = undefined;
    },
  };
}
