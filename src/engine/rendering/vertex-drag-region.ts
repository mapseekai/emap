import { findArcIdForVertex } from '../../domain/edit/commands/_shared';
import type { AffineTransform } from '../../domain/geo/transform';
import type { ArcCollection } from '../../shared/types/mapshaper-types';

type Point = readonly [number, number];
type Segment = [Point, Point, Point, Point];
export type DragRect = [number, number, number, number];
const MAX_SEGMENTS = 256;
const MAX_BANDS = 512;

/** The fill can only change where an old boundary segment swept to its current position. */
export class VertexDragRegion {
  readonly sources = new Set<string>();
  readonly untrackedSources = new Set<string>();
  phase: 'dragging' | 'committed' | 'cancelled' = 'dragging';
  native = false;
  deferMoves = false;
  private supported = true;
  private count = 0;
  private readonly edges = new Map<ArcCollection, Map<number, Segment>>();
  private readonly queuedMoves = new Map<ArcCollection, Map<number, () => void>>();

  get hasQueuedMoves(): boolean {
    return this.queuedMoves.size > 0;
  }

  /** Replaces the pending target of this node while a native frame is preparing. */
  queueMove(arcs: ArcCollection, vertex: number, move: () => void): void {
    let moves = this.queuedMoves.get(arcs);
    if (!moves) this.queuedMoves.set(arcs, (moves = new Map<number, () => void>()));
    moves.set(vertex, move);
  }

  /** Applies the latest target of each node before a new native frame starts. */
  applyQueuedMoves(): void {
    for (const moves of this.queuedMoves.values()) {
      for (const move of moves.values()) move();
    }
    this.queuedMoves.clear();
  }

  discardQueuedMoves(): void {
    this.queuedMoves.clear();
  }

  include(
    source: string,
    arcs: ArcCollection,
    ids: readonly number[],
    to: Point,
    tracked = false,
  ): void {
    this.sources.add(source);
    if (!tracked) this.untrackedSources.add(source);
    if (!this.supported || this.native) return;
    const data = arcs.getVertexData?.();
    if (!data || (arcs.getRetainedInterval?.() ?? 0) > 0 || !ids.length) {
      this.supported = false;
      return;
    }
    let edges = this.edges.get(arcs);
    if (!edges) this.edges.set(arcs, (edges = new Map<number, Segment>()));
    for (const id of ids) {
      const arc = findArcIdForVertex(id, data);
      if (arc < 0) {
        this.supported = false;
        return;
      }
      const first = data.ii[arc],
        end = first + data.nn[arc];
      for (let i = Math.max(first, id - 1); i <= id && i + 1 < end; i++) {
        let edge = edges.get(i);
        if (!edge) {
          if (++this.count > MAX_SEGMENTS) {
            this.native = true;
            return;
          }
          const a: Point = [data.xx[i], data.yy[i]],
            b: Point = [data.xx[i + 1], data.yy[i + 1]];
          edges.set(i, (edge = [a, b, a, b]));
        }
        edge[id === i ? 2 : 3] = to;
      }
    }
  }

  get valid(): boolean {
    return this.supported && this.count > 0;
  }

  *offscreenOrigins(
    arcs: ArcCollection,
    view: AffineTransform,
    width: number,
    height: number,
  ): IterableIterator<DragRect> {
    // The spatial index still holds original bounds if a batch brings an offscreen feature into view.
    for (const edge of this.edges.get(arcs)?.values() ?? []) {
      for (let i = 0; i < 2; i++) {
        const a = edge[i],
          b = edge[i + 2];
        if (a[0] === b[0] && a[1] === b[1]) continue;
        const [x, y] = view.project(...a);
        if (x < 0 || x > width || y < 0 || y > height) yield [a[0], a[1], a[0], a[1]];
      }
    }
  }

  /** Disjoint, integer backing-pixel rectangles. A null plan must use the native painter. */
  damage(
    view: AffineTransform,
    dpr: number,
    w: number,
    h: number,
    padding: number,
  ): DragRect[] | null {
    const band = Math.max(1, Math.round(16 * dpr)),
      pad = Math.ceil(padding * dpr);
    const rows = new Map<number, [number, number][]>();
    let work = 0;
    for (const edges of this.edges.values())
      for (const [a, b, c, d] of edges.values()) {
        if (a[0] === c[0] && a[1] === c[1] && b[0] === d[0] && b[1] === d[1]) continue;
        const pts = [a, b, c, d].map((p) => {
          const [x, y] = view.project(...p);
          return [x * dpr, y * dpr];
        });
        if (!pts.every((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]))) return null;
        const ys = pts.map((p) => p[1]);
        const first = Math.max(0, Math.floor((Math.min(...ys) - pad) / band));
        const last = Math.min(Math.ceil(h / band), Math.ceil((Math.max(...ys) + pad) / band));
        if ((work += Math.max(0, last - first)) > MAX_BANDS) return null;
        for (let row = first; row < last; row++) {
          const top = row * band - pad,
            bottom = (row + 1) * band + pad;
          let left = Infinity,
            right = -Infinity;
          for (let i = 0; i < pts.length; i++) {
            const [x, y] = pts[i];
            if (y >= top && y <= bottom) {
              left = Math.min(left, x);
              right = Math.max(right, x);
            }
            // All six pairs include the convex hull, also when both endpoints move.
            for (let j = 0; j < i; j++) {
              const [ex, ey] = pts[j];
              if (y === ey) continue;
              for (const cut of [top, bottom]) {
                if (cut <= Math.min(y, ey) || cut >= Math.max(y, ey)) continue;
                const hit = x + (ex - x) * ((cut - y) / (ey - y));
                left = Math.min(left, hit);
                right = Math.max(right, hit);
              }
            }
          }
          const x0 = Math.max(0, Math.floor(left - pad)),
            x1 = Math.min(w, Math.ceil(right + pad));
          if (x0 >= x1) continue;
          const intervals = rows.get(row) ?? [];
          intervals.push([x0, x1]);
          rows.set(row, intervals);
        }
      }
    const rects: DragRect[] = [];
    for (const [row, intervals] of rows) {
      intervals.sort((a, b) => a[0] - b[0]);
      let last: DragRect | undefined;
      for (const [x0, x1] of intervals) {
        if (last && x0 <= last[2]) last[2] = Math.max(last[2], x1);
        else {
          last = [x0, row * band, x1, Math.min(h, (row + 1) * band)];
          rects.push(last);
        }
      }
    }
    return rects;
  }
}
