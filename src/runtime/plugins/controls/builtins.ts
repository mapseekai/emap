import type { Context, Component } from 'cordis';
import type { Control } from '../../../ui/control';
import { controlPlugin } from './factory';
import { NavigationControl } from '../../../ui/navigation-control';
import { ScaleControl } from '../../../ui/scale-control';
import { StatusControl } from '../../../ui/status-control';
import { LayerControl } from '../../../ui/layer-control';
import { HistoryControl } from '../../../ui/history-control';
import { SimplifyControl } from '../../../ui/simplify-control';
import { BoxSelectControl } from '../../../ui/box-select-control';
import { LassoSelectControl } from '../../../ui/lasso-select-control';
import { VertexEditControl } from '../../../ui/vertex-edit-control';
import { DrawFeatureControl } from '../../../ui/draw-feature-control';
import { MeasureControl } from '../../../ui/measure-control';
import { EditToolbar } from '../../../ui/edit-toolbar';
import { BasemapControl } from '../../../ui/basemap-control';

function builtinControlPlugin<Options>(
  id: string,
  Constructor: new (options: Options) => Control,
  requires: readonly (keyof Context & string)[],
): Component.Object {
  return controlPlugin(id, (options) => new Constructor(options as Options), requires);
}

export const navigationControlPlugin = builtinControlPlugin('navigation', NavigationControl, [
  'view',
]);
export const scaleControlPlugin = builtinControlPlugin('scale', ScaleControl, ['scale']);
export const statusControlPlugin = builtinControlPlugin('status', StatusControl, [
  'routing',
  'view',
]);
export const layersControlPlugin = builtinControlPlugin('layers', LayerControl, ['layers']);
export const historyControlPlugin = builtinControlPlugin('history', HistoryControl, ['history']);
export const simplifyControlPlugin = builtinControlPlugin('simplify', SimplifyControl, ['ops']);
export const boxSelectControlPlugin = builtinControlPlugin('box-select', BoxSelectControl, [
  'boxSelect',
]);
export const lassoSelectControlPlugin = builtinControlPlugin('lasso-select', LassoSelectControl, [
  'lassoSelect',
]);
export const vertexEditControlPlugin = builtinControlPlugin('vertex-edit', VertexEditControl, [
  'vertexEdit',
]);
export const drawControlPlugin = builtinControlPlugin('draw', DrawFeatureControl, ['drawFeature']);
export const measureControlPlugin = builtinControlPlugin('measure', MeasureControl, ['measure']);
export const editToolbarControlPlugin = builtinControlPlugin('edit-toolbar', EditToolbar, [
  'vertexEdit',
  'drawFeature',
  'reshapeFeature',
  'ringEdit',
  'partEdit',
  'autoCompletePolygon',
]);
export const basemapControlPlugin = builtinControlPlugin('basemap', BasemapControl, ['mapLibre']);
export const viewerControlPlugins: readonly Component.Object[] = [
  navigationControlPlugin,
  scaleControlPlugin,
  statusControlPlugin,
  layersControlPlugin,
  historyControlPlugin,
  simplifyControlPlugin,
  boxSelectControlPlugin,
  lassoSelectControlPlugin,
];
export const editorControlPlugins: readonly Component.Object[] = [
  vertexEditControlPlugin,
  drawControlPlugin,
  measureControlPlugin,
  editToolbarControlPlugin,
];
