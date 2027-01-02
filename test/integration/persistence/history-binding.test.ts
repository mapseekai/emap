import { connectionPlugin } from '@mapseekai/emap/presets/headless';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createWorkspace, editorPreset, CRSDefinitions } from '../../../src';
import { persistencePlugin } from '../../../src/runtime/plugins/persistence';

async function fixture(loss?: 'reply' | 'inspect') {
  const w = await createWorkspace({
    preset: editorPreset,
    crs: CRSDefinitions.WGS84,
    plugins: [connectionPlugin, persistencePlugin],
  });
  const close = vi.fn(async () => {});
  let confirmed: string | undefined;
  let saved: Uint8Array | undefined;
  let offline = loss === 'inspect';
  onTestFinished(() => w.dispose());
  w.connections.register(
    { id: 'files', name: 'Files', type: 'file', assetId: 'geo' },
    async () => ({
      list: async () => [],
      read: async () => ({ value: saved, complete: true, externalRevision: 'v1' }),
      inspect: async (requestId) => {
        if (offline) {
          offline = false;
          throw new Error('Offline');
        }
        return requestId === confirmed
          ? { requestId, resourceId: 'saved.json', externalRevision: 'v1' }
          : undefined;
      },
      close,
      prepare: async ({ target, requestId, files }) => ({
        rollback: async () => {},
        commit: async () => {
          saved = files[0].content;
          confirmed = requestId;
          if (loss === 'reply') throw new Error('Reply lost');
          return { requestId, resourceId: target.resourceId, externalRevision: 'v1' };
        },
      }),
    }),
  );
  const point = (id: string) =>
    w.addSource(
      id,
      {
        type: 'vector',
        format: 'geojson',
        data: {
          type: 'Feature',
          id,
          properties: { name: id },
          geometry: { type: 'Point', coordinates: [1, 2] },
        },
      },
      { target: 'new' },
    );
  const save = () =>
    w.persistence.saveAs('sites', {
      connectionId: 'files',
      resourceId: 'saved.json',
      format: 'geojson',
    });
  return { w, point, save, close, requestId: () => confirmed };
}

it.each(['reply', 'inspect'] as const)(
  'protects an unconfirmed binding from history and removal after a lost %s',
  async (loss) => {
    const { w, point, save, requestId, close } = await fixture(loss);
    await point('sites');
    await expect(save()).rejects.toMatchObject({
      code: 'COMMIT_FAILED',
      details: { requestId: expect.any(String) },
    });
    const request = requestId();
    expect(request).toBeTruthy();
    expect(w.persistence.status('sites').unresolvedRequest).toBe(request);
    await expect(w.history.undoAsync()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
    expect(w.hasSource('sites')).toBe(true);
    await w.history.clear();
    await expect(w.removeSource('sites')).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
    expect(w.persistence.status('sites').unresolvedRequest).toBe(request);
    await expect(w.persistence.reconcile('sites')).resolves.toMatchObject({ requestId: request });
    expect(w.persistence.status('sites').unresolvedRequest).toBeUndefined();
    expect(w.persistence.status('sites').target?.externalRevision).toBe('v1');
    await w.removeSource('sites');
    await w.connections.close('files');
    expect(close).toHaveBeenCalled();
  },
);

it('makes the verified receipt, clean status and baseline visible in the binding commit', async () => {
  const { w, point, save } = await fixture();
  await point('sites');
  const observed: unknown[] = [];
  w.on('commit', () => observed.push(w.persistence.status('sites')));
  await save();
  const confirmed = w.persistence.status('sites');
  expect(confirmed.saved).toBeDefined();
  expect(confirmed.pending).toBe(false);
  expect(confirmed.unresolvedRequest).toBeUndefined();
  expect(observed).toEqual([confirmed]);
});

it('keeps edits and unrelated history without undoing a durable binding or orphaning its lease', async () => {
  const { w, close, point, save } = await fixture();
  await point('independent');
  await point('sites');
  const target = {
    sourceId: 'sites',
    dataLayerId: w.getSource('sites')!.getLayers()[0].id,
    featureId: 'sites',
  };
  await w.attributes.update(target, { name: 'saved' });
  await save();
  expect(w.persistence.status('sites').pending).toBe(false);
  expect(await w.history.undoAsync()).toBe(true);
  expect(w.getProperties(target).name).toBe('sites');
  expect(w.persistence.status('sites').pending).toBe(true);
  expect(await w.history.undoAsync()).toBe(true);
  expect(w.hasSource('independent')).toBe(false);
  expect(w.hasSource('sites')).toBe(true);
  expect(await w.history.undoAsync()).toBe(false);
  expect(await w.history.redoAsync()).toBe(true);
  expect(w.hasSource('independent')).toBe(true);
  expect(await w.history.redoAsync()).toBe(true);
  expect(w.getProperties(target).name).toBe('saved');
  expect(w.persistence.status('sites').target).toMatchObject({
    connectionId: 'files',
    resourceId: 'saved.json',
  });
  await w.history.clear();
  await w.removeSource('sites');
  await w.connections.close('files');
  expect(close).toHaveBeenCalledTimes(1);
});
