import type { ArcCollection, XY } from '../../../domain/data/dataset';
import type { AffineTransform } from '../../../domain/geo/transform';
import { visitPart } from '../../query/spatial/columns';
import {
  visibleSegment,
  type DatasetStyle,
  type DatasetView,
  type PreviewVertex,
} from '../geometry/dataset-painter';
import type { SceneVector } from './vector';

export interface MovingGeometry {
  readonly datasetId: string;
  readonly rows: ReadonlyMap<string, readonly number[]>;
  readonly positions?: ReadonlyMap<number, readonly number[]>;
  readonly pointIndex?: number;
}

// Keep cumulative distance and source offsets, never a second coordinate column.
interface ArrowSpan {
  start: number;
  end: number;
  first: number;
  last: number;
  from: XY;
}

interface Run {
  path: Path2D;
  length: number;
  first: XY;
  last: XY;
  startsPart: boolean;
  beforeMove: boolean;
  afterMove: boolean;
  spans?: ArrowSpan[];
}

interface Stroke {
  fixed: Path2D;
  runs?: Run[];
  ends: XY[];
  fill?: Path2D;
  origin?: XY;
}

// A new edit has its own incidence map. A new view has new scene entries.
const strokes = new WeakMap<
  NonNullable<PreviewVertex['positions']>,
  WeakMap<SceneVector, Map<number, Stroke>>
>();

type Arrow = NonNullable<DatasetStyle['arrow']>;
interface Outline {
  path: Path2D;
  phase: number;
}

function arrowTips(
  path: Path2D,
  view: DatasetView,
  { size, spacing }: Arrow,
  from: XY,
  to: XY,
  start: number,
) {
  const dx = to[0] - from[0],
    dy = to[1] - from[1];
  const length = Math.hypot(dx, dy);
  if (!length) return;
  const tx = dx / length,
    ty = dy / length;
  const bounds = visibleSegment(from[0], from[1], tx, ty, length, view, size);
  if (!bounds) return;
  const [lo, hi] = bounds;
  const lateral = size * 0.45,
    back = Math.sqrt(size * size - lateral * lateral);
  const step = spacing * 0.78;
  const first = Math.ceil((lo + start - step) / spacing) * spacing + step - start;
  const count = Math.ceil((hi - lo) / spacing) + 1;
  for (let i = 0; i < count; i++) {
    const d = first + i * spacing;
    if (d < lo || d >= hi) continue;
    const x = from[0] + tx * d,
      y = from[1] + ty * d;
    path.moveTo(x, y);
    path.lineTo(x - back * tx - lateral * ty, y - back * ty + lateral * tx);
    path.moveTo(x, y);
    path.lineTo(x - back * tx + lateral * ty, y - back * ty - lateral * tx);
  }
}

function appendSpan(run: Run, at: number, length: number) {
  if (!run.spans) return;
  const span = run.spans.at(-1);
  if (
    span &&
    Math.abs(at - span.first) < 32 &&
    Math.abs(at - span.last) === 1 &&
    (span.first === span.last || Math.sign(at - span.last) === Math.sign(span.last - span.first))
  ) {
    span.last = at;
    span.end = length;
  } else run.spans.push({ start: run.length, end: length, first: at, last: at, from: run.last });
}

function patterned(
  runs: Run[],
  next: XY,
  arcs: ArcCollection,
  transform: AffineTransform,
  view: DatasetView,
  arrow?: Arrow,
) {
  const outlines: Outline[] = [];
  const tips = arrow && new Path2D();
  let phase = 0;
  function edge(from: XY, to: XY) {
    const path = new Path2D();
    path.moveTo(...from);
    path.lineTo(...to);
    outlines.push({ path, phase });
    if (arrow && tips) arrowTips(tips, view, arrow, from, to, phase);
    phase += Math.hypot(to[0] - from[0], to[1] - from[1]);
  }
  for (const run of runs) {
    if (run.startsPart) phase = 0;
    if (run.afterMove) edge(next, run.first);
    if (run.length) outlines.push({ path: run.path, phase });
    if (arrow && tips && run.spans) {
      for (const span of run.spans) {
        const { spacing } = arrow;
        const nextTip = (Math.ceil((phase + span.start) / spacing - 0.78) + 0.78) * spacing;
        if (nextTip >= phase + span.end) continue;
        let from = span.from;
        let distance = phase + span.start;
        const direction = span.last >= span.first ? 1 : -1;
        for (let i = span.first; ; i += direction) {
          const to = transform.project(arcs.xx[i], arcs.yy[i]);
          arrowTips(tips, view, arrow, from, to, distance);
          if (i === span.last) break;
          distance += Math.hypot(to[0] - from[0], to[1] - from[1]);
          from = to;
        }
      }
    }
    phase += run.length;
    if (run.beforeMove) edge(run.last, next);
  }
  return { outlines, tips };
}

export function previewPaths(
  entry: SceneVector,
  row: number,
  transform: AffineTransform,
  preview: PreviewVertex,
  paint: DatasetStyle,
  view: DatasetView,
): { outlines: Outline[]; fill?: Path2D; tips?: Path2D } | undefined {
  const { positions } = preview;
  const { layer, index } = entry;
  const arcs = index.dataset.arcs;
  if (
    !positions ||
    !arcs ||
    (layer.geometry_type !== 'polyline' && layer.geometry_type !== 'polygon')
  )
    return;
  let visible = strokes.get(positions);
  if (!visible) strokes.set(positions, (visible = new WeakMap()));
  let rows = visible.get(entry);
  if (!rows) visible.set(entry, (rows = new Map<number, Stroke>()));
  let stroke = rows.get(row);
  if (!stroke) {
    const { shapes } = layer;
    const fixed = new Path2D();
    const ends: XY[] = [];
    const runs: Run[] | undefined = paint.dash?.length || paint.arrow ? [] : undefined;
    const fill = layer.geometry_type === 'polygon' ? new Path2D() : undefined;
    let origin: XY | undefined;
    for (let part = shapes.featureOffsets[row]; part < shapes.featureOffsets[row + 1]; part++) {
      let previous: XY | undefined;
      let run: Run | undefined;
      let startsPart = true;
      visitPart(
        arcs,
        shapes,
        part,
        (x, y, arc, offset, first) => {
          const xy = transform.project(x, y);
          if (first) fill?.moveTo(...xy);
          else fill?.lineTo(...xy);
          const at = arcs.ii[arc] + offset;
          if (positions.get(arc)?.includes(at)) {
            if (run) run.beforeMove = true;
            run = undefined;
            origin ??= xy;
            if (previous) ends.push(previous);
            previous = undefined;
            return;
          }
          if (!previous && !first) ends.push(xy);
          if (runs) {
            if (!run) {
              const path = new Path2D();
              path.moveTo(...xy);
              run = {
                path,
                first: xy,
                last: xy,
                length: 0,
                startsPart,
                beforeMove: false,
                afterMove: !first,
                spans: paint.arrow ? [] : undefined,
              };
              startsPart = false;
              runs.push(run);
            } else {
              run.path.lineTo(...xy);
              const length = run.length + Math.hypot(xy[0] - run.last[0], xy[1] - run.last[1]);
              appendSpan(run, at, length);
              run.length = length;
              run.last = xy;
            }
          } else if (previous) fixed.lineTo(...xy);
          else fixed.moveTo(...xy);
          previous = xy;
        },
        entry.threshold,
        entry.omitted,
      );
      fill?.closePath();
    }
    stroke = { fixed, runs, ends, fill, origin };
    rows.set(row, stroke);
  }
  const outline = new Path2D(stroke.fixed);
  const fill = stroke.fill && new Path2D(stroke.fill);
  const next = transform.project(...preview.next);
  for (const end of stroke.ends) {
    if (!stroke.runs) {
      outline.moveTo(...end);
      outline.lineTo(...next);
    }
    // Even-odd fill toggles just the area swept by each edited edge, including holes.
    if (fill && stroke.origin) {
      fill.moveTo(...stroke.origin);
      fill.lineTo(...end);
      fill.lineTo(...next);
      fill.closePath();
    }
  }
  if (stroke.runs)
    return { fill, ...patterned(stroke.runs, next, arcs, transform, view, paint.arrow) };
  return { outlines: [{ path: outline, phase: 0 }], fill };
}
