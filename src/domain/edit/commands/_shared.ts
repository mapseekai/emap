import {
  bumpAttributeVersion,
  bumpEditVersion,
  type ArcCollection,
  type ArcVertexData,
} from '../../../shared/types/mapshaper-types';
import type { MapshaperLayer } from '../../../shared/types/mapshaper-types';
import { asMutableTopologySource, type TopologySource } from '../../source/source';
import { normalizePointShape } from '../../source/layer-utils';
import { runEditCommand, type EditCommand, type EditCompensation } from '../edit-command';
import type { FeatureRef, SelectionDiff, SelectionSnapshot } from '../selection-types';

export function findArcIdForVertex(vertexId: number, data: ArcVertexData): number {
  let low = 0;
  let high = data.ii.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const start = data.ii[mid];
    const end = start + data.nn[mid];
    if (vertexId < start) high = mid - 1;
    else if (vertexId >= end) low = mid + 1;
    else return mid;
  }
  return -1;
}

export function markSourceChanged(source: TopologySource): void {
  const mutableSource = asMutableTopologySource(source);
  mutableSource.markDisplayArcsDirty?.();
  bumpEditVersion(mutableSource.getDataset?.());
}

export function markAttributesChanged(source: TopologySource): void {
  bumpAttributeVersion(asMutableTopologySource(source).getDataset?.());
}

export function markShapeCountChanged(source: TopologySource): void {
  markSourceChanged(source);
  markAttributesChanged(source);
}

export const MERGE_WINDOW_MS = 500;

export interface AffineFeatureTarget {
  source: TopologySource;
  arcs?: ArcCollection;
  arcIds: number[];
  pointFeatures: { layer: MapshaperLayer; featureId: number }[];
}

export interface AffineMatrixLike {
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
}

export function applyAffineToFeatures(
  target: AffineFeatureTarget,
  m: AffineMatrixLike,
  onFailure?: EditCompensation,
): void {
  const { arcs, arcIds, pointFeatures, source } = target;
  let touched = false;
  onFailure?.(() => {
    if (touched) markSourceChanged(source);
  });
  if (arcs && arcIds.length > 0) {
    const data = arcs.getVertexData?.();
    if (data) {
      const { xx, yy, ii, nn } = data;
      for (const arcId of arcIds) {
        const start = ii[arcId];
        const end = start + nn[arcId];
        if (onFailure) {
          const beforeX = xx.slice(start, end);
          const beforeY = yy.slice(start, end);
          onFailure(() => {
            xx.set(beforeX, start);
            yy.set(beforeY, start);
            arcs.updateArcBounds?.(arcId);
          });
          touched = true;
        }
        for (let i = start; i < end; i++) {
          const x = xx[i];
          const y = yy[i];
          xx[i] = m.a * x + m.c * y + m.tx;
          yy[i] = m.b * x + m.d * y + m.ty;
        }
        arcs.updateArcBounds?.(arcId);
      }
    }
  }
  for (const pf of pointFeatures) {
    const shape = pf.layer.shapes?.[pf.featureId];
    if (!shape) continue;
    for (const coord of normalizePointShape(shape)) {
      if (coord && coord.length >= 2) {
        const x = coord[0];
        const y = coord[1];
        if (onFailure) {
          onFailure(() => {
            coord[0] = x;
            coord[1] = y;
          });
          touched = true;
        }
        coord[0] = m.a * x + m.c * y + m.tx;
        coord[1] = m.b * x + m.d * y + m.ty;
      }
    }
  }
  markSourceChanged(source);
}

export interface SelectionEditOptions {
  selection: {
    apply(refs: readonly FeatureRef[], mode: 'replace'): SelectionDiff;
    restore(snapshot: SelectionSnapshot): SelectionDiff;
  };
  beforeSelection: SelectionSnapshot;
  afterSelection: FeatureRef[];
  publishSelection: (diff: SelectionDiff) => void;
}

export class WithSelectionCommand implements EditCommand {
  private pending: SelectionDiff | null = null;
  private readonly opts: SelectionEditOptions;

  constructor(
    private readonly inner: EditCommand,
    readonly label: string,
    opts: SelectionEditOptions,
    private readonly publishData?: () => void,
  ) {
    this.opts = {
      selection: opts.selection,
      publishSelection: opts.publishSelection,
      beforeSelection: new Set(opts.beforeSelection),
      afterSelection: opts.afterSelection.map((ref) => ({ ...ref })),
    };
  }

  get invalidatesPriorCommands(): boolean | undefined {
    return this.inner.invalidatesPriorCommands;
  }

  do(): void {
    runEditCommand(this.inner, 'do');
    this.pending = this.opts.selection.apply(this.opts.afterSelection, 'replace');
  }

  undo(): void {
    runEditCommand(this.inner, 'undo');
    this.pending = this.opts.selection.restore(this.opts.beforeSelection);
  }

  publish(): void {
    const diff = this.pending;
    this.pending = null;
    this.inner.publish?.();
    this.publishData?.();
    if (diff?.changed) this.opts.publishSelection(diff);
  }
}

export function assertArcCount(
  label: string,
  arcs: ArcCollection,
  expected: number,
  phase: 'do' | 'undo',
): void {
  if (arcs.size() !== expected) {
    throw new Error(`${label}: expected ${expected} arcs before ${phase}(), found ${arcs.size()}`);
  }
}
