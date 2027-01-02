import { isVisible } from '../../domain/style/specification';
import { listenForPopupDismissal } from '../popup-dismissal';
import { type ButtonOptions, type ControlMap, type Host, NativeControl } from './buttons';

function panel(host: Host, kind: 'basemap' | 'layers', refresh: () => void) {
  const { root } = host;
  const title = kind === 'basemap' ? 'Basemap' : 'Layers';
  const button = host.button(kind, title, kind, () => open(!expanded));
  button.classList.add('emap-panel-trigger');
  button.setAttribute('aria-expanded', 'false');
  const list = root.ownerDocument.createElement('div');
  list.className =
    'emap-control-panel ' + (kind === 'layers' ? 'emap-layer-panel' : 'emap-basemap-panel');
  list.hidden = true;
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', title);
  root.append(list);
  let expanded = false;
  let dismiss: (() => void) | undefined;
  const open = (visible: boolean, focus = false) => {
    expanded = visible;
    list.hidden = !visible;
    button.setAttribute('aria-expanded', String(visible));
    dismiss?.();
    dismiss = undefined;
    if (visible) {
      refresh();
      dismiss = listenForPopupDismissal(root, root.ownerDocument, (restore) =>
        open(false, restore),
      );
      list.querySelector('input')?.focus();
    } else if (focus) button.focus();
  };
  host.remember(() => dismiss?.());
  return list;
}

function row(
  parent: HTMLElement,
  type: 'checkbox' | 'radio',
  id: string,
  title: string,
  checked: boolean,
  group?: string,
) {
  const document = parent.ownerDocument;
  const label = document.createElement('label');
  label.className =
    'emap-control-row' + (type === 'radio' ? ' emap-basemap-row' : ' emap-layer-row');
  const input = document.createElement('input');
  input.type = type;
  input.checked = checked;
  input.value = id;
  if (group) input.name = group;
  label.append(input, document.createTextNode(title));
  parent.append(label);
}

/** Visibility changes affect only the installing map's authorized layers. */
export class LayerControl extends NativeControl {
  protected override classes = 'emap-panel-control emap-layer-control';
  constructor(protected override options: ButtonOptions = {}) {
    super();
  }
  protected mount(map: ControlMap, host: Host) {
    const build = () => {
      const active = list.ownerDocument.activeElement;
      const focused =
        active instanceof HTMLInputElement && list.contains(active) ? active.value : undefined;
      list.replaceChildren();
      for (const layer of [...map.getLayers()].reverse())
        row(list, 'checkbox', layer.id, layer.id, isVisible(layer));
      if (!list.childElementCount) list.textContent = 'No layers';
      if (focused)
        Array.from(list.querySelectorAll('input'))
          .find((item) => item.value === focused)
          ?.focus();
    };
    const list = panel(host, 'layers', build);
    const change = (event: Event) => {
      const checkbox = event.target;
      if (!(checkbox instanceof HTMLInputElement)) return;
      try {
        map.setLayerVisibility(checkbox.value, checkbox.checked);
      } catch (error) {
        build();
        host.report(error);
      }
    };
    list.addEventListener('change', change);
    host.remember(() => list.removeEventListener('change', change));
    const refresh = () => {
      if (!list.hidden) build();
    };
    host.remember(map.on('style', refresh));
    host.remember(map.on('sources', refresh));
    host.remember(map.on('access-changed', refresh));
  }
}

export interface BasemapOptions extends ButtonOptions {
  /** Exact display IDs eligible for mutually exclusive visibility. Defaults to raster tile layers only. */
  readonly layers?: readonly string[];
}

/** Reuses existing raster tile layers and the optional local MapLibre service without importing its provider. */
export class BasemapControl extends NativeControl {
  protected override classes = 'emap-panel-control emap-basemap-ctrl';
  constructor(protected override options: BasemapOptions = {}) {
    super();
  }
  protected mount(map: ControlMap, host: Host) {
    const key = 'emap-basemap-' + crypto.randomUUID();
    const allowed = this.options.layers && new Set(this.options.layers);
    const choices = () =>
      map
        .getLayers()
        .filter(
          (layer) =>
            layer.type === 'raster' &&
            (allowed ? allowed.has(layer.id) : map.getSource(layer.source)?.type === 'raster-tile'),
        );
    const base = () => map.services.get('basemap');
    const refresh = () => {
      list.replaceChildren();
      const service = base();
      const layers = choices();
      const active = layers.filter(isVisible);
      row(list, 'radio', 'none', 'No basemap', !active.length && !service?.isVisible(), key);
      if (service) row(list, 'radio', 'provider', 'MapLibre', service.isVisible(), key);
      for (const layer of layers)
        row(list, 'radio', 'layer/' + layer.id, layer.id, isVisible(layer), key);
      if (!layers.length && !service) {
        const hint = list.ownerDocument.createElement('div');
        hint.className = 'emap-control-status';
        hint.textContent = 'Add a raster tile layer or install a basemap provider.';
        list.append(hint);
      }
    };
    const list = panel(host, 'basemap', refresh);
    const change = (event: Event) => {
      const input = event.target;
      if (!(input instanceof HTMLInputElement) || !input.checked) return;
      try {
        const selected = input.value;
        base()?.setVisible(selected === 'provider');
        for (const layer of choices()) {
          const visible = selected === 'layer/' + layer.id;
          if (isVisible(layer) !== visible) map.setLayerVisibility(layer.id, visible);
        }
      } catch (error) {
        host.report(error);
      } finally {
        refresh();
      }
    };
    list.addEventListener('change', change);
    host.remember(() => list.removeEventListener('change', change));
    const update = () => {
      if (!list.hidden) refresh();
    };
    host.remember(map.on('style', update));
    host.remember(map.on('sources', update));
    host.remember(map.on('access-changed', update));
    const service = base();
    if (service) host.remember(service.onChange(update));
  }
}
