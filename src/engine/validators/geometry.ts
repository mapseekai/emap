import Flatbush from 'flatbush';
import type { ArcCollection, DataLayer, XY } from '../../domain/data/dataset';
import { readPart } from '../../domain/data/geometry';
import type { SnapshotRef } from '../../domain/data/references';
import type { GeometryCheckReport, ValidationIssue } from '../../domain/validators/validation';
import { EmapError } from '../../shared/emap-error';
import { segmentIntersection, segmentsConflict } from '../map/ops/geometry-2d';

interface Segment {
  readonly a: XY;
  readonly b: XY;
  readonly row: number;
}

function coincides(a: Readonly<XY>, b: Readonly<XY>, tolerance: number) {
  return Math.hypot(a[0] - b[0], a[1] - b[1]) <= tolerance;
}

export function diagnoseGeometry(
  layer: DataLayer,
  arcs: ArcCollection | undefined,
  snapshot: SnapshotRef,
  tolerance: number,
): GeometryCheckReport {
  if (!Number.isFinite(tolerance) || tolerance < 0)
    throw new EmapError('INVALID_INPUT', 'Expected a non-negative finite coordinate tolerance');
  const segments: Segment[] = [];
  const intersections: XY[] = [];
  const issues: ValidationIssue[] = [];
  const seen = new Set<string>();
  const issue = (row: number, message: string) => {
    const feature = {
      sourceId: layer.sourceId,
      dataLayerId: layer.id,
      featureId: layer.featureIds[row],
    };
    issues.push({ severity: 'error', message, feature });
  };
  function crossing(row: number, other: number, xy: XY) {
    const key = [Math.min(row, other), Math.max(row, other), ...xy].join(',');
    if (seen.has(key)) return;
    seen.add(key);
    intersections.push(xy);
    issue(row, row === other ? 'Self-intersection' : 'Paths cross');
    if (row !== other) issue(other, 'Paths cross');
  }
  if (arcs && (layer.geometry_type === 'polyline' || layer.geometry_type === 'polygon')) {
    const { featureOffsets } = layer.shapes;
    for (let row = 0; row < layer.featureIds.length; row++) {
      for (let part = featureOffsets[row]; part < featureOffsets[row + 1]; part++) {
        const positions = readPart(arcs, layer.shapes, part);
        const vertices = new Set<string>();
        for (const [i, point] of positions.entries()) {
          const a = positions[i - 1];
          if (a) {
            if (coincides(a, point, 0)) {
              issue(row, 'Repeated consecutive coordinate');
              continue;
            }
            segments.push({ a, b: point, row });
          }
          if (i === positions.length - 1 && coincides(point, positions[0], 0)) continue;
          const key = point.join(',');
          if (vertices.has(key)) crossing(row, row, point);
          vertices.add(key);
        }
      }
    }
  }
  if (segments.length > 1) {
    const tree = new Flatbush(segments.length);
    for (const { a, b } of segments)
      tree.add(
        Math.min(a[0], b[0]),
        Math.min(a[1], b[1]),
        Math.max(a[0], b[0]),
        Math.max(a[1], b[1]),
      );
    tree.finish();
    for (const [index, { a, b, row }] of segments.entries()) {
      const candidates = tree.search(
        Math.min(a[0], b[0]),
        Math.min(a[1], b[1]),
        Math.max(a[0], b[0]),
        Math.max(a[1], b[1]),
        (id) => id > index,
      );
      for (const id of candidates) {
        const other = segments[id];
        const point = segmentIntersection(a, b, other.a, other.b);
        if (!point) {
          if (row === other.row && segmentsConflict(a, b, other.a, other.b)) {
            const axis = Math.abs(a[0] - b[0]) >= Math.abs(a[1] - b[1]) ? 0 : 1;
            const start = Math.max(
              Math.min(a[axis], b[axis]),
              Math.min(other.a[axis], other.b[axis]),
            );
            const end = Math.min(
              Math.max(a[axis], b[axis]),
              Math.max(other.a[axis], other.b[axis]),
            );
            if (end - start > tolerance) issue(row, 'Overlapping segments');
          }
          continue;
        }
        if (
          (coincides(point, a, tolerance) || coincides(point, b, tolerance)) &&
          (coincides(point, other.a, tolerance) || coincides(point, other.b, tolerance))
        )
          continue;
        crossing(row, other.row, [...point]);
      }
    }
  }
  return {
    ok: issues.length === 0,
    issues,
    snapshot,
    intersections,
    intersectionCount: intersections.length,
  };
}
