import type { PointerMoveEvent } from '../engine/core/pointer-event-dispatcher';
import { normalizeCrsString } from '../domain/geo/crs-resolver';
import type { ControlContext } from '../runtime/services/controls';
import type { Control } from './control';

export interface StatusOptions {
  showMousePos?: boolean;
  showEPSG?: boolean;
  alignment?: 'left' | 'right' | 'center';
  className?: string;
}

export class StatusControl implements Control {
  private _map: ControlContext | null = null;
  private _container: HTMLElement | null = null;
  private _options: StatusOptions;
  private _mousePosEl: HTMLElement | null = null;
  private _epsgEl: HTMLElement | null = null;

  private _onMoveBound: (e: PointerMoveEvent) => void;
  private _onUpdateEPSGBound: () => void;
  private _frame: number | null = null;

  constructor(options: StatusOptions = {}) {
    this._options = {
      showMousePos: true,
      showEPSG: true,
      alignment: 'left',
      ...options,
    };
    this._onMoveBound = this._onMove.bind(this);
    this._onUpdateEPSGBound = this._updateEPSG.bind(this);
  }

  onAdd(map: ControlContext): HTMLElement {
    this._map = map;
    this._container = document.createElement('div');
    this._container.className = `emap-ctrl emap-status-ctrl emap-align-${this._options.alignment} ${this._options.className || ''}`;

    if (this._options.showMousePos) {
      this._mousePosEl = document.createElement('span');
      this._mousePosEl.className = 'emap-status-mousepos';
      this._container.appendChild(this._mousePosEl);
    }

    if (this._options.showEPSG) {
      this._epsgEl = document.createElement('span');
      this._epsgEl.className = 'emap-status-epsg';
      this._container.appendChild(this._epsgEl);
      this._updateEPSG();
    }

    this._map.on('crschange', this._onUpdateEPSGBound);
    if (this._options.showMousePos) {
      this._map.on('mousemove', this._onMoveBound);
    }

    return this._container;
  }

  private _onMove(e: PointerMoveEvent): void {
    const position = this._mousePosEl;
    if (!position || this._frame !== null) return;

    const [mx, my] = e.mapCoord;

    this._frame = requestAnimationFrame(() => {
      if (this._mousePosEl !== position) return;
      this._frame = null;
      position.textContent = ` ${mx.toFixed(4)}, ${my.toFixed(4)}`;
    });
  }

  private _updateEPSG(): void {
    if (!this._map || !this._epsgEl) return;
    const epsg = normalizeCrsString(this._map.getCRS());
    this._epsgEl.textContent = ` | ${epsg}`;
  }

  onRemove(): void {
    const map = this._map;
    if (this._frame !== null) cancelAnimationFrame(this._frame);
    this._frame = null;
    this._container?.remove();
    this._map = null;
    this._container = null;
    this._mousePosEl = null;
    this._epsgEl = null;
    if (map) {
      if (this._options.showMousePos) map.off('mousemove', this._onMoveBound);
      map.off('crschange', this._onUpdateEPSGBound);
    }
  }
}
