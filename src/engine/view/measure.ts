import { Geodesic } from 'geographiclib-geodesic';
import type { XY } from '../../domain/data/dataset';
import type { CRS } from '../../domain/geo/crs/crs';
import { geodesicDistanceMeters } from '../../domain/geo/geodesic';
import type { Measurement, MeasureService, Tool, ToolEvent } from '../../domain/style/view';
import { EmapError } from '../../shared/emap-error';
import { marker, Overlay } from './overlay';
import type { MapSurface } from './surface';

/** Optional capabilities are supplied by the host. The ruler owns no mutation or undo state. */
export interface MeasureOptions {
  snap?: (event: ToolEvent) => XY | undefined;
  canSave?: (source: string) => Promise<boolean>;
  save?: (
    source: string,
    value: Measurement,
    mode: 'length' | 'area',
    signal: AbortSignal,
  ) => Promise<void>;
}

function geographic(points: readonly XY[], crs: CRS): XY[] | undefined {
  switch (crs.coordinateSystem) {
    case null:
      return;
    case 'EPSG:3857':
      return points.map(([x, y]) => [
        (x * 180) / (Math.PI * 6378137),
        (Math.atan(Math.sinh(y / 6378137)) * 180) / Math.PI,
      ]);
    case 'EPSG:4326':
    case 'EPSG:4490':
      if (points.every(([, y]) => Math.abs(y) <= 90)) return points.map(([x, y]) => [x, y]);
      break;
  }
}

export function measureCoordinates(coordinates: readonly XY[], crs: CRS): Measurement {
  const points = coordinates.map(([x, y]): XY => {
    if (!Number.isFinite(x) || !Number.isFinite(y))
      throw new EmapError('INVALID_INPUT', 'Expected a finite measurement coordinate');
    return [x, y];
  });
  const world = geographic(points, crs);
  let distance = 0,
    area = 0;
  if (world) {
    const geodesic = Geodesic.WGS84;
    const polygon = geodesic.Polygon(false);
    for (let i = 0; i < world.length; i++) {
      const xy = world[i];
      polygon.AddPoint(xy[1], xy[0]);
      if (i) distance += geodesicDistanceMeters(geodesic, world[i - 1], xy) ?? 0;
    }
    if (world.length >= 3) area = Math.abs(polygon.Compute(false, true).area ?? 0);
    return { coordinates: points, distance, area, unit: 'metres' };
  }
  for (let i = 1; i < points.length; i++) {
    const [x, y] = points[i - 1],
      [u, v] = points[i];
    distance += Math.hypot(u - x, v - y);
    const [a, b] = points[0];
    area += ((x - a) * (v - b) - (u - a) * (y - b)) / 2;
  }
  return { coordinates: points, distance, area: Math.abs(area), unit: 'map' };
}

export function installMeasurement(surface: MapSurface, options: MeasureOptions = {}) {
  const points: XY[] = [];
  let cursor: XY | undefined;
  let mode: 'length' | 'area' = 'length';
  let finished = false;
  const lifetime = new AbortController();
  const read = () => measureCoordinates(points, surface.camera.crs);
  const paint = (ctx: CanvasRenderingContext2D) => {
    if (!points.length) return;
    const path = cursor && !finished ? [...points, cursor] : points;
    const pixels = path.map(([x, y]) => surface.camera.view.project(x, y));
    const total = measureCoordinates(path, surface.camera.crs);
    const value = mode === 'length' ? total.distance : total.area;
    const suffix = total.unit === 'metres' ? 'm' : 'map units';
    ctx.beginPath();
    ctx.moveTo(...pixels[0]);
    for (let i = 1; i < pixels.length; i++) ctx.lineTo(...pixels[i]);
    ctx.strokeStyle = '#085aa6';
    ctx.lineWidth = 2;
    if (mode === 'area' && pixels.length >= 3) {
      ctx.closePath();
      ctx.fillStyle = 'rgba(8,90,166,.14)';
      ctx.fill('evenodd');
    }
    ctx.stroke();
    ctx.fillStyle = '#fff';
    for (const pixel of pixels) marker(ctx, pixel, 3);
    const [x, y] = pixels[pixels.length - 1];
    const text =
      value.toLocaleString(undefined, { maximumFractionDigits: 2 }) +
      ' ' +
      suffix +
      (mode === 'area' ? '²' : '');
    ctx.font = '13px sans-serif';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#fff';
    ctx.fillStyle = '#102d49';
    ctx.strokeText(text, x + 7, y - 7);
    ctx.fillText(text, x + 7, y - 7);
  };
  const overlay = new Overlay(surface, paint);
  const clear = () => {
    points.length = 0;
    cursor = undefined;
    finished = false;
    overlay.clear();
  };
  const add = ([x, y]: XY) => {
    if (!Number.isFinite(x) || !Number.isFinite(y))
      throw new EmapError('INVALID_INPUT', 'Expected finite XY');
    if (finished) clear();
    points.push([x, y]);
    cursor = undefined;
    overlay.invalidate();
  };
  const removeLast = () => {
    points.pop();
    cursor = undefined;
    finished = false;
    if (points.length) overlay.invalidate();
    else overlay.clear();
  };
  const finish = () => {
    cursor = undefined;
    finished = true;
    overlay.invalidate();
    return read();
  };
  const resolve = (event: ToolEvent) => options.snap?.(event) ?? event.coordinate;
  const tool = (id: string, operation: typeof mode): Tool => ({
    id,
    activate() {
      clear();
      mode = operation;
    },
    deactivate: clear,
    cancel() {
      clear();
      surface.tools.disable(id);
    },
    pointerDown() {
      return true;
    },
    pointerMove(event) {
      if (points.length && !finished) {
        cursor = resolve(event);
        overlay.invalidate();
      }
    },
    click(event) {
      const xy = resolve(event);
      const last = points[points.length - 1];
      if (finished || !last || last[0] !== xy[0] || last[1] !== xy[1]) add(xy);
    },
    doubleClick() {
      finish();
    },
    key(key) {
      if (key === 'Backspace' || key === 'Delete') {
        removeLast();
        return true;
      }
      if (key === 'Enter') {
        finish();
        return true;
      }
    },
  });
  const canSave = async (source: string) =>
    Boolean(options.save && options.canSave && (await options.canSave(source)));
  const service: MeasureService = {
    get: read,
    add,
    clear,
    finish,
    removeLast,
    canSave,
    async save(source) {
      if (!options.save || !(await canSave(source)))
        throw new EmapError('ACCESS_DENIED', 'Measurement cannot be saved to this source');
      lifetime.signal.throwIfAborted();
      if (points.length < (mode === 'area' ? 3 : 2))
        throw new EmapError('INVALID_INPUT', 'Measurement is incomplete');
      await options.save(source, read(), mode, lifetime.signal);
    },
  };
  const release: Array<() => void> = [];
  const dispose = () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    surface.off('crs', clear);
    for (const unregister of release.splice(0)) unregister();
    overlay.dispose();
  };
  try {
    surface.on('crs', clear);
    release.push(surface.tools.register(tool('measure-distance', 'length')));
    release.push(surface.tools.register(tool('measure-area', 'area')));
    return { service, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
