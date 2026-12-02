import type { EditCommand, EditCompensation } from '../edit-command';
import type {
  AppendedArc,
  ArcCollection,
  MapshaperDataset,
  MapshaperLayer,
  PathShape,
} from '../../../shared/types/mapshaper-types';
import { asMutableTopologySource, type TopologySource } from '../../source/source';
import { assertArcCount, markShapeCountChanged, markSourceChanged } from './_shared';

export interface PathShapePatch {
  layer: MapshaperLayer;
  featureId: number;
  before: PathShape;
  after: PathShape;
}

export interface ArcTopologyPatchOptions {
  source: TopologySource;
  shapePatches: readonly PathShapePatch[];
  originalArcCount: number;
  appendedArcs: readonly AppendedArc[];
  adapter?: ArcPatchOperations;
}

interface ArcPatchOperations {
  appendArcs(arcs: ArcCollection, appended: AppendedArc[]): number;
  truncateArcs(arcs: ArcCollection, targetArcCount: number): void;
}

interface FeatureTail {
  layer: MapshaperLayer;
  originalFeatureCount: number;
  appendedShapes: PathShape[];
  appendedRecords: (Record<string, unknown> | null)[];
}

export function clonePathShape(shape: PathShape): PathShape {
  return shape.map((part) => part.slice());
}

function cloneRecord(record: Record<string, unknown> | null): Record<string, unknown> | null {
  return record === null ? null : { ...record };
}

function recordsOf(layer: MapshaperLayer): (Record<string, unknown> | null)[] | null {
  return layer.data?.getRecords?.() ?? null;
}

function assertWritableRevision(
  name: string,
  dataset: MapshaperDataset,
  revision: 'editVersion' | 'attributeVersion',
): void {
  let owner: object | null = dataset;
  let property: PropertyDescriptor | undefined;
  while (owner) {
    property = Object.getOwnPropertyDescriptor(owner, revision);
    if (property) break;
    owner = Reflect.getPrototypeOf(owner);
  }
  const writable = !property || property.writable === true;
  if (property?.set || (writable && (owner === dataset || Object.isExtensible(dataset)))) return;
  throw new TypeError(`${name}: ${revision} is not writable`);
}

export class ArcTopologyPatchCommand implements EditCommand {
  private canUndo = true;
  private readonly patches: PathShapePatch[];
  private readonly arcs: AppendedArc[];
  private readonly opts: Pick<ArcTopologyPatchOptions, 'source' | 'originalArcCount' | 'adapter'>;
  private readonly features?: FeatureTail & { originalRecordCount: number | null };

  constructor(
    opts: ArcTopologyPatchOptions,
    private readonly name: string,
    readonly label: string,
    private readonly getDefaultOps: () => ArcPatchOperations,
    features?: FeatureTail,
  ) {
    const { source, originalArcCount, adapter } = opts;
    this.opts = { source, originalArcCount, adapter };
    this.patches = opts.shapePatches.map((patch) => ({
      ...patch,
      before: clonePathShape(patch.before),
      after: clonePathShape(patch.after),
    }));
    this.arcs = opts.appendedArcs.map(({ xx, yy, zz }) => ({
      xx: new Float64Array(xx),
      yy: new Float64Array(yy),
      zz: zz ? new Float64Array(zz) : zz,
    }));
    if (features) {
      this.features = {
        ...features,
        appendedShapes: features.appendedShapes.map(clonePathShape),
        appendedRecords: features.appendedRecords.map(cloneRecord),
        originalRecordCount: recordsOf(features.layer)?.length ?? null,
      };
    }
  }

  do(onFailure?: EditCompensation): void {
    this.canUndo = false;
    this.apply('do', onFailure);
  }

  undo(): void {
    if (!this.canUndo) return;
    this.apply('undo');
    this.canUndo = false;
  }

  private apply(phase: 'do' | 'undo', onFailure?: EditCompensation): void {
    const { originalArcCount, adapter = this.getDefaultOps() } = this.opts;
    const source = asMutableTopologySource(this.opts.source);
    const arcs = source.getArcs();
    if (!arcs) {
      if (this.features) throw new Error(`${this.name}: source has no arcs`);
      return;
    }

    const forward = phase === 'do';
    const editArcs = this.arcs.length > 0 || !!this.features;
    if (editArcs) {
      assertArcCount(this.name, arcs, originalArcCount + (forward ? 0 : this.arcs.length), phase);
    }
    const editFeatures = this.prepareFeatureTail(forward);
    for (const { layer, featureId } of this.patches) {
      if (!layer.shapes) throw new Error(`${this.name}: patched layer has no shapes`);
      if (!Number.isInteger(featureId) || featureId < 0 || featureId >= layer.shapes.length) {
        throw new Error(`${this.name}: patched feature ${featureId} is unavailable`);
      }
    }
    const dataset = source.getDataset?.();
    if (dataset) {
      assertWritableRevision(this.name, dataset, 'editVersion');
      if (editFeatures) assertWritableRevision(this.name, dataset, 'attributeVersion');
    }

    let changingShapes = false;
    if (forward) {
      this.canUndo = true;
      onFailure?.(() => {
        if (changingShapes || arcs.size() !== originalArcCount) this.undo();
        this.canUndo = false;
      });
    }
    if (editArcs) {
      if (forward) adapter.appendArcs(arcs, this.arcs);
      else adapter.truncateArcs(arcs, originalArcCount);
    }
    changingShapes = true;
    for (const patch of this.patches) {
      patch.layer.shapes![patch.featureId] = clonePathShape(forward ? patch.after : patch.before);
    }
    if (editFeatures) {
      editFeatures();
      markShapeCountChanged(source);
    } else {
      markSourceChanged(source);
    }
  }

  private prepareFeatureTail(forward: boolean): (() => void) | undefined {
    const tail = this.features;
    if (!tail) return undefined;
    const { layer, originalFeatureCount, originalRecordCount, appendedShapes, appendedRecords } =
      tail;
    if (appendedRecords.length !== appendedShapes.length) {
      throw new Error(`${this.name}: appended shape and record counts differ`);
    }
    const shapes = layer.shapes;
    if (!shapes) throw new Error(`${this.name}: target layer has no shapes`);
    const expectedShapeCount = originalFeatureCount + (forward ? 0 : appendedShapes.length);
    if (shapes.length !== expectedShapeCount) {
      throw new Error(
        `${this.name}: expected ${expectedShapeCount} target shapes, found ${shapes.length}`,
      );
    }
    const records = recordsOf(layer);
    if (originalRecordCount === null) {
      if (records) throw new Error(`${this.name}: target record table changed`);
    } else {
      if (!records) throw new Error(`${this.name}: target record table is unavailable`);
      const expectedRecordCount = originalRecordCount + (forward ? 0 : appendedRecords.length);
      if (records.length !== expectedRecordCount) {
        throw new Error(
          `${this.name}: expected ${expectedRecordCount} target records, found ${records.length}`,
        );
      }
    }
    return () => {
      if (forward) {
        for (const shape of appendedShapes) shapes.push(clonePathShape(shape));
        if (records) for (const record of appendedRecords) records.push(cloneRecord(record));
      } else {
        shapes.length = originalFeatureCount;
        if (records && originalRecordCount !== null) records.length = originalRecordCount;
      }
    };
  }
}
