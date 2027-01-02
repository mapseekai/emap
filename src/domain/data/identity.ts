import type { DataLayer, FeatureId, FeatureIdVector } from './dataset';

export function importedFeatureIds() {
  let namespace: string | undefined;
  return (row: number) => {
    namespace ??= crypto.randomUUID();
    return namespace + ':' + row;
  };
}

export function indexFeatureIds(ids: FeatureIdVector): Map<FeatureId, number> {
  const index = new Map<FeatureId, number>();
  for (let row = 0; row < ids.length; row++) {
    const id = ids[row];
    if (typeof id !== 'string' && !Number.isSafeInteger(id))
      throw new RangeError('Expected string or safe integer feature ID');
    if (index.has(id)) throw new RangeError('Duplicate feature ID');
    index.set(id, row);
  }
  return index;
}

export function createFeatureIndex(layer: DataLayer) {
  const ids = layer.featureIds;
  const rows = indexFeatureIds(ids);
  return {
    rowOf(id: FeatureId) {
      const row = rows.get(id);
      if (ids !== layer.featureIds || (row !== undefined && ids[row] !== id))
        throw new Error('Stale feature index');
      return row;
    },
    idAt(row: number) {
      if (!Number.isInteger(row) || row < 0 || row >= ids.length)
        throw new RangeError('Invalid feature row');
      if (ids !== layer.featureIds || rows.get(ids[row]) !== row)
        throw new Error('Stale feature index');
      return ids[row];
    },
  };
}

export function featureIdHighWater(layer: DataLayer): number {
  const highWater = layer.metadata?.featureIdHighWater ?? 0;
  if (typeof highWater !== 'number' || !Number.isSafeInteger(highWater) || highWater < 0)
    throw new RangeError('Invalid feature ID high water mark');
  let last = highWater;
  for (const id of layer.featureIds) if (typeof id === 'number') last = Math.max(last, id);
  return last;
}

export function allocateFeatureIds(layer: DataLayer, count: number): FeatureId[] {
  if (!Number.isSafeInteger(count) || count < 0 || count > 0xffffffff - layer.featureIds.length)
    throw new RangeError('Invalid feature count');
  let last = featureIdHighWater(layer);
  if (!Number.isSafeInteger(last + count)) throw new RangeError('Feature ID capacity exceeded');
  const ids: FeatureId[] = [];
  for (let i = 0; i < count; i++) ids.push(++last);
  layer.metadata = { ...layer.metadata, featureIdHighWater: last };
  return ids;
}
