import { getDefaultMapshaperAdapter, type AppendedArc } from '../../mapshaper/adapter';
import { copyArcsAtFullDetail } from '../../mapshaper/export-snapshot';
import { resolveLayerInList } from '../../../engine/map/layer-registry';
import {
  absArcId,
  isPathLayer,
  type ArcCollection,
  type MapshaperDataset,
  type PathLayer,
} from '../../../shared/types/mapshaper-types';
import { yieldTimerTurn } from '../../../shared/yield-to-host';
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
const MAX_DENSIFIED_VERTICES = 2_000_000;
const WORK_PER_TURN = 32_768;

function segmentParts(x0: number, y0: number, x1: number, y1: number, distance: number): number {
  return Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / distance));
}

async function densifyArcs(
  arcs: ArcCollection,
  layer: PathLayer,
  distance: number,
  signal?: AbortSignal,
): Promise<AppendedArc[]> {
  const targetArcs = new Set<number>();
  let work = 0;
  for (const shape of layer.shapes ?? []) {
    if (!shape) continue;
    for (const part of shape) {
      for (const id of part) {
        targetArcs.add(absArcId(id));
        if (++work === WORK_PER_TURN) {
          work = 0;
          await yieldTimerTurn(signal);
        }
      }
    }
  }

  const arcCount = arcs.size();
  const lengths = new Uint32Array(arcCount);
  let total = 0;
  for (let id = 0; id < arcCount; id++) {
    if (++work === WORK_PER_TURN) {
      work = 0;
      await yieldTimerTurn(signal);
    }
    const iter = arcs.getArcIter(id);
    if (!iter.hasNext()) continue;
    const targeted = targetArcs.has(id);
    let length = 0;
    let x = iter.x;
    let y = iter.y;
    do {
      length += targeted && length > 0 ? segmentParts(x, y, iter.x, iter.y, distance) : 1;
      if (!(total + length <= MAX_DENSIFIED_VERTICES)) {
        throw processingValidation(
          'densify',
          `output exceeds the ${MAX_DENSIFIED_VERTICES} vertex budget`,
          'maxSegmentLength',
        );
      }
      x = iter.x;
      y = iter.y;
      if (++work === WORK_PER_TURN) {
        work = 0;
        await yieldTimerTurn(signal);
      }
    } while (iter.hasNext());
    total += length;
    lengths[id] = length;
  }

  const result: AppendedArc[] = [];
  for (let id = 0; id < arcCount; id++) {
    if (++work === WORK_PER_TURN) {
      work = 0;
      await yieldTimerTurn(signal);
    }
    const xx = new Float64Array(lengths[id]);
    const yy = new Float64Array(lengths[id]);
    result.push({ xx, yy });
    const iter = arcs.getArcIter(id);
    if (!iter.hasNext()) continue;
    const targeted = targetArcs.has(id);
    let x = iter.x;
    let y = iter.y;
    xx[0] = x;
    yy[0] = y;
    let index = 1;
    while (iter.hasNext()) {
      const x1 = iter.x;
      const y1 = iter.y;
      const parts = targeted ? segmentParts(x, y, x1, y1, distance) : 1;
      for (let part = 1; part <= parts; part++) {
        const fraction = part / parts;
        xx[index] = part === parts ? x1 : x + (x1 - x) * fraction;
        yy[index] = part === parts ? y1 : y + (y1 - y) * fraction;
        index++;
        if (++work === WORK_PER_TURN) {
          work = 0;
          await yieldTimerTurn(signal);
        }
      }
      x = x1;
      y = y1;
    }
  }
  return result;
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
  const { signal, layer, outputLayer } = options;
  signal?.throwIfAborted();
  const distance = finitePositive('densify', 'maxSegmentLength', options.maxSegmentLength);
  const selected =
    typeof layer === 'string' ? resolveLayerInList(input.layers, layer) : input.layers[layer ?? 0];
  if (!selected) {
    throw processingValidation('densify', `layer ${String(layer ?? 0)} was not found`, 'layer');
  }

  const adapter = getDefaultMapshaperAdapter();
  const sourceArcs = isPathLayer(selected) ? input.arcs : undefined;
  const copy = adapter.copyDataset({
    ...input,
    arcs: sourceArcs ? undefined : input.arcs,
    layers: [selected],
  });
  const resultLayer = copy.layers[0]!;
  if (sourceArcs && isPathLayer(resultLayer)) {
    const fullArcs = copyArcsAtFullDetail(sourceArcs, adapter);
    const arcs = await densifyArcs(fullArcs, resultLayer, distance, signal);
    signal?.throwIfAborted();
    copy.arcs = adapter.createArcCollection(arcs);
  }
  if (outputLayer) resultLayer.name = outputLayer;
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
