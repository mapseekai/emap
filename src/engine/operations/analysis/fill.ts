import type { CommitOutcome } from '../../../domain/edit/changes';
import { arcIndex } from '../../../domain/data/arcs';
import { ringArea, readPart } from '../../../domain/data/geometry';
import type { FeatureId, ArcCollection, PathShapes } from '../../../domain/data/dataset';
import type { RowScalar } from '../../../domain/operations/attributes';
import type { ColumnEdit } from './column-writes';
import { writeColumn } from './column-writes';
import { assertField, readCell, numeric, optionalFlag, scalar } from './row-expressions';
import { invalid } from './scope';

type Label = NonNullable<RowScalar>;
type Links = Map<number, number>[];
function edges(shapes: PathShapes, arcs: ArcCollection, signal: AbortSignal): Links {
  const { featureOffsets, partOffsets, arcIds } = shapes;
  const owners = new Map<number, number>();
  const neighbors = Array.from(
    { length: featureOffsets.length - 1 },
    () => new Map<number, number>(),
  );
  function connect(from: number, to: number, length: number) {
    const row = neighbors[from];
    row.set(to, numeric((row.get(to) ?? 0) + length));
  }
  for (let row = 0; row < neighbors.length; row++) {
    signal.throwIfAborted();
    for (let part = featureOffsets[row]; part < featureOffsets[row + 1]; part++) {
      for (let k = partOffsets[part]; k < partOffsets[part + 1]; k++) {
        const arc = arcIndex(arcIds[k]);
        const other = owners.get(arc);
        if (other === undefined) {
          owners.set(arc, row);
          continue;
        }
        if (other === row) continue;
        if (other < 0) invalid('A shared boundary has more than two owners');
        owners.set(arc, -1);
        let length = 0;
        const end = arcs.ii[arc] + arcs.nn[arc];
        for (let i = arcs.ii[arc] + 1; i < end; i++)
          length += Math.hypot(arcs.xx[i] - arcs.xx[i - 1], arcs.yy[i] - arcs.yy[i - 1]);
        if (length === 0) continue;
        connect(row, other, length);
        connect(other, row, length);
      }
    }
  }
  return neighbors;
}

function winner(adjacency: ReadonlyMap<number, number>, labels: readonly (Label | null)[]) {
  const weights = new Map<Label, number>();
  for (const [row, length] of adjacency) {
    const label = labels[row];
    if (label === null) continue;
    weights.set(label, numeric((weights.get(label) ?? 0) + length));
  }
  let best: Label | null = null;
  let max = 0;
  for (const [value, weight] of weights) {
    if (weight > max) {
      max = weight;
      best = value;
    }
  }
  return best;
}
function propagate(links: Links, labels: (Label | null)[], signal: AbortSignal) {
  let frontier = new Set<number>();
  for (let i = 0; i < labels.length; i++) if (labels[i] !== null) frontier.add(i);
  while (frontier.size) {
    signal.throwIfAborted();
    const next = new Set<number>();
    for (const row of frontier)
      for (const neighbor of links[row].keys()) if (labels[neighbor] === null) next.add(neighbor);
    const updates = new Map<number, Label>();
    for (const row of next) {
      const value = winner(links[row], labels);
      if (value !== null) updates.set(row, value);
    }
    for (const [index, value] of updates) labels[index] = value;
    frontier = new Set(updates.keys());
  }
}

function contiguousGroups(
  links: Links,
  labels: (Label | null)[],
  weight: (row: number) => number,
  signal: AbortSignal,
) {
  const visited = new Uint8Array(labels.length);
  const best = new Map<Label, { members: number[]; mass: number }>();
  for (let i = 0; i < labels.length; i++) {
    const label = labels[i];
    if (label === null || visited[i]) continue;
    const component = [i];
    visited[i] = 1;
    let mass = 0;
    for (let j = 0; j < component.length; j++) {
      signal.throwIfAborted();
      const row = component[j];
      mass = numeric(mass + weight(row));
      for (const id of links[row].keys())
        if (!visited[id] && labels[id] === label) {
          visited[id] = 1;
          component.push(id);
        }
    }
    const old = best.get(label);
    if (!old || mass > old.mass) best.set(label, { members: component, mass });
  }
  const selected = new Uint8Array(labels.length);
  for (const group of best.values()) for (const index of group.members) selected[index] = 1;
  for (let i = 0; i < labels.length; i++) if (!selected[i]) labels[i] = null;
  propagate(links, labels, signal);
}

export function planFill(edit: ColumnEdit, opts: Record<string, unknown>) {
  const { layer, rows } = edit;
  if (layer.geometry_type !== 'polygon') invalid('Fill requires a polygon layer');
  const field = assertField(rows, opts.field);
  const contiguous = optionalFlag(opts.contiguous);
  const weightField =
    opts.weightField === undefined ? undefined : assertField(rows, opts.weightField);
  if (weightField && !contiguous) invalid('Weighting requires contiguous region selection');
  const { shapes } = layer;
  const arcs = rows.location?.dataset.arcs;
  if (!arcs && shapes.arcIds.length) invalid('Missing polygon arc data');
  return {
    bytes: rows.size * 120 + shapes.arcIds.length * 64,
    compute(signal: AbortSignal) {
      const input = Array.from({ length: rows.size }, (_, i) =>
        scalar(readCell(rows.record(i), field)),
      );
      const labels = input.map((value) => (value === '' ? null : value));
      const links = arcs
        ? edges(shapes, arcs, signal)
        : labels.map(() => new Map<number, number>());
      if (labels.includes(null)) {
        propagate(links, labels, signal);
        const before = labels.slice();
        for (let i = 0; i < rows.size; i++)
          if (input[i] === null || input[i] === '')
            labels[i] = winner(links[i], before) ?? before[i];
      }
      if (contiguous) {
        const weight = (row: number) => {
          if (weightField) {
            const value = numeric(readCell(rows.record(row), weightField));
            if (value < 0) invalid('Use nonnegative region weights');
            return value;
          }
          let area = 0;
          if (arcs)
            for (
              let part = shapes.featureOffsets[row];
              part < shapes.featureOffsets[row + 1];
              part++
            )
              area += ringArea(readPart(arcs, shapes, part));
          return Math.abs(area);
        };
        contiguousGroups(links, labels, weight, signal);
      }
      const ids: FeatureId[] = [];
      const values: RowScalar[] = [];
      for (let row = 0; row < rows.size; row++) {
        signal.throwIfAborted();
        const value = labels[row];
        if (value === input[row] || (value === null && (input[row] === '' || input[row] === null)))
          continue;
        ids.push(layer.featureIds[row]);
        values.push(value);
      }
      return {
        changes: writeColumn(edit, field, ids, values),
        summarize: (commit: CommitOutcome) => commit,
      };
    },
  };
}
