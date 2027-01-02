import { expect, it, vi } from 'vitest';
import { type Context, createRuntime, publish } from '../../../src/runtime/sdk/runtime';

declare module '../../../src/runtime/contracts' {
  interface RuntimeServices {
    'test.pool': { current(): number };
    'test.named': {
      readonly nested: { read(): number };
      readonly value: number;
      current(): number;
      self(): object;
    };
  }
}

it('blocks unloading a service with an injected consumer until the lease is released', async () => {
  const runtime = createRuntime();
  await runtime.ready;
  const provider = runtime.use((ctx) => {
    ctx.provide('pool', {});
  });
  await provider.ready;
  const release = vi.fn();
  const consumer = runtime.use({
    name: 'lease',
    inject: ['pool'],
    apply() {
      return release;
    },
  });
  await consumer.ready;
  await expect(provider.dispose()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
  expect(release).not.toHaveBeenCalled();
  await consumer.dispose();
  expect(release).toHaveBeenCalledOnce();
  await provider.dispose();
  await runtime.dispose();
});

it('keeps public handles intact when a Cordis subtree publishes a private service under the same name', async () => {
  const runtime = createRuntime({
    plugins: [
      (ctx) => {
        publish(ctx, 'test.pool', { current: () => 7 });
      },
    ],
  });
  await runtime.ready;
  try {
    const api = runtime.services.require('test.pool');
    const child = runtime.use((ctx) => {
      publish(ctx.isolate('test.pool'), 'test.pool', { current: () => 9 });
    });
    await child.ready;
    expect(api.current()).toBe(7);
    expect(runtime.services.list().filter((key) => key === 'test.pool')).toEqual(['test.pool']);
    await child.dispose();
    expect(runtime.services.require('test.pool')).toBe(api);
  } finally {
    await runtime.dispose();
  }
});

it('binds stable methods, evaluates getters once per read and retires fluent handles at unload', async () => {
  class Named {
    #value = 2;
    nested = { read: () => this.#value };
    get value() {
      return ++this.#value;
    }
    current() {
      return this.#value;
    }
    self() {
      return this;
    }
  }
  const runtime = createRuntime();
  await runtime.ready;
  try {
    const use = () =>
      runtime.use((ctx) => {
        publish(ctx, 'test.named', Object.freeze(new Named()));
      });
    const handle = use();
    await handle.ready;
    const api = runtime.services.require('test.named');
    const current = api.current;
    const nested = api.nested.read;
    expect(nested()).toBe(2);
    expect(current()).toBe(2);
    expect(api.current).toBe(current);
    expect(api.value).toBe(3);
    expect(api.self()).toBe(api);
    expect(api.valueOf()).toBe(api);
    await handle.dispose();
    await use().ready;
    expect(() => current()).toThrow(expect.objectContaining({ code: 'SERVICE_DISPOSED' }));
    expect(() => nested()).toThrow(expect.objectContaining({ code: 'SERVICE_DISPOSED' }));
    expect(() => api.value).toThrow(expect.objectContaining({ code: 'SERVICE_DISPOSED' }));
    expect(runtime.services.require('test.named').current()).toBe(2);
  } finally {
    await runtime.dispose();
  }
});

it('isolates handle readiness from other dynamic installs and stops work on early disposal', async () => {
  const runtime = createRuntime();
  await runtime.ready;
  const { promise: gate, resolve: finish } = Promise.withResolvers<void>();
  const { promise: begin, resolve: started } = Promise.withResolvers<void>();
  const cleanup = vi.fn();
  const late = runtime.use(async () => {
    started();
    await gate;
    return cleanup;
  });
  await begin;
  const fast = runtime.use((ctx) => {
    ctx.provide('fast', {});
  });
  await fast.ready;
  const draining = late.dispose();
  await expect(late.ready).rejects.toMatchObject({ code: 'SERVICE_DISPOSED' });
  expect(cleanup).not.toHaveBeenCalled();
  finish();
  await draining;
  expect(cleanup).toHaveBeenCalledOnce();
  expect(runtime.ctx.get('fast')).toBeDefined();
  await runtime.dispose();
});

it('rejects a duplicate provider, preserves the original, and guards frozen handles', async () => {
  const plugin = (ctx: Context, n: number) => {
    publish(ctx, 'test.pool', Object.freeze({ current: () => n }));
  };
  const runtime = createRuntime({ plugins: [[plugin, 7]] });
  await runtime.ready;
  const original = runtime.services.require('test.pool');
  const duplicate = runtime.use([plugin, 9]);
  await expect(duplicate.ready).rejects.toThrow(/test.pool/);
  expect(original.current()).toBe(7);
  const current = original.current;
  await runtime.dispose();
  expect(() => current()).toThrow(expect.objectContaining({ code: 'SERVICE_DISPOSED' }));
});

it('releases the other effects after errors and reports the failed cleanup', async () => {
  const release = vi.fn();
  const runtime = createRuntime({
    plugins: [
      () => () => {
        throw new Error('failed cleanup');
      },
      () => release,
    ],
  });
  await runtime.ready;
  await expect(runtime.dispose()).rejects.toBeInstanceOf(AggregateError);
  expect(release).toHaveBeenCalledOnce();
});

it('preserves both the original activation error and a failed rollback', async () => {
  const teardown = new Error('failed cleanup');
  const release = vi.fn(() => {
    throw teardown;
  });
  const runtime = createRuntime({
    plugins: [() => release, { name: 'missing-dependency', inject: ['missingHost'], apply() {} }],
  });
  await expect(runtime.ready).rejects.toMatchObject({
    cause: expect.objectContaining({ code: 'DEPENDENCY_MISSING' }),
    errors: [
      expect.objectContaining({ code: 'DEPENDENCY_MISSING' }),
      expect.objectContaining({ errors: [expect.objectContaining({ errors: [teardown] })] }),
    ],
  });
  await expect(runtime.dispose()).rejects.toThrow(/teardown/);
  expect(release).toHaveBeenCalledOnce();
});

it('does not blame a fixed initial plan for a separate invalid use()', async () => {
  const runtime = createRuntime();
  const broken = runtime.use({
    name: 'late',
    inject: ['noSuchService'],
    apply() {
      throw new Error('should be pending');
    },
  });
  await expect(broken.ready).rejects.toThrow(/noSuchService/);
  await runtime.ready;
  await runtime.dispose();
});
