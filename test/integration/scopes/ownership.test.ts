import { describe, expect, it, vi } from 'vitest';
import type {
  EmapEvents,
  EmapServices,
  WorkspaceEvents,
  WorkspaceServices,
} from '../../../src/runtime/contracts';
import { bindServices, createScope } from '../../../src/runtime/composition/scope';
import {
  type Context,
  createRuntime,
  emitLocal,
  publish,
  publishFor,
} from '../../../src/runtime/sdk/runtime';

interface Counter {
  next(): number;
}

declare module '../../../src/runtime/contracts' {
  interface WorkspaceServices {
    'scope.counter': Counter;
    'scope.host': Counter;
    'scope.session': { caller(): unknown };
  }
  interface EmapServices {
    'scope.counter': Counter;
  }
  interface EmapEvents {
    'scope.bump': { count: number };
  }
}

function counter(ctx: Context, start: number) {
  let n = start;
  ctx.provide('privateCounter', {
    reset: () => {
      n = 0;
    },
  });
  publish(ctx, 'scope.counter', { next: () => ++n });
}

function gate() {
  let open: () => void = () => {
    throw new Error('Uninitialized gate');
  };
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

describe('native isolated scopes', () => {
  it('keeps sibling maps and workspaces independent even while one is still loading', async () => {
    const root = createRuntime();
    const a = createScope<WorkspaceServices, WorkspaceEvents>({
      kind: 'workspace',
      parents: [root],
      plugins: [[counter, 1]],
    });
    const b = createScope<WorkspaceServices, WorkspaceEvents>({
      kind: 'workspace',
      parents: [root],
      plugins: [[counter, 10]],
    });
    const slow = gate();
    const left = createScope<EmapServices, EmapEvents>({
      kind: 'emap',
      parents: [a],
      plugins: [
        [counter, 100],
        async () => {
          await slow.wait;
        },
      ],
    });
    const right = createScope<EmapServices, EmapEvents>({
      kind: 'emap',
      parents: [a],
      plugins: [[counter, 1000]],
    });
    await Promise.all([b.ready, right.ready]);
    expect(right.services.require('scope.counter').next()).toBe(1001);
    slow.open();
    await left.ready;
    const payload = { count: 3 };
    const listener = vi.fn();
    const once = vi.fn();
    left.on('scope.bump', listener);
    right.once('scope.bump', once);
    emitLocal(right.ctx, 'scope.bump', payload);
    emitLocal(right.ctx, 'scope.bump', payload);
    expect(once).toHaveBeenCalledExactlyOnceWith(payload);
    expect(listener).not.toHaveBeenCalled();
    left.off('scope.bump', listener);
    emitLocal(left.ctx, 'scope.bump', payload);
    expect(listener).not.toHaveBeenCalled();
    expect(a.services.require('scope.counter').next()).toBe(2);
    expect(b.services.require('scope.counter').next()).toBe(11);
    expect(left.services.require('scope.counter').next()).toBe(101);
    expect(left.services.list()).toEqual(['scope.counter']);
    expect(left.ctx.get('privateCounter')).toBeDefined();
    expect(root.ctx.get('privateCounter')).toBeUndefined();
    await expect(a.dispose()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
    await left.dispose();
    expect(right.services.require('scope.counter').next()).toBe(1002);
    await right.dispose();
    await a.dispose();
    expect(b.services.require('scope.counter').next()).toBe(12);
    await b.dispose();
    await root.dispose();
  });

  it('binds one implementation to each caller and invalidates captured methods', async () => {
    const host = { id: 'host' };
    const scope = createScope<WorkspaceServices, WorkspaceEvents>({
      kind: 'workspace',
      caller: host,
      plugins: [
        (ctx) => {
          publish(ctx, 'scope.host', { next: () => 1 });
          publishFor(ctx, 'scope.session', (caller) => ({ caller: () => caller }));
        },
      ],
    });
    await scope.ready;
    let live = true;
    const left = bindServices(scope, { caller: 'left', active: () => live });
    const right = bindServices(scope, { caller: 'right', active: () => true });
    const read = left.require('scope.session').caller;
    expect(read()).toBe('left');
    expect(left.list()).toEqual(['scope.session']);
    expect(scope.services.require('scope.session').caller()).toBe(host);
    expect(right.get('scope.host')).toBeUndefined();
    expect(() => right.require('scope.host')).toThrow(
      expect.objectContaining({ code: 'SERVICE_UNAVAILABLE' }),
    );
    live = false;
    expect(() => read()).toThrow(expect.objectContaining({ code: 'SERVICE_DISPOSED' }));
    expect(right.require('scope.session').caller()).toBe('right');
    await scope.dispose();
    expect(right.list()).toEqual([]);
  });

  it('invalidates previous handles on unload, allows reinstallation and hides private services', async () => {
    const root = createScope<EmapServices, EmapEvents>({ kind: 'emap' });
    await root.ready;
    const first = root.use([counter, 2]);
    await first.ready;
    const old = root.services.require('scope.counter');
    await first.dispose();
    expect(root.services.has('scope.counter')).toBe(false);
    const second = root.use([counter, 8]);
    await second.ready;
    await first.dispose();
    expect(() => old.next()).toThrow(expect.objectContaining({ code: 'SERVICE_DISPOSED' }));
    expect(root.services.require('scope.counter').next()).toBe(9);
    await second.dispose();
    expect(root.services.list()).toEqual([]);
    await root.dispose();
  });

  it('closes during setup, rejects ready immediately, and awaits the late disposer', async () => {
    const begin = gate();
    const finish = gate();
    const done = vi.fn();
    const runtime = createRuntime({
      plugins: [
        async () => {
          begin.open();
          await finish.wait;
          return done;
        },
      ],
    });
    await begin.wait;
    const cleanup = runtime.dispose();
    expect(runtime.dispose()).toBe(cleanup);
    await expect(runtime.ready).rejects.toMatchObject({ code: 'SERVICE_DISPOSED' });
    expect(done).not.toHaveBeenCalled();
    finish.open();
    await cleanup;
    expect(done).toHaveBeenCalledOnce();
  });

  it('leaves borrowed services alive when a child fails', async () => {
    const root = createRuntime({
      plugins: [
        (ctx) => {
          ctx.provide('external', {});
        },
      ],
    });
    const workspace = createScope({
      kind: 'workspace',
      parents: [root],
      plugins: [
        {
          name: 'requires-explicit-bridge',
          inject: ['external'],
          apply() {
            throw new Error('unreachable');
          },
        },
      ],
    });
    await expect(workspace.ready).rejects.toMatchObject({ code: 'DEPENDENCY_MISSING' });
    expect(root.ctx.get('external')).toBeDefined();
    await root.dispose();
  });
});
