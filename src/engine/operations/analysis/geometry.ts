import { equalsCRS, type CRS } from '../../../domain/geo/crs/crs';
import type { Execution, OutputPolicy } from '../../../domain/operations/contract';
import { EmapError } from '../../../shared/emap-error';
import { projectVectorDataset } from '../../data/project';
import type { LocatedLayer } from '../../workspace/layers';
import type { GeometryOperation, GeometryOptions } from '../geoprocessing/catalog';
import type { OperationRegistry } from '../registry';
import { type Input, materialize, projectionTarget, readInput } from './input';
import { finish } from './output';
import { type AnalysisContext, invalid, object, resolve, resources, withLease } from './scope';

interface Prepared {
  readonly input: Input;
  readonly mask?: LocatedLayer;
  readonly options: GeometryOptions;
  readonly target?: CRS;
}

function plan(
  { input, mask, target }: Prepared,
  ctx: AnalysisContext,
  output: OutputPolicy,
  operation?: GeometryOperation,
) {
  const inputs = input.staged ? [] : [input.located];
  if (mask) inputs.push(mask);
  const rowPreserving =
    operation?.id === 'geometry.affine' || operation?.id === 'geometry.simplify';
  const plan = resources(
    ctx,
    inputs,
    output,
    input.staged ? input.located.dataset : undefined,
    rowPreserving && input.ids ? input.located : undefined,
  );
  if (output.mode === 'replace' || output.mode === 'append' || output.mode === 'update') {
    const crs = resolve(ctx, output.target).dataset.info.crs;
    const expected = target ?? input.located.dataset.info.crs;
    if (!crs || !expected || !equalsCRS(crs, expected))
      throw new EmapError('CRS_CONFLICT', 'Choose a target in the result coordinate system');
  }
  return {
    ...plan,
    backend: target ? 'projection' : 'mapshaper',
    conversion: target ? 'native' : 'mapshaper',
    location: ctx.worker && !target ? ('worker' as const) : ('main' as const),
  };
}

function execute(operation?: GeometryOperation) {
  return (ctx: AnalysisContext, prepared: Prepared, signal: AbortSignal, execution: Execution) =>
    withLease(ctx, execution.plan, async (base) => {
      const { input, mask, options, target } = prepared;
      const dataset = await materialize(ctx, input, mask, signal);
      const inputs = input.staged ? [] : [input.located];
      if (mask) inputs.push(mask);
      let result;
      if (target) result = await projectVectorDataset(dataset, target, signal, ctx.adapters);
      else if (operation)
        result = await operation.execute(dataset, input.located.layer.id, options, signal);
      else invalid('Missing geometry algorithm');
      const parameters = target ? { crs: target } : options;
      return finish(ctx, base, execution, signal, result, inputs, parameters, input.ids);
    });
}

function schema(operation: GeometryOperation) {
  const { properties, ...rest } = object(operation.schema);
  const options = { ...object(properties) };
  if (Object.hasOwn(options, 'maskLayerId')) {
    delete options.maskLayerId;
    options.mask = {
      type: 'object',
      required: ['sourceId', 'dataLayerId'],
      additionalProperties: false,
      properties: {
        sourceId: { type: 'string', minLength: 1 },
        dataLayerId: { type: 'string', minLength: 1 },
      },
    };
    if ('bbox' in options) rest.oneOf = [{ required: ['bbox'] }, { required: ['mask'] }];
    if (Array.isArray(rest.required))
      rest.required = rest.required.map((key: unknown) => (key === 'maskLayerId' ? 'mask' : key));
  }
  return {
    type: 'object',
    required: ['input', 'options'],
    additionalProperties: false,
    properties: {
      input: { type: 'object', required: ['type'] },
      options: { ...rest, properties: options },
    },
  };
}

export function geometryDefinitions(
  registry: OperationRegistry<AnalysisContext>,
  geometry: readonly GeometryOperation[],
) {
  const registrations = geometry.map((operation) =>
    registry.register({
      id: operation.id,
      version: operation.version,
      title: operation.title,
      schema: schema(operation),
      defaultOutput: 'create',
      validate(value, ctx): Prepared {
        const raw = object(value, ['input', 'options']);
        const input = readInput(ctx, raw.input);
        const { mask: maskRef, ...params } = object(raw.options ?? {});
        if (Object.hasOwn(params, 'maskLayerId')) invalid('Use a source-scoped mask');
        const mask =
          maskRef === undefined
            ? undefined
            : resolve(ctx, object(maskRef, ['sourceId', 'dataLayerId']));
        const options = operation.validate(
          mask ? { ...params, maskLayerId: mask.layer.id } : params,
        );
        const { dataset, layer } = input.located;
        if (mask) {
          const crs = dataset.info.crs;
          const other = mask.dataset.info.crs;
          if (!crs || !other || crs.type === 'unknown' || other.type === 'unknown')
            throw new EmapError('CRS_REQUIRED', 'A polygon mask needs a known CRS');
          if (!equalsCRS(crs, other))
            throw new EmapError('CRS_CONFLICT', 'Reproject the mask into the same CRS first');
        }
        operation.check(layer, dataset.info.crs, options, mask?.layer);
        return { input, options, mask };
      },
      plan: (prepared, ctx, output) => plan(prepared, ctx, output, operation),
      run: execute(operation),
    }),
  );
  registrations.push(
    registry.register({
      id: 'geometry.reproject',
      version: 1,
      title: 'Reproject geometry',
      defaultOutput: 'create',
      schema: { type: 'object', required: ['input', 'crs'] },
      validate(value, ctx): Prepared {
        const raw = object(value, ['input', 'crs']);
        const input = readInput(ctx, raw.input);
        if (input.located.layer.geometry_type === 'table') invalid('Cannot project a table');
        const source = input.located.dataset.info.crs;
        if (!source || source.type === 'unknown')
          throw new EmapError('CRS_REQUIRED', 'Declare the coordinate system first');
        return { input, target: projectionTarget(raw.crs), options: {} };
      },
      plan,
      run: execute(),
    }),
  );
  return registrations;
}
