import { crsKey, equalsCRS } from '../../../domain/geo/crs/crs';
import type { CommitOutcome } from '../../../domain/edit/changes';
import type { OutputPolicy } from '../../../domain/operations/contract';
import { EmapError } from '../../../shared/emap-error';
import { topologyPeak } from '../../data/topology-budget';
import { requireEditable } from '../../editing/mutation';
import { prepareMerge, prepareRegroup } from '../../editing/regroup';
import type { LocatedLayer } from '../../workspace/layers';
import type { OperationRegistry } from '../registry';
import { projectionTarget } from './input';
import { finish } from './output';
import {
  type AnalysisContext,
  invalid,
  object,
  owners,
  reference,
  resolve,
  resources,
  text,
  withLease,
} from './scope';

function source(ctx: AnalysisContext, id: string) {
  ctx.caller.assertRead(id);
  const state = ctx.catalog.state;
  requireEditable(state, ctx.caller, [id]);
  return state.layers.list(id)[0];
}

function rebuildResources(
  ctx: AnalysisContext,
  inputs: readonly LocatedLayer[],
  output: OutputPolicy,
) {
  const plan = resources(ctx, inputs, output);
  const datasets = [...new Set(inputs.map(({ dataset }) => dataset))];
  // Detached arc remaps and retained siblings coexist with the expanded topology build.
  if (!datasets.some((dataset) => dataset.arcs)) return plan;
  return { ...plan, bytes: (plan.bytes ?? 0) + topologyPeak(datasets) };
}

function allOwners(
  ctx: AnalysisContext,
  inputs: readonly LocatedLayer[],
  output: OutputPolicy,
  rebuild = false,
) {
  if (output.mode !== 'return') invalid('This operation already has an explicit target');
  const layers = [...new Set(inputs.map(({ dataset }) => dataset))].flatMap((dataset) =>
    dataset.layers.map((layer) => ({ dataset, layer })),
  );
  const plan = rebuild ? rebuildResources(ctx, layers, output) : resources(ctx, layers, output);
  const ids = plan.sourceIds ?? [];
  requireEditable(ctx.catalog.state, ctx.caller, ids);
  return {
    ...plan,
    writeSourceIds: ids,
    writes: [...(plan.reads ?? []), 'workspace:directory'],
    backend: 'native',
  };
}

export function directoryDefinitions(registry: OperationRegistry<AnalysisContext>) {
  const merge = registry.register({
    id: 'layers.merge',
    version: 1,
    title: 'Merge layers',
    defaultOutput: 'create',
    schema: {
      type: 'object',
      required: ['layers'],
      properties: { layers: { type: 'array', minItems: 2 }, name: { type: 'string' } },
    },
    validate(value, ctx) {
      const { layers, name } = object(value, ['layers', 'name']);
      if (!Array.isArray(layers) || layers.length < 2)
        invalid('Expected two or more native layers');
      const refs = layers.map(reference);
      const inputs = refs.map((ref) => resolve(ctx, ref));
      if (new Set(refs.map((ref) => ref.dataLayerId)).size !== refs.length)
        invalid('Duplicate merge input');
      if (inputs.some((item) => item.layer.geometry_type !== inputs[0].layer.geometry_type))
        invalid('Layers must have matching geometries');
      return {
        inputs,
        options: {
          id: crypto.randomUUID(),
          name: name === undefined ? undefined : text(name),
          layers: refs,
        },
      };
    },
    plan: ({ inputs }, ctx, output) => ({
      ...rebuildResources(ctx, inputs, output),
      backend: 'native',
    }),
    run: (ctx, { inputs, options }, signal, execution) =>
      withLease(ctx, execution.plan, async (base) => {
        const dataset = await prepareMerge(base, options, signal, ctx.adapters);
        return finish(ctx, base, execution, signal, dataset, inputs, {
          name: options.name ?? dataset.name,
        });
      }),
  });
  const regroup = registry.register({
    id: 'sources.regroup',
    version: 1,
    title: 'Move complete sources into a joint topology',
    effects: ['read', 'manage', 'edit'],
    schema: { type: 'object', required: ['sources', 'target'] },
    validate(value, ctx) {
      const input = object(value, ['sources', 'target', 'crs']);
      if (!Array.isArray(input.sources) || !input.sources.length) invalid('Expected source IDs');
      const sources = input.sources.map(text);
      if (sources.length !== new Set(sources).size) invalid('Duplicate source ID');
      const target =
        input.target === 'new'
          ? ('new' as const)
          : { source: text(object(input.target, ['source']).source) };
      const inputs = sources.map((id) => source(ctx, id));
      if (target !== 'new') inputs.push(source(ctx, target.source));
      const crs = input.crs === undefined ? undefined : projectionTarget(input.crs);
      return { inputs, options: { sources, target, crs } };
    },
    plan: ({ inputs }, ctx, output) => allOwners(ctx, inputs, output, true),
    run: (ctx, { options }, signal, execution): Promise<CommitOutcome> =>
      withLease(ctx, execution.plan, async (base) => {
        const prepared = await prepareRegroup(base, options, signal, ctx.adapters);
        if (!prepared.datasets.size) return { changed: false };
        const result = await execution.commit(() =>
          ctx.mutation.publish(
            ctx.caller,
            {
              ...prepared,
              dirtySourceIds: [],
              base,
              reads: execution.plan.reads,
              origin: 'local',
              runId: execution.runId,
            },
            signal,
          ),
        );
        return { changed: true, result };
      }),
  });
  const declare = registry.register({
    id: 'sources.declareCRS',
    version: 1,
    title: 'Correct the storage CRS of a dataset',
    effects: ['read', 'edit'],
    schema: { type: 'object', required: ['sourceId', 'crs'] },
    validate(value, ctx) {
      const input = object(value, ['sourceId', 'crs']);
      const item = source(ctx, text(input.sourceId));
      if (!item.dataset.layers.some((layer) => layer.geometry_type !== 'table'))
        invalid('A table has no spatial reference');
      return { item, crs: projectionTarget(input.crs) };
    },
    plan: ({ item, crs }, ctx, output) => {
      const plan = allOwners(ctx, [item], output);
      const writes = plan.writes;
      if (ctx.catalog.state.datasets.get(item.dataset.id)?.isDefault) {
        writes.push('default:' + crsKey(crs));
        if (item.dataset.info.crs) writes.push('default:' + crsKey(item.dataset.info.crs));
      }
      return { ...plan, topology: 'preserve' as const };
    },
    run: (ctx, { item, crs }, signal, execution): Promise<CommitOutcome> =>
      withLease(ctx, execution.plan, async (base) => {
        const { dataset } = item;
        if (dataset.info.crs && equalsCRS(dataset.info.crs, crs)) return { changed: false };
        if (
          base.datasets.get(dataset.id)?.isDefault &&
          [...base.datasets.values()].some(
            (other) =>
              other.dataset !== dataset &&
              other.isDefault &&
              other.dataset.info.crs &&
              equalsCRS(other.dataset.info.crs, crs),
          )
        )
          throw new EmapError('CRS_CONFLICT', 'A default target already exists for this CRS');
        const next = { ...dataset, info: { ...dataset.info, crs } };
        const result = await execution.commit(() =>
          ctx.mutation.publish(
            ctx.caller,
            {
              base,
              origin: 'local',
              runId: execution.runId,
              sourceIds: owners(dataset),
              datasets: new Map([[dataset.id, { dataset: next, changed: ['metadata'] }]]),
            },
            signal,
          ),
        );
        return { changed: true, result };
      }),
  });
  return [merge, regroup, declare];
}
