import {
  AmbiguousLayerNameError,
  findLayerInList,
  isLayerUuid,
} from '../../../domain/source/layer-utils';
import { Err, okValue, type OpResult } from '../../../shared/op-result';
import type { MapshaperDataset, MapshaperLayer } from '../../../shared/types/mapshaper-types';

export function resolveOperationLayer(
  dataset: MapshaperDataset,
  selector: string,
  what: 'layer' | 'mask' | 'divider' = 'layer',
): OpResult<MapshaperLayer> {
  const layer = findLayerInList(dataset.layers, selector);
  if (layer === 'ambiguous') {
    return Err.validation(what, new AmbiguousLayerNameError(selector).message);
  }
  return layer ? okValue(layer) : Err.notFound(what, selector);
}

/** Uses an ordinal when Mapshaper would treat the selector as a pattern or miss the layer. */
export function mapshaperLayerTarget(
  dataset: MapshaperDataset,
  layer: MapshaperLayer,
  selector: string,
): string {
  if (
    layer.name === selector &&
    !isLayerUuid(selector) &&
    !/[*,]/.test(selector) &&
    !Number.isInteger(Number(selector))
  ) {
    return selector;
  }
  return String(dataset.layers.indexOf(layer) + 1);
}

export function resolveCommaTargets(
  dataset: MapshaperDataset,
  targets: readonly string[],
): OpResult<{ targetList: string; layers: MapshaperLayer[] }> {
  for (const target of targets) {
    if (typeof target !== 'string' || target.includes(',')) {
      return Err.validation('targets', `target name must not contain ',': ${String(target)}`);
    }
  }

  const layers: MapshaperLayer[] = [];
  for (const target of targets) {
    const result = resolveOperationLayer(dataset, target);
    if (!result.ok) return result;
    layers.push(result.value);
  }
  return okValue({ targetList: targets.join(','), layers });
}

export function validateBbox(bbox: unknown): OpResult {
  if (
    !Array.isArray(bbox) ||
    bbox.length !== 4 ||
    !bbox.every((coordinate) => typeof coordinate === 'number' && Number.isFinite(coordinate))
  ) {
    return Err.validation('bbox', 'must be [xmin, ymin, xmax, ymax] of finite numbers');
  }
  if (bbox[0] >= bbox[2] || bbox[1] >= bbox[3]) {
    return Err.validation('bbox', 'must satisfy xmin<xmax and ymin<ymax');
  }
  return okValue(undefined);
}
