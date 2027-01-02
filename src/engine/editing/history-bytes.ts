import type { DataLayer, VectorDataset } from '../../domain/data/dataset';

interface Version {
  readonly dataset: VectorDataset;
}

type Datasets = ReadonlyMap<string, Version | undefined>;

function visitBlocks(
  datasets: Datasets,
  other: Datasets,
  visit: (block: object, bytes: number) => void,
) {
  const array = (values: ArrayBufferView) => visit(values.buffer, values.buffer.byteLength);
  for (const [id, slot] of datasets) {
    if (!slot) continue;
    const { arcs, layers } = slot.dataset;
    const shared = layers === other.get(id)?.dataset.layers;
    if (arcs) for (const block of Object.values(arcs)) if (ArrayBuffer.isView(block)) array(block);
    for (const layer of layers) {
      if (layer.shapes) {
        array(layer.shapes.featureOffsets);
        if (layer.geometry_type === 'point') {
          array(layer.shapes.xx);
          array(layer.shapes.yy);
        } else {
          array(layer.shapes.partOffsets);
          array(layer.shapes.arcIds);
        }
      }
      if (ArrayBuffer.isView(layer.featureIds)) array(layer.featureIds);
      else visit(layer.featureIds, layer.featureIds.length * 8);
      if (layer.data) visit(layer.data, shared ? 0 : layer.data.size() * 8);
    }
  }
}

function changedValues(layer: DataLayer, live: DataLayer | undefined, seen: Set<object>) {
  const rows = layer.data?.getRecords();
  if (!rows || layer.data === live?.data) return 0;
  const current = live?.data?.getRecords();
  const stack: unknown[] = [];
  let bytes = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const next = current?.[i];
    if (row === next) continue;
    for (const key of Object.keys(row)) {
      bytes += 8;
      if (row[key] !== next?.[key]) stack.push(row[key]);
    }
    while (stack.length) {
      const value = stack.pop();
      if (typeof value === 'string') {
        bytes += value.length * 2;
        continue;
      }
      if (!value || typeof value !== 'object' || seen.has(value)) continue;
      seen.add(value);
      if (ArrayBuffer.isView(value)) stack.push(value.buffer);
      else if (value instanceof ArrayBuffer) bytes += value.byteLength;
      else if (value instanceof Blob) bytes += value.size;
      else if (value instanceof Date) bytes += 8;
      else
        for (const child of Object.values(value)) {
          bytes += 8;
          stack.push(child);
        }
    }
  }
  return bytes;
}

export function inverseBytes(retained: Datasets, live: Datasets): number {
  const seen = new Set<object>();
  const layers = new Map<string, DataLayer>();
  for (const item of live.values())
    if (item) for (const layer of item.dataset.layers) layers.set(layer.id, layer);
  visitBlocks(live, retained, (block) => seen.add(block));
  let bytes = 0;
  visitBlocks(retained, live, (block, size) => {
    if (seen.has(block)) return;
    seen.add(block);
    bytes += size;
  });
  for (const item of retained.values())
    if (item)
      for (const layer of item.dataset.layers) {
        const current = layers.get(layer.id);
        if (layer === current) continue;
        if (!ArrayBuffer.isView(layer.featureIds) && layer.featureIds !== current?.featureIds) {
          for (const id of layer.featureIds) if (typeof id === 'string') bytes += 2 * id.length;
        }
        bytes += changedValues(layer, current, seen);
      }
  return bytes;
}
