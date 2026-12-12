import type { EditMode } from '../map/edit-state-store';
import type { HistoryStateSnapshot } from '../../domain/edit/edit-history';
import type { Coord2, GeometryType } from '../../shared/types/mapshaper-types';
import type { FeatureRef } from '../map/types';
import type { LayerSpecification } from '../map/layer';
import type { ValidatorResult } from '../map/validation/validator';
import type { FeatureEvent } from './feature-event-dispatcher';
import type { PointerMoveEvent } from './pointer-event-dispatcher';
import type { StyleExpression } from '../map/style-expression';

/**
 * Camera lifecycle payload (P9). `zoom` is `log2(scale)` — meaningful for
 * WebMercator, otherwise the documented log2 convention. `originalEvent`
 * is `null` for programmatic camera moves.
 */
export interface CameraEvent {
  center: [number, number];
  zoom: number;
  originalEvent: MouseEvent | null;
}

export type LayerChangeReason = 'add' | 'remove' | 'visibility' | 'effective' | 'filter';

export interface LayerChangeEvent {
  reason: LayerChangeReason;
  layerId?: string;
  layers: readonly LayerSpecification[];
}

/**
 * Payloads for the supported public `Emap` events.
 *
 * Consumers can augment this interface with custom events. The `feature:`
 * namespace is reserved for built-in feature events.
 *
 * ```ts
 * declare module '@mapseekai/emap' {
 *   interface EmapEventMap { myCustomEvent: { detail: string } }
 * }
 * ```
 */
export interface EmapEventMap {
  movestart: CameraEvent;
  moveend: CameraEvent;
  zoomstart: CameraEvent;
  zoom: CameraEvent;
  zoomend: CameraEvent;
  move: Partial<CameraEvent>;

  crschange: Record<never, never>;
  reset: Record<never, never>;
  resize: Record<never, never>;
  data: {
    sourceId?: string;
    reason?: 'edit' | 'load' | 'replace' | 'reproject';
    /** External input replacement, rather than an undoable command replay. */
    origin?: 'external';
  };
  layerchange: LayerChangeEvent;
  editmodechange: { mode: EditMode };
  feature_created: FeatureRef & { geometryType: GeometryType; properties: Record<string, unknown> };
  vertex_moved: FeatureRef & { vertexIndex: number | null; vertexIds: number[]; coords: Coord2 };
  /** A standalone vertex editor requested actions at these client coordinates. */
  vertex_contextmenu: {
    clientX: number;
    clientY: number;
    deleteNode?: () => void;
    splitNode?: () => void;
  };
  error: { error: Error; layerId?: string; filterExpression?: StyleExpression; valueType?: string };
  historychange: Partial<HistoryStateSnapshot> & { action?: 'undo' | 'redo' };
  selectionchange: { selected: FeatureRef[]; added: FeatureRef[]; removed: FeatureRef[] };
  validationfailed: { results: ValidatorResult[]; label: string };
  warning: { layerId: string; buckets?: number; error?: unknown };

  mousemove: PointerMoveEvent;
  'feature:click': FeatureEvent;
  'feature:hover': FeatureEvent;
  'feature:enter': FeatureEvent;
  'feature:leave': FeatureEvent;
}

type RoutedEventName = 'mousemove' | `feature:${string}`;
type MapBusEventName = Exclude<keyof EmapEventMap, RoutedEventName>;

/** @inline */
type MapBusEventPayload<Name extends MapBusEventName> = EmapEventMap[Name] & { type?: Name };

/** @inline */
export type MapBusEventArgs = {
  [Name in MapBusEventName]: Record<never, never> extends EmapEventMap[Name]
    ? [type: Name, data?: MapBusEventPayload<Name>]
    : [type: Name, data: MapBusEventPayload<Name>];
}[MapBusEventName];

/** @inline */
export type ReservedMapEventName = keyof EmapEventMap | RoutedEventName;
