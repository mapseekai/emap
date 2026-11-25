import type { NormalizedPointerEvent } from './handler';

export interface PointerMoveEvent {
  /** Element-local pixel coords (= the normalized event's `point`). */
  point: { x: number; y: number };
  /** `host.unproject(point.x, point.y)` — source-data coordinates. */
  mapCoord: [number, number];
  /** The DOM event that produced this (typed `Event`; a PointerEvent at runtime). */
  originalEvent: Event;
}

type Cb = (e: PointerMoveEvent) => void;

interface Entry {
  cb: Cb;
  once?: 'pending' | 'delivered';
}

export interface PointerEventMapHost {
  unproject(x: number, y: number): [number, number];
}

export class PointerEventDispatcher {
  private _entries: Entry[] = [];
  private _onChange?: () => void;

  constructor(private _host: PointerEventMapHost) {}

  setOnChange(fn: () => void): void {
    this._onChange = fn;
  }

  hasListeners(): boolean {
    return this._entries.length > 0;
  }

  on(type: string, cb: Cb): void {
    if (type !== 'mousemove') return;
    this._entries.push({ cb });
    this._onChange?.();
  }

  once(type: string, cb: Cb): void {
    if (type !== 'mousemove') return;
    this._entries.push({ cb, once: 'pending' });
    this._onChange?.();
  }

  off(type: string, cb: Cb): void {
    if (type !== 'mousemove') return;
    this._entries = this._entries.filter((entry) => entry.cb !== cb);
    this._onChange?.();
  }

  dispatch(ev: NormalizedPointerEvent): void {
    if (!this.hasListeners()) return;
    if (ev.kind !== 'move') return;
    const entries = this._entries;
    const e: PointerMoveEvent = {
      point: { x: ev.point.x, y: ev.point.y },
      mapCoord: this._host.unproject(ev.point.x, ev.point.y),
      originalEvent: ev.originalEvent,
    };
    for (const entry of entries.slice()) {
      if (entry.once === 'delivered') continue;
      if (entry.once === 'pending') {
        entry.once = 'delivered';
        this._entries = this._entries.filter((current) => current !== entry);
        this._onChange?.();
      }
      entry.cb(e);
    }
  }
}
