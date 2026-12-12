import type { Plugin } from 'cordis';
import type { ControlContext } from '../../../runtime/services/controls';
import { AutoCompletePolygonHandler } from '../../core/handlers/auto-complete-polygon';
import { BoxSelectHandler } from '../../core/handlers/box-select';
import { DrawFeatureHandler } from '../../core/handlers/draw-feature';
import { LassoSelectHandler } from '../../core/handlers/lasso-select';
import { MeasureHandler } from '../../core/handlers/measure';
import { PartEditHandler } from '../../core/handlers/part-edit';
import { ReshapeFeatureHandler } from '../../core/handlers/reshape-feature';
import { RingEditHandler } from '../../core/handlers/ring-edit';
import { VertexEditHandler } from '../../core/handlers/vertex-edit';

export const controlContextPlugin: Plugin.Object = {
  name: 'provider.control-context',
  inject: [
    'routing',
    'view',
    'scale',
    'history',
    'layers',
    'interaction',
    'ops',
    'mapEvents',
    'editState',
  ],
  provide: ['controlContext'],
  apply(ctx) {
    ctx.effect(function* () {
      const routing = ctx.routing;
      const view = ctx.view;
      const scale = ctx.scale;
      const history = ctx.history;
      const layers = ctx.layers;
      const interaction = ctx.interaction;
      const ops = ctx.ops;
      const events = ctx.mapEvents;
      const editState = ctx.editState;
      const context: ControlContext = {
        get autoCompletePolygon() {
          return interaction.require('autoCompletePolygon', AutoCompletePolygonHandler);
        },
        get boxSelect() {
          return interaction.require('boxSelect', BoxSelectHandler);
        },
        canRedo: (...args) => history.canRedo(...args),
        canUndo: (...args) => history.canUndo(...args),
        get drawFeature() {
          return interaction.require('drawFeature', DrawFeatureHandler);
        },
        fire(type: string, data?: unknown) {
          events.fire(type, data);
          return context;
        },
        getCRS: (...args) => view.getCRS(...args),
        getEditMode: () => editState.getEditMode(),
        getRenderedLayers: (...args) => layers.getRenderedLayers(...args),
        getScaleMetrics: (...args) => scale.getScaleMetrics(...args),
        get lassoSelect() {
          return interaction.require('lassoSelect', LassoSelectHandler);
        },
        get mapLibreServices() {
          const provider = ctx.get('mapLibre');
          if (!provider)
            throw new Error(
              'MapLibre provider is not installed; add mapLibrePlugin from @mapseekai/emap/maplibre',
            );
          return provider;
        },
        get measure() {
          return interaction.require('measure', MeasureHandler);
        },
        off(...args: unknown[]) {
          // oxlint-disable-next-line typescript/unbound-method -- Reflect.apply supplies the owning receiver.
          Reflect.apply(routing.off, routing, args);
          return context;
        },
        on(...args: unknown[]) {
          // oxlint-disable-next-line typescript/unbound-method -- Reflect.apply supplies the owning receiver.
          Reflect.apply(routing.on, routing, args);
          return context;
        },
        ops,
        get partEdit() {
          return interaction.require('partEdit', PartEditHandler);
        },
        redo: (...args) => history.redo(...args),
        get reshapeFeature() {
          return interaction.require('reshapeFeature', ReshapeFeatureHandler);
        },
        get ringEdit() {
          return interaction.require('ringEdit', RingEditHandler);
        },
        setLayerVisibility: (...args) => layers.setLayerVisibility(...args),
        undo: (...args) => history.undo(...args),
        get vertexEdit() {
          return interaction.require('vertexEdit', VertexEditHandler);
        },
        zoomIn: (...args) => view.zoomIn(...args),
        zoomOut: (...args) => view.zoomOut(...args),
      };
      yield ctx.provide('controlContext', context);
    });
  },
};
