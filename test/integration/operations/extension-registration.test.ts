import { expect, it, onTestFinished, vi } from 'vitest';
import type { Execution, OutputPolicy } from '../../../src/runtime/contracts';
import { createWorkspace } from '../../../src';
import {
  analysisPreset,
  createOperationsPlugin,
  type WorkspaceOperation,
} from '../../../src/runtime/plugins/analysis';
import { describeAgentTools, invokeAgentTool } from '../../../src/runtime/ai';

declare module '../../../src/runtime/contracts' {
  interface OperationMap {
    'mapping.sum': { input: { value: number }; output: number };
    'mapping.label': { input: string; output: string };
  }
}
const sum: WorkspaceOperation<'mapping.sum'> = {
  id: 'mapping.sum',
  version: 1,
  title: 'Survey sum',
  schema: { type: 'object', properties: { value: { type: 'integer' } }, required: ['value'] },
  validate(input) {
    if (
      !input ||
      typeof input !== 'object' ||
      !('value' in input) ||
      typeof input.value !== 'number' ||
      !Number.isSafeInteger(input.value)
    )
      throw new Error('Expected integer value');
    return { value: input.value };
  },
  plan() {
    return { reads: ['scores'], bytes: 3 };
  },
  run(input) {
    return input.value + 1;
  },
};
const label: WorkspaceOperation<'mapping.label'> = {
  id: 'mapping.label',
  version: 1,
  validate(value) {
    if (typeof value !== 'string') throw Error('Expected name');
    return value;
  },
  plan() {
    return { reads: ['labels'] };
  },
  run(name) {
    return name.toUpperCase();
  },
};
async function open() {
  const w = await createWorkspace({ preset: analysisPreset });
  onTestFinished(() => w.dispose());
  return w;
}
it('binds an augmented operation ID to the existing SDK, dynamic dispatch and agent without exposing registration on a returned service', async () => {
  const w = await open();
  const service = w.operations;
  const calls = vi.fn((input: { value: number }) => input.value + 4);
  const handle = w.use(createOperationsPlugin({ ...sum, run: calls }, label));
  await handle.ready;
  expect(w.services.has('operations')).toBe(true);
  expect(service).toBe(w.operations);
  expect(service).not.toHaveProperty('register');
  expect(service).not.toHaveProperty('registerMany');
  expect(service.search('Survey sum')).toHaveLength(1);
  expect(service.get(sum.id)).toMatchObject({ version: 1, title: sum.title });
  expect(describeAgentTools(service).find((tool) => tool.name === sum.id)).toMatchObject({
    inputSchema: { properties: { input: sum.schema } },
  });
  const args = { id: sum.id, version: 1, input: { value: 8 } };
  const typed: number = await service.run('mapping.sum', { value: 8 });
  expect(typed).toBe(12);
  expect(await service.runDynamic('mapping.sum', { value: 8 })).toBe(12);
  expect(await service.execute(args)).toBe(12);
  expect(await service.submit(args).result).toBe(12);
  expect((await invokeAgentTool(service, args)).value).toEqual(12);
  expect(calls).toHaveBeenCalledTimes(5);
  expect((await service.plan(args)).reads).toContain('scores');
  expect((await service.check(args)).available).toBe(true);
  expect(calls).toHaveBeenCalledTimes(5);
  const tag: string = await service.run('mapping.label', 'north');
  expect(tag).toBe('NORTH');
  await handle.dispose();
  expect(service.get(sum.id)).toBeUndefined();
  expect(service.get(label.id)).toBeUndefined();
  expect(service.get('fields.rename')).toBeDefined();
  await expect(service.run('mapping.sum', { value: 2 })).rejects.toMatchObject({
    code: 'CAPABILITY_UNAVAILABLE',
  });
});
it('does not load an analysis preset implicitly when the host lacks the operation owner', async () => {
  const w = await createWorkspace();
  onTestFinished(() => w.dispose());
  const handle = w.use(createOperationsPlugin(sum));
  await expect(handle.ready).rejects.toMatchObject({ code: 'DEPENDENCY_MISSING' });
  expect(w.services.has('operations')).toBe(false);
  expect(w.services.has('features')).toBe(true);
});
it('rejects registration in the wrong scope instead of mutating another workspace', async () => {
  const w = await open();
  const component = createOperationsPlugin(sum);
  const installed = w.runtime.use(component);
  await expect(installed.ready).rejects.toMatchObject({ code: 'DEPENDENCY_MISSING' });
  expect(w.operations.get(sum.id)).toBeUndefined();
});
it.each(['batch', 'other', 'builtin', 'version'] as const)(
  'rolls a whole registration back on a duplicate within %s without changing unrelated descriptors or providers',
  async (mode) => {
    const w = await open();
    const existing = mode === 'batch' ? undefined : w.use(createOperationsPlugin(sum));
    await existing?.ready;
    const original = w.operations.list();
    const collision =
      mode === 'builtin'
        ? {
            id: 'features.range' as const,
            version: 1,
            validate() {
              throw Error('invalid');
            },
            plan() {
              return {};
            },
            run() {
              return [];
            },
          }
        : mode === 'version'
          ? { ...sum, version: 2 }
          : mode === 'batch'
            ? label
            : sum;
    const handle = w.use(createOperationsPlugin(label, collision));
    await expect(handle.ready).rejects.toThrow();
    expect(w.operations.list()).toEqual(original);
    expect(w.operations.get(label.id)).toBeUndefined();
    if (existing) expect(await w.operations.run('mapping.sum', { value: 2 })).toBe(3);
    await existing?.dispose();
    const retry = w.use(createOperationsPlugin(label));
    await retry.ready;
    expect(await w.operations.run('mapping.label', 'live')).toBe('LIVE');
    await retry.dispose();
  },
);
it('scopes each contribution by workspace and by attachment, even after reinstallation and late releases', async () => {
  const left = await open(),
    right = await open();
  const plugin = createOperationsPlugin(sum);
  const a = left.use(plugin),
    b = right.use(plugin),
    sibling = left.use(createOperationsPlugin(label));
  await Promise.all([a.ready, b.ready, sibling.ready]);
  await a.dispose();
  expect(left.operations.get(sum.id)).toBeUndefined();
  expect(await right.operations.run('mapping.sum', { value: 2 })).toBe(3);
  expect(await left.operations.run('mapping.label', 'a')).toBe('A');
  const next = left.use(plugin);
  await next.ready;
  await a.dispose();
  expect(await left.operations.run('mapping.sum', { value: 20 })).toBe(21);
  await b.dispose();
  expect(right.operations.get(sum.id)).toBeUndefined();
  expect(left.operations.get(sum.id)).toBeDefined();
  await next.dispose();
  await sibling.dispose();
});

it('infers each argument type in an inline heterogeneous registration from its own ID', async () => {
  const w = await open();
  const install = w.use(
    createOperationsPlugin(
      {
        id: 'mapping.sum',
        version: 1,
        validate(value) {
          return sum.validate(value);
        },
        plan(input) {
          return { bytes: input.value + 3 };
        },
        run(input, signal, execution) {
          signal.throwIfAborted();
          expect(execution.plan.bytes).toBe(6);
          return input.value + 2;
        },
      },
      {
        id: 'mapping.label',
        version: 1,
        validate(value) {
          return label.validate(value);
        },
        plan(value) {
          return { reads: [value.toLowerCase()] };
        },
        run(value) {
          return value.toUpperCase();
        },
      },
    ),
  );
  await install.ready;
  const result: number = await w.operations.run('mapping.sum', { value: 3 });
  const status: string = await w.operations.run('mapping.label', 'ok');
  expect(result).toBe(5);
  expect(status).toBe('OK');
  await install.dispose();
});

it.each(['plan', 'approve', 'run'] as const)(
  'aborts its own %s job on detach, even if unloading is followed by immediate registration of the same key',
  async (stage) => {
    const w = await open();
    const gate = Promise.withResolvers<void>();
    const seen = Promise.withResolvers<void>();
    const publish = vi.fn(() => -1);
    const hold = async () => {
      seen.resolve();
      await gate.promise;
    };
    const plugin = w.use(
      createOperationsPlugin({
        ...sum,
        async plan() {
          if (stage === 'plan') await hold();
          return { writes: ['custom-counter'] };
        },
        async run(_input: { value: number }, _signal: AbortSignal, execution: Execution) {
          if (stage === 'run') await hold();
          return execution.commit(publish);
        },
      }),
    );
    await plugin.ready;
    const task = w.operations.submit(
      { id: sum.id, input: { value: 9 } },
      {
        approve: async () => {
          if (stage === 'approve') await hold();
          return true;
        },
      },
    );
    const cancelled = expect(task.result).rejects.toMatchObject({ code: 'CANCELLED' });
    await seen.promise;
    await plugin.dispose();
    const again = w.use(createOperationsPlugin(sum));
    await again.ready;
    if (stage !== 'run') await cancelled;
    gate.resolve();
    await cancelled;
    expect(task.state).toBe('cancelled');
    expect(task.receipt).toBeUndefined();
    expect(publish).not.toHaveBeenCalled();
    expect(await w.operations.run(sum.id, { value: 12 })).toBe(13);
    await again.dispose();
  },
);

it('aborts the executing signal synchronously, releases a blocked queue reservation, and disposes late values once', async () => {
  const w = await open();
  const hold = Promise.withResolvers<number>();
  const entered = Promise.withResolvers<AbortSignal>();
  const release = vi.fn();
  const run = vi.fn((_input: { value: number }, signal: AbortSignal) => {
    entered.resolve(signal);
    return hold.promise;
  });
  const handle = w.use(
    createOperationsPlugin({ ...sum, plan: () => ({ writes: ['record:4'] }), run, release }),
  );
  await handle.ready;
  const first = w.operations.submit({ id: sum.id, input: { value: 1 } });
  const signal = await entered.promise;
  const second = w.operations.submit({ id: sum.id, input: { value: 2 } });
  const lost = expect(first.result).rejects.toMatchObject({ code: 'CANCELLED' });
  const queued = expect(second.result).rejects.toMatchObject({ code: 'CANCELLED' });
  await vi.waitFor(() => expect(second.state).toBe('queued'));
  await handle.dispose();
  expect(signal.aborted).toBe(true);
  await queued;
  hold.resolve(111);
  await lost;
  expect(run).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledExactlyOnceWith(111);
});

it('binds each published method to its definition, takes a private plan and presents only the documented arguments', async () => {
  const w = await open();
  const reads: string[] = [];
  const plugin = {
    ...sum,
    validate(...args: [unknown]) {
      expect(this).toBe(plugin);
      expect(args).toHaveLength(1);
      return sum.validate(args[0]);
    },
    plan(...args: [{ value: number }, OutputPolicy]) {
      expect(this).toBe(plugin);
      expect(args).toHaveLength(2);
      return { reads };
    },
    run(...args: [{ value: number }, AbortSignal, Execution]) {
      const [input, signal, execution] = args;
      expect(this).toBe(plugin);
      expect(args).toHaveLength(3);
      expect(input).toEqual({ value: 5 });
      expect(Object.keys(signal)).not.toContain('caller');
      expect(Object.keys(execution).sort()).toEqual(['commit', 'plan', 'runId']);
      expect(execution.plan).not.toHaveProperty('catalog');
      expect(execution.plan).not.toHaveProperty('access');
      Reflect.set(execution.plan, 'sourceIds', ['private']);
      Reflect.set(execution.plan, 'effects', ['manage']);
      return input.value;
    },
  };
  const handle = w.use(createOperationsPlugin(plugin));
  await handle.ready;
  const result = await w.operations.runDynamic(sum.id, {
    value: 5,
    instanceId: 'host',
    context: { catalog: null },
  });
  expect(result).toBe(5);
  await handle.dispose();
});

it('keeps a published receipt when unregistering after commit and never invokes a second publish callback', async () => {
  const w = await open();
  const publish = vi.fn(() => 17),
    release = vi.fn(),
    notify = Promise.withResolvers<void>(),
    receipt = Promise.withResolvers<void>();
  const plugin = w.use(
    createOperationsPlugin({
      ...sum,
      release,
      async run(_data: { value: number }, _signal: AbortSignal, execution: Execution) {
        await execution.commit(publish);
        receipt.resolve();
        await notify.promise;
        return execution.commit(publish);
      },
    }),
  );
  await plugin.ready;
  const task = w.operations.submit({ id: sum.id, input: { value: 7 } });
  await receipt.promise;
  expect(task.receipt).toBe(17);
  await plugin.dispose();
  notify.resolve();
  await expect(task.result).resolves.toBe(17);
  expect(task.state).toBe('completed');
  expect(publish).toHaveBeenCalledOnce();
  expect(release).not.toHaveBeenCalled();
});

it('leases the real analysis owner while an extension is installed and reloads the group against the replacement owner', async () => {
  const { analysisPlugin } = await import('../../../src/runtime/plugins/analysis');
  const workspace = await createWorkspace({
    preset: { workspace: analysisPreset.workspace.filter((entry) => entry !== analysisPlugin) },
  });
  onTestFinished(() => workspace.dispose());
  const owner = workspace.use(analysisPlugin);
  await owner.ready;
  const visible = workspace.operations;
  const extra = workspace.use(createOperationsPlugin(sum));
  await extra.ready;
  expect(await visible.run(sum.id, { value: 9 })).toBe(10);
  await expect(owner.dispose()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
  expect(await visible.run(sum.id, { value: 11 })).toBe(12);
  await extra.dispose();
  await owner.dispose();
  expect(workspace.services.has('operations')).toBe(false);
  expect(() => visible.list()).toThrow(expect.objectContaining({ code: 'SERVICE_DISPOSED' }));
  const replacement = workspace.use(analysisPlugin);
  await replacement.ready;
  expect(workspace.operations.get(sum.id)).toBeUndefined();
  const replacementExtra = workspace.use(createOperationsPlugin(sum));
  await replacementExtra.ready;
  expect(await workspace.operations.run(sum.id, { value: 9 })).toBe(10);
  await replacementExtra.dispose();
  expect(workspace.operations.get(sum.id)).toBeUndefined();
  expect(workspace.operations.get('features.range')).toBeDefined();
  await replacement.dispose();
});

it('rejects a reused component identity as well as an independently constructed plugin with an owned key', async () => {
  const w = await open();
  const group = createOperationsPlugin(sum);
  const owner = w.use(group);
  await owner.ready;
  const duplicate = w.use(group);
  await expect(duplicate.ready).rejects.toThrow();
  expect(await w.operations.run(sum.id, { value: 0 })).toBe(1);
  await owner.dispose();
  expect(w.operations.get(sum.id)).toBeUndefined();
});

it('revokes an extension during an outstanding host permission check before the approval hook can observe a stale request', async () => {
  const blocked = Promise.withResolvers<boolean>();
  const inside = Promise.withResolvers<void>();
  const w = await createWorkspace({
    preset: analysisPreset,
    authorize: ({ operation }) => {
      if (operation !== sum.id) return true;
      inside.resolve();
      return blocked.promise;
    },
  });
  onTestFinished(() => w.dispose());
  const approval = vi.fn(() => true),
    run = vi.fn(() => 1);
  const plugin = w.use(createOperationsPlugin({ ...sum, run }));
  await plugin.ready;
  const task = w.operations.submit({ id: sum.id, input: { value: 0 } }, { approve: approval });
  const cancelled = expect(task.result).rejects.toMatchObject({ code: 'CANCELLED' });
  await inside.promise;
  await plugin.dispose();
  await cancelled;
  expect(task.state).toBe('cancelled');
  blocked.resolve(true);
  await Promise.resolve();
  await Promise.resolve();
  expect(approval).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it('makes malformed definitions fail as an atomic group and keeps a malformed request off the scheduler', async () => {
  const w = await open();
  const original = w.operations.list();
  const bad = w.use(createOperationsPlugin(label, { ...sum, version: 0 }));
  await expect(bad.ready).rejects.toThrow();
  expect(w.operations.list()).toEqual(original);
  const plan = vi.fn(() => ({ reads: ['x'] }));
  const run = vi.fn(() => 0);
  const valid = w.use(createOperationsPlugin({ ...sum, plan, run }));
  await valid.ready;
  for (const input of [null, {}, 1, '2', { value: 1.3 }, { value: NaN }, undefined]) {
    await expect(w.operations.execute({ id: sum.id, input })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    const check = await w.operations.check({ id: sum.id, input });
    expect(check.available).toBe(false);
  }
  expect(plan).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  await valid.dispose();
});

it('does not trust input or contribution fields as new plan effects, budget, actor, or output target authority', async () => {
  const w = await open();
  const run = vi.fn(() => 1);
  const plugin = w.use(
    createOperationsPlugin({
      ...sum,
      effects: [],
      plan() {
        return {
          reads: ['public'],
          writes: ['custom:count'],
          writeSourceIds: [],
          effects: [],
          bytes: Number.MAX_SAFE_INTEGER,
        };
      },
      run,
    }),
  );
  await plugin.ready;
  await expect(
    w.operations.runDynamic(sum.id, { value: 9, writes: [], bytes: 0 }),
  ).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
  expect(run).not.toHaveBeenCalled();
  await plugin.dispose();
});

it('allows a single owner to provide multiple versions and rejects other owners attempting to replace its default', async () => {
  const w = await open();
  const group = w.use(createOperationsPlugin(sum, { ...sum, version: 2, run: () => 99 }));
  await group.ready;
  expect(await w.operations.run(sum.id, { value: 3 })).toBe(99);
  expect(await w.operations.execute({ id: sum.id, version: 1, input: { value: 1 } })).toBe(2);
  const duplicate = w.use(createOperationsPlugin({ ...sum, version: 3 }));
  await expect(duplicate.ready).rejects.toThrow();
  expect(w.operations.get(sum.id)?.version).toBe(2);
  await group.dispose();
  expect(w.operations.get(sum.id, 1)).toBeUndefined();
  expect(w.operations.get(sum.id, 2)).toBeUndefined();
});

it('never admits a request after the validating plugin retires while its host gate is being rechecked', async () => {
  const gate = Promise.withResolvers<boolean>();
  const entered = Promise.withResolvers<void>();
  let hits = 0;
  const w = await createWorkspace({
    preset: analysisPreset,
    authorize: ({ operation }) => {
      if (operation !== sum.id || ++hits === 1) return true;
      entered.resolve();
      return gate.promise;
    },
  });
  onTestFinished(() => w.dispose());
  const run = vi.fn(() => 1);
  const plugin = w.use(createOperationsPlugin({ ...sum, run }));
  await plugin.ready;
  const task = w.operations.submit({ id: sum.id, input: { value: 1 } });
  const stopped = expect(task.result).rejects.toMatchObject({ code: 'CANCELLED' });
  await entered.promise;
  await plugin.dispose();
  await stopped;
  gate.resolve(true);
  await Promise.resolve();
  expect(run).not.toHaveBeenCalled();
});

it('settles an uninstalled task even when its operation ignores the signal, disposing the detached output once it finally arrives', async () => {
  const w = await open();
  const late = Promise.withResolvers<number>(),
    entered = Promise.withResolvers<void>(),
    released = Promise.withResolvers<number>();
  const cleanup = vi.fn((value: number) => released.resolve(value));
  const plugin = w.use(
    createOperationsPlugin({
      ...sum,
      run() {
        entered.resolve();
        return late.promise;
      },
      release: cleanup,
    }),
  );
  await plugin.ready;
  const task = w.operations.submit({ id: sum.id, input: { value: 4 } });
  const cancelled = expect(task.result).rejects.toMatchObject({ code: 'CANCELLED' });
  await entered.promise;
  await plugin.dispose();
  await cancelled;
  expect(task.state).toBe('cancelled');
  expect(task.receipt).toBeUndefined();
  expect(cleanup).not.toHaveBeenCalled();
  late.resolve(47);
  expect(await released.promise).toBe(47);
  expect(cleanup).toHaveBeenCalledExactlyOnceWith(47);
});
