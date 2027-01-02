import {
  formatScaleDistance,
  selectScaleDistance,
  type ScaleCalculationMethod,
} from '../../domain/geo/scale-calculator';
import { measureCoordinates } from '../../engine/view/measure';
import { NativeControl, type ControlMap, type Host, type ButtonOptions } from './buttons';

export interface StatusOptions extends ButtonOptions {
  showMousePos?: boolean;
  showEPSG?: boolean;
  alignment?: 'left' | 'right' | 'center';
  decimals?: number;
}

function span(root: HTMLElement, name: string) {
  const item = root.ownerDocument.createElement('span');
  item.className = name;
  root.append(item);
  return item;
}

export class StatusControl extends NativeControl {
  readonly position = 'bottom-right';
  constructor(protected override options: StatusOptions = {}) {
    super();
    this.classes = 'emap-status-ctrl emap-align-' + (options.alignment ?? 'left');
  }
  protected mount(map: ControlMap, host: Host) {
    const { root } = host,
      container = map.getContainer();
    const coords =
      this.options.showMousePos !== false ? span(root, 'emap-status-mousepos') : undefined;
    const crs = this.options.showEPSG !== false ? span(root, 'emap-status-epsg') : undefined;
    let at: readonly [number, number] | undefined;
    const decimals = this.options.decimals ?? 4;
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 15)
      throw new RangeError('Invalid status decimal places');
    const render = () => {
      const value = map.getDisplayCRS().coordinateSystem;
      if (crs)
        crs.textContent = typeof value === 'string' ? value : value ? 'PROJJSON' : 'Unknown CRS';
      if (coords && at) {
        const [x, y] = map.unproject(at[0], at[1]);
        coords.textContent = x.toFixed(decimals) + ', ' + y.toFixed(decimals);
      }
    };
    const move = (event: PointerEvent) => {
      const rect = container.getBoundingClientRect();
      at = [event.clientX - rect.left, event.clientY - rect.top];
      render();
    };
    if (coords) {
      container.addEventListener('pointermove', move);
      host.remember(() => container.removeEventListener('pointermove', move));
      host.remember(map.on('move', render));
    }
    host.remember(map.on('crs', render));
    render();
  }
}

export type ScaleControlStyle = 'checker' | 'line' | 'ruler' | 'steps' | 'solid' | 'minimal';
export interface ScaleControlOptions extends ButtonOptions {
  units?: 'metric' | 'imperial' | 'dual';
  calculationMethod?: ScaleCalculationMethod;
  maxWidth?: number;
  dpi?: number;
  showScale?: boolean;
  showZoom?: boolean;
  style?: ScaleControlStyle;
}

/** Physical scale uses the current center latitude. Unknown display grids retain explicit native-unit labels. */
export class ScaleControl extends NativeControl {
  readonly position = 'bottom-left';
  constructor(protected override options: ScaleControlOptions = {}) {
    super();
    this.classes = 'emap-scale-ctrl emap-scale-ctrl-' + (options.style ?? 'checker');
  }
  protected mount(map: ControlMap, host: Host) {
    const { root } = host,
      { units = 'metric', maxWidth = 140, dpi = 96, calculationMethod = 'center' } = this.options;
    if (!Number.isFinite(maxWidth) || maxWidth <= 0 || !Number.isFinite(dpi) || dpi <= 0)
      throw new RangeError('Invalid scale dimensions');
    const summary = span(root, 'emap-scale-summary');
    const labels = span(root, 'emap-scale-labels');
    const bar = span(root, 'emap-scale-bar');
    for (let i = 0; i < 4; i++) span(bar, 'emap-scale-segment');
    const inside = span(bar, 'emap-scale-bar-text');
    const compute = () => {
      const camera = map.getCamera(),
        crs = map.getDisplayCRS();
      const [xmin, ymin, xmax, ymax] = map.getExtent();
      const x = (xmin + xmax) / 2;
      const ys =
        calculationMethod === 'average'
          ? [ymax, camera.center[1], ymin]
          : [
              calculationMethod === 'top'
                ? ymax
                : calculationMethod === 'bottom'
                  ? ymin
                  : calculationMethod === 'equator'
                    ? 0
                    : camera.center[1],
            ];
      let scale = 0,
        metric = false;
      for (const y of ys) {
        const length = measureCoordinates(
          [
            [x, y],
            [x + 1 / camera.scale, y],
          ],
          crs,
        );
        metric = length.unit === 'metres';
        scale += length.distance / ys.length;
      }
      const distance = selectScaleDistance(scale, maxWidth);
      const fields = [];
      if (metric && this.options.showScale !== false)
        fields.push('1:' + Math.max(1, Math.round((scale * dpi) / 0.0254)).toLocaleString());
      if (this.options.showZoom !== false) fields.push('z' + map.getZoom().toFixed(2));
      summary.textContent = fields.join(' · ');
      summary.hidden = !fields.length;
      bar.hidden = !distance;
      labels.replaceChildren();
      if (!distance) return;
      root.style.setProperty('--emap-scale-width', distance.width + 'px');
      const format = (value: number) =>
        metric ? formatScaleDistance(value, units) : value + ' map units';
      const end = format(distance.distance);
      const simple = units === 'dual' || this.options.style === 'line';
      labels.classList.toggle('emap-scale-labels-dual', simple);
      inside.textContent = end;
      const texts =
        this.options.style === 'minimal'
          ? [end]
          : simple
            ? ['0', end]
            : ['0', format(distance.distance / 2), end];
      for (const text of texts) span(labels, '').textContent = text;
    };
    host.remember(map.on('move', compute));
    host.remember(map.on('resize', compute));
    host.remember(map.on('crs', compute));
    compute();
  }
}
