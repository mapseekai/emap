import { it, expect, vi } from 'vitest';
import { OperationRegistry } from '../../engine/operations/registry';
import {
  describeAgentTools,
  invokeAgentTool,
  parseAgentRequest,
  summarizeOperationResult,
} from './index';
import type { OperationDefinition } from '../../domain/operations/contract';

const request = { id: 'rows.count', version: 1, input: { count: 3 } };
function example() {
  const run = vi.fn((n: number) => Array.from({ length: n }, () => ({ secret: 'raw attribute' })));
  const validate = (v: unknown) => {
    if (
      !v ||
      typeof v !== 'object' ||
      !('count' in v) ||
      typeof v.count !== 'number' ||
      v.count < 0
    )
      throw new TypeError('Expected count');
    return v.count;
  };
  const operation: OperationDefinition<string, number, unknown> = {
    id: request.id,
    version: 1,
    title: 'Count rows',
    schema: { type: 'object', required: ['count'] },
    validate,
    plan: () => ({ reads: ['native'], sourceIds: ['city'] }),
    run: (_, n) => run(n),
  };
  const registry = new OperationRegistry<string>({ visible: (who) => who === 'owner' });
  const release = registry.register(operation);
  return {
    ops: registry.bind('owner'),
    hidden: registry.bind('guest'),
    operation,
    run,
    release,
    registry,
  };
}

it('publishes scoped versioned tools, and submits one task per accepted request', async () => {
  const { ops, hidden, run, release } = example();
  expect(describeAgentTools(hidden)).toEqual([]);
  expect(describeAgentTools(ops)[0]).toMatchObject({
    name: request.id,
    version: 1,
    inputSchema: { properties: { input: ops.get(request.id)!.schema } },
  });
  const approval = vi.fn(() => true);
  const result = await invokeAgentTool(ops, request, { authorize: approval });
  expect(result.runId).toBeTruthy();
  expect(result.content).toEqual({ kind: 'array', count: 3 });
  expect(JSON.stringify(result.content)).not.toContain('secret');
  expect(result.value).toHaveLength(3);
  expect(run).toHaveBeenCalledOnce();
  expect(approval).toHaveBeenCalledOnce();
  release();
  expect(describeAgentTools(ops)).toEqual([]);
  await expect(invokeAgentTool(ops, request)).rejects.toMatchObject({
    code: 'CAPABILITY_UNAVAILABLE',
  });
});

it('applies explicit host policy to the planned output while retaining workspace authorization', async () => {
  const { ops, run, operation } = example();
  const write = { ...request, output: { mode: 'create' } };
  await expect(invokeAgentTool(ops, write)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(run).not.toHaveBeenCalled();
  const approval = vi.fn(() => true);
  await invokeAgentTool(ops, write, { authorize: approval });
  expect(approval.mock.calls).toHaveLength(1);
  const restricted = new OperationRegistry({ authorize: () => false });
  restricted.register(operation);
  await expect(
    invokeAgentTool(restricted.bind('blocked'), request, { authorize: approval }),
  ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(run).toHaveBeenCalledOnce();
  expect(approval).toHaveBeenCalledOnce();
});

it('pins arguments across async authorization and blocks cancellation or uninstall during approval', async () => {
  const { ops, run, release } = example();
  const args = structuredClone(request);
  await invokeAgentTool(ops, args, {
    authorize(plan, snapshot) {
      args.input.count = 9;
      expect(plan.writes).toEqual([]);
      expect(snapshot.input).toEqual({ count: 3 });
      return true;
    },
  });
  expect(run).toHaveBeenCalledWith(3);
  await expect(
    invokeAgentTool(ops, request, {
      authorize() {
        release();
        return true;
      },
    }),
  ).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(run).toHaveBeenCalledOnce();
});
it('rejects executable, invalid or oversized arguments before consulting the planner', async () => {
  const { ops, run } = example();
  const getter = vi.fn(() => 3);
  const cycle: Record<string, unknown> = {};
  cycle.x = cycle;
  for (const input of [
    Object.defineProperty({}, 'count', { get: getter }),
    new Uint32Array(1),
    [NaN],
    new Array(10),
    cycle,
    () => 4,
    Array(20001).fill(1),
  ]) {
    expect(() => parseAgentRequest({ ...request, input })).toThrow();
  }
  expect(getter).not.toHaveBeenCalled();
  for (const value of [
    { ...request, authorize: true },
    { ...request, version: 0 },
    { ...request, output: { mode: 'replace' } },
    { ...request, output: { mode: 'return', target: {} } },
  ]) {
    await expect(invokeAgentTool(ops, value)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  }
  await expect(invokeAgentTool(ops, { ...request, input: { count: -1 } })).rejects.toMatchObject({
    code: 'INVALID_INPUT',
  });
  await expect(
    invokeAgentTool(ops, request, { signal: AbortSignal.abort() }),
  ).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(run).not.toHaveBeenCalled();
});
it('exposes counts without disclosing coordinates, content strings or field names', () => {
  const data = { layers: [{ featureIds: [0, 'secret'], properties: { secret: 55 } }] };
  expect(summarizeOperationResult(data)).toEqual({
    kind: 'dataset',
    layerCount: 1,
    layers: [{ features: 2 }],
  });
  expect(summarizeOperationResult('private')).toEqual({ kind: 'completed' });
});

it('stops waiting for host consent when the operation lifetime ends', async () => {
  const { ops, run, release } = example();
  let notify!: () => void;
  const prompt = new Promise<void>((resolve) => {
    notify = resolve;
  });
  const result = invokeAgentTool(ops, request, {
    authorize() {
      notify();
      return new Promise<boolean>(() => {});
    },
  });
  await prompt;
  release();
  await expect(result).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(run).not.toHaveBeenCalled();
});
