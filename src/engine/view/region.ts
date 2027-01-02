import type { XY } from '../../domain/data/dataset';
import type { FeatureRef } from '../../domain/data/references';
import type { Tool, SelectionService } from '../../domain/style/view';
import { disposeResources } from '../../shared/settle-disposals';
import { overlaps, side } from '../query/spatial/region';
import { Overlay } from './overlay';
import type { MapSurface } from './surface';

function select(surface: MapSurface, pixels: XY[]) {
  const path = pixels.map((point) => surface.camera.view.unproject(...point));
  let xmin = Infinity,
    ymin = Infinity,
    xmax = -Infinity,
    ymax = -Infinity;
  for (const [x, y] of path) {
    xmin = Math.min(x, xmin);
    xmax = Math.max(x, xmax);
    ymin = Math.min(y, ymin);
    ymax = Math.max(y, ymax);
  }
  const selected: FeatureRef[] = [];
  const seen = new Map<string, Set<string | number>>();
  for (const { layer, row, arcs, pointParts } of surface.searchVisible([xmin, ymin, xmax, ymax])) {
    let ids = seen.get(layer.id);
    if (!ids) seen.set(layer.id, (ids = new Set()));
    const featureId = layer.featureIds[row];
    if (ids.has(featureId) || !overlaps(path, layer, arcs, row, pointParts)) continue;
    ids.add(featureId);
    selected.push({ sourceId: layer.sourceId, dataLayerId: layer.id, featureId });
  }
  return { selected, seen };
}

export function installRegionTools(surface: MapSurface, selection: SelectionService) {
  let path: XY[] = [];
  const overlay = new Overlay(surface, paint, () => path.length >= 2);
  function paint(ctx: CanvasRenderingContext2D) {
    if (path.length < 2) return;
    ctx.strokeStyle = '#087fed';
    ctx.fillStyle = 'rgba(48,164,255,.16)';
    ctx.beginPath();
    ctx.moveTo(...path[0]);
    for (let i = 1; i < path.length; i++) ctx.lineTo(...path[i]);
    ctx.closePath();
    ctx.fill('evenodd');
    ctx.stroke();
  }
  const reset = () => {
    path = [];
    overlay.clear();
  };
  function region(id: 'box' | 'lasso'): Tool {
    let mode: 'replace' | 'add' | 'toggle';
    const extend = (point: XY) => {
      const [x, y] = path[0];
      if (id === 'box') path = [[x, y], [point[0], y], point, [x, point[1]]];
      else if (Math.hypot(point[0] - path.at(-1)![0], point[1] - path.at(-1)![1]) >= 1)
        path.push(point);
    };
    return {
      id,
      cancel: reset,
      pointerDown(event) {
        if (!event.shiftKey || event.button !== 0) return false;
        mode = event.altKey ? 'toggle' : event.ctrlKey || event.metaKey ? 'add' : 'replace';
        path = [event.pixel];
        return true;
      },
      pointerMove(event) {
        if (!path.length) return;
        extend(event.pixel);
        overlay.invalidate();
      },
      pointerUp(event) {
        if (!path.length) return;
        try {
          extend(event.pixel);
          const start = path[0];
          if (
            path.length < 3 ||
            !path.some((point) => Math.hypot(start[0] - point[0], start[1] - point[1]) >= 3)
          )
            return;
          if (!path.some((point, i) => side(start, path[1], point) !== 0 && i > 1)) return;
          const { selected, seen } = select(surface, path);
          if (mode === 'replace') selection.set(selected);
          else {
            const previous = selection.getAll();
            const added = selected.filter((ref) => !selection.has(ref));
            const retained =
              mode === 'add'
                ? previous
                : previous.filter((ref) => !seen.get(ref.dataLayerId)?.has(ref.featureId));
            selection.set([...retained, ...added]);
          }
        } finally {
          reset();
        }
      },
    };
  }
  const removers: Array<() => void> = [];
  const dispose = () => {
    surface
      .off('move', reset)
      .off('access-changed', reset)
      .off('style', reset)
      .off('resize', reset);
    disposeResources([...removers, () => overlay.dispose()]);
  };
  try {
    surface.on('move', reset).on('access-changed', reset).on('style', reset).on('resize', reset);
    for (const mode of ['box', 'lasso'] as const)
      removers.push(surface.tools.register(region(mode)));
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}
