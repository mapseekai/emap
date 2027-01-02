import type { ComputeRequest } from '../../../domain/compute/contract';
import type { OperationPlan } from '../../../domain/operations/contract';
import { EmapError } from '../../../shared/emap-error';
import type { LocatedLayer } from '../../workspace/layers';
import { isolateLayer } from '../geoprocessing/layers';
import type { OperationRegistry } from '../registry';
import { finish } from './output';
import {
  type AnalysisContext,
  invalid,
  object,
  resolve,
  resources,
  text,
  withLease,
} from './scope';

interface Job {
  readonly item: LocatedLayer;
  readonly mask?: LocatedLayer;
  readonly request: ComputeRequest;
}

function backend(value: unknown) {
  return value === undefined ? undefined : text(value);
}

function prepare(ctx: AnalysisContext, job: Job) {
  const { backend, topology, conversion, precision, location } = ctx.compute.plan(job.request);
  return { backend, topology, conversion, precision, location };
}

function projected(item: LocatedLayer, field?: string): LocatedLayer {
  const { layer, dataset } = item;
  const selected = field && layer.data ? layer.data : undefined;
  const projected = {
    ...layer,
    metadata: undefined,
    fields: field ? layer.fields?.filter((column) => column.name === field) : undefined,
    data:
      selected && field
        ? {
            size: () => selected.size(),
            getFields: () => [field],
            getRecordAt: (i: number) => ({ [field]: selected.getRecordAt(i)[field] }),
            getRecords: () =>
              Array.from({ length: selected.size() }, (_, i) => ({
                [field]: selected.getRecordAt(i)[field],
              })),
          }
        : undefined,
  };
  return { ...item, layer: projected, dataset: { ...dataset, layers: [projected] } };
}

async function run(ctx: AnalysisContext, job: Job, plan: OperationPlan, signal: AbortSignal) {
  const detach = ({ dataset, layer }: LocatedLayer) =>
    isolateLayer(dataset, layer.id, undefined, signal, ctx.adapters);
  const input = await detach(job.item);
  const mask = job.mask ? await detach(job.mask) : undefined;
  signal.throwIfAborted();
  return ctx.compute.run({
    ...job.request,
    backend: plan.backend,
    location: plan.location,
    input,
    mask,
    signal,
  });
}

export function computeDefinitions(registry: OperationRegistry<AnalysisContext>) {
  const range = registry.register({
    id: 'features.range',
    version: 1,
    title: 'Query points in closed bounds',
    schema: {
      type: 'object',
      required: ['layer', 'bounds'],
      properties: {
        bounds: { type: 'array', minItems: 4, maxItems: 4, items: { type: 'number' } },
      },
    },
    validate(value, ctx): Job {
      const {
        layer,
        bounds,
        backend: id,
        location,
      } = object(value, ['layer', 'bounds', 'backend', 'location']);
      const item = projected(resolve(ctx, layer));
      if (location !== undefined && location !== 'main' && location !== 'worker')
        invalid('Unknown compute location');
      return {
        item,
        request: {
          operation: 'range',
          version: 1,
          input: item.dataset,
          layerId: item.layer.id,
          backend: backend(id),
          location,
          params: { bounds },
        },
      };
    },
    plan(job, ctx, output) {
      if (output.mode !== 'return' && output.mode !== 'preview')
        invalid('Range queries return identifiers');
      return { ...resources(ctx, [job.item], output), ...prepare(ctx, job) };
    },
    run: (ctx, job, signal, execution) =>
      withLease(ctx, execution.plan, async () => {
        const result = await run(ctx, job, execution.plan, signal);
        if (result.kind !== 'ids')
          throw new EmapError('INVALID_INPUT', 'Expected a feature ID vector');
        return [...result.ids];
      }),
  });
  const summary = registry.register({
    id: 'analysis.buffer-summary',
    version: 1,
    title: 'Aggregate masked buffer coverage',
    defaultOutput: 'create',
    schema: { type: 'object', required: ['layer', 'mask', 'field', 'minimum', 'distance'] },
    validate(value, ctx): Job {
      const {
        layer,
        mask: target,
        field,
        minimum,
        distance,
        backend: id,
      } = object(value, ['layer', 'mask', 'field', 'minimum', 'distance', 'backend']);
      const item = projected(resolve(ctx, layer), text(field));
      const mask = projected(resolve(ctx, target));
      if (
        typeof distance !== 'number' ||
        !Number.isFinite(distance) ||
        distance <= 0 ||
        typeof minimum !== 'number' ||
        !Number.isFinite(minimum)
      )
        invalid('Expected finite threshold and positive buffer distance');
      return {
        item,
        mask,
        request: {
          operation: 'buffer-summary',
          version: 1,
          input: item.dataset,
          layerId: item.layer.id,
          mask: mask.dataset,
          backend: backend(id),
          params: { maskLayerId: mask.layer.id, field: text(field), minimum, distance },
        },
      };
    },
    plan(job, ctx, output) {
      if (!job.mask) invalid('Missing analysis mask');
      return { ...resources(ctx, [job.item, job.mask], output), ...prepare(ctx, job) };
    },
    run: (ctx, job, signal, execution) =>
      withLease(ctx, execution.plan, async (base) => {
        const result = await run(ctx, job, execution.plan, signal);
        if (result.kind !== 'dataset' || !job.mask) invalid('Expected a coverage dataset');
        return finish(
          ctx,
          base,
          execution,
          signal,
          result.dataset,
          [job.item, job.mask],
          job.request.params,
        );
      }),
  });
  return [range, summary];
}
