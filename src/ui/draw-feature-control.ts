import {
  activateDrawFeatureControl,
  type DrawFeatureOptions,
  type DrawGeometryType,
} from '../engine/core/handlers/draw-feature';
import type { ControlContext } from '../runtime/services/controls';
import type { Control } from './control';
import { createControlButton, createControlIcon, type ControlIconName } from './control-icons';

export type { DrawGeometryType } from '../engine/core/handlers/draw-feature';

export interface DrawFeatureControlOptions extends DrawFeatureOptions {
  icon?: string | Node;
}

const DEFAULT_ICON_NAMES: Record<DrawGeometryType, ControlIconName> = {
  polygon: 'polygon',
  polyline: 'polyline',
  point: 'point',
};

const DEFAULT_TITLES: Record<DrawGeometryType, string> = {
  polygon: 'Draw Polygon',
  polyline: 'Draw Polyline',
  point: 'Draw Point',
};

export class DrawFeatureControl implements Control {
  private _map: ControlContext | null = null;
  private _container: HTMLElement | null = null;
  private _btn: HTMLButtonElement | null = null;
  private _drawing?: ReturnType<typeof activateDrawFeatureControl>;
  private readonly _onEditModeChange = (event: { mode: string }) => {
    if ((this._map?.getEditMode?.() ?? event.mode) !== 'draw') this._drawing?.onModeExit?.();
  };

  constructor(private readonly _opts: DrawFeatureControlOptions) {}

  onAdd(map: ControlContext): HTMLElement {
    this._map = map;
    this._container = document.createElement('div');
    this._container.className = 'emap-ctrl emap-ctrl-group';

    this._btn = createControlButton({
      className: 'emap-ctrl-draw',
      title: DEFAULT_TITLES[this._opts.type],
      icon: this._opts.icon ?? createControlIcon(DEFAULT_ICON_NAMES[this._opts.type]),
      onClick: () => this._toggle(),
      pressed: false,
    });
    this._container.appendChild(this._btn);

    map.on('editmodechange', this._onEditModeChange);

    return this._container;
  }

  onRemove(): void {
    const drawing = this._drawing;
    this._map?.off('editmodechange', this._onEditModeChange);
    this._container?.remove();
    this._drawing = undefined;
    this._map = null;
    this._container = null;
    this._btn = null;
    drawing?.release();
  }

  private _toggle(): void {
    const button = this._btn;
    if (!this._map || !button) return;
    if (this._drawing?.release()) return;
    const { icon: _icon, ...handlerOpts } = this._opts;
    const drawing = activateDrawFeatureControl(this._map.drawFeature, handlerOpts, () => {
      if (this._btn !== button) return;
      this._drawing = undefined;
      this._setPressed(false);
    });
    if (drawing && this._btn === button) {
      this._drawing = drawing;
      this._setPressed(true);
    } else {
      drawing?.release();
    }
  }

  private _setPressed(pressed: boolean): void {
    this._btn?.classList.toggle('active', pressed);
    this._btn?.setAttribute('aria-pressed', String(pressed));
  }
}
