import type { LayerSpecification } from '../../../src/engine/map/layer';
import type { Emap, EmapEventMap, LayerChangeEvent, LayerChangeReason } from '../../../src/index';
import type { ControlContext } from '../../../src/runtime/services';

declare const map: Emap;
const control = map.ctx.controlContext;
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

map.fire('selectionchange', { selected: [], added: [], removed: [] });
control.fire('selectionchange', { selected: [], added: [], removed: [] });
map.fire('selectionchange', { type: 'selectionchange', selected: [], added: [], removed: [] });
const mislabeledSelection = { type: 'other', selected: [], added: [], removed: [] };
// @ts-expect-error The payload cannot relabel a selection event.
map.fire('selectionchange', mislabeledSelection);
// @ts-expect-error The same restriction applies to controls.
control.fire('selectionchange', mislabeledSelection);
// @ts-expect-error Controls send selection events through the same map bus.
control.fire('selectionchange');
// @ts-expect-error An invalid selection payload cannot reach map listeners from a control.
control.fire('selectionchange', { selected: 'all', added: [], removed: [] });
// @ts-expect-error Selection events require a payload.
map.fire('selectionchange');
// @ts-expect-error The selected features must be an array.
map.fire('selectionchange', { selected: 'all', added: [], removed: [] });
// @ts-expect-error Explicit custom payload types cannot override known names.
map.fire<'selectionchange', { selected: string }>('selectionchange', { selected: 'all' });
declare const mixedSelectionEvent: 'selectionchange' | 'app:refresh';
// @ts-expect-error A union containing a known event cannot bypass its payload type.
map.fire(mixedSelectionEvent);
// @ts-expect-error The same union cannot bypass the control publisher's payload type.
control.fire(mixedSelectionEvent);
map
  .fire('resize')
  .fire('crschange')
  .fire('move')
  .fire('move', { center: [1, 2] });
map.fire('resize', { type: 'resize' });
control.fire('resize', { type: 'resize' });
// @ts-expect-error The payload cannot relabel a resize event.
map.fire('resize', { type: 'other' });
// @ts-expect-error The same restriction applies to controls.
control.fire('resize', { type: 'other' });
// @ts-expect-error Coordinates are a pair of numbers even when the payload is optional.
map.fire('move', { center: ['1', '2'] });

map.on('feature_created', (event) => {
  const type: 'feature_created' = event.type;
  const id: number = event.id;
  const geometryType: 'point' | 'polyline' | 'polygon' = event.geometryType;
  const properties: Record<string, unknown> = event.properties;
  void [type, id, geometryType, properties];
});
map.fire('feature_created', {
  source: 'towns',
  layer: 'points',
  id: 0,
  geometryType: 'point',
  properties: {},
});
// @ts-expect-error A feature notification requires geometry type and properties.
map.fire('feature_created', { source: 'towns', layer: 'points', id: 0 });

map.once('vertex_moved', (event) => {
  const coords: [number, number] = event.coords;
  const vertexIds: number[] = event.vertexIds;
  const vertexIndex: number | null = event.vertexIndex;
  void [coords, vertexIds, vertexIndex];
});
map.fire('vertex_moved', {
  source: 'towns',
  layer: 'points',
  id: 0,
  vertexIndex: null,
  vertexIds: [],
  coords: [1, 2],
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
map.fire('app:refresh', { detail: 'updated' }).fire('app:done').fire(dynamicEvent);
map.fire<'app:refresh', { detail: string }>('app:refresh', { detail: 'updated' });
map.fire('job', { type: 'finished' });
control.fire('job', { type: 'finished' });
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
map.fire('myAugmentedEvent', { detail: 'updated' });
// @ts-expect-error Module augmentation also applies to the sender.
map.fire('myAugmentedEvent', { detail: 1 });
const chainedControl: ControlContext = control
  .fire('reset')
  .fire('resize')
  .fire('app:refresh', { detail: 'updated' })
  .fire<'app:refresh', { detail: string }>('app:refresh', { detail: 'updated' })
  .fire('myAugmentedEvent', { detail: 'updated' })
  .fire(dynamicEvent)
  .on('reset', () => {});
void chainedControl;
// @ts-expect-error Module augmentation also applies to a control's fire method.
control.fire('myAugmentedEvent', { detail: 1 });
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
// @ts-expect-error Feature events are emitted by the pointer router.
map.fire('feature:click', featureClickPayload);
// @ts-expect-error Module augmentation cannot add a feature router event.
map.fire('feature:dblclick', { detail: 'updated' });
// @ts-expect-error Pointer move events are emitted by the pointer router.
map.fire('mousemove', pointerMovePayload);
// @ts-expect-error A control cannot emit pointer events on the regular map bus.
control.fire('mousemove', pointerMovePayload);

const chained: Emap = map
  .on('moveend', () => {})
  .off('moveend', () => {})
  .once('zoom', () => {});
void chained;
