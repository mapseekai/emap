import { beforeEach, afterEach, it, expect, vi, onTestFinished } from 'vitest';
import { output } from '@mapseekai/tasklane/host';
import { encodePages } from '../../../src/engine/compute/worker-pages';

import { createEmapWorkerRuntime } from '../../../src/integrations/tasklane/runtime';
import { startOperation } from '../../fixtures/compute/geometry-reservation';
import { TasklaneTestWorker, flushTasks } from '../../utils/tasklane-worker';

const reply = (record: string) =>
  output({ geometryType: 'point', pages: encodePages([[record]], 1024) });

beforeEach(() => {
  TasklaneTestWorker.instances = [];
  TasklaneTestWorker.handlers = {};
  vi.stubGlobal('Worker', TasklaneTestWorker);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function runtime() {
  const pool = createEmapWorkerRuntime({ sizes: { mapshaper: 1 } });
  onTestFinished(() => pool.dispose());
  return pool;
}

it('drops queued geometry work before preparation and ignores an aborted worker response after retry', async () => {
  const pool = runtime();
  const running = new AbortController(),
    queued = new AbortController();
  const first = startOperation(pool, running.signal);
  const rejected = expect(first).rejects.toMatchObject({ name: 'AbortError' });
  await flushTasks();
  const worker = TasklaneTestWorker.instances[0];
  expect(worker.requests).toMatchObject([
    { name: 'geometryOperation', payload: { command: 'buffer' } },
  ]);
  const second = startOperation(pool, queued.signal);
  const cancelled = expect(second).rejects.toMatchObject({ name: 'AbortError' });
  await flushTasks();
  expect(pool.stats.active).toBe(1);
  expect(pool.stats.queued).toBe(1);
  queued.abort();
  await cancelled;
  expect(worker.requests).toHaveLength(1);
  expect(worker.terminate).not.toHaveBeenCalled();
  running.abort();
  await rejected;
  expect(worker.terminate).toHaveBeenCalledOnce();
  const retry = startOperation(pool, new AbortController().signal);
  await flushTasks();
  worker.pending[0].resolve(reply('expired'));
  TasklaneTestWorker.instances.at(-1)?.pending[0].resolve(reply('fresh'));
  await expect(retry).resolves.toEqual({ geometryType: 'point', features: ['fresh'] });
  expect(pool.stats).toMatchObject({ active: 0, queued: 0, scopes: 0, leases: 0 });
  expect(pool.stats.reserved).toMatchObject({ inputBytes: 0, outputBytes: 0, scratchBytes: 0 });
});

it('preserves a remote conversion error, replaces a crashed endpoint and releases all scopes and leases', async () => {
  const pool = runtime();
  const run = () => startOperation(pool, new AbortController().signal);
  const invalid = run();
  const failed = expect(invalid).rejects.toMatchObject({
    name: 'RangeError',
    message: 'Invalid geometry',
  });
  await flushTasks();
  const worker = TasklaneTestWorker.instances[0];
  worker.pending[0].reject(new RangeError('Invalid geometry'));
  await failed;
  const active = run();
  const crashed = expect(active).rejects.toThrow();
  await flushTasks();
  worker.crash();
  await crashed;
  expect(worker.terminate).toHaveBeenCalledOnce();
  const next = run();
  await flushTasks();
  expect(TasklaneTestWorker.instances).toHaveLength(2);
  TasklaneTestWorker.instances[1].pending[0].resolve(reply('recovered'));
  await expect(next).resolves.toEqual({ geometryType: 'point', features: ['recovered'] });
  await pool.dispose();
  expect(pool.stats).toMatchObject({ active: 0, queued: 0, workers: 0, scopes: 0, leases: 0 });
  await expect(run()).rejects.toThrow();
});
