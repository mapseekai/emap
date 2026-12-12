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

export interface FieldAddCommandOptions {
  layer: MapshaperLayer;
  /** Field name to add to every record that does not already have it. */
  field: string;
  /** Default value to assign. Defaults to `null` when omitted. */
  defaultValue?: unknown;
  dataset: MapshaperDataset;
}

/**
 * Add a new column to a layer's data table by setting `field` = `defaultValue`
 * on every record that does not already have the key. Records that already
 * carry the key are skipped (and not undone) so the operation is safely
 * idempotent.
 */
export class FieldAddCommand implements EditCommand {
  readonly label: string;
  private _snapshot?: {
    fields: MapshaperLayer['fields'];
    order?: LayerFieldEntry[];
    addedIndices: number[];
  };

  constructor(private readonly opts: FieldAddCommandOptions) {
    this.label = `Add field ${opts.field}`;
  }

  do(): void {
    if (this._snapshot) return;
    const { layer, field, dataset } = this.opts;
    const records = layer.data?.getRecords?.();
    if (!records) throw new Error('Data table has no writable records');
    const value = this.opts.defaultValue ?? null;
    const fields = layer.fields;
    const order = !fields && hasLayerFieldSchema(layer) ? getLayerFieldEntries(layer) : undefined;
    if (fields && !fields.some((entry) => entry.name === field)) {
      const type = typeof value;
      if (value !== null && type !== 'string' && type !== 'number' && type !== 'boolean') {
        throw new Error('Field default must be a string, number, boolean or null');
      }
      layer.fields = [
        ...fields,
        {
          name: field,
          type: type === 'number' || type === 'boolean' ? type : 'string',
          defaultValue: value as string | number | boolean | null,
        },
      ];
    }
    const addedIndices: number[] = [];
    for (let i = 0; i < records.length; i++) {
      if (records[i] && !Object.hasOwn(records[i], field)) {
        Object.defineProperty(records[i], field, {
          value,
          writable: true,
          enumerable: true,
          configurable: true,
        });
        addedIndices.push(i);
      }
    }
    const previousOrder = order && !order.some(([name]) => name === field) ? order : undefined;
    if (previousOrder) applyLayerFieldEntries(layer, [...previousOrder, [field, null]]);
    this._snapshot = { fields, order: previousOrder, addedIndices };
    bumpAttributeVersion(dataset);
  }

  undo(): void {
    const snapshot = this._snapshot;
    if (!snapshot) return;
    const { layer, field, dataset } = this.opts;
    const records = layer.data?.getRecords?.();
    if (!records) throw new Error('Data table has no writable records');
    layer.fields = snapshot.fields;
    for (const i of snapshot.addedIndices) {
      delete records[i]?.[field];
    }
    if (snapshot.order) applyLayerFieldEntries(layer, snapshot.order);
    this._snapshot = undefined;
    bumpAttributeVersion(dataset);
  }
}
