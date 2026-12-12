import type { EditCommand } from '../edit-command';
import {
  isShapefileTable,
  type DataTable,
  type DataTableRow,
  type FeatureShape,
  type MapshaperDataset,
  type MapshaperLayer,
} from '../../../shared/types/mapshaper-types';
import { bindLayerFields, copyTableFieldOrder } from '../../source/layer-fields';
import { asMutableTopologySource, type TopologySource } from '../../source/source';
import { hasSharedTableRecords } from '../../source/table-storage';
import { markShapeCountChanged, WithSelectionCommand, type SelectionEditOptions } from './_shared';

// A contiguous run of deletes (or their inverse) changes both counters in lockstep.
const deleteRevisions = new WeakMap<
  MapshaperDataset,
  { first: number; last: number; attributes: number }
>();

export function onlyFeatureDeletesSince(
  dataset: MapshaperDataset,
  revision: number,
  attributes: number,
): boolean {
  const run = deleteRevisions.get(dataset);
  return (
    !!run &&
    run.last === dataset.editVersion &&
    run.attributes === dataset.attributeVersion &&
    revision >= run.first &&
    revision < run.last &&
    run.last - revision === run.attributes - attributes
  );
}

function markFeatureDeletion(source: TopologySource): void {
  const dataset = asMutableTopologySource(source).getDataset?.();
  const revision = dataset?.editVersion ?? 0;
  const attributes = dataset?.attributeVersion ?? 0;
  const prior = dataset && deleteRevisions.get(dataset);
  markShapeCountChanged(source);
  if (dataset)
    deleteRevisions.set(dataset, {
      first: prior?.last === revision && prior.attributes === attributes ? prior.first : revision,
      last: dataset.editVersion ?? 0,
      attributes: dataset.attributeVersion ?? 0,
    });
}

export class UnsupportedFeatureDeleteTableError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      'Feature deletion requires writable records or readable rows aligned with shapes',
      options,
    );
  }
}

export type FeatureDeleteTableFactory = (rows: DataTableRow[]) => DataTable<DataTableRow>;

interface FeatureDeleteTableSwap {
  original: DataTable<DataTableRow>;
  compacted: DataTable<DataTableRow>;
}

function prepareFeatureDeleteTable(
  layer: MapshaperLayer<DataTableRow>,
  ids: ReadonlySet<number>,
  createTable?: FeatureDeleteTableFactory,
): { records?: DataTableRow[]; swap?: FeatureDeleteTableSwap } {
  const original = layer.data;
  if (!original || !layer.shapes || ids.size === 0) return {};

  try {
    const shapefile = isShapefileTable(original) ? original : undefined;
    const inPlace = hasSharedTableRecords(original);
    // Lazy DBF bulk reads discard the original bytes.
    const records = shapefile && (createTable || !inPlace) ? undefined : original.getRecords?.();
    if (
      inPlace &&
      records &&
      Object.isExtensible(records) &&
      Object.getOwnPropertyDescriptor(records, 'length')?.writable &&
      records === original.getRecords?.()
    ) {
      return { records };
    }

    const shapeCount = layer.shapes.length;
    if (
      createTable &&
      Object.getOwnPropertyDescriptor(layer, 'data')?.writable &&
      (original.size?.() ?? shapeCount) === shapeCount
    ) {
      const readRecord = shapefile
        ? shapefile.getReadOnlyRecordAt.bind(shapefile)
        : original.getRecordAt?.bind(original);
      const rows = compactFeatureRows(shapeCount, ids, records, readRecord);
      if (rows) {
        const compacted = createTable(rows);
        if (layer.fields) bindLayerFields(layer, compacted);
        else copyTableFieldOrder(original, compacted);
        return { swap: { original, compacted } };
      }
    }
  } catch (cause) {
    throw new UnsupportedFeatureDeleteTableError({ cause });
  }
  throw new UnsupportedFeatureDeleteTableError();
}

function compactFeatureRows(
  shapeCount: number,
  ids: ReadonlySet<number>,
  records: readonly DataTableRow[] | undefined,
  readRecord: DataTable<DataTableRow>['getRecordAt'],
): DataTableRow[] | undefined {
  if (records ? records.length !== shapeCount : !readRecord) return undefined;

  const rows: DataTableRow[] = [];
  for (let id = 0; id < shapeCount; id++) {
    if (ids.has(id)) continue;
    const indexed = readRecord?.(id);
    const bulk = records?.[id];
    const row = cloneRecord(records ? bulk : indexed);
    const conflictingReader =
      records && indexed != null && indexed !== bulk && !hasSameRowProperties(row, indexed);
    if (conflictingReader) return undefined;
    if (records && !Object.hasOwn(records, id)) rows.length++;
    else rows.push(row);
  }
  return rows;
}

function hasSameRowProperties(bulk: DataTableRow, indexed: Record<string, unknown>): boolean {
  if (!bulk) return false;
  const copy = { ...indexed };
  const keys = Reflect.ownKeys(bulk);
  return (
    keys.length === Reflect.ownKeys(copy).length &&
    keys.every(
      (key) =>
        Object.hasOwn(copy, key) && Object.is(Reflect.get(bulk, key), Reflect.get(copy, key)),
    )
  );
}

export interface FeatureDeleteCommandOptions {
  /** The layer object that owns the feature. */
  layer: MapshaperLayer<DataTableRow>;
  /** Index of the feature within `layer.shapes`. Captured at construction. */
  featureId: number;
  /** Snapshot of the shape, taken before deletion. Restored by undo. */
  shape: FeatureShape | null;
  /**
   * Optional snapshot of the data record, taken before deletion.
   * When omitted, the command captures the current row.
   */
  record?: Record<string, unknown> | null;
  /** Owning source; bumps revisions on do/undo. */
  source: TopologySource;
  /** Create a writable replacement table for indexed or lazily loaded rows. */
  createTable?: (rows: DataTableRow[]) => DataTable<DataTableRow>;
}

/**
 * Removes a single feature from a layer by splicing its shape and data
 * record. Mirrors mapshaper's `gui-drawing-utils.deleteFeature` /
 * `insertFeature` pair so undo restores the exact prior layout.
 *
 * Orphan arcs referenced by deleted path features are intentionally left in
 * the source's `ArcCollection` — that is mapshaper's convention. Undo
 * restores the shape, which references the arcs that are still there. To
 * reclaim space, run a future `clean` / `dissolve` op.
 *
 * No `DisplayArcs` refresh: deletion never changes the arc collection.
 * `DisplayArcs.getScaledArcs` self-heals if `arcs.size()` ever changes for
 * unrelated reasons (vertex add, addIntersectionCuts), so the only callers
 * that need to refresh are those that mutate arcs themselves.
 */
export class FeatureDeleteCommand implements EditCommand {
  readonly label = 'Delete feature';
  private readonly opts: Omit<FeatureDeleteCommandOptions, 'record'>;
  private readonly deletedRecord: DeletedRecordSlot | undefined;
  private readonly records: DataTableRow[] | undefined;
  private readonly tableSwap: FeatureDeleteTableSwap | undefined;

  constructor({ record, ...opts }: FeatureDeleteCommandOptions) {
    this.opts = { ...opts, shape: cloneFeatureShape(opts.shape) };
    const { records, swap } = prepareFeatureDeleteTable(
      opts.layer,
      new Set([opts.featureId]),
      opts.createTable,
    );
    this.deletedRecord = snapshotRecordSlot(records, opts.featureId, record);
    this.records = records;
    this.tableSwap = swap;
  }

  do(): void {
    const { layer, featureId } = this.opts;
    if (!layer.shapes) return;
    const { records } = this;
    layer.shapes.splice(featureId, 1);
    records?.splice(featureId, 1);
    if (this.tableSwap) layer.data = this.tableSwap.compacted;
    markFeatureDeletion(this.opts.source);
  }

  undo(): void {
    const { layer, featureId, shape } = this.opts;
    const { records } = this;
    if (!layer.shapes) layer.shapes = [];
    layer.shapes.splice(featureId, 0, cloneFeatureShape(shape));
    if (records && this.deletedRecord) {
      const { value } = this.deletedRecord;
      records.splice(featureId, 0, value === rowHole ? undefined : cloneRecord(value));
      if (value === rowHole) Reflect.deleteProperty(records, featureId);
    }
    if (this.tableSwap) layer.data = this.tableSwap.original;
    markFeatureDeletion(this.opts.source);
  }
}

function cloneFeatureShape(shape: FeatureShape | null): FeatureShape | null {
  if (!shape) return shape;
  return shape.map((part) => (Array.isArray(part) ? part.slice() : part)) as FeatureShape;
}

function cloneRecord(record: DataTableRow): DataTableRow {
  return record ? { ...record } : record;
}

const rowHole = Symbol('sparse table row');

interface DeletedRecordSlot {
  id: number;
  value: DataTableRow | typeof rowHole;
}

function snapshotRecordSlot(
  records: readonly DataTableRow[] | undefined,
  id: number,
  record?: Record<string, unknown> | null,
): DeletedRecordSlot | undefined {
  if (!records || id >= records.length) return undefined;
  if (!Object.hasOwn(records, id)) return { id, value: rowHole };
  // Older callers use null for a row that may be explicitly undefined.
  return {
    id,
    value: cloneRecord(
      record === undefined || (record === null && records[id] === undefined) ? records[id] : record,
    ),
  };
}

function moveRecordSlot(records: DataTableRow[], from: number, to: number): void {
  if (from === to) return;
  if (Object.hasOwn(records, from)) records[to] = records[from];
  else Reflect.deleteProperty(records, to);
}

export interface BulkFeatureDeleteCommandOptions {
  /** The layer being mutated. */
  layer: MapshaperLayer<DataTableRow>;
  /**
   * Snapshots of every feature being deleted. `id` is the index in the
   * layer's `shapes` array at the time the command was constructed; the
   * list need not be sorted but ids must be unique.
   */
  snapshots: Array<{
    id: number;
    shape: FeatureShape | null;
    record?: Record<string, unknown> | null;
  }>;
  /** Owning source; bumps revisions on do/undo. */
  source: TopologySource;
  /** Create a writable replacement table for indexed or lazily loaded rows. */
  createTable?: (rows: DataTableRow[]) => DataTable<DataTableRow>;
}

/**
 * Layer-scoped bulk delete. Splicing K features one at a time on a layer
 * with N shapes is O(K·N) — for a 1.5M-vertex topology with K in the
 * hundreds the main thread freezes for seconds. This command does it in
 * one O(N) compaction pass instead.
 *
 * `do()` rebuilds `layer.shapes` and compacts bulk records in place.
 * Indexed tables use a compacted replacement. `undo()` merges the sorted
 * snapshots back in O(N + K) and reinstates the original indexed table.
 *
 * Like {@link FeatureDeleteCommand}, no `DisplayArcs` refresh is issued;
 * deletion never changes the arc collection.
 */
export class BulkFeatureDeleteCommand implements EditCommand {
  readonly label: string;
  private readonly sortedSnapshots: Array<{ id: number; shape: FeatureShape | null }> = [];
  private readonly deletedRecords: DeletedRecordSlot[] = [];
  private readonly deletedIds: Set<number>;
  private readonly records: DataTableRow[] | undefined;
  private readonly tableSwap: FeatureDeleteTableSwap | undefined;

  constructor(private readonly opts: BulkFeatureDeleteCommandOptions) {
    this.label = `Delete ${opts.snapshots.length} feature${opts.snapshots.length === 1 ? '' : 's'}`;
    this.deletedIds = new Set(opts.snapshots.map(({ id }) => id));
    const { records, swap } = prepareFeatureDeleteTable(
      opts.layer,
      this.deletedIds,
      opts.createTable,
    );
    this.records = records;
    this.tableSwap = swap;
    for (const { id, shape, record } of opts.snapshots.slice().sort((a, b) => a.id - b.id)) {
      this.sortedSnapshots.push({ id, shape: cloneFeatureShape(shape) });
      const slot = snapshotRecordSlot(records, id, record);
      if (slot) this.deletedRecords.push(slot);
    }
  }

  do(): void {
    const { layer } = this.opts;
    if (!layer.shapes || this.sortedSnapshots.length === 0) return;
    const { records } = this;

    const del = this.deletedIds;

    const oldShapes = layer.shapes;
    const newShapes: (FeatureShape | null)[] = new Array<FeatureShape | null>(
      oldShapes.length - del.size,
    );
    let dst = 0;
    for (let i = 0; i < oldShapes.length; i++) {
      if (!del.has(i)) newShapes[dst++] = oldShapes[i];
    }
    layer.shapes = newShapes;

    if (records) {
      let rdst = 0;
      for (let i = 0; i < records.length; i++) {
        if (!del.has(i)) moveRecordSlot(records, i, rdst++);
      }
      records.length = rdst;
    }
    if (this.tableSwap) layer.data = this.tableSwap.compacted;
    markFeatureDeletion(this.opts.source);
  }

  undo(): void {
    const { layer } = this.opts;
    const snapshots = this.sortedSnapshots;
    if (snapshots.length === 0) return;
    const { records } = this;

    const shapes = layer.shapes ?? [];
    const compactedShapeCount = shapes.length;
    shapes.length = compactedShapeCount + snapshots.length;
    let shapeSource = compactedShapeCount - 1;
    let snapshotIndex = snapshots.length - 1;
    for (let dst = shapes.length - 1; dst >= 0; dst--) {
      const snapshot = snapshots[snapshotIndex];
      if (snapshot && snapshot.id === dst) {
        shapes[dst] = cloneFeatureShape(snapshot.shape);
        snapshotIndex--;
      } else {
        shapes[dst] = shapes[shapeSource--];
      }
    }
    layer.shapes = shapes;

    if (records && this.deletedRecords.length > 0) {
      let recordSource = records.length - 1;
      let recordIndex = this.deletedRecords.length - 1;
      records.length += this.deletedRecords.length;
      for (let dst = records.length - 1; dst >= 0; dst--) {
        const snapshot = this.deletedRecords[recordIndex];
        if (snapshot && snapshot.id === dst) {
          if (snapshot.value === rowHole) Reflect.deleteProperty(records, dst);
          else records[dst] = cloneRecord(snapshot.value);
          recordIndex--;
        } else {
          moveRecordSlot(records, recordSource--, dst);
        }
      }
    }
    if (this.tableSwap) layer.data = this.tableSwap.original;
    markFeatureDeletion(this.opts.source);
  }
}

export interface FeatureDeleteWithSelectionCommandOptions
  extends FeatureDeleteCommandOptions,
    SelectionEditOptions {
  label: string;
}

export class FeatureDeleteWithSelectionCommand extends WithSelectionCommand {
  constructor(opts: FeatureDeleteWithSelectionCommandOptions) {
    super(new FeatureDeleteCommand(opts), opts.label, opts, () => {
      opts.source.fire?.('data', { reason: 'edit' });
    });
  }
}
