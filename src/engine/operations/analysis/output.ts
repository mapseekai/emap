import { allocateFeatureIds } from '../../../domain/data/identity';
import type { Lineage, SaveReceipt } from '../../../domain/connections/persistence';
import type { DataLayer, VectorDataset, FeatureId } from '../../../domain/data/dataset';
import type { SourceLayerRef } from '../../../domain/data/references';
import type { PublishedLayer } from '../../../domain/operations/analysis';
import type { Execution } from '../../../domain/operations/contract';
import { portable } from '../../snapshots/validation';
import { exportCopy } from './export';
import type { CatalogState, Publication, SourceRecord } from '../../workspace/catalog';
import type { LocatedLayer } from '../../workspace/layers';
import { writeLayerResult } from '../geoprocessing/layers';
import { type AnalysisContext, invalid, owners, resolve, revision } from './scope';

function lineage(
  base: CatalogState,
  execution: Execution,
  inputs: readonly LocatedLayer[],
  values: unknown,
): Lineage {
  portable(values);
  const parameters = structuredClone(values);
  return {
    operation: execution.plan.id,
    version: String(execution.plan.version),
    parameters,
    inputs: inputs.map(({ dataset, layer }) => ({
      sourceId: layer.sourceId,
      dataLayerId: layer.id,
      snapshot: revision(base, dataset.id),
    })),
  };
}

function remember(
  ctx: AnalysisContext,
  execution: Execution,
  layer: SourceLayerRef,
  datasetId: string,
) {
  const results = ctx.results;
  if (results.size >= 128) {
    const oldest = results.keys().next().value;
    if (oldest !== undefined) results.delete(oldest);
  }
  results.set(execution.runId, {
    layer: { ...layer },
    snapshot: revision(ctx.catalog.state, datasetId),
  });
}

function allocate(result: VectorDataset, name: string, history: Lineage) {
  const sourceId = crypto.randomUUID();
  const layer: DataLayer = { ...result.layers[0], id: crypto.randomUUID(), sourceId, name };
  const dataset: VectorDataset = { ...result, id: crypto.randomUUID(), name, layers: [layer] };
  const source: SourceRecord = {
    generation: crypto.randomUUID(),
    snapshot: {
      id: sourceId,
      name,
      type: layer.geometry_type === 'table' ? 'table' : 'vector',
      config: { crs: dataset.info.crs },
      lineage: [history],
    },
  };
  return { source, dataset, ref: { sourceId, dataLayerId: layer.id } };
}

export async function publishAnalysis(
  ctx: AnalysisContext,
  execution: Execution,
  signal: AbortSignal,
  publication: Publication,
) {
  const publish = () => ctx.mutation.publish(ctx.caller, publication, signal);
  if (!publication.sources) return execution.commit(publish);
  const install = await ctx.access.stagePublication([...publication.sources.keys()], signal);
  return execution.commit(() => install(publish));
}

export async function finish(
  ctx: AnalysisContext,
  base: CatalogState,
  execution: Execution,
  signal: AbortSignal,
  result: VectorDataset,
  inputs: readonly LocatedLayer[],
  parameters: unknown,
  selection?: readonly FeatureId[],
): Promise<PublishedLayer | VectorDataset | SaveReceipt> {
  signal.throwIfAborted();
  if (result.layers.length !== 1) invalid('Expected one analysis output layer');
  const { plan, runId } = execution;
  const { output } = plan;
  const common = { base, runId, origin: 'local' as const, reads: plan.reads };
  let publication: Publication;
  let ref: SourceLayerRef;
  let datasetId: string;
  switch (output.mode) {
    case 'preview':
    case 'return':
      return result;
    case 'create': {
      const history = lineage(base, execution, inputs, parameters);
      const created = allocate(result, output.name ?? result.name, history);
      const { dataset, source } = created;
      ref = created.ref;
      datasetId = dataset.id;
      publication = {
        ...common,
        sourceIds: [ref.sourceId],
        sources: new Map([[ref.sourceId, source]]),
        datasets: new Map([
          [
            dataset.id,
            { dataset, changed: ['rows', 'attributes', 'schema', 'geometry', 'topology'] },
          ],
        ]),
      };
      break;
    }
    case 'append':
    case 'update':
    case 'replace': {
      const { dataset, layer } = resolve(ctx, output.target);
      const target = ctx.catalog.withFeatureFloor(dataset);
      const destination = {
        ...new Map(target.layers.map((item) => [item.id, item])).get(layer.id)!,
      };
      const original = inputs[0]?.layer;
      const incoming = result.layers[0]!;
      const sameRows =
        output.mode === 'replace' &&
        (plan.id === 'geometry.simplify' ||
          plan.id === 'geometry.affine' ||
          plan.id === 'geometry.reproject') &&
        original === layer &&
        incoming.featureIds.length === layer.featureIds.length &&
        incoming.featureIds.every((id, i) => id === layer.featureIds[i]);
      const published = {
        ...incoming,
        featureIds:
          sameRows || output.mode === 'update'
            ? incoming.featureIds
            : allocateFeatureIds(destination, incoming.featureIds.length),
      };
      published.metadata = {
        ...published.metadata,
        featureIdHighWater: destination.metadata?.featureIdHighWater,
      };
      const candidate = await writeLayerResult(
        target,
        layer.id,
        { ...result, layers: [published] },
        output.mode,
        signal,
        ctx.adapters,
        selection,
      );
      const changed =
        output.mode === 'update'
          ? (['geometry', 'topology'] as const)
          : (['rows', 'attributes', 'schema', 'geometry', 'topology'] as const);
      ref = { sourceId: layer.sourceId, dataLayerId: layer.id };
      datasetId = dataset.id;
      publication = {
        ...common,
        sourceIds: owners(dataset),
        dirtySourceIds: [layer.sourceId],
        datasets: new Map([
          [dataset.id, { dataset: candidate, changed, layers: new Map([[layer.id, changed]]) }],
        ]),
      };
      break;
    }
    case 'export':
      return exportCopy(ctx, execution, signal, result, output.resource);
  }
  const receipt = await publishAnalysis(ctx, execution, signal, publication);
  remember(ctx, execution, ref, datasetId);
  return { kind: 'published', layer: ref, receipt };
}
