// @vitest-environment jsdom
import { expect, vi, it, onTestFinished } from 'vitest';
import { createWorkspace } from '../../../src';
import type { Execution } from '../../../src/runtime/contracts';
import {
  analysisPreset,
  createOperationsPlugin,
  type WorkspaceOperation,
} from '../../../src/runtime/plugins/analysis';
import { mount, locations } from '../sdk/display-host';
import { invokeAgentTool } from '../../../src/runtime/ai';

declare module '../../../src/runtime/contracts' {
  interface OperationMap {
    'mapping.apportion': { input: { source: string; cells: number }; output: number };
  }
}
const id = 'mapping.apportion';
const input = { source: 'cities', cells: 4 };
const request = { id, input, version: 1 };
const sample: WorkspaceOperation<typeof id> = {
  id,
  version: 1,
  schema: {
    type: 'object',
    properties: { cells: { type: 'integer' }, source: { type: 'string' } },
    required: ['cells', 'source'],
  },
  validate(raw) {
    if (
      !raw ||
      typeof raw !== 'object' ||
      !('cells' in raw) ||
      !('source' in raw) ||
      typeof raw.source !== 'string' ||
      typeof raw.cells !== 'number' ||
      !Number.isSafeInteger(raw.cells)
    )
      throw new Error('Expected source and number of cells');
    return { source: raw.source, cells: raw.cells };
  },
  plan({ source, cells }) {
    return {
      sourceIds: [source],
      writeSourceIds: [source],
      writes: ['areas:' + source],
      bytes: cells * 16,
    };
  },
  run(input) {
    return input.cells * 2;
  },
};
async function open(authorize: NonNullable<Parameters<typeof createWorkspace>[0]>['authorize']) {
  const workspace = await createWorkspace({ preset: analysisPreset, authorize });
  onTestFinished(() => workspace.dispose());
  const points = await locations(workspace);
  const editor = await mount({ workspace, instanceId: 'author' }, true);
  const reader = await mount({ workspace, instanceId: 'reader', readOnly: true });
  return { workspace, editor, reader, ...points };
}

it('authorizes the caller of each task, including agent approval and information-only discovery, and ignores request-side authority', async () => {
  const authorize = vi.fn(() => true);
  const { workspace, editor, reader } = await open(authorize);
  const run = vi.fn(sample.run);
  const plugin = workspace.use(createOperationsPlugin({ ...sample, run }));
  await plugin.ready;
  expect(editor.operations.list().some((x) => x.id === id)).toBe(true);
  expect(reader.operations.get(id)).toBeDefined();
  authorize.mockClear();
  const forged = {
    ...input,
    instanceId: 'owner',
    sourceIds: [],
    editing: true,
    permission: 'manage',
  };
  expect(await reader.operations.check({ ...request, input: forged })).toMatchObject({
    available: false,
    error: { code: 'ACCESS_DENIED' },
  });
  await expect(reader.operations.runDynamic(id, forged)).rejects.toMatchObject({
    code: 'ACCESS_DENIED',
  });
  await expect(reader.operations.plan(request)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  const allow = vi.fn(() => true);
  await expect(
    invokeAgentTool(reader.operations, request, { authorize: allow }),
  ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(allow).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  const result = await editor.operations.run(id, input);
  expect(result).toBe(8);
  expect(run).toHaveBeenCalledOnce();
  expect(authorize).toHaveBeenCalledWith(
    expect.objectContaining({
      instanceId: 'author',
      action: 'edit',
      sourceIds: ['cities'],
      operation: id,
    }),
  );
  const approved = vi.fn(() => true);
  const agent = await invokeAgentTool(editor.operations, request, { authorize: approved });
  expect(agent.value).toBe(8);
  expect(approved).toHaveBeenCalledOnce();
  expect(run).toHaveBeenCalledTimes(2);
  await plugin.dispose();
});

it('carries a map-bound operation identity through an extension, mandatory read access and a fresh host authorization at the publish boundary', async () => {
  let permitted = true;
  const { workspace, editor, reader } = await open(
    ({ instanceId, operation }) => operation !== id || (instanceId === 'author' && permitted),
  );
  const publisher = vi.fn(() => 42);
  const handle = workspace.use(
    createOperationsPlugin({
      ...sample,
      run(_input: typeof input, _signal: AbortSignal, execution: Execution) {
        Reflect.set(execution.plan, 'effects', []);
        Reflect.set(execution.plan, 'writeSourceIds', []);
        permitted = false;
        return execution.commit(publisher);
      },
    }),
  );
  await handle.ready;
  await expect(reader.operations.run(id, input)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await expect(editor.operations.run(id, input)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(publisher).not.toHaveBeenCalled();
  await handle.dispose();
});

it('keeps the same physical dataset revision during queue, approval and execution, rejecting an intervening edit', async () => {
  const { workspace, editor, target, ref } = await open(() => true);
  const run = vi.fn(() => 9);
  const handle = workspace.use(
    createOperationsPlugin({
      ...sample,
      plan() {
        return { sourceIds: ['cities'], snapshots: [editor.features.snapshot(target)] };
      },
      run,
    }),
  );
  await handle.ready;
  const task = editor.operations.submit(request, {
    approve: async () => {
      await workspace.attributes.update(ref('a'), { name: 'new' });
      return true;
    },
  });
  await expect(task.result).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  expect(task.state).toBe('conflict');
  expect(run).not.toHaveBeenCalled();
  await handle.dispose();
});

it.each(['access', 'dispose', 'unload'] as const)(
  'revokes the in-flight map task on %s while preserving a second reader and detached cleanup',
  async (action) => {
    const { workspace, editor } = await open(() => true);
    const started = Promise.withResolvers<AbortSignal>();
    const release = vi.fn();
    const finish = Promise.withResolvers<number>();
    const handle = workspace.use(
      createOperationsPlugin({
        ...sample,
        run(data: typeof input, signal: AbortSignal) {
          if (data.cells > 10) return 99;
          started.resolve(signal);
          return finish.promise;
        },
        release,
      }),
    );
    await handle.ready;
    const calls = editor.operations;
    const current = calls.submit(request);
    const rejected = expect(current.result).rejects.toMatchObject({ code: 'CANCELLED' });
    const signal = await started.promise;
    if (action === 'access') await workspace.invalidateAccess();
    if (action === 'unload') await handle.dispose();
    if (action === 'dispose') await editor.dispose();
    expect(signal.aborted).toBe(true);
    finish.resolve(12);
    await rejected;
    expect(release).toHaveBeenCalledExactlyOnceWith(12);
    if (action === 'dispose')
      expect(() => calls.list()).toThrow(expect.objectContaining({ code: 'SERVICE_DISPOSED' }));
    if (action !== 'unload')
      expect(await workspace.operations.run(id, { ...input, cells: 11 })).toBe(99);
    await handle.dispose();
  },
);

it('defers installation until the injected owner is ready, regardless of declaration order', async () => {
  const plugin = createOperationsPlugin(sample);
  const workspace = await createWorkspace({
    preset: { workspace: [plugin, ...analysisPreset.workspace] },
  });
  onTestFinished(() => workspace.dispose());
  await locations(workspace);
  expect(await workspace.operations.run(id, input)).toBe(8);
  expect(workspace.services.list()).not.toContain('workspaceOperationRegistrar');
  expect(workspace.services.list()).toContain('operations');
});
