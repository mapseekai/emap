import type { XY } from '../../domain/data/dataset';
import type { SnapOptions, SnapResult } from '../../domain/edit/session';
import { intersectsArc } from '../query/spatial/arc-groups';
import type { MovingGeometry } from '../rendering/scene/vertex-preview';
import type { MapSurface } from '../view/surface';

export function resolveSnap(
  surface: MapSurface,
  pixel: XY,
  options: SnapOptions,
  preview?: { geometry: MovingGeometry; next: XY },
  dragging = false,
) {
  const { view } = surface.camera;
  const { pixels, vertices = true, segments = true, layer: target } = options;
  const [x, y] = pixel;
  const [left, top] = view.unproject(x - pixels, y - pixels);
  const [right, bottom] = view.unproject(x + pixels, y + pixels);
  let closest: SnapResult | undefined;
  let limit = pixels * pixels;
  const accept = (u: number, v: number, kind: SnapResult['kind'], coordinate?: XY) => {
    const distance = (u - x) ** 2 + (v - y) ** 2;
    if (
      distance > limit ||
      (distance === limit && closest && (closest.kind === 'vertex' || kind === 'segment'))
    )
      return;
    limit = distance;
    closest = { kind, coordinate: coordinate ?? view.unproject(u, v) };
  };
  const box = [left, bottom, right, top] as const;
  for (const { layer, row, arcs, pointParts, moving } of surface.searchVisible(
    box,
    preview?.geometry,
  )) {
    const edit = moving ? preview : undefined;
    if (!layer.shapes) continue;
    if (target && (target.sourceId !== layer.sourceId || target.dataLayerId !== layer.id)) continue;
    const { featureOffsets } = layer.shapes;
    const start = featureOffsets[row],
      end = featureOffsets[row + 1];
    if (layer.geometry_type === 'point') {
      if (vertices) {
        const count = pointParts?.length ?? end - start;
        for (let part = 0; part < count; part++) {
          const i = pointParts ? pointParts[part] : start + part;
          const moved = edit && edit.geometry.pointIndex === i - start;
          if (moved && dragging) continue;
          const position: XY = moved ? [...edit.next] : [layer.shapes.xx[i], layer.shapes.yy[i]];
          accept(...view.project(...position), 'vertex', position);
        }
      }
      continue;
    }
    if (!arcs) continue;
    const { partOffsets, arcIds } = layer.shapes;
    for (let index = partOffsets[start]; index < partOffsets[end]; index++) {
      const signed = arcIds[index];
      const id = signed < 0 ? ~signed : signed;
      const positions = edit?.geometry.positions?.get(id);
      if (!positions && !intersectsArc(arcs, id, box)) continue;
      let prior: XY | undefined;
      const stop = arcs.ii[id] + arcs.nn[id];
      for (let i = arcs.ii[id]; i < stop; i++) {
        const moved = edit && positions?.includes(i);
        if (moved && dragging) {
          prior = undefined;
          continue;
        }
        const px = moved ? edit.next[0] : arcs.xx[i],
          py = moved ? edit.next[1] : arcs.yy[i];
        const point = view.project(px, py);
        if (vertices) accept(...point, 'vertex', [px, py]);
        if (prior && segments) {
          const dx = point[0] - prior[0],
            dy = point[1] - prior[1];
          const length = dx * dx + dy * dy;
          const dot = (x - prior[0]) * dx + (y - prior[1]) * dy;
          if (dot > 0 && dot < length)
            accept(prior[0] + (dx * dot) / length, prior[1] + (dy * dot) / length, 'segment');
        }
        prior = point;
      }
    }
  }
  return closest;
}
