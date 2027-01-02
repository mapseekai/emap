import { expect, it, vi } from 'vitest';
import { EmapError } from '../../shared/emap-error';
import type { OperationDefinition, OperationRequest } from '../../domain/operations/contract';
import { OperationRegistry } from './registry';
import { ComputeMemory } from '../compute/memory';

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}
type Identity = 'reader' | 'writer';
const name = 'attributes.update';
const request = { id: name, input: 'a' };
const base: OperationDefinition<Identity, string, string> = {
  id: name,
  version: 1,
  title: 'Update rows',
  validate(input) {
    if (typeof input !== 'string')
      throw new EmapError('INVALID_INPUT', 'Expected a source', { path: 'input' });
    return input;
  },
  plan(input) {
    return { reads: ['shared'], targetResource: 'data:' + input, sourceIds: [input] };
  },
  run(_, input) {
    return input;
  },
};

it('shares typed and dynamic validation, versions and scoped discovery, and revokes registrations by token', async () => {
  const registry = new OperationRegistry<Identity>({ visible: (who) => who === 'writer' });
  const remove = registry.register(base);
  const next = registry.register({ ...base, version: 2, run: () => 'next' });
  const reader = registry.bind('reader');
  const writer = registry.bind<{ 'attributes.update': { input: string; output: string } }>(
    'writer',
  );
  expect(reader.list()).toEqual([]);
  await expect(reader.runDynamic(name, 'a')).rejects.toMatchObject({
    code: 'CAPABILITY_UNAVAILABLE',
  });
  expect(writer.search('rows')).toHaveLength(1);
  expect(writer.get(name)).toMatchObject({ version: 2 });
  expect(await writer.run(name, 'a')).toBe('next');
  expect(await writer.execute({ ...request, version: 1 })).toBe('a');
  expect(await writer.check({ ...request, input: 3 })).toMatchObject({
    available: false,
    error: { details: { path: 'input' } },
  });
  await expect(writer.runDynamic(name, 3)).rejects.toMatchObject({
    code: 'INVALID_INPUT',
    details: { path: 'input', runId: expect.any(String) },
  });
  expect(() => registry.register(base)).toThrow('Duplicate');
  next();
  remove();
  registry.register(base);
  remove();
  expect(await writer.run(name, 'a')).toBe('a');
});

it('plans actual effects, enforces scope, and rejects read-only computation with writable output', async () => {
  let allow = false;
  const registry = new OperationRegistry<Identity>({
    authorize(_, plan) {
      return allow || plan.effects.every((effect) => effect === 'read');
    },
  });
  registry.register(base);
  const calls = registry.bind('reader');
  const replacement: OperationRequest = {
    ...request,
    output: { mode: 'replace', target: { sourceId: 'alias', dataLayerId: 'layer' } },
  };
  expect(await calls.check(request)).toMatchObject({ available: true });
  expect(await calls.check(replacement)).toMatchObject({
    available: false,
    error: { code: 'ACCESS_DENIED' },
  });
  allow = true;
  const plan = await calls.plan(replacement);
  expect(plan.writes).toEqual(['data:a']);
  expect(plan.effects).toEqual(['read', 'edit']);
  expect(plan.sourceIds).toEqual(['a', 'alias']);
  expect(plan.writeSourceIds).toEqual(['alias']);
  registry.register({
    ...base,
    id: 'raster',
    plan: () => ({ targetKind: 'raster', targetResource: 'raster' }),
  });
  await expect(calls.execute({ ...replacement, id: 'raster' })).rejects.toMatchObject({
    code: 'READ_ONLY_DATASET',
  });
});

it('coordinates aliases and shared resources while admitting unrelated work; busy jobs release on cancellation and late results', async () => {
  const blocked = gate();
  const entered = gate();
  const began: string[] = [];
  const release = vi.fn();
  const registry = new OperationRegistry<Identity>();
  registry.register({
    ...base,
    release,
    plan(key) {
      return {
        reads: ['catalog'],
        writes: key === 'unrelated' ? ['other'] : ['dataset:1', 'arc:1', 'file:canonical'],
        sourceIds: [key],
      };
    },
    async run(_, key) {
      began.push(key);
      if (key === 'first') {
        entered.open();
        await blocked.wait;
      }
      return key;
    },
  });
  const calls = registry.bind('writer');
  const first = calls.submit({ id: name, input: 'first' });
  await entered.wait;
  const second = calls.submit({ id: name, input: 'second' });
  const third = calls.submit({ id: name, input: 'third' });
  await expect(calls.execute({ id: name, input: 'unrelated' })).resolves.toBe('unrelated');
  expect(second.state).toBe('queued');
  expect(began).toEqual(['first', 'unrelated']);
  second.cancel();
  await expect(second.result).rejects.toMatchObject({ code: 'CANCELLED' });
  first.cancel();
  blocked.open();
  await expect(first.result).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(release).toHaveBeenCalledExactlyOnceWith('first');
  expect(await third.result).toBe('third');
  expect(first.state).toBe('cancelled');
  expect(third.state).toBe('completed');
});

it('admits just one of five large copies, skips cancelled work and frees the buffer after a late failure', async () => {
  const size = 1024 ** 2;
  const source = new Uint8Array(size).fill(42);
  const memory = new ComputeMemory(2 * size);
  const unpin = memory.pin('source', [source]);
  const copies = vi.spyOn(source, 'slice');
  const registry = new OperationRegistry<Identity>({
    memoryBytes: size,
    claimMemory: (bytes) => memory.claim('message', bytes),
  });
  const blocked = gate();
  const entered = gate();
  const started: string[] = [];
  registry.register({
    ...base,
    plan: () => ({ bytes: size, reads: ['same-input'] }),
    async run(_, key) {
      started.push(key);
      expect(memory.stats.owners.message).toBe(size);
      const isolated = source.slice();
      isolated[0] = 0;
      if (key === '0') {
        entered.open();
        await blocked.wait;
      }
      if (key === '2') throw new Error('worker exited');
      return key;
    },
  });
  const writer = registry.bind('writer');
  const tasks = Array.from({ length: 5 }, (_, i) => writer.submit({ id: name, input: String(i) }));
  const settled = Promise.allSettled(tasks.map((job) => job.result));
  await entered.wait;
  await vi.waitFor(() =>
    expect(tasks.slice(1).map((job) => job.state)).toEqual(Array(4).fill('queued')),
  );
  expect(copies).toHaveBeenCalledOnce();
  tasks[1].cancel();
  tasks[3].cancel();
  blocked.open();
  expect((await settled).map((job) => job.status)).toEqual([
    'fulfilled',
    'rejected',
    'rejected',
    'rejected',
    'fulfilled',
  ]);
  expect(started).toEqual(['0', '2', '4']);
  expect(copies).toHaveBeenCalledTimes(3);
  expect(source[0]).toBe(42);
  unpin();
  expect(memory.stats).toMatchObject({ used: 0, peak: 2 * size, pins: 0, reservations: 0 });
});

it('reauthorizes before publication and preserves an acknowledged commit despite late cancellation and notification failure', async () => {
  const registry = new OperationRegistry<Identity>({
    authorize: () => permitted,
    fresh: () => generation === 1,
  });
  let generation = 1;
  let permitted = true;
  const publish = vi.fn(() => ({ commitId: 'single' }));
  const committed = gate();
  const notify = gate();
  registry.register({
    ...base,
    plan: () => ({ writes: ['dataset:source'], connectionGeneration: '1' }),
    async run(_, key, _signal, execution) {
      if (key === 'stale') generation++;
      if (key === 'denied') permitted = false;
      await execution.commit(publish);
      committed.open();
      await notify.wait;
      throw new Error('Notification failed after publish');
    },
  });
  const calls = registry.bind('writer');
  const stale = calls.submit({ id: name, input: 'stale' });
  await expect(stale.result).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  expect(stale.state).toBe('conflict');
  generation = 1;
  await expect(calls.execute({ id: name, input: 'denied' })).rejects.toMatchObject({
    code: 'ACCESS_DENIED',
  });
  permitted = true;
  const task = calls.submit(request);
  await committed.wait;
  task.cancel();
  notify.open();
  expect(await task.result).toEqual({ commitId: 'single' });
  expect(task.receipt).toEqual({ commitId: 'single' });
  expect(task.state).toBe('completed');
  expect(publish).toHaveBeenCalledOnce();
});

it('cancels old registrations and restores access after identity refresh', async () => {
  let controller = new AbortController();
  const registry = new OperationRegistry<Identity>();
  const gate1 = gate();
  const started = gate();
  const remove = registry.register({
    ...base,
    async run() {
      started.open();
      await gate1.wait;
      return 'old';
    },
  });
  const calls = registry.bind('writer', () => controller.signal);
  const active = calls.submit(request);
  await started.wait;
  remove();
  controller.abort();
  controller = new AbortController();
  registry.register(base);
  gate1.open();
  await expect(active.result).rejects.toMatchObject({ code: 'CANCELLED' });
  await expect(calls.runDynamic(name, 'current')).resolves.toBe('current');
});
