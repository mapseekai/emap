import { connectionPlugin } from '@mapseekai/emap/presets/headless';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createWorkspace, CRSDefinitions, type Authorize } from '../../../src';
import type { SaveReceipt, WriteBundle } from '../../../src/domain/connections/persistence';
import { analysisPreset } from '../../../src/runtime/plugins/analysis';
import { historyPlugin } from '../../../src/runtime/plugins/editing/mutation';

async function fixture(authorize?: Authorize) {
  const w = await createWorkspace({
    preset: analysisPreset,
    plugins: [connectionPlugin, historyPlugin],
    crs: CRSDefinitions.WebMercator,
    authorize,
  });
  onTestFinished(() => w.dispose());
  await w.addSource('sites', {
    type: 'vector',
    crs: CRSDefinitions.WebMercator,
    data: {
      type: 'FeatureCollection',
      features: [1, 2, 3].map((i) => ({
        type: 'Feature',
        properties: { site: i },
        geometry: { type: 'Point', coordinates: [i, i] },
      })),
    },
  });
  const target = { sourceId: 'sites', dataLayerId: w.getSource('sites')!.getLayers()[0].id };
  const refs = w.features.page(target, { limit: 3 }).items.map((item) => item.feature);
  const input = {
    type: 'features' as const,
    refs: [refs[2]!, refs[0]!],
    snapshot: w.features.snapshot(target),
  };
  const request = {
    id: 'geometry.affine',
    input: { input, options: { shift: [10, 0] } },
    output: { mode: 'update' as const, target },
  };
  const copy = { ...request, output: { mode: 'export' as const, resource: 'files/result' } };
  const commits = vi.fn();
  w.on('commit', commits);
  return { w, target, request, copy, refs, commits };
}

it.each(['geometry.affine', 'layers.split'])(
  'exposes %s results to authorized readers in the original commit',
  async (id) => {
    const { w, request, target, commits } = await fixture(() => true);
    const observed: string[][] = [];
    w.on('commit', (receipt) => {
      observed.push(
        receipt.impact.sourceIds.map((sourceId) => w.getSource(sourceId)?.id ?? 'missing'),
      );
    });
    const input = id === 'layers.split' ? { layer: target, field: 'site' } : request.input;
    await w.operations.execute({ id, input, output: { mode: 'create' } });
    const created = w
      .getSources()
      .filter((source) => source.id !== target.sourceId)
      .map((source) => source.id);
    expect(created).toHaveLength(1);
    expect(commits).toHaveBeenCalledOnce();
    expect(observed).toEqual([created]);
    expect(await w.history.undoAsync()).toBe(true);
    expect(w.hasSource(created[0])).toBe(false);
    expect(await w.history.redoAsync()).toBe(true);
    expect(w.hasSource(created[0])).toBe(true);
    expect(observed.at(-1)).toEqual(created);
  },
);

it('cancels new output while the host is preparing visibility without creating data or history', async () => {
  const check = Promise.withResolvers<void>();
  const grant = Promise.withResolvers<boolean>();
  const { w, request, commits } = await fixture(({ action, sourceIds }) => {
    if (action === 'read' && sourceIds?.some((id) => id !== 'sites')) {
      check.resolve();
      return grant.promise;
    }
    return true;
  });
  await w.history.clear();
  const job = w.operations.submit({ ...request, output: { mode: 'create' } });
  await check.promise;
  job.cancel();
  grant.resolve(true);
  await expect(job.result).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(w.getSources().map((item) => item.id)).toEqual(['sites']);
  expect(w.history.canUndo()).toBe(false);
  expect(commits).not.toHaveBeenCalled();
});

it('updates selected geometries in place in one undoable edit with stable row identities', async () => {
  const { w, target, request, refs, commits } = await fixture();
  const plan = await w.operations.plan(request);
  expect(plan.effects).toContain('edit');
  expect(plan.writeSourceIds).toEqual(['sites']);
  expect(plan.writes).toContain(request.input.input.snapshot.datasetId);
  const job = w.operations.submit(request);
  await expect(job.result).resolves.toMatchObject({ kind: 'published', layer: target });
  expect(commits).toHaveBeenCalledOnce();
  expect(w.features.page(target, { limit: 3 }).items.map((item) => item.feature)).toEqual(refs);
  expect(w.getSource('sites')!.getBounds()).toEqual([2, 1, 13, 3]);
  expect(w.getProperties(refs[0]!)).toEqual({ site: 1 });
  await expect(w.operations.execute(request)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  expect(await w.history.undoAsync()).toBe(true);
  expect(w.getSource('sites')!.getBounds()).toEqual([1, 1, 3, 3]);
  expect(await w.history.redoAsync()).toBe(true);
  expect(w.getSource('sites')!.getBounds()).toEqual([2, 1, 13, 3]);
});

async function destination(
  w: Awaited<ReturnType<typeof fixture>>['w'],
  stage?: () => Promise<void>,
  outcome?: 'absent' | 'lost-reply' | 'unknown',
  afterWrite?: () => Promise<void>,
  close: () => Promise<void> = async () => {},
) {
  const files = new Map<string, Uint8Array>();
  const receipts = new Map<string, SaveReceipt>();
  const rollback = vi.fn(async () => {});
  const prepare = vi.fn(async ({ requestId, target, files: parts }: WriteBundle) => {
    await stage?.();
    return {
      rollback,
      commit: async () => {
        if (outcome === 'absent') throw new Error('write rejected');
        const resourceId = target.resourceId;
        if (files.has(resourceId)) throw Error('duplicate');
        files.set(resourceId, parts[0].content.slice());
        const receipt = { requestId, resourceId, externalRevision: 'v1' };
        receipts.set(requestId, receipt);
        await afterWrite?.();
        if (outcome === 'lost-reply' || outcome === 'unknown') throw new Error('transport failure');
        return receipt;
      },
    };
  });
  w.connections.register(
    { id: 'files', name: 'copies', type: 'file', assetId: 'out' },
    async () => ({
      list: async () => [],
      read: async (id) => ({ value: files.get(id), complete: true, externalRevision: 'v1' }),
      prepare,
      inspect: async (id) => {
        if (outcome === 'unknown') throw new Error('Receipt service offline');
        return receipts.get(id);
      },
      close,
    }),
  );
  return { prepare, rollback, files };
}

it.each(['unknown', 'lost-reply'] as const)(
  'keeps the %s export outcome when the idle writer fails to close',
  async (outcome) => {
    const { w, copy } = await fixture();
    const errors: unknown[] = [];
    w.on('error', ({ error }) => {
      errors.push(error);
    });
    const driver = await destination(w, undefined, outcome, undefined, async () => {
      throw new Error('writer offline');
    });
    const task = w.operations.submit(copy);
    if (outcome === 'unknown') {
      await expect(task.result).rejects.toMatchObject({
        code: 'COMMIT_FAILED',
        details: { requestId: expect.any(String) },
      });
    } else {
      await expect(task.result).resolves.toMatchObject({
        resourceId: 'result',
        externalRevision: 'v1',
      });
    }
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      errors: [expect.objectContaining({ message: 'writer offline' })],
    });
    expect(driver.files.size).toBe(1);
    expect(driver.rollback).not.toHaveBeenCalled();
  },
);

it('exports a copy through a registered writer and reads it into a second source', async () => {
  const { w, copy, commits } = await fixture();
  const { prepare } = await destination(w);
  const plan = await w.operations.plan(copy);
  expect(plan.effects).toEqual(['read', 'export']);
  expect(plan.writes).toEqual([plan.targetResource]);
  expect(plan.connectionGeneration).toBeTruthy();
  expect(prepare).not.toHaveBeenCalled();
  const job = w.operations.submit(copy);
  await expect(job.result).resolves.toEqual({
    resourceId: 'result',
    requestId: expect.any(String),
    externalRevision: 'v1',
  });
  expect(job.receipt).toMatchObject({ resourceId: 'result' });
  expect(w.getSources()).toHaveLength(1);
  expect(commits).not.toHaveBeenCalled();
  expect(w.getSource('sites')!.getBounds()).toEqual([1, 1, 3, 3]);
  await w.addSources([
    {
      type: 'vector',
      id: 'imported',
      format: 'geojson',
      resources: [{ connectionId: 'files', resourceId: 'result', mode: 'cached' }],
    },
  ]);
  expect(w.getSource('imported')!.getBounds()).toEqual([11, 1, 13, 3]);
});

it('rolls back cancelled staging and releases the same destination for retry', async () => {
  const { w, copy } = await fixture();
  const gate = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const driver = await destination(w, () => {
    ready.resolve();
    return gate.promise;
  });
  const task = w.operations.submit(copy);
  await ready.promise;
  task.cancel();
  gate.resolve();
  await expect(task.result).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(driver.rollback).toHaveBeenCalledOnce();
  expect(driver.files.size).toBe(0);
  await expect(w.operations.execute(copy)).resolves.toMatchObject({ resourceId: 'result' });
});

it('declines an unselected update, a geometry with generated IDs and a malformed destination during planning', async () => {
  const { w, request, target, copy, commits } = await fixture();
  const whole = { ...request, input: { ...request.input, input: { type: 'layer', ref: target } } };
  const generated = {
    ...request,
    id: 'geometry.buffer',
    input: { ...request.input, options: { distance: 2, units: 'dataset' } },
  };
  for (const proposal of [whole, generated]) {
    await expect(w.operations.plan(proposal)).rejects.toMatchObject({
      code: 'CAPABILITY_UNAVAILABLE',
    });
  }
  await expect(
    w.operations.plan({ ...copy, output: { mode: 'export', resource: 'files/' } }),
  ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  expect(commits).not.toHaveBeenCalled();
});

it('rejects an external write when export authority is denied', async () => {
  const { w, copy } = await fixture(({ action }) => action !== 'export');
  const driver = await destination(w);
  await expect(w.operations.execute(copy)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(driver.prepare).not.toHaveBeenCalled();
});

it.each(['disconnect', 'edit'] as const)(
  'rolls back a stale staged copy after %s',
  async (cause) => {
    const { w, copy, refs } = await fixture();
    const gate = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const driver = await destination(w, () => {
      ready.resolve();
      return gate.promise;
    });
    const job = w.operations.submit(copy);
    await ready.promise;
    try {
      if (cause === 'disconnect') await w.connections.disconnect('files');
      else await w.attributes.update(refs[1]!, { site: 42 });
    } finally {
      gate.resolve();
    }
    await expect(job.result).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(driver.rollback).toHaveBeenCalledOnce();
    expect(driver.files.size).toBe(0);
  },
);

it('rejects a stale selection after approval without publishing a late edit', async () => {
  const { w, refs, request, commits } = await fixture();
  await expect(
    w.operations.execute(request, {
      approve: async () => {
        await w.attributes.update(refs[1]!, { site: 99 });
        return true;
      },
    }),
  ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  expect(commits).toHaveBeenCalledOnce();
  expect(w.getProperties(refs[1]!)).toEqual({ site: 99 });
  expect(w.getSource('sites')!.getBounds()).toEqual([1, 1, 3, 3]);
});

it('reconciles a lost commit reply without publishing a second copy', async () => {
  const { w, copy } = await fixture();
  const driver = await destination(w, undefined, 'lost-reply');
  await expect(w.operations.execute(copy)).resolves.toMatchObject({
    resourceId: 'result',
    externalRevision: 'v1',
  });
  expect(driver.files.size).toBe(1);
  expect(driver.prepare).toHaveBeenCalledOnce();
  expect(driver.rollback).not.toHaveBeenCalled();
});

it('keeps the reconciliation key when cancellation races a lost durable commit reply', async () => {
  const { w, copy } = await fixture();
  const written = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const driver = await destination(w, undefined, 'unknown', () => {
    written.resolve();
    return reply.promise;
  });
  const task = w.operations.submit(copy);
  await written.promise;
  task.cancel();
  reply.resolve();
  const requestId = driver.prepare.mock.calls[0][0].requestId;
  await expect(task.result).rejects.toMatchObject({
    code: 'COMMIT_FAILED',
    details: { requestId },
  });
  expect(task.state).toBe('failed');
  expect(driver.files.size).toBe(1);
  expect(driver.rollback).not.toHaveBeenCalled();
});

it('cleans up an uncommitted write when receipt inspection confirms absence', async () => {
  const { w, copy } = await fixture();
  const driver = await destination(w, undefined, 'absent');
  await expect(w.operations.execute(copy)).rejects.toMatchObject({ code: 'COMMIT_FAILED' });
  expect(driver.files.size).toBe(0);
  expect(driver.rollback).toHaveBeenCalledOnce();
});

it('runs two exports on a registered connection with distinct destinations', async () => {
  const { w, copy } = await fixture();
  const driver = await destination(w);
  const other = { ...copy, output: { ...copy.output, resource: 'files/another' } };
  await Promise.all([w.operations.execute(copy), w.operations.execute(other)]);
  expect([...driver.files.keys()].sort()).toEqual(['another', 'result']);
});
