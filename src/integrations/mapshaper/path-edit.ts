import type { DataLayer, VectorDataset } from '../../domain/data/dataset';
import type { PathEditSession } from '../../domain/edit/path-operations';
import { DefaultMapshaperAdapter } from './adapter';
import { toMapshaperDataset } from './topology/native';

export function editPaths(dataset: VectorDataset, layer: DataLayer): PathEditSession {
  const copy = toMapshaperDataset({ ...dataset, layers: [{ ...layer, data: undefined }] });
  const adapter = new DefaultMapshaperAdapter();
  return {
    copy,
    adapter,
    async dissolve(rows) {
      const selected = copy.layers[0];
      const shapes = selected.shapes;
      if (!shapes) throw new RangeError('Missing selected geometry');
      selected.shapes = rows.map((row) => shapes[row]);
      selected.name = 'selected';
      const name = selected.geometry_type === 'polygon' ? 'dissolve2' : 'dissolve';
      return adapter.runOnDatasetParsed([{ name, options: {} }], copy);
    },
  };
}
