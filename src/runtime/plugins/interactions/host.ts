import { getEditScope } from '../../../domain/edit/transaction';
import { pluginSignal } from '../../context/cancellation';
import type { EventDispatcher, EventListener } from '../../../engine/core/events';
import type { EditHandlerHost } from '../../../engine/core/handlers/edit-handler-host';
import type { SelectionHandlerHost } from '../../../engine/core/handlers/selection-handler-host';
import type { Context } from 'cordis';
export const selectionHandlerServices = [
  'surface',
  'view',
  'document',
  'query',
  'selection',
  'editState',
] as const;
export const editHandlerServices = [
  ...selectionHandlerServices,
  'mapEvents',
  'history',
  'editSession',
  'ops',
  'signals',
  'cache',
] as const;
export function createSelectionHandlerHost(ctx: Context): SelectionHandlerHost {
  const surface = ctx.surface;
  const view = ctx.view;
  const document = ctx.document;
  const query = ctx.query;
  const selection = ctx.selection;
  const editState = ctx.editState;
  return {
    layers: document.layers,
    getCanvasContainer: () => surface.getCanvasContainer(),
    getSource: (id) => document._sources.get(id),
    getEditMode: () => editState.getEditMode(),
    project: (x, y) => view.project(x, y),
    queryFeatures: (geometry, options) => query.queryFeatures(geometry, options),
    select: (features, options) => selection.select(features, options),
    getSelection: () => selection.getSelection(),
  };
}
export function createEditHandlerHost(ctx: Context): EditHandlerHost {
  const signal = pluginSignal(ctx);
  const events = ctx.mapEvents;
  const history = ctx.history;
  const document = ctx.document;
  const editState = ctx.editState;
  const view = ctx.view;
  const selection = ctx.selection;
  const signals = ctx.signals;
  const cache = ctx.cache;
  const subscriptions = new Map<string, Set<EventListener>>();
  ctx.effect(() => () => {
    for (const [type, listeners] of subscriptions) {
      for (const listener of listeners) events.off(type, listener);
    }
    subscriptions.clear();
  });
  const on: EventDispatcher['on'] = function <T>(type: string, listener: EventListener<T>) {
    signal.throwIfAborted();
    let listeners = subscriptions.get(type);
    if (!listeners) subscriptions.set(type, (listeners = new Set()));
    listeners.add(listener as EventListener);
    return events.on(type, listener);
  };
  const off: EventDispatcher['off'] = function <T>(type: string, listener: EventListener<T>) {
    const listeners = subscriptions.get(type);
    listeners?.delete(listener as EventListener);
    if (listeners?.size === 0) subscriptions.delete(type);
    return events.off(type, listener);
  };
  return {
    ...createSelectionHandlerHost(ctx),
    _selection: document._selection,
    _fireSelectionChange: (diff) => selection._fireSelectionChange(diff),
    _editScope: () => getEditScope(document),
    editSession: ctx.editSession,
    ops: ctx.ops,
    on,
    off,
    fire: events.fire.bind(events),
    canRedo: () => history.canRedo(),
    clearEditDrawState: () => editState.clearEditDrawState(),
    clearEditMeasurementState: () => editState.clearEditMeasurementState(),
    clearEditVertexState: () => editState.clearEditVertexState(),
    isSelected: (ref) => selection.isSelected(ref),
    getCRS: () => view.getCRS(),
    getSelection: () => selection.getSelection(),
    pushCommand: (command) => history.pushCommand(command),
    render: () => signals.requestRender(),
    setEditDrawState: (state) => editState.setEditDrawState(state),
    setEditMeasurementState: (state) => editState.setEditMeasurementState(state),
    setEditVertexState: (state) => editState.setEditVertexState(state),
    setEditMode: (mode) => editState.setEditMode(mode),
    unproject: (x, y) => view.unproject(x, y),
    _invalidateShapeCachesForSources: (ids) => cache._invalidateShapeCachesForSources(ids),
  };
}
