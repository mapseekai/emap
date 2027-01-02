import type { FeatureId, VectorDataset } from '../../../domain/data/dataset';
import { equalsCRS, parseCRS, type CRS } from '../../../domain/geo/crs/crs';
import { EmapError } from '../../../shared/emap-error';
import { buildVectorDataset, stageGeoJSON, type StagedVector } from '../../data/vector';
import { conflict } from '../../workspace/catalog';
import { type LocatedLayer, locateRow } from '../../workspace/layers';
import { isolateLayer } from '../geoprocessing/layers';
import { type AnalysisContext, current, invalid, object, reference, resolve, text } from './scope';

export interface Input {
  readonly located: LocatedLayer;
  readonly ids?: readonly FeatureId[];
  readonly staged?: StagedVector;
}

export function projectionTarget(input: unknown): CRS {
  const crs = parseCRS(input);
  if (crs.type === 'unknown')
    throw new EmapError('CRS_REQUIRED', 'A known coordinate system is required');
  return crs;
}

export function readInput(ctx: AnalysisContext, value: unknown): Input {
  const input = object(value);
  switch (input.type) {
    case 'layer':
      return { located: resolve(ctx, input.ref) };
    case 'features': {
      if (!Array.isArray(input.refs) || !input.refs.length)
        invalid('Expected a nonempty frozen selection');
      const first = reference(input.refs[0]);
      const located = resolve(ctx, first);
      const snapshot = object(input.snapshot);
      const slot = ctx.catalog.state.datasets.get(located.dataset.id);
      if (
        !slot ||
        slot.datasetId !== snapshot.datasetId ||
        slot.revision !== snapshot.revision ||
        slot.generation !== snapshot.generation
      )
        conflict();
      const ids = new Set<FeatureId>();
      for (const ref of input.refs) {
        const { sourceId, dataLayerId } = reference(ref);
        if (sourceId !== first.sourceId || dataLayerId !== first.dataLayerId)
          throw new EmapError(
            'TARGET_OUT_OF_SCOPE',
            'A selection must be confined to one native layer',
          );
        const id = object(ref).featureId;
        if ((typeof id !== 'string' && typeof id !== 'number') || ids.has(id))
          invalid('Invalid or repeated feature identity');
        locateRow(located.layer.featureIds, id);
        ids.add(id);
      }
      return { located, ids: [...ids] };
    }
    case 'geometry': {
      const crs = projectionTarget(input.crs);
      const id = crypto.randomUUID();
      const staged = stageGeoJSON(input.geometry, {
        adapters: ctx.adapters,
        crs,
        sourceId: id,
        layerId: crypto.randomUUID(),
        name: 'Temporary geometry',
      });
      if (staged.layers.length !== 1) invalid('Temporary geometry must resolve to one layer');
      return {
        staged,
        located: {
          layer: staged.layers[0],
          dataset: {
            kind: 'vector',
            name: 'Temporary geometry',
            id,
            info: { crs },
            layers: staged.layers,
            arcs: staged.arcs,
          },
        },
      };
    }
    case 'result': {
      const saved = ctx.results.get(text(input.runId));
      if (input.port !== 'output' || !saved)
        throw new EmapError(
          'STALE_REFERENCE',
          'No published output for this run in the current scope',
        );
      const located = resolve(ctx, saved.layer);
      if (!current(ctx.catalog.state, saved.snapshot)) conflict();
      return { located };
    }
    default:
      invalid('Unknown operation input');
  }
}

export async function materialize(
  ctx: AnalysisContext,
  input: Input,
  mask: LocatedLayer | undefined,
  signal: AbortSignal,
): Promise<VectorDataset> {
  const { dataset, layer } = input.located;
  const { adapters } = ctx;
  const first = input.staged
    ? await buildVectorDataset({
        id: dataset.id,
        name: dataset.name,
        info: dataset.info,
        staged: [input.staged],
        signal,
        adapters,
      })
    : await isolateLayer(dataset, layer.id, input.ids, signal, adapters);
  if (!mask) return first;
  const crs = first.info.crs;
  if (!crs || !mask.dataset.info.crs || !equalsCRS(crs, mask.dataset.info.crs))
    throw new EmapError('CRS_CONFLICT', 'The clipping mask must have the same storage CRS');
  const second = await isolateLayer(mask.dataset, mask.layer.id, undefined, signal, adapters);
  return buildVectorDataset({
    id: first.id,
    name: first.name,
    previous: first,
    info: first.info,
    adapters,
    signal,
    staged: [{ layers: second.layers, arcs: second.arcs, crs }],
  });
}
