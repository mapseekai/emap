import type { AppendedArc } from '../../mapshaper/adapter';
import { getDefaultMapshaperAdapter } from '../../mapshaper/adapter';
import { resolveLayerInList } from '../../../engine/map/layer-registry';
import type {
  ArcCollection,
  MapshaperDataset,
  MapshaperLayer,
} from '../../../shared/types/mapshaper-types';
import { defineDuckDbTool, requireToolInput, toolParams } from '../core/tool-definition';
import { finitePositive, processingValidation } from '../core/runners/processing';
import type { ProcessingOptions } from '../core/types';
import type { DuckDbRuntime } from '../runtime';

/**
 * @example
 * const options: DensifyOptions = { maxSegmentLength: 5 };
 */
export interface DensifyOptions extends ProcessingOptions {
  maxSegmentLength: number;
}
function densifyArc(arcs: ArcCollection, arcId: number, maxSegmentLength: number): AppendedArc {
  const iter = arcs.getArcIter(arcId);
  if (!iter.hasNext()) return { xx: new Float64Array(0), yy: new Float64Array(0) };
  let x0 = iter.x;
  let y0 = iter.y;
  const outX = [x0];
  const outY = [y0];
  while (iter.hasNext()) {
    const x1 = iter.x;
    const y1 = iter.y;
    const parts = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / maxSegmentLength));
    for (let part = 1; part <= parts; part++) {
      const t = part / parts;
      outX.push(x0 + (x1 - x0) * t);
      outY.push(y0 + (y1 - y0) * t);
    }
    x0 = x1;
    y0 = y1;
  }
  return { xx: new Float64Array(outX), yy: new Float64Array(outY) };
}
/**
 * @example
 * const result = await densify(lines, { maxSegmentLength: 5 });
 */
export async function densify(
  input: MapshaperDataset,
  options: DensifyOptions,
  _runtime?: DuckDbRuntime | null,
): Promise<MapshaperDataset> {
  const distance = finitePositive('densify', 'maxSegmentLength', options.maxSegmentLength);
  const adapter = getDefaultMapshaperAdapter();
  const copy = adapter.copyDataset(input);
  if (copy.arcs) {
    const arcs: AppendedArc[] = [];
    for (let arcId = 0; arcId < copy.arcs.size(); arcId++)
      arcs.push(densifyArc(copy.arcs, arcId, distance));
    copy.arcs = adapter.createArcCollection(arcs);
  }
  const layers = copy.layers ?? [];
  let selected: MapshaperLayer | undefined = layers[0];
  if (typeof options.layer === 'string')
    selected = resolveLayerInList(layers, options.layer) ?? undefined;
  if (typeof options.layer === 'number') selected = layers[options.layer];
  if (!selected)
    throw processingValidation(
      'densify',
      `layer ${String(options.layer ?? 0)} was not found`,
      'layer',
    );
  if (options.outputLayer) selected.name = options.outputLayer;
  copy.layers = [selected];
  return copy;
}
export const densifyTool = defineDuckDbTool({
  id: 'densify',
  category: 'geometry',
  title: 'Densify',
  description:
    'Insert vertices directly in the dataset’s arcs using JavaScript. Distances use dataset units.',
  inputs: [
    {
      name: 'input',
      description: 'Input line or polygon features.',
      required: true,
      geometry: ['polyline', 'polygon'],
    },
  ],
  parameters: [
    {
      name: 'maxSegmentLength',
      description: 'Maximum segment length in dataset units.',
      type: 'number',
      required: true,
      exclusiveMinimum: 0,
    },
  ],
  crs: 'projected',
  units: 'dataset',
  output: {
    geometry: 'derived',
    cardinality: 'preserve',
    attributes: 'preserve',
    mutatesInput: false,
  },
  cost: 'medium',
  agent: {
    summary: 'Add vertices along long segments.',
    whenToUse: ['Prepare geometry for projection or distance-sensitive operations.'],
    keywords: ['densify', 'add vertices', 'segment length'],
  },
  execute: (c) => densify(requireToolInput(c, 'input'), toolParams<DensifyOptions>(c), c.runtime),
});
