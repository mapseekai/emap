import type { LayerSpecification } from '../../../src/engine/map/layer';
import type { Emap, EmapEventMap, LayerChangeEvent, LayerChangeReason } from '../../../src/index';

declare const map: Emap;
declare const needsCenter: (event: { center: [number, number] }) => void;

// @ts-expect-error A resize listener cannot require a center.
map.on('resize', needsCenter);
// @ts-expect-error A resize listener cannot require a center.
map.off('resize', needsCenter);
// @ts-expect-error A resize listener cannot require a center.
map.once('resize', needsCenter);
// @ts-expect-error Feature filters do not apply to ordinary map events.
map.on('moveend', { layers: ['roads'] }, () => {});
// @ts-expect-error Feature filters do not apply to ordinary map events.
map.once('moveend', { layers: ['roads'] }, () => {});

declare const mixedEvent: 'resize' | 'app:refresh';
map.on(mixedEvent, (event) => {
  const type: 'resize' | 'app:refresh' = event.type;
  void type;
});
// @ts-expect-error A union containing a known event cannot bypass its payload type.
map.on(mixedEvent, needsCenter);

map.on('moveend', (e) => {
  const c: [number, number] = e.center;
  const z: number = e.zoom;
  const t: 'moveend' = e.type;
  const oe: MouseEvent | null = e.originalEvent;
  void c;
  void z;
  void t;
  void oe;
});

map.on('error', (e) => {
  const err: Error = e.error;
  void err;
});

map.on('selectionchange', (e) => {
  const n: number = e.selected.length + e.added.length + e.removed.length;
  void n;
});

map.on('layerchange', (event) => {
  const reason: 'add' | 'remove' | 'visibility' | 'effective' | 'filter' = event.reason;
  const layerId: string | undefined = event.layerId;
  const layers: readonly LayerSpecification[] = event.layers;
  // @ts-expect-error a layer change never has an arbitrary reason
  const invalidReason: 'invalid' = event.reason;
  void reason;
  void layerId;
  void layers;
  void invalidReason;
});

declare const exportedLayerChangeReason: LayerChangeReason;
declare const exportedLayerChangeEvent: LayerChangeEvent;
void exportedLayerChangeReason;
void exportedLayerChangeEvent;

map.on('move', (e) => {
  const c: [number, number] | undefined = e.center;
  void c;
});

map.off('zoomend', (e) => {
  const z: number = e.zoom;
  void z;
});
map.once('editmodechange', (e) => {
  const m:
    | 'none'
    | 'vertex'
    | 'draw'
    | 'split'
    | 'measure'
    | 'transform'
    | 'reshape'
    | 'auto-complete'
    | 'ring'
    | 'part' = e.mode;
  void m;
});

map.on('moveend', (e) => {
  // @ts-expect-error 'nope' is not on the moveend payload
  void e.nope;
});

map.on('totallyCustomAppEvent', (e) => {
  void e;
});
map.off('anotherCustomEvent', (e) => {
  void e;
});
declare const customListener: (event: { type: string; detail: string }) => void;
declare const dynamicEvent: string;
map
  .on('app:refresh', customListener)
  .off('app:refresh', customListener)
  .once('app:refresh', customListener)
  .on(dynamicEvent, (event) => {
    const type: string = event.type;
    void type;
  });

declare module '../../../src/index' {
  interface EmapEventMap {
    myAugmentedEvent: { detail: string };
    'feature:dblclick': { detail: string };
  }
}
map.on('myAugmentedEvent', (e) => {
  const d: string = e.detail;
  void d;
});
declare const needsNumericDetail: (event: { detail: number }) => void;
// @ts-expect-error Module augmentation defines a string detail.
map.once('myAugmentedEvent', needsNumericDetail);

map.on('mousemove', (e) => {
  const p: { x: number; y: number } = e.point;
  const mc: [number, number] = e.mapCoord;
  void p;
  void mc;
});
map.on('feature:click', { layers: ['district-fill'] }, (e) => {
  const refId: number = e.ref.id;
  const point: { x: number; y: number } = e.point;
  void refId;
  void point;
});
map.once('feature:hover', { source: 'districts' }, (event) => {
  const id: number = event.ref.id;
  const type: 'feature:hover' = event.type;
  void id;
  void type;
});
// @ts-expect-error An unknown feature name cannot register a filtered listener.
map.on('feature:clik', { layers: ['district-fill'] }, () => {});
// @ts-expect-error Augmenting the payload map cannot add a dispatcher event.
map.on('feature:dblclick', { layers: ['district-fill'] }, () => {});
// @ts-expect-error Augmenting the payload map cannot add a dispatcher event.
map.once('feature:dblclick', () => {});
// @ts-expect-error A known feature name requires a feature payload.
map.off('feature:click', needsCenter);
// @ts-expect-error Pointer move payloads have no type property.
map.on('mousemove', (event: { type: 'mousemove' }) => {
  void event;
});

type PointerMovePayload = EmapEventMap['mousemove'];
type FeatureClickPayload = EmapEventMap['feature:click'];
declare const pointerMovePayload: PointerMovePayload;
declare const featureClickPayload: FeatureClickPayload;
void pointerMovePayload.mapCoord;
void featureClickPayload.ref.layer;

const chained: Emap = map
  .on('moveend', () => {})
  .off('moveend', () => {})
  .once('zoom', () => {});
void chained;
