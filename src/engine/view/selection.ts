import type { FeatureRef } from '../../domain/data/references';
import type { HighlightService, HighlightStyle, SelectionService } from '../../domain/style/view';
import { isVisible } from '../../domain/style/specification';
import { EmapError } from '../../shared/emap-error';
import { compiledVectorStyle } from '../map/vector-style';
import type { CompiledExpression } from '../map/style-expression';
import { Overlay, marker, visitFeature } from './overlay';
import type { MapSurface } from './surface';

function same(a: FeatureRef, b: FeatureRef) {
  return (
    a.sourceId === b.sourceId && a.dataLayerId === b.dataLayerId && a.featureId === b.featureId
  );
}

type Notify = (refs: readonly FeatureRef[]) => void;
const emphasis = { stroke: '#f5a623', fill: 'rgba(253,205,71,.35)', width: 3, radius: 7 };
const selection = { stroke: '#087fed', fill: 'rgba(48,164,255,.32)', width: 2, radius: 6 };

function validateStyle(style: HighlightStyle, defaults: Required<HighlightStyle>) {
  const {
    stroke = defaults.stroke,
    fill = defaults.fill,
    radius = defaults.radius,
    width = defaults.width,
  } = style;
  if (
    ![stroke, fill].every((v) => typeof v === 'string' && v.trim()) ||
    ![radius, width].every((v) => Number.isFinite(v) && v > 0)
  )
    throw new EmapError(
      'INVALID_INPUT',
      'Expected colors and positive finite highlight dimensions',
    );
  return { stroke, fill, radius, width };
}

function marks(surface: MapSurface, notify: Notify, defaults: Required<HighlightStyle>) {
  let refs: FeatureRef[] = [];
  let style = defaults;
  let overlay: Overlay | undefined;

  function draw(ctx: CanvasRenderingContext2D) {
    ctx.strokeStyle = style.stroke;
    ctx.fillStyle = style.fill;
    ctx.lineWidth = style.width;
    const visible = new Map<string, (CompiledExpression | undefined)[]>();
    for (const spec of surface.layers.readable()) {
      if (spec.type === 'raster' || !isVisible(spec) || !spec['source-layer']) continue;
      const id = spec['source-layer'];
      let filters = visible.get(id);
      if (!filters) visible.set(id, (filters = []));
      filters.push(compiledVectorStyle(spec).expression);
    }
    for (const ref of refs) {
      const filters = visible.get(ref.dataLayerId);
      if (!filters || !surface.caller.readable(ref.sourceId)) continue;
      const { layer, row } = surface.catalog.state.layers.row(ref);
      if (!filters.some((filter) => !filter || filter(layer.data?.getRecordAt(row)) === true))
        continue;
      ctx.beginPath();
      visitFeature(surface, ref, (position, arc, _offset, first) => {
        const pixel = surface.camera.view.project(...position);
        if (arc === undefined) marker(ctx, pixel, style.radius);
        else if (first) ctx.moveTo(...pixel);
        else ctx.lineTo(...pixel);
      });
      if (layer.geometry_type === 'polygon') ctx.fill('evenodd');
      if (layer.geometry_type !== 'point') ctx.stroke();
    }
  }
  function update(next: FeatureRef[]) {
    if (refs.length === next.length && refs.every((ref, i) => same(ref, next[i]))) return;
    if (next.length) {
      overlay ??= new Overlay(surface, draw);
      overlay.invalidate();
    } else {
      overlay?.dispose();
      overlay = undefined;
    }
    refs = next;
    notify(structuredClone(refs));
  }
  const service: SelectionService = {
    getAll: () => structuredClone(refs.filter((ref) => surface.caller.readable(ref.sourceId))),
    set: (inputs) => {
      const next: FeatureRef[] = [];
      const seen = new Map<string, Set<string | number>>();
      for (const { sourceId, dataLayerId, featureId } of inputs) {
        const ref = { sourceId, dataLayerId, featureId };
        surface.caller.assertRead(sourceId);
        surface.catalog.state.layers.row(ref);
        let ids = seen.get(dataLayerId);
        if (!ids) seen.set(dataLayerId, (ids = new Set()));
        if (ids.has(featureId)) continue;
        ids.add(featureId);
        next.push(ref);
      }
      update(next);
    },
    clear: () => update([]),
    has: (ref) => surface.caller.readable(ref.sourceId) && refs.some((item) => same(ref, item)),
  };
  function prune() {
    update(
      refs.filter((ref) => {
        if (!surface.caller.readable(ref.sourceId)) return false;
        try {
          surface.catalog.state.layers.row(ref);
          return true;
        } catch (error) {
          if (
            error instanceof EmapError &&
            (error.code === 'NOT_FOUND' || error.code === 'TARGET_OUT_OF_SCOPE')
          )
            return false;
          throw error;
        }
      }),
    );
  }
  surface.on('datachange', prune).on('sources', prune);
  return {
    service,
    setStyle: (next: HighlightStyle) => {
      style = validateStyle(next, defaults);
      overlay?.invalidate();
    },
    dispose: () => {
      surface.off('datachange', prune).off('sources', prune);
      overlay?.dispose();
      overlay = undefined;
      refs = [];
    },
  };
}

export function createHighlight(surface: MapSurface, notify: Notify) {
  const { service, setStyle, dispose } = marks(surface, notify, emphasis);
  return { service: { ...service, setStyle } satisfies HighlightService, dispose };
}

export function createSelection(surface: MapSurface, notify: Notify) {
  const { service, dispose } = marks(surface, notify, selection);
  const unregister = surface.tools.register({
    id: 'select',
    click(event) {
      const hit = event.hits[0];
      if (hit?.kind !== 'vector') {
        if (!event.shiftKey) service.clear();
        return;
      }
      const ref = hit.feature;
      if (!event.shiftKey) {
        service.set([ref]);
        return;
      }
      const previous = service.getAll();
      service.set(
        service.has(ref) ? previous.filter((item) => !same(item, ref)) : [...previous, ref],
      );
    },
  });
  return {
    service,
    dispose() {
      unregister();
      dispose();
    },
  };
}
