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

export interface FieldRemoveCommandOptions {
  layer: MapshaperLayer;
  /** Field name to drop from every record in the layer. */
  field: string;
  dataset: MapshaperDataset;
}

/**
 * Drop a column from a layer's data table. Each record's prior value is
 * snapshotted on `do()` so `undo()` can restore exact contents — including
 * leaving records that never had the field untouched.
 */
export class FieldRemoveCommand implements EditCommand {
  readonly label: string;
  private _snapshot?: {
    fields: MapshaperLayer['fields'];
    order?: LayerFieldEntry[];
    values: Map<number, unknown>;
  };

  constructor(private readonly opts: FieldRemoveCommandOptions) {
    this.label = `Remove field ${opts.field}`;
  }

  do(): void {
    if (this._snapshot) return;
    const { layer, field, dataset } = this.opts;
    const records = layer.data?.getRecords?.();
    if (!records) throw new Error('Data table has no writable records');
    const fields = layer.fields;
    const order = !fields && hasLayerFieldSchema(layer) ? getLayerFieldEntries(layer) : undefined;
    if (fields) {
      layer.fields = fields.filter((entry) => entry.name !== field);
    }
    const values = new Map<number, unknown>();
    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      if (r && Object.hasOwn(r, field)) {
        values.set(i, r[field]);
        delete r[field];
      }
    }
    const previousOrder = order?.some(([name]) => name === field) ? order : undefined;
    if (previousOrder) {
      applyLayerFieldEntries(
        layer,
        previousOrder.filter(([name]) => name !== field),
      );
    }
    this._snapshot = { fields, order: previousOrder, values };
    bumpAttributeVersion(dataset);
  }

  undo(): void {
    const snapshot = this._snapshot;
    if (!snapshot) return;
    const { layer, field, dataset } = this.opts;
    const records = layer.data?.getRecords?.();
    if (!records) throw new Error('Data table has no writable records');
    layer.fields = snapshot.fields;
    for (const [i, value] of snapshot.values) {
      const r = records[i];
      if (r)
        Object.defineProperty(r, field, {
          value,
          writable: true,
          enumerable: true,
          configurable: true,
        });
    }
    if (snapshot.order) applyLayerFieldEntries(layer, snapshot.order);
    this._snapshot = undefined;
    bumpAttributeVersion(dataset);
  }
}
