import type { NormalizedPointerEvent } from './handler';
import type { FeatureRef } from '../map/types';
import type { Feature } from '../map/feature-accessor';
import { sameFeatureIdentity } from '../map/structured-keys';
import { isLayerUuid } from '../../domain/source/layer-utils';

/** Restrict which features a `feature:*` listener hears. Omitted = all visible. */
export interface FeatureEventFilter {
  source?: string;
  layers?: string[];
}

export interface FeatureEvent {
  type: string;
  feature: Feature;
  ref: FeatureRef;
  point: { x: number; y: number };
  lngLat: [number, number];
  modifiers: { shift: boolean; ctrl: boolean; alt: boolean; meta: boolean };
  /** The DOM event that produced this (typed `Event`; it is a PointerEvent/MouseEvent at runtime). */
  originalEvent: Event;
}

type Cb = (e: FeatureEvent) => void;
interface Entry {
  filter?: FeatureEventFilter;
  cb: Cb;
  once?: 'pending' | 'delivered';
}

export interface FeatureEventMapHost {
  queryFeatures(
    geom: [number, number],
    opts?: { layers?: string[] },
  ): Array<{ source: string; layer: string; id: number }>;
  unproject(x: number, y: number): [number, number];
  features: { get(ref: FeatureRef): Feature | null };
  resolveLayerId?(source: string, selector: string): string | undefined;
}

const TYPES = ['feature:click', 'feature:hover', 'feature:enter', 'feature:leave'] as const;
export type FeatureEventName = (typeof TYPES)[number];

function isFeatureType(t: string): t is FeatureEventName {
  return (TYPES as readonly string[]).includes(t);
}
export class FeatureEventDispatcher {
  private _reg: Record<FeatureEventName, Entry[]> = {
    'feature:click': [],
    'feature:hover': [],
    'feature:enter': [],
    'feature:leave': [],
  };
  private _lastRef: FeatureRef | null = null;
  private _onChange?: () => void;

  constructor(private _host: FeatureEventMapHost) {}

  setOnChange(fn: () => void): void {
    this._onChange = fn;
  }

  private _matches(filter: FeatureEventFilter | undefined, ref: FeatureRef): boolean {
    if (!filter) return true;
    if (filter.source && filter.source !== ref.source) return false;
    return (
      !filter.layers ||
      filter.layers.some(
        (selector) =>
          selector === ref.layer || this._host.resolveLayerId?.(ref.source, selector) === ref.layer,
      )
    );
  }

  hasListeners(): boolean {
    return TYPES.some((t) => this._reg[t].length > 0);
  }

  on(type: string, filter: FeatureEventFilter | undefined, cb: Cb): void {
    if (!isFeatureType(type)) return;
    this._reg[type].push({ filter, cb });
    this._onChange?.();
  }

  once(type: string, filter: FeatureEventFilter | undefined, cb: Cb): void {
    if (!isFeatureType(type)) return;
    this._reg[type].push({ filter, cb, once: 'pending' });
    this._onChange?.();
  }

  off(type: string, cb: Cb): void {
    if (!isFeatureType(type)) return;
    this._reg[type] = this._reg[type].filter((entry) => entry.cb !== cb);
    if (!this.hasListeners()) this._clearHoverState();
    this._onChange?.();
  }

  private _clearHoverState(): void {
    this._lastRef = null;
  }

  private _hit(x: number, y: number, types: readonly FeatureEventName[]): FeatureRef | null {
    const entries = types.flatMap((type) => this._reg[type]);
    if (entries.length === 0) return null;
    let layers: string[] | undefined = [];
    for (const entry of entries) {
      const selectors = entry.filter?.layers;
      const source = entry.filter?.source;
      if (!selectors) {
        layers = undefined;
        break;
      }
      if (source && this._host.resolveLayerId) {
        const ids = selectors.map((selector) => this._host.resolveLayerId?.(source, selector));
        if (!ids.every(isLayerUuid)) {
          layers = undefined;
          break;
        }
        layers.push(...ids);
      } else {
        layers.push(...selectors);
      }
    }
    const hits = this._host.queryFeatures([x, y], layers && layers.length ? { layers } : undefined);
    for (const hit of hits) {
      const ref = { source: hit.source, layer: hit.layer, id: hit.id };
      if (entries.some((entry) => this._matches(entry.filter, ref))) return ref;
    }
    return null;
  }

  private _emit(type: FeatureEventName, ref: FeatureRef, ev: NormalizedPointerEvent): void {
    const entries = [...this._reg[type]];
    if (entries.length === 0) return;
    let built: FeatureEvent | null = null;
    for (const e of entries) {
      if (!this._matches(e.filter, ref)) continue;
      if (!built) {
        const feature = this._host.features.get(ref);
        if (!feature) return;
        built = {
          type,
          feature,
          ref,
          point: { x: ev.point.x, y: ev.point.y },
          lngLat: this._host.unproject(ev.point.x, ev.point.y),
          modifiers: { ...ev.modifiers },
          originalEvent: ev.originalEvent,
        };
      }
      if (e.once === 'delivered') continue;
      if (e.once === 'pending') {
        e.once = 'delivered';
        const index = this._reg[type].indexOf(e);
        if (index !== -1) {
          this._reg[type].splice(index, 1);
          if (!this.hasListeners()) this._clearHoverState();
          this._onChange?.();
        }
      }
      e.cb(built);
    }
  }

  dispatch(ev: NormalizedPointerEvent): void {
    if (!this.hasListeners()) return;
    if (ev.kind === 'click') {
      const ref = this._hit(ev.point.x, ev.point.y, ['feature:click']);
      if (ref) this._emit('feature:click', ref, ev);
      return;
    }
    if (ev.kind !== 'move') return;
    const ref = this._hit(ev.point.x, ev.point.y, [
      'feature:hover',
      'feature:enter',
      'feature:leave',
    ]);
    if (!sameFeatureIdentity(ref, this._lastRef)) {
      if (this._lastRef) this._emit('feature:leave', this._lastRef, ev);
      if (ref) this._emit('feature:enter', ref, ev);
      this._lastRef = ref;
    }
    if (ref) this._emit('feature:hover', ref, ev);
  }
}
