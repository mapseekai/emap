import { expect, it } from 'vitest';
import { AccessPolicy } from './access';
it('isolates identical requests by the true instance, clears old reads synchronously and aborts pending authorization', async () => {
  let allowed = true;
  let proceed: () => void = () => {};
  const access = new AccessPolicy(({ instanceId, action }) =>
    action === 'read'
      ? instanceId === 'a' && allowed
      : new Promise<boolean>((resolve) => {
          proceed = () => resolve(true);
        }),
  );
  const a = access.attach({ instanceId: 'a', editing: true, readOnly: false });
  const b = access.attach({ instanceId: 'b', editing: true, readOnly: false });
  await access.refresh(['roads']);
  expect(a.readable('roads')).toBe(true);
  expect(b.readable('roads')).toBe(false);
  const pending = a.require('edit', ['roads']);
  allowed = false;
  const revoked = access.invalidate(['roads']);
  expect(a.readable('roads')).toBe(false);
  proceed();
  await expect(pending).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await revoked;
  expect(a.readable('roads')).toBe(false);
  expect(() => access.caller({ instanceId: 'a' })).toThrow();
  a.close();
  expect(() => access.caller(a.token)).toThrowError(
    expect.objectContaining({ code: 'SERVICE_DISPOSED' }),
  );
});
it('management never implies edit and read-only callers cannot escalate through a granting policy', async () => {
  const access = new AccessPolicy(() => true);
  const viewer = access.attach({ instanceId: 'v', editing: false, readOnly: false });
  await viewer.require('manage', ['new']);
  await expect(viewer.require('edit', ['new'])).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  const reader = access.attach({ instanceId: 'r', editing: true, readOnly: true });
  await expect(reader.require('manage', ['old'])).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await reader.require('export', ['old']);
});
it('deduplicates affected scopes and denies a failed policy', async () => {
  const requested: string[][] = [];
  const access = new AccessPolicy(({ sourceIds }) => {
    requested.push([...(sourceIds ?? [])]);
    throw new Error('internal');
  });
  const host = access.attach({ editing: true, readOnly: false });
  await expect(host.require('edit', ['a', 'b', 'b'])).rejects.toMatchObject({
    code: 'ACCESS_DENIED',
  });
  expect(requested).toEqual([['a', 'b']]);
});
it.each(['forgotten', 'denied', 'allowed'])(
  'observes only the latest %s read decision for each source',
  async (next) => {
    let finish!: (value: boolean) => void;
    const stale = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    let first = true;
    const access = new AccessPolicy(({ sourceIds }) => {
      if (sourceIds?.[0] === 'other') return true;
      if (first) {
        first = false;
        return stale;
      }
      return next === 'allowed';
    });
    const reader = access.attach({ readOnly: true, editing: false });
    const prior = access.refresh(['lots', 'other']);
    if (next === 'forgotten') access.forget(['lots']);
    else await access.refresh(['lots']);
    finish(next !== 'allowed');
    await prior;
    expect(reader.readable('lots')).toBe(next === 'allowed');
    expect(reader.readable('other')).toBe(true);
    access.dispose();
  },
);
