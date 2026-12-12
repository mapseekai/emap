import type { EditCommand } from '../edit-command';
import {
  bumpAttributeVersion,
  type MapshaperDataset,
  type MapshaperLayer,
} from '../../../shared/types/mapshaper-types';
import {
  applyLayerFieldEntries,
  getLayerFieldEntries,
  hasLayerFieldSchema,
  type LayerFieldEntry,
} from '../../source/layer-fields';

export interface FieldRenameCommandOptions {
  layer: MapshaperLayer;
  from: string;
  to: string;
  dataset: MapshaperDataset;
}

/**
 * Rename a column on every record in a layer. Each record that has the
 * `from` key has its value moved to `to` and the old key dropped. Records
 * without the `from` key are left untouched in both directions.
 */
export class FieldRenameCommand implements EditCommand {
  readonly label: string;
  private _renamedIndices: number[] = [];
  private _previousFields: MapshaperLayer['fields'];
  private _previousOrder?: LayerFieldEntry[];

  constructor(private readonly opts: FieldRenameCommandOptions) {
    this.label = `Rename field ${opts.from} → ${opts.to}`;
  }

  do(): void {
    const { layer, from, to, dataset } = this.opts;
    const fields = layer.fields;
    const order = !fields && hasLayerFieldSchema(layer) ? getLayerFieldEntries(layer) : undefined;
    this._previousFields = fields;
    if (fields) {
      layer.fields = fields.map((field) => (field.name === from ? { ...field, name: to } : field));
    }
    this._renamedIndices = rename(layer, from, to);
    const previousOrder = from !== to && order?.some(([name]) => name === from) ? order : undefined;
    this._previousOrder = previousOrder;
    if (previousOrder) {
      const entries = previousOrder.some(([name]) => name === to)
        ? previousOrder.filter(([name]) => name !== from)
        : previousOrder.map<LayerFieldEntry>(([name, field]) => [name === from ? to : name, field]);
      applyLayerFieldEntries(layer, entries);
    }
    bumpAttributeVersion(dataset);
  }

  undo(): void {
    const { layer, from, to, dataset } = this.opts;
    layer.fields = this._previousFields;
    rename(layer, to, from, this._renamedIndices);
    if (this._previousOrder) applyLayerFieldEntries(layer, this._previousOrder);
    bumpAttributeVersion(dataset);
  }
}

function rename(
  layer: MapshaperLayer,
  from: string,
  to: string,
  indices?: readonly number[],
): number[] {
  const records = layer.data?.getRecords?.();
  const changed: number[] = [];
  if (!records || from === to) return changed;
  const count = indices?.length ?? records.length;
  for (let k = 0; k < count; k++) {
    const i = indices ? indices[k] : k;
    const r = records[i];
    if (r && Object.hasOwn(r, from)) {
      Object.defineProperty(r, to, {
        value: r[from],
        writable: true,
        enumerable: true,
        configurable: true,
      });
      delete r[from];
      changed.push(i);
    }
  }
  return changed;
}
