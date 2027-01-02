import { defineComponent } from 'cordis';
import { createScope, leaseInstalled } from '../composition/scope';
import { describe, expect, it, vi } from 'vitest';
import {
  composePresets,
  type Context,
  createRuntime,
  publish,
  removePlugin,
  replacePlugin,
} from './runtime';

describe('explicit runtime composition', () => {
  it('creates an empty context with no default plugins or services', async () => {
    const runtime = createRuntime();
    await runtime.ready;
    expect([...runtime.ctx.registry.values()]).toHaveLength(0);
    expect(runtime.services.list()).toEqual([]);
    await runtime.dispose();
  });

  it('identifies each configured install and keeps caller-owned values alive', async () => {
    const effects = new Set<string>();
    const configured = (_ctx: Context, { key }: { key: string }) => {
      effects.add(key);
      return () => {
        effects.delete(key);
      };
    };
    const runtime = createRuntime();
    const one = runtime.use([configured, { key: 'first' }]);
    const two = runtime.use([configured, { key: 'second' }]);
    await Promise.all([one.ready, two.ready]);
    expect(one.id).not.toBe(two.id);
    expect([...effects]).toEqual(['first', 'second']);
    await one.dispose();
    await one.dispose();
    expect([...effects]).toEqual(['second']);
    await runtime.dispose();
    expect(effects.size).toBe(0);
  });

  it('isolates a failed dynamic install and rolls back all its effects', async () => {
    const unsubscribe = vi.fn();
    const root = createRuntime({
      plugins: [
        (ctx) => {
          ctx.provide('privateStore', {});
        },
      ],
    });
    await root.ready;
    const broken = root.use((ctx) => {
      ctx.effect(() => unsubscribe);
      throw new Error('bad config');
    });
    await expect(broken.ready).rejects.toThrow('bad config');
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(root.ctx.get('privateStore')).toBeDefined();
    await root.dispose();
  });

  it('resolves injected dependencies even when the provider is listed last', async () => {
    const service = { n: 5 };
    const use = vi.fn();
    const runtime = createRuntime({
      plugins: [
        {
          name: 'consumer',
          inject: ['pool'],
          apply(ctx) {
            use(ctx.get('pool'));
          },
        },
        (ctx) => {
          ctx.provide('pool', service);
        },
      ],
    });
    await runtime.ready;
    expect(use).toHaveBeenCalledWith(service);
    await runtime.dispose();
  });

  it('reports missing requirements and rolls back the successful siblings', async () => {
    const dispose = vi.fn();
    const runtime = createRuntime({
      plugins: [
        () => dispose,
        {
          name: 'reader',
          inject: ['catalog'],
          apply() {
            throw new Error('unreachable');
          },
        },
      ],
    });
    await expect(runtime.ready).rejects.toThrow(/runtime.*reader.*catalog/);
    expect(dispose).toHaveBeenCalledOnce();
    await runtime.dispose();
  });

  it('rejects a cycle without invoking either dependent', async () => {
    const root = createRuntime({
      plugins: [
        {
          name: 'reader',
          inject: ['store'],
          apply(ctx) {
            ctx.provide('query', {});
          },
        },
        {
          name: 'writer',
          inject: ['query'],
          apply(ctx) {
            ctx.provide('store', {});
          },
        },
      ],
    });
    await expect(root.ready).rejects.toMatchObject({ code: 'DEPENDENCY_MISSING' });
    await root.dispose();
  });

  it('merges without mutating the original and selects the exact installation', () => {
    const worker = (_ctx: Context, _config: { workers: number }) => {};
    const a = [worker, { workers: 2 }] as const;
    const b = [worker, { workers: 3 }] as const;
    const preset = composePresets({ runtime: [a] }, { runtime: [b], workspace: [worker] });
    expect(Object.isFrozen(preset.runtime)).toBe(true);
    expect(() => removePlugin(preset, worker, 'runtime')).toThrow(/ambiguous/);
    expect(() => removePlugin(preset, a, 'workspace')).toThrow(/missing/);
    expect(removePlugin(preset, b).runtime).toEqual([a]);
    const other = () => {};
    expect(replacePlugin(preset, worker, other, 'workspace').workspace).toEqual([other]);
    expect(preset.runtime).toEqual([a, b]);
    expect(preset.workspace).toEqual([worker]);
  });
});

it('waits for every transition in an asynchronous host, renderer and navigation chain', async () => {
  const stages: string[] = [];
  const root = createRuntime({
    plugins: [
      {
        name: 'navigation',
        inject: ['renderer'],
        apply() {
          stages.push('navigating');
        },
      },
      defineComponent({
        name: 'render',
        inject: ['view'],
        async apply(ctx) {
          await Promise.resolve();
          await Promise.resolve();
          ctx.provide('renderer', {});
          stages.push('rendered');
        },
      }),
      async (ctx) => {
        await Promise.resolve();
        ctx.provide('view', {});
        stages.push('host');
      },
    ],
  });
  await root.ready;
  expect(stages).toEqual(['host', 'rendered', 'navigating']);
  await root.dispose();
});

it('surfaces the original asynchronous transitive setup error and releases the host', async () => {
  const release = vi.fn();
  const root = createRuntime({
    plugins: [
      defineComponent({
        name: 'dependent',
        inject: ['view'],
        async apply() {
          await Promise.resolve();
          throw new Error('renderer failed to mount');
        },
      }),
      async (ctx) => {
        await Promise.resolve();
        ctx.provide('view', {});
        return release;
      },
    ],
  });
  await expect(root.ready).rejects.toThrow(/renderer failed to mount/);
  expect(release).toHaveBeenCalledOnce();
  await root.dispose();
});

it('keeps mutable options local when the same plan is assembled twice', async () => {
  const options = { ports: { names: ['one'] } };
  const component = (_: Context, config: typeof options) => {
    config.ports.names.push('child');
  };
  const initial = [[component, options]] as const;
  const first = createRuntime({ plugins: initial });
  const second = createRuntime({ plugins: initial });
  await Promise.all([first.ready, second.ready]);
  expect(options.ports.names).toEqual(['one']);
  await Promise.all([first.dispose(), second.dispose()]);
});

it('pins one configured install and each nested provider until the last borrower releases', async () => {
  const runtime = createRuntime();
  await runtime.ready;
  const configured = (_ctx: Context, _config: { name: string }) => {};
  const config = { name: 'chosen' };
  const selected = runtime.use([configured, config]);
  const other = runtime.use([configured, { name: 'other' }]);
  const nested = runtime.use((ctx) => {
    ctx.use((child) => {
      child.provide('nestedLease', {});
    });
  });
  await Promise.all([selected.ready, other.ready, nested.ready]);
  expect(() => leaseInstalled(runtime, [[configured, { name: 'chosen' }]])).toThrow(
    expect.objectContaining({ code: 'DEPENDENCY_MISSING' }),
  );
  expect(() => leaseInstalled(runtime, [configured], ['missingKey'])).toThrow(
    expect.objectContaining({ code: 'DEPENDENCY_MISSING' }),
  );
  const first = leaseInstalled(runtime, [[configured, config]], ['nestedLease']);
  const second = leaseInstalled(runtime, [], ['nestedLease']);
  await other.dispose();
  await expect(selected.dispose()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
  first();
  first();
  await selected.dispose();
  await expect(nested.dispose()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
  second();
  await nested.dispose();
  await runtime.dispose();
});
it('tracks readiness, failures and teardown of child installations locally', async () => {
  const runtime = createRuntime();
  await runtime.ready;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const provider = runtime.use((ctx) => {
    ctx.use(async (child) => {
      await gate;
      child.provide('nestedPool', {});
    });
  });
  const ready = vi.fn();
  void provider.ready.then(ready);
  const consumer = runtime.use({ name: 'dependent', inject: ['nestedPool'], apply() {} });
  await Promise.resolve();
  expect(ready).not.toHaveBeenCalled();
  open();
  await Promise.all([provider.ready, consumer.ready]);
  expect(ready).toHaveBeenCalledTimes(1);
  await expect(provider.dispose()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
  await consumer.dispose();
  await provider.dispose();
  const failed = runtime.use((ctx) => {
    ctx.use(async () => {
      throw new Error('child setup');
    });
  });
  await expect(failed.ready).rejects.toThrow('child setup');
  const broken = runtime.use(() => () => {
    throw new Error('teardown');
  });
  await broken.ready;
  await expect(broken.dispose()).rejects.toThrow('Plugin teardown failed');
  await runtime.dispose();
});
it('isolates typed buffers in configuration while retaining driver identity', async () => {
  class Driver {}
  const config = { points: new Float32Array([9]), driver: new Driver() };
  const plugin = (_ctx: Context, input: typeof config) => {
    expect(input.driver).toBe(config.driver);
    expect(input.points[0]++).toBe(9);
  };
  const runtime = createRuntime({
    plugins: [
      [plugin, config],
      [plugin, config],
    ],
  });
  await runtime.ready;
  expect(config.points[0]).toBe(9);
  await runtime.dispose();
});

declare module '../contracts' {
  interface RuntimeServices {
    'runtime.test.startup': { read(): number };
  }
}

it('withholds a parent service and rolls it back after a nested setup failure with a provisional consumer', async () => {
  const runtime = createRuntime();
  await runtime.ready;
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const loading = new Promise<void>((resolve) => {
    started = resolve;
  });
  const plugin = runtime.use((ctx) => {
    publish(ctx, 'runtime.test.startup', { read: () => 42 });
    ctx.use(async () => {
      started();
      await gate;
      throw new Error('nested failure');
    });
  });
  await loading;
  const user = runtime.use({ name: 'temporary', inject: ['runtime.test.startup'], apply() {} });
  const outcome = user.ready.catch(() => {});
  expect(runtime.services.has('runtime.test.startup')).toBe(false);
  release();
  await expect(plugin.ready).rejects.toThrow('nested failure');
  await outcome;
  expect(runtime.services.has('runtime.test.startup')).toBe(false);
  await runtime.dispose();
});
it('waits for initial registration under a deferred parent and retains late setup errors', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const parent = createRuntime({
    plugins: [
      async () => {
        await gate;
      },
    ],
  });
  const child = createScope({
    kind: 'workspace',
    parents: [parent],
    plugins: [
      (ctx) => {
        ctx.provide('viewPool', {});
      },
    ],
  });
  const use = vi.fn();
  const handle = child.use({
    name: 'borrowedView',
    inject: ['viewPool'],
    apply() {
      use();
    },
  });
  release();
  await Promise.all([child.ready, handle.ready]);
  expect(use).toHaveBeenCalledOnce();
  await child.dispose();
  const failed = createScope({
    kind: 'workspace',
    parents: [parent],
    plugins: [
      {
        name: 'late',
        inject: ['viewPool'],
        apply() {
          throw new Error('late activation');
        },
      },
      async (ctx) => {
        await Promise.resolve();
        ctx.provide('viewPool', {});
      },
    ],
  });
  await expect(failed.ready).rejects.toThrow('late activation');
  await parent.dispose();
});
