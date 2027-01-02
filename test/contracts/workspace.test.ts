// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { createRuntime, createViewer, createWorkspace } from '@mapseekai/emap';
import type {
  MapAccess,
  Services,
  WorkspaceServices,
  WorkspaceView,
} from '@mapseekai/emap/contracts';
import { dataPlugin, featuresPlugin } from '@mapseekai/emap/presets/headless';
import {
  type RowReader,
  inMemoryRows,
  readerChecks,
  serviceContract,
  verifyDetachedRows,
} from './service';

function roads() {
  return {
    type: 'vector' as const,
    data: {
      type: 'Feature',
      id: 'A',
      properties: { name: 'Brook' },
      geometry: { type: 'Point', coordinates: [2, 3] },
    },
  };
}

async function workspaceRows(mode: 'viewer' | 'headless') {
  const workspace = await createWorkspace({ preset: { workspace: [dataPlugin, featuresPlugin] } });
  const map =
    mode === 'viewer'
      ? await createViewer({
          workspace,
          container: document.createElement('div'),
          preset: { workspace: [dataPlugin, featuresPlugin], emap: [] },
          autoResize: false,
        })
      : undefined;
  const access: MapAccess | undefined = map;
  const view: WorkspaceView = access?.workspace ?? workspace;
  const services: Services<WorkspaceServices> = view.services;
  const reader = services.require('features');
  await workspace.addSource('roads', roads());
  const target = () => ({
    sourceId: 'roads',
    dataLayerId: view.sources.getSource('roads')!.getLayers()[0].id,
  });
  const snapshot = reader.snapshot(target());
  const api: RowReader = {
    read(signal) {
      const { geometry } = reader.page(target(), { signal, geometry: true }).items[0];
      if (geometry?.type !== 'Point') throw new Error('Expected a point');
      return { coordinates: geometry.coordinates };
    },
    async replace() {
      await workspace.removeSource('roads');
      await workspace.addSource('roads', roads());
    },
    readOriginal() {
      reader.page(target(), { snapshot });
    },
    subscribe(next) {
      return workspace.on('commit', next);
    },
  };
  return {
    api,
    async dispose() {
      await map?.dispose();
      await workspace.dispose();
    },
  };
}

serviceContract('Memory reader', inMemoryRows, readerChecks);
for (const mode of ['headless', 'viewer'] as const)
  serviceContract(mode, () => workspaceRows(mode), readerChecks);

it('rejects an adapter that leaks its editable coordinates', async () => {
  const fixture = await inMemoryRows();
  const shared = [2, 3];
  fixture.api.read = () => ({ coordinates: shared });
  expect(() => verifyDetachedRows(fixture.api)).toThrow(/expected/);
  await fixture.dispose();
});

it('keeps two sibling workspaces and two borrowed map views isolated through disposal', async () => {
  const runtime = createRuntime();
  const first = await createWorkspace({ runtime });
  const other = await createWorkspace({ runtime });
  const mount = (instanceId: string) =>
    createViewer({
      workspace: first,
      instanceId,
      container: document.createElement('div'),
      preset: { emap: [] },
      autoResize: false,
      readOnly: true,
    });
  const a = await mount('a');
  const b = await mount('b');
  try {
    await first.addSource('roads', roads());
    expect(other.getSource('roads')).toBeUndefined();
    expect(a.getSource('roads')?.readOnly).toBe(true);
    const read = a.sources.getSources;
    await expect(a.sources.removeSource('roads')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await a.dispose();
    await a.dispose();
    expect(() => read()).toThrowError(expect.objectContaining({ code: 'SERVICE_DISPOSED' }));
    expect(b.getSource('roads')?.getLayers()[0].featureCount).toBe(1);
    expect(first.getSource('roads')).toBeDefined();
  } finally {
    await a.dispose();
    await b.dispose();
    await first.dispose();
    await other.dispose();
    await runtime.dispose();
  }
});
