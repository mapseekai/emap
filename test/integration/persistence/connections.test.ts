import { expect, it, vi } from 'vitest';
import { ConnectionPool, type ConnectionSession } from '../../../src/engine/connections/pool';
import type { ResourceLocator } from '../../../src/domain/source/config';

const config = { id: 'db', type: 'file', assetId: 'project.gpkg', name: 'project' } as const;
const linked: ResourceLocator = { connectionId: 'db', resourceId: 'roads', mode: 'linked' };
const cached: ResourceLocator = { ...linked, resourceId: 'blocks', mode: 'cached' };

function adapter(): ConnectionSession {
  return {
    list: vi.fn(async () =>
      Array.from({ length: 100 }, (_, index) => ({
        id: String(index),
        name: String(index),
        type: 'vector' as const,
      })),
    ),
    read: vi.fn(async (id) => ({ value: id, complete: id !== 'partial', externalRevision: 'r1' })),
    close: vi.fn(async () => {}),
  };
}

it('lists a hundred tables without decoding and shares one open until the last owner releases', async () => {
  const database = adapter();
  const open = vi.fn(async () => database);
  const pool = new ConnectionPool();
  const connection = pool.register(config, open);
  expect(await connection.list()).toHaveLength(100);
  expect(database.read).not.toHaveBeenCalled();
  const [a, b] = await Promise.all([pool.acquire([linked]), pool.acquire([cached])]);
  expect(open).toHaveBeenCalledOnce();
  expect(a.values).toEqual(['roads']);
  expect(b.locators[0].externalRevision).toBe('r1');
  await expect(connection.close()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
  await Promise.all([a.release(), a.release()]);
  expect(a.available).toBe(false);
  expect(database.close).not.toHaveBeenCalled();
  await b.release();
  expect(database.close).toHaveBeenCalledOnce();
  await pool.dispose();
  expect(database.close).toHaveBeenCalledOnce();
});

it('reopens with a new session and never treats partial downloads as an offline working copy', async () => {
  const pool = new ConnectionPool();
  const source = adapter();
  const replacement = adapter();
  pool.register(config, vi.fn().mockResolvedValueOnce(source).mockResolvedValueOnce(replacement));
  const linkedData = await pool.acquire([linked]);
  const full = await pool.acquire([cached]);
  const partial = await pool.acquire([{ ...cached, resourceId: 'partial' }]);
  expect(partial.complete).toBe(false);
  await pool.disconnect('db');
  expect(source.close).toHaveBeenCalledOnce();
  expect(linkedData.available).toBe(false);
  expect(partial.available).toBe(false);
  expect(full.available).toBe(true);
  await pool.reconnect('db');
  expect(linkedData.available).toBe(true);
  expect(linkedData.locators[0].externalRevision).toBe('r1');
  await expect(pool.acquire([{ ...linked, externalRevision: 'r2' }])).rejects.toMatchObject({
    code: 'VERSION_CONFLICT',
  });
  expect(linkedData.available).toBe(true);
  await Promise.all([linkedData.release(), full.release(), partial.release()]);
  expect(replacement.close).toHaveBeenCalledOnce();
  await pool.dispose();
});

it('releases a late session and discards its result after an in-flight close', async () => {
  const session = adapter();
  const pool = new ConnectionPool();
  const { promise, resolve } = Promise.withResolvers<ConnectionSession>();
  const connection = pool.register(config, () => promise);
  const pending = connection.list();
  const closing = connection.close();
  resolve(session);
  await expect(pending).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
  await closing;
  expect(session.close).toHaveBeenCalledOnce();
  expect(session.list).not.toHaveBeenCalled();
  await pool.dispose();
});

it('rolls back all selected resources on cancellation without revoking a pre-existing reader', async () => {
  const pool = new ConnectionPool();
  const session = adapter();
  pool.register(config, async () => session);
  const owner = await pool.acquire([linked]);
  const abort = new AbortController();
  abort.abort();
  await expect(pool.acquire([cached], abort.signal)).rejects.toThrow();
  expect(owner.available).toBe(true);
  await expect(pool.dispose()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
  await owner.release();
  await pool.dispose();
});

it('does not reactivate an old linked resource after an incompatible directory refresh', async () => {
  const pool = new ConnectionPool();
  const original = adapter();
  const changed = adapter();
  changed.read = async () => ({
    value: 'other table contents',
    externalRevision: 'r2',
    complete: true,
  });
  pool.register(config, vi.fn().mockResolvedValueOnce(original).mockResolvedValueOnce(changed));
  const data = await pool.acquire([linked]);
  await expect(pool.reconnect(config.id)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  expect(data.available).toBe(false);
  expect(data.locators[0].externalRevision).toBe('r1');
  const fresh = await pool.acquire([linked]);
  expect(fresh.locators[0].externalRevision).toBe('r2');
  expect(fresh.available).toBe(true);
  expect(data.available).toBe(false);
  await Promise.all([fresh.release(), data.release()]);
  await pool.dispose();
});

it('keeps a partial cache offline during overlapping reconnects and discards the older revision', async () => {
  const pool = new ConnectionPool();
  const first = adapter();
  const late = adapter();
  const latest = adapter();
  const reading = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  late.read = async (id) => {
    reading.resolve();
    await resume.promise;
    return { value: id, complete: true, externalRevision: 'r1' };
  };
  latest.read = async (id) => ({ value: id, complete: true, externalRevision: 'r2' });
  pool.register(
    config,
    vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(late).mockResolvedValueOnce(latest),
  );
  const direct = await pool.acquire([linked]);
  const incomplete = await pool.acquire([{ ...cached, resourceId: 'partial' }]);
  const copy = await pool.acquire([cached]);
  const reopen = pool.reconnect(config.id);
  await reading.promise;
  try {
    expect(direct.available).toBe(false);
    expect(incomplete.available).toBe(false);
    expect(copy.available).toBe(true);
    await expect(pool.reconnect(config.id)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    resume.resolve();
    await expect(reopen).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
    expect(direct.available).toBe(false);
    expect(direct.locators[0].externalRevision).toBe('r1');
    expect(incomplete.available).toBe(false);
    const next = await pool.acquire([linked]);
    expect(next.locators[0].externalRevision).toBe('r2');
    await next.release();
  } finally {
    resume.resolve();
    await Promise.all([direct.release(), incomplete.release(), copy.release()]);
    await pool.dispose();
  }
  for (const session of [first, late, latest]) expect(session.close).toHaveBeenCalledOnce();
});
