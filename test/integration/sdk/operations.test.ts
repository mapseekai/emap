import { describe, expect, it, vi } from 'vitest';
import { OperationRegistry, type OperationDefinition } from '../../../src/runtime/plugins/analysis';
import {
  describeAgentTools,
  invokeAgentTool,
  parseAgentRequest,
  summarizeOperationResult,
} from '../../../src/runtime/ai';

const request = { id: 'gis.inspect', version: 1, input: { limit: 3 } };
function operation(
  run: OperationDefinition<string, number, unknown>['run'],
): OperationDefinition<string, number, unknown> {
  return {
    id: request.id,
    version: 1,
    title: 'Inspect public rows',
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['limit'],
      properties: { limit: { type: 'integer', minimum: 0, maximum: 20 } },
    },
    validate(input) {
      if (
        !input ||
        typeof input !== 'object' ||
        Array.isArray(input) ||
        Object.keys(input).length !== 1 ||
        !('limit' in input) ||
        typeof input.limit !== 'number' ||
        !Number.isInteger(input.limit) ||
        input.limit < 0 ||
        input.limit > 20
      )
        throw new TypeError('limit out of bounds');
      return input.limit;
    },
    plan: () => ({ reads: ['logical:points'], sourceIds: ['points'] }),
    run,
  };
}

describe('scope-bound operation descriptors', () => {
  it('invokes an authored method with its descriptor receiver and caller identity', async () => {
    const catalog = new OperationRegistry<string>();
    const asset = operation(function (
      this: OperationDefinition<string, number, unknown>,
      caller,
      n,
    ) {
      return [this.id, caller, n];
    });
    catalog.register(asset);
    expect(await catalog.bind('west').execute(request)).toEqual(['gis.inspect', 'west', 3]);
  });
  it('copies user-owned metadata before registering and before exposing a catalog description', async () => {
    const registry = new OperationRegistry<string>();
    const effects = ['read'] as const;
    const enumeration = [true, false, 'auto', null];
    const provider = {
      ...operation(() => 1),
      effects,
      schema: { properties: { mode: { enum: enumeration } } },
    };
    registry.register(provider);
    enumeration.push('foreign');
    const tools = registry.bind('viewer');
    const first = tools.get(request.id)!;
    const expected = { properties: { mode: { enum: [true, false, 'auto', null] } } };
    expect(first.schema).toEqual(expected);
    const exportable = describeAgentTools(tools);
    expect(exportable[0].inputSchema.properties.input).toEqual(expected);
    Reflect.set(exportable[0].inputSchema.properties, 'input', {});
    expect(tools.list()[0].schema).toEqual(expected);
    expect(tools.search('Inspect')).toHaveLength(1);
    expect(registry.bind('secondary').get(request.id)?.schema).toEqual(expected);
    expect(JSON.stringify(describeAgentTools(tools))).not.toMatch(/__@[^"]+@\d+/);
  });
  it.each([
    null,
    '1',
    true,
    { limit: -1 },
    { limit: 21 },
    { limit: 5.1 },
    { limit: '3' },
    { extra: 1, limit: 0 },
  ] as const)('rejects invalid argument %j before preparing or dispatching work', async (input) => {
    const registry = new OperationRegistry<string>();
    const run = vi.fn();
    const definition = operation(run);
    const planned = vi.spyOn(definition, 'plan');
    registry.register(definition);
    const actions = registry.bind('editor');
    const invalid = { ...request, input };
    expect(await actions.check(invalid)).toMatchObject({ available: false });
    await expect(actions.execute(invalid)).rejects.toThrow();
    await expect(invokeAgentTool(actions, invalid)).rejects.toThrow();
    expect(planned).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });
  it('rejects malformed input before planning, including accessors and oversized argument trees', () => {
    const read = vi.fn(() => 300);
    const data = Object.defineProperty({}, 'limit', { get: read, enumerable: true });
    const cyclic = { input: {} };
    cyclic.input = cyclic;
    for (const input of [
      data,
      cyclic,
      { limit: Infinity },
      { limit: 1n },
      { limit: undefined },
      Array(20),
      Array.from({ length: 20002 }, () => 1),
    ]) {
      expect(() => parseAgentRequest({ ...request, input })).toThrow();
    }
    expect(read).not.toHaveBeenCalled();
  });
  it('prevents arbitrary agent output publication and checks the exact planned target twice', async () => {
    const authorization = vi.fn(() => true);
    const reg = new OperationRegistry<string>({ authorize: authorization });
    const run = vi.fn(() => [1]);
    reg.register({
      ...operation(run),
      effects: ['read', 'edit'],
      plan: () => ({
        reads: ['points'],
        writes: ['points'],
        writeSourceIds: ['points'],
        targetResource: 'points',
      }),
    });
    const calls = reg.bind('editor');
    const envelope = {
      ...request,
      output: { mode: 'update', target: { sourceId: 'points', dataLayerId: 'points' } },
    } as const;
    await expect(invokeAgentTool(calls, envelope)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(run).not.toHaveBeenCalled();
    const host = vi.fn(() => true);
    const response = await invokeAgentTool(calls, envelope, { authorize: host });
    expect(host).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        effects: expect.arrayContaining(['edit']),
        writes: expect.arrayContaining(['points']),
      }),
      envelope,
      expect.anything(),
    );
    expect(authorization.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(response.value).toEqual([1]);
    expect(run).toHaveBeenCalledOnce();
  });
  it('invalidates a pending result and its lease without dislodging a newer registration', async () => {
    const registry = new OperationRegistry<string>();
    const gate = Promise.withResolvers<number>();
    const running = Promise.withResolvers<void>();
    const release = vi.fn();
    const finish = vi.fn();
    const remove = registry.register({
      ...operation(() => {
        running.resolve();
        return gate.promise;
      }),
      release,
    });
    const service = registry.bind('context');
    const pending = service.submit(request);
    const settled = pending.result.then(
      () => true,
      (error: unknown) => error,
    );
    await running.promise;
    expect(pending.state).toBe('running');
    remove();
    const removeNew = registry.register(operation(finish));
    remove();
    gate.resolve(4);
    expect(await settled).toHaveProperty('code', 'CANCELLED');
    expect(release).toHaveBeenCalledWith(4);
    expect(pending.state).toBe('cancelled');
    await service.execute(request);
    expect(finish).toHaveBeenCalledOnce();
    removeNew();
    expect(service.get(request.id)).toBeUndefined();
  });
  it('refuses a revoked invocation even if the late permission callback accepts', async () => {
    const approvals = Promise.withResolvers<boolean>(),
      entered = Promise.withResolvers<void>();
    const registry = new OperationRegistry<string>();
    const run = vi.fn();
    const release = registry.register(operation(run));
    const result = invokeAgentTool(registry.bind('agent'), request, {
      authorize: () => {
        entered.resolve();
        return approvals.promise;
      },
    });
    await entered.promise;
    release();
    approvals.resolve(true);
    await expect(result).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });
  it('settles a cancelled queued writer before its predecessor completes, allowing the next request to publish', async () => {
    const gate = Promise.withResolvers<void>(),
      entered = Promise.withResolvers<void>();
    const order: number[] = [];
    const registry = new OperationRegistry<string>();
    const release = registry.register({
      ...operation(async (_ctx, n, signal, { commit }) => {
        order.push(n);
        if (n === 1) {
          entered.resolve();
          await gate.promise;
        }
        signal.throwIfAborted();
        return commit(() => n);
      }),
      effects: ['edit'],
      plan: () => ({ writes: ['resource'], writeSourceIds: ['points'] }),
    });
    const calls = registry.bind('owner');
    const start = (limit: number) => calls.submit({ ...request, input: { limit } });
    const first = start(1);
    await entered.promise;
    const second = start(2),
      third = start(3);
    await vi.waitFor(() => expect(second.state).toBe('queued'));
    second.cancel();
    await expect(second.result).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(first.state).toBe('running');
    expect(order).toEqual([1]);
    gate.resolve();
    await Promise.all([first.result, third.result]);
    expect(order).toEqual([1, 3]);
    expect(third.receipt).toBe(3);
    release();
  });
  it('retains a committed receipt after uninstall and refuses to reuse the old approval token', async () => {
    const registry = new OperationRegistry<string>();
    let stop = () => {};
    const done = vi.fn(() => ({ version: 2 }));
    stop = registry.register({
      ...operation(async (_ctx, _input, _signal, job) => {
        const receipt = await job.commit(done);
        stop();
        return receipt;
      }),
      effects: ['edit'],
      plan: () => ({ writes: ['points'], writeSourceIds: ['points'], targetResource: 'points' }),
    });
    const task = registry.bind('owner').submit(request);
    expect(await task.result).toEqual({ version: 2 });
    expect(task.receipt).toEqual({ version: 2 });
    expect(done).toHaveBeenCalledOnce();
    expect(registry.bind('owner').list()).toEqual([]);
  });
});

it('keeps native geometry local in a bounded model-facing summary', async () => {
  const registry = new OperationRegistry<string>();
  const coordinates = [
    { featureIds: Uint32Array.of(2, 9), shapes: { xx: Float64Array.of(18, 22) } },
  ];
  registry.register(operation(() => ({ layers: coordinates, secrets: 'sensitive' })));
  const result = await invokeAgentTool(registry.bind('planner'), request);
  expect(result.value).toEqual({ layers: coordinates, secrets: 'sensitive' });
  expect(result.content).toEqual({ kind: 'dataset', layerCount: 1, layers: [{ features: 2 }] });
  expect(JSON.stringify(result.content)).not.toContain('sensitive');
});
it.each([null, 'unknown', {}, false, Symbol('opaque')])(
  'does not inspect unknown layer elements or invoke user code',
  (item) => {
    const hostile = vi.fn(() => 2);
    expect(summarizeOperationResult({ layers: [item, { featureIds: { size: hostile } }] })).toEqual(
      {
        kind: 'dataset',
        layerCount: 2,
        layers: [{}, {}],
      },
    );
    expect(hostile).not.toHaveBeenCalled();
  },
);
it('pins boolean flags and identity literals in operation snapshots and command validation', () => {
  const registry = new OperationRegistry<string>();
  const schema = {
    anyOf: [
      { type: 'boolean', enum: [false] },
      { type: 'object', properties: { strict: { type: 'boolean' } } },
    ],
  };
  registry.register({ ...operation(() => true), schema, version: 3 });
  expect(() => parseAgentRequest({ ...request, version: 0 })).toThrow();
  const description = describeAgentTools(registry.bind('test'))[0];
  expect(description.version).toBe(3);
  expect(description.inputSchema.properties.input).toEqual(schema);
  expect(description.inputSchema.properties.id).toEqual({ enum: ['gis.inspect'] });
  expect(description.inputSchema.properties.version).toEqual({ enum: [3] });
});
