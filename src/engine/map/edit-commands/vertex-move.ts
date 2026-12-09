import type { EditCommand } from '../../../domain/edit/edit-command';
import { bumpEditVersion, type ArcCollection } from '../../../shared/types/mapshaper-types';
import { asMutableTopologySource, type TopologySource } from '../../../domain/source/source';
import {
  getDefaultMapshaperAdapter,
  type MapshaperAdapter,
} from '../../../integrations/mapshaper/adapter';
import { MERGE_WINDOW_MS } from '../../../domain/edit/commands/_shared';
import { bumpVertexMoveVersion, recordVertexMove } from '../../rendering/layer-presentation';

export interface VertexMoveCommandOptions {
  /**
   * IDs of every vertex at the moved topological node. mapshaper's
   * snapVerticesToPoint moves them all in lock-step, preserving topology.
   */
  vertexIds: number[];
  /** Original coordinate of the topological node before the drag. */
  from: [number, number];
  /** Final coordinate after the drag. */
  to: [number, number];
  arcs: ArcCollection;
  source: TopologySource;
  /** Adapter override for tests; defaults to the process-wide singleton. */
  adapter?: MapshaperAdapter;
}

/**
 * Reverse a vertex drag (including topologically shared vertices) by
 * re-running mapshaper's snapVertices with the captured `from` /
 * `to` coordinates. The function updates each affected arc's bounds
 * internally, so no extra bookkeeping is required.
 *
 * Mergeable: consecutive moves of the SAME topological node within
 * `MERGE_WINDOW_MS` collapse into one undo entry. The merged
 * command keeps the original `from` (the very first pre-drag snapshot)
 * and adopts the latest `to`, so a single undo reverses an entire
 * arrow-key nudge sequence.
 */
export class VertexMoveCommand implements EditCommand {
  readonly label = 'Move vertex';

  private _mergeAt = Date.now();

  constructor(private readonly opts: VertexMoveCommandOptions) {}

  do(): void {
    this.apply(this.opts.to);
  }

  undo(): void {
    this.apply(this.opts.from);
  }

  private apply(coordinates: [number, number]): void {
    const { arcs, vertexIds } = this.opts;
    const source = asMutableTopologySource(this.opts.source);
    const dataset = source.getDataset?.();
    const live = dataset && dataset.arcs === arcs && source.getArcs() === arcs;
    const adapter = this.opts.adapter ?? getDefaultMapshaperAdapter();
    if (live) recordVertexMove(dataset, arcs, vertexIds, coordinates);
    adapter.snapVertices(vertexIds, coordinates, arcs);
    source.markDisplayArcsDirty?.();
    if (live) bumpVertexMoveVersion(dataset);
    else bumpEditVersion(dataset);
  }

  mergeable(prev: EditCommand): boolean {
    if (!(prev instanceof VertexMoveCommand)) return false;
    if (prev.opts.source !== this.opts.source) return false;
    if (Date.now() - prev._mergeAt > MERGE_WINDOW_MS) return false;
    const a = prev.opts.vertexIds;
    const b = this.opts.vertexIds;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  merge(next: EditCommand): void {
    if (!(next instanceof VertexMoveCommand)) return;
    this.opts.to = next.opts.to;
    this._mergeAt = Date.now();
  }
}
