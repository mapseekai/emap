import { CONTROL_ICON_PATHS } from './control-icon-paths';

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

export type ControlIconName =
  | 'zoom-in'
  | 'zoom-out'
  | 'home'
  | 'simplify'
  | 'polyline'
  | 'polygon'
  | 'point'
  | 'edit'
  | 'auto-complete'
  | 'basemap'
  | 'layers'
  | 'undo'
  | 'redo'
  | 'measure-length'
  | 'measure-area';

export function createControlIcon(name: ControlIconName): SVGSVGElement {
  const { viewBox = '0 0 100 100', paths } = CONTROL_ICON_PATHS[name];
  const icon = document.createElementNS(SVG_NAMESPACE, 'svg');
  icon.setAttribute('xmlns', SVG_NAMESPACE);
  icon.setAttribute('viewBox', viewBox);
  icon.setAttribute('aria-hidden', 'true');
  icon.setAttribute('focusable', 'false');

  for (const { d, fillRule, strokeWidth } of paths) {
    const path = document.createElementNS(SVG_NAMESPACE, 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', strokeWidth ? 'none' : 'currentColor');
    if (strokeWidth) {
      path.setAttribute('stroke', 'currentColor');
      path.setAttribute('stroke-width', String(strokeWidth));
    }
    if (fillRule) path.setAttribute('fill-rule', fillRule);
    icon.appendChild(path);
  }

  return icon;
}

export interface ControlButtonOptions {
  className: string;
  title: string;
  icon: string | Node;
  onClick: (event: MouseEvent) => void;
  disabled?: boolean;
  pressed?: boolean;
  aria?: Record<string, string>;
}

export function createControlButton(options: ControlButtonOptions): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.className = options.className;
  btn.type = 'button';
  btn.title = options.title;
  if (options.disabled) btn.disabled = true;
  if (options.pressed !== undefined) btn.setAttribute('aria-pressed', String(options.pressed));
  for (const [name, value] of Object.entries(options.aria ?? {})) {
    btn.setAttribute(name, value);
  }
  const icon = document.createElement('span');
  icon.className = 'emap-ctrl-icon';
  if (typeof options.icon === 'string') icon.textContent = options.icon;
  else icon.appendChild(options.icon);
  btn.appendChild(icon);
  btn.addEventListener('click', options.onClick);
  return btn;
}
