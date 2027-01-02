import { expect, it, vi } from 'vitest';
import type { ConnectionSession } from '../../../src/domain/connections/connection';
import type { SaveReceipt } from '../../../src/domain/connections/persistence';
import { ConnectionPool } from '../../../src/engine/connections/pool';
import {
  PersistenceController,
  assertWritesSettled,
} from '../../../src/engine/connections/persistence';
import { stageGeoJSON } from '../../../src/engine/data/vector';
import { AccessPolicy } from '../../../src/engine/workspace/access';
import { Catalog } from '../../../src/engine/workspace/catalog';
import { EmapError } from '../../../src/shared/emap-error';

function fixture(shared = false) {
  const pool = new ConnectionPool();
  const catalog = new Catalog();
  const access = new AccessPolicy();
  const caller = access.attach({ readOnly: false, editing: true });
  const receipts = new Map<string, SaveReceipt>();
  const external = new Map<string, string>();
  const beforeWrite = vi.fn(async () => {});
  const duringCommit = vi.fn(async () => {});
  const rollback = vi.fn(async () => {});
  const driver: ConnectionSession = {
    list: async () => [],
    async read(resourceId) {
      return {
        value: { type: 'Point', coordinates: [9, 10] },
        complete: true,
        externalRevision: external.get(resourceId),
      };
    },
    prepare: vi.fn(async (request) => {
      await beforeWrite();
      return {
        rollback,
        async commit() {
          const { target, requestId } = request;
          const { resourceId } = target;
          if (target.externalRevision !== external.get(resourceId))
            throw new EmapError('VERSION_CONFLICT', 'CAS mismatch');
          const externalRevision = crypto.randomUUID();
          const receipt = { requestId, resourceId, externalRevision };
          receipts.set(requestId, receipt);
          external.set(resourceId, externalRevision);
          await duringCommit();
          return receipt;
        },
      };
    }),
    inspect: async (id) => receipts.get(id),
    close: async () => {},
  };
  pool.register({ id: 'db', name: 'GeoPackage', type: 'file', assetId: 'gis' }, async () => driver);
  const controller = new PersistenceController(catalog, { connections: pool });
  const api = controller.bind(caller);
  const ids = shared ? ['roads', 'plots'] : ['roads'];
  const layers = ids.flatMap(
    (id) =>
      stageGeoJSON(
        { type: 'Point', coordinates: [1, 2] },
        {
          sourceId: id,
          layerId: id + '-points',
          name: id,
        },
      ).layers,
  );
  const dataset = {
    kind: 'vector' as const,
    id: 'paths',
    name: 'paths',
    layers,
    info: { crs: { type: 'epsg' as const, coordinateSystem: 'EPSG:4326' as const } },
  };
  catalog.publish({
    base: catalog.state,
    origin: 'system',
    sourceIds: ids,
    sources: new Map(
      ids.map((id) => [
        id,
        {
          snapshot: { id, name: id, type: 'vector', config: { format: 'geojson' } },
          generation: crypto.randomUUID(),
        },
      ]),
    ),
    datasets: new Map([[dataset.id, { dataset, changed: ['geometry'] }]]),
  });
  function edit() {
    const base = catalog.state;
    catalog.publish({
      base,
      origin: 'local',
      sourceIds: ids,
      datasets: new Map([[dataset.id, { dataset, changed: ['attributes'] }]]),
    });
  }
  async function dispose() {
    await controller.dispose();
    for (const record of catalog.state.sources.values()) await record.resources?.release();
    await pool.dispose();
    access.dispose();
    catalog.dispose();
  }
  return {
    api,
    controller,
    beforeWrite,
    duringCommit,
    rollback,
    edit,
    caller,
    catalog,
    pool,
    driver,
    external,
    dispose,
  };
}
const output = { connectionId: 'db', resourceId: 'streets' };

it('serializes two callers writing different source owners to one locator, then reconciles only the winner', async () => {
  const { api, catalog, caller, pool, duringCommit, dispose, edit, external } = fixture(true);
  const sibling = new PersistenceController(catalog, { connections: pool });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  duringCommit.mockImplementationOnce(() => {
    entered.resolve();
    return release.promise;
  });
  edit();
  const winning = api.saveAs('roads', output);
  try {
    await entered.promise;
    const second = sibling.bind(caller);
    await expect(second.saveAs('plots', output)).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
    expect(() => assertWritesSettled(catalog)).toThrow(
      expect.objectContaining({ code: 'COMMIT_FAILED' }),
    );
    expect(() => catalog.assertUnused('roads')).toThrow(
      expect.objectContaining({ code: 'RESOURCE_IN_USE' }),
    );
    release.resolve();
    const receipt = await winning;
    await expect(second.saveAs('plots', output)).rejects.toMatchObject({
      code: 'VERSION_CONFLICT',
    });
    expect(external.get(output.resourceId)).toBe(receipt.externalRevision);
    expect(second.status('plots')).toMatchObject({ pending: true, target: undefined });
    expect(api.status('roads')).toMatchObject({
      pending: false,
      target: { externalRevision: receipt.externalRevision },
    });
    expect(() => assertWritesSettled(catalog)).not.toThrow();
  } finally {
    release.resolve();
    await winning;
    await sibling.dispose();
    await dispose();
  }
});

it('clears only the captured source version, never a later edit or a neighboring source', async () => {
  const { api, edit, duringCommit, dispose } = fixture(true);
  edit();
  const receipt = await api.saveAs('roads', output);
  expect(api.status('roads').target?.externalRevision).toBe(receipt.externalRevision);
  expect(api.status('roads').pending).toBe(false);
  expect(api.status('plots').pending).toBe(true);
  edit();
  duringCommit.mockImplementationOnce(async () => {
    edit();
  });
  const next = await api.save('roads');
  expect(api.status('roads').target?.externalRevision).toBe(next.externalRevision);
  expect(api.status('roads').pending).toBe(true);
  expect(api.status('plots').pending).toBe(true);
  await dispose();
});

it('publishes refreshed content even if the superseded reader fails to close', async () => {
  const { api, catalog, dispose } = fixture();
  try {
    await api.saveAs('roads', output);
    const lease = catalog.state.sources.get('roads')!.resources!;
    const release = lease.release.bind(lease);
    vi.spyOn(lease, 'release').mockImplementationOnce(async () => {
      await release();
      throw new Error('stale reader close failed');
    });
    const reported = vi.fn();
    catalog.on('error', reported);
    await api.refresh('roads');
    expect(reported).toHaveBeenCalledOnce();
    expect(catalog.state.sources.get('roads')?.resources).not.toBe(lease);
    expect(api.status('roads').pending).toBe(false);
  } finally {
    await dispose();
  }
});

it('exports only native layers of this source without moving its write baseline', async () => {
  const { api, edit, dispose } = fixture(true);
  edit();
  const prior = api.status('roads');
  const copy = await api.exportCopy('roads');
  expect(copy).toHaveLength(1);
  expect(copy[0].name).toContain('roads');
  expect(api.status('roads')).toEqual(prior);
  await dispose();
});

it('declines refresh of shared storage without a complete impact/rebuild plan', async () => {
  const { api, catalog, dispose } = fixture(true);
  await api.saveAs('roads', output);
  const state = catalog.state;
  await expect(api.refresh('roads')).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
  expect(catalog.state).toBe(state);
  await dispose();
});

it('checks permissions immediately before crossing the driver commit boundary', async () => {
  const { api, beforeWrite, caller, external, rollback, dispose } = fixture();
  beforeWrite.mockImplementationOnce(async () => {
    caller.invalidate();
  });
  await expect(api.saveAs('roads', output)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(rollback).toHaveBeenCalledOnce();
  expect(external.size).toBe(0);
  await dispose();
});

it('preserves the binding on conflicts and requires an explicit receipt lookup after acknowledgement loss', async () => {
  const { api, external, duringCommit, dispose } = fixture();
  const original = await api.saveAs('roads', output);
  external.set(output.resourceId, 'elsewhere');
  await expect(api.save('roads')).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  expect(api.status('roads').target?.externalRevision).toBe(original.externalRevision);
  duringCommit.mockRejectedValueOnce(new Error('connection dropped after durable commit'));
  await expect(api.saveAs('roads', { ...output, resourceId: 'second' })).rejects.toMatchObject({
    code: 'COMMIT_FAILED',
  });
  expect(api.status('roads').target?.resourceId).toBe(output.resourceId);
  await expect(api.save('roads')).rejects.toMatchObject({ code: 'COMMIT_FAILED' });
  const verified = await api.reconcile('roads');
  expect(api.status('roads').target?.resourceId).toBe('second');
  expect(verified?.externalRevision).toEqual(external.get('second'));
  expect(api.status('roads').unresolvedRequest).toBeUndefined();
  await dispose();
});

it('rolls back a staging failure, refuses stale preparations and keeps new edits pending', async () => {
  const { api, edit, beforeWrite, external, dispose } = fixture();
  beforeWrite.mockRejectedValueOnce(new Error('drive full'));
  await expect(api.saveAs('roads', output)).rejects.toThrow('drive full');
  expect(api.status('roads').target).toBeUndefined();
  beforeWrite.mockImplementationOnce(async () => {
    edit();
  });
  await expect(api.saveAs('roads', output)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  expect(api.status('roads').pending).toBe(true);
  expect(external.size).toBe(0);
  await dispose();
});

it('rejects raster saves, retargets and export writes without calling the driver', async () => {
  const { api, catalog, driver, dispose } = fixture();
  catalog.publish({
    base: catalog.state,
    origin: 'system',
    sourceIds: ['dtm'],
    sources: new Map([
      [
        'dtm',
        { generation: 'raster', snapshot: { id: 'dtm', name: 'dtm', type: 'raster', config: {} } },
      ],
    ]),
    datasets: new Map(),
  });
  await expect(api.save('dtm')).rejects.toMatchObject({ code: 'READ_ONLY_DATASET' });
  await expect(api.saveAs('dtm', output)).rejects.toMatchObject({ code: 'READ_ONLY_DATASET' });
  await expect(api.exportCopy('dtm')).rejects.toMatchObject({ code: 'READ_ONLY_DATASET' });
  expect(driver.prepare).not.toHaveBeenCalled();
  await dispose();
});

it('retains an uncertain write across plugin reinstall and refuses an ambiguous archive', async () => {
  const { api, controller, catalog, caller, pool, duringCommit, dispose } = fixture();
  const replacement = new PersistenceController(catalog, { connections: pool });
  try {
    duringCommit.mockRejectedValueOnce(new Error('driver dropped response'));
    await expect(api.saveAs('roads', output)).rejects.toMatchObject({ code: 'COMMIT_FAILED' });
    const request = api.status('roads').unresolvedRequest;
    expect(request).toBeTruthy();
    await controller.dispose();
    expect(() => assertWritesSettled(catalog)).toThrow(
      expect.objectContaining({ code: 'COMMIT_FAILED' }),
    );
    const next = replacement.bind(caller);
    expect(next.status('roads').unresolvedRequest).toBe(request);
    expect(() => catalog.assertUnused('roads')).toThrow(
      expect.objectContaining({ code: 'RESOURCE_IN_USE' }),
    );
    expect(await next.reconcile('roads')).toMatchObject({ requestId: request });
    expect(() => catalog.assertUnused('roads')).not.toThrow();
    expect(() => assertWritesSettled(catalog)).not.toThrow();
  } finally {
    await replacement.dispose();
    await dispose();
  }
});

it('releases an uncertain creation only after a definitive negative lookup', async () => {
  const { api, catalog, duringCommit, driver, dispose } = fixture();
  try {
    duringCommit.mockRejectedValueOnce(new Error('no acknowledgement'));
    await expect(api.saveAs('roads', output)).rejects.toMatchObject({ code: 'COMMIT_FAILED' });
    const requestId = api.status('roads').unresolvedRequest;
    vi.spyOn(driver, 'inspect')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(undefined);
    await expect(api.reconcile('roads')).rejects.toMatchObject({
      code: 'COMMIT_FAILED',
      details: { requestId },
    });
    expect(() => catalog.assertUnused('roads')).toThrow(
      expect.objectContaining({ code: 'RESOURCE_IN_USE' }),
    );
    expect(await api.reconcile('roads')).toBeUndefined();
    expect(() => catalog.assertUnused('roads')).not.toThrow();
    expect(api.status('roads').unresolvedRequest).toBeUndefined();
  } finally {
    await dispose();
  }
});

it('refuses a different revision for the same confirmed request and waits for a consistent lookup', async () => {
  const { api, driver, external, dispose } = fixture();
  try {
    vi.spyOn(driver, 'inspect')
      .mockImplementationOnce(async (requestId) => ({
        requestId,
        resourceId: output.resourceId,
        externalRevision: 'wrong revision',
      }))
      .mockResolvedValueOnce(undefined);
    await expect(api.saveAs('roads', output)).rejects.toMatchObject({ code: 'COMMIT_FAILED' });
    const requestId = api.status('roads').unresolvedRequest;
    expect(requestId).toBeTruthy();
    await expect(api.reconcile('roads')).rejects.toMatchObject({
      code: 'COMMIT_FAILED',
      details: { requestId },
    });
    expect(api.status('roads').target).toBeUndefined();
    await expect(api.reconcile('roads')).resolves.toMatchObject({
      requestId,
      externalRevision: external.get(output.resourceId),
    });
  } finally {
    await dispose();
  }
});

it('keeps the old baseline and reconciliation key if publication is rejected after commit', async () => {
  const { api, catalog, dispose } = fixture();
  try {
    const stop = catalog.registerValidation(() => {
      throw new EmapError('VALIDATION_FAILED', 'reject');
    });
    await expect(api.saveAs('roads', output)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(api.status('roads').saved).toBeUndefined();
    const requestId = api.status('roads').unresolvedRequest;
    expect(requestId).toBeTruthy();
    stop();
    await expect(api.reconcile('roads')).resolves.toMatchObject({ requestId });
    expect(api.status('roads').saved).toBeDefined();
  } finally {
    await dispose();
  }
});

it('captures source and destination before any asynchronous authorization', async () => {
  const { api, edit, driver, dispose } = fixture();
  try {
    const target = { ...output };
    const first = api.saveAs('roads', target);
    target.resourceId = 'later';
    await first;
    expect(api.status('roads').target?.resourceId).toBe(output.resourceId);
    const save = api.save('roads');
    edit();
    await expect(save).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(driver.prepare).toHaveBeenCalledTimes(1);
  } finally {
    await dispose();
  }
});
