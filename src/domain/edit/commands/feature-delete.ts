import type { EditCommand } from '../edit-command';
import type {
  DataTableRow,
  FeatureShape,
  MapshaperDataset,
  MapshaperLayer,
} from '../../../shared/types/mapshaper-types';
import { asMutableTopologySource, type TopologySource } from '../../source/source';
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

export interface FeatureDeleteCommandOptions {
  /** The layer object that owns the feature. */
  layer: MapshaperLayer;
  /** Index of the feature within `layer.shapes`. Captured at construction. */
  featureId: number;
  /** Snapshot of the shape, taken before deletion. Restored by undo. */
  shape: FeatureShape | null;
  /**
   * Snapshot of the data record, taken before deletion. `null` is a valid
   * table row and is also used when the layer has no data table.
   */
  record: Record<string, unknown> | null;
  /** Owning source; bumps revisions on do/undo. */
  source: TopologySource;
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

  constructor({ record, ...opts }: FeatureDeleteCommandOptions) {
    this.opts = { ...opts, shape: cloneFeatureShape(opts.shape) };
    this.deletedRecord = snapshotRecordSlot(
      opts.layer.data?.getRecords?.(),
      opts.featureId,
      record,
    );
  }

  do(): void {
    const { layer, featureId } = this.opts;
    if (!layer.shapes) return;
    layer.shapes.splice(featureId, 1);
    const records = layer.data?.getRecords?.();
    records?.splice(featureId, 1);
    markFeatureDeletion(this.opts.source);
  }

  undo(): void {
    const { layer, featureId, shape } = this.opts;
    if (!layer.shapes) layer.shapes = [];
    layer.shapes.splice(featureId, 0, cloneFeatureShape(shape));
    const records: DataTableRow[] | undefined = layer.data?.getRecords?.();
    if (records && this.deletedRecord) {
      const { value } = this.deletedRecord;
      records.splice(featureId, 0, value === rowHole ? undefined : cloneRecord(value));
      if (value === rowHole) Reflect.deleteProperty(records, featureId);
    }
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
  record: Record<string, unknown> | null,
): DeletedRecordSlot | undefined {
  if (!records || id >= records.length) return undefined;
  if (!Object.hasOwn(records, id)) return { id, value: rowHole };
  // Older callers use null for a row that may be explicitly undefined.
  return {
    id,
    value: record === null && records[id] === undefined ? undefined : cloneRecord(record),
  };
}

function moveRecordSlot(records: DataTableRow[], from: number, to: number): void {
  if (from === to) return;
  if (Object.hasOwn(records, from)) records[to] = records[from];
  else Reflect.deleteProperty(records, to);
}

export interface BulkFeatureDeleteCommandOptions {
  /** The layer being mutated. */
  layer: MapshaperLayer;
  /**
   * Snapshots of every feature being deleted. `id` is the index in the
   * layer's `shapes` array at the time the command was constructed; the
   * list need not be sorted but ids must be unique.
   */
  snapshots: Array<{
    id: number;
    shape: FeatureShape | null;
    record: Record<string, unknown> | null;
  }>;
  /** Owning source; bumps revisions on do/undo. */
  source: TopologySource;
}

/**
 * Layer-scoped bulk delete. Splicing K features one at a time on a layer
 * with N shapes is O(K·N) — for a 1.5M-vertex topology with K in the
 * hundreds the main thread freezes for seconds. This command does it in
 * one O(N) compaction pass instead.
 *
 * `do()` rebuilds `layer.shapes` and compacts the data table's records
 * array IN PLACE so the table's reference stays valid. `undo()` merges the
 * sorted snapshots back into the compacted arrays from the end in O(N + K).
 *
 * Like {@link FeatureDeleteCommand}, no `DisplayArcs` refresh is issued;
 * deletion never changes the arc collection.
 */
export class BulkFeatureDeleteCommand implements EditCommand {
  readonly label: string;
  private readonly sortedSnapshots: Array<{ id: number; shape: FeatureShape | null }> = [];
  private readonly deletedRecords: DeletedRecordSlot[] = [];
  private readonly deletedIds = new Set<number>();

  constructor(private readonly opts: BulkFeatureDeleteCommandOptions) {
    this.label = `Delete ${opts.snapshots.length} feature${opts.snapshots.length === 1 ? '' : 's'}`;
    const records = opts.layer.data?.getRecords?.();
    for (const { id, shape, record } of opts.snapshots.slice().sort((a, b) => a.id - b.id)) {
      this.sortedSnapshots.push({ id, shape: cloneFeatureShape(shape) });
      this.deletedIds.add(id);
      const slot = snapshotRecordSlot(records, id, record);
      if (slot) this.deletedRecords.push(slot);
    }
  }

  do(): void {
    const { layer } = this.opts;
    if (!layer.shapes || this.sortedSnapshots.length === 0) return;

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

    const records: DataTableRow[] | undefined = layer.data?.getRecords?.();
    if (records) {
      let rdst = 0;
      for (let i = 0; i < records.length; i++) {
        if (!del.has(i)) moveRecordSlot(records, i, rdst++);
      }
      records.length = rdst;
    }
    markFeatureDeletion(this.opts.source);
  }

  undo(): void {
    const { layer } = this.opts;
    const snapshots = this.sortedSnapshots;
    if (snapshots.length === 0) return;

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

    const records: DataTableRow[] | undefined = layer.data?.getRecords?.();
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
