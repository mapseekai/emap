// @vitest-environment jsdom
import { connectionPlugin } from '@mapseekai/emap/presets/headless';
import { it, expect, vi } from 'vitest';
import { mount, locations, layer } from '../sdk/display-host';

import {
  createWorkspace,
  editorPreset,
  viewerPreset,
  createViewer,
  removePlugin,
} from '@mapseekai/emap';
import { linkMaps } from '@mapseekai/emap/display';
import { renderPlugin } from '@mapseekai/emap/presets/viewer';
import { onTestFinished } from 'vitest';
import { host } from '../sdk/display-host';

it('deduplicates local event handlers, releases the replacement independently, and removes once before recursive dispatch', async () => {
  const map = await mount();
  const peer = await mount();
  const calls = vi.fn();
  const detached = map.on('move', calls);
  const current = map.on('move', calls);
  detached();
  peer.on('move', calls);
  const once = vi.fn(() => {
    map.jumpTo({ center: [3, 4], scale: 7 });
  });
  map.once('move', once);
  map.jumpTo({ center: [1, 2], scale: 6 });
  expect(once).toHaveBeenCalledOnce();
  expect(calls).toHaveBeenCalledTimes(2);
  current();
  current();
  map.jumpTo({ center: [5, 6], scale: 8 });
  expect(calls).toHaveBeenCalledTimes(2);
  peer.jumpTo({ center: [1, 1], scale: 8 });
  expect(calls).toHaveBeenCalledTimes(3);
  peer.off('move', calls);
  peer.jumpTo({ center: [4, 1], scale: 8 });
  expect(calls).toHaveBeenCalledTimes(3);
});

it('synchronizes two cameras with explicit style pairs, avoiding feedback and restoring independent updates on release', async () => {
  const a = await mount(),
    b = await mount(),
    c = await mount();
  for (const [map, id] of [
    [a, 'left'],
    [b, 'right'],
    [c, 'third'],
  ] as const) {
    await locations(map, id);
    map.addLayer(layer(id, id));
  }
  const errors = vi.fn();
  const detach = linkMaps(a, b, {
    camera: true,
    styles: [['left', 'right']],
    bidirectional: true,
    onError: errors,
  });
  const moved = vi.fn();
  a.on('move', moved);
  b.on('move', moved);
  a.jumpTo({ center: [1, 2], scale: 25 });
  await vi.waitFor(() => expect(b.getCamera()).toEqual(a.getCamera()));
  expect(moved).toHaveBeenCalledTimes(2);
  expect(c.getCamera()).not.toEqual(a.getCamera());
  b.setPaintProperty('right', 'circle-radius', 11);
  expect(a.getLayer('left')).toMatchObject({
    id: 'left',
    source: 'left',
    paint: { 'circle-radius': 11 },
  });
  expect(c.getLayer('third')).toMatchObject({ paint: { 'circle-radius': 6 } });
  detach();
  detach();
  b.setLayerVisibility('right', false);
  a.jumpTo({ center: [4, 5], scale: 11 });
  expect(a.getLayer('left')?.layout?.visibility).not.toBe('none');
  expect(b.getCamera().center).toEqual([1, 2]);
  expect(errors).not.toHaveBeenCalled();
});

it.each(['access refresh', 'hosting map disposal'])(
  'keeps a plan bound to the originating map through %s',
  async (state) => {
    const workspace = await createWorkspace({ preset: editorPreset, crs: 'EPSG:4490' });
    onTestFinished(() => workspace.dispose());
    const editor = await mount({ workspace }, true);
    const sibling = await mount({ workspace }, true);
    const input = {
      id: 'park',
      type: 'vector' as const,
      sourceCrs: workspace.crs,
      data: { type: 'Point', coordinates: [4, 9] },
    };
    const staged = await editor.sources.preflightSource({ entry: input });
    if (staged.status !== 'ready') throw new Error('Missing input plan');
    const version = editor.sources;
    if (state === 'access refresh') await workspace.invalidateAccess();
    else await editor.dispose();
    await expect(sibling.sources.confirmSource(staged.plan)).rejects.toMatchObject({
      code: 'STALE_REFERENCE',
    });
    expect(workspace.hasSource('park')).toBe(false);
    expect(sibling.getLayers()).toEqual([]);
    if (state === 'access refresh')
      await expect(version.confirmSource(staged.plan)).rejects.toMatchObject({
        code: 'STALE_REFERENCE',
      });
    else
      expect(() => version.getSources()).toThrowError(
        expect.objectContaining({ code: 'SERVICE_DISPOSED' }),
      );
    await sibling.addSource(input.id, input, { sourceCrs: input.sourceCrs });
    expect(sibling.getSource(input.id)?.getCRS()).toMatchObject({ coordinateSystem: 'EPSG:4490' });
  },
);

it('does not let a late driver read publish after its editing map closes or mutate a new map reusing that ID', async () => {
  const workspace = await createWorkspace({ preset: editorPreset, plugins: [connectionPlugin] });
  onTestFinished(() => workspace.dispose());
  const read = Promise.withResolvers<void>();
  const deliver = Promise.withResolvers<void>();
  const closed = vi.fn(async () => {});
  workspace.connections.register(
    { id: 'disk', name: 'Local assets', type: 'file', assetId: 'records' },
    async () => ({
      list: async () => [],
      close: closed,
      read: async () => {
        read.resolve();
        await deliver.promise;
        return { value: { type: 'Point', coordinates: [4, 6] }, complete: true };
      },
    }),
  );
  const first = await mount({ workspace, instanceId: 'main' }, true);
  const pending = first.addSource('pending', {
    type: 'vector',
    resources: [{ connectionId: 'disk', resourceId: 'file', mode: 'linked' }],
  });
  const aborted = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  await read.promise;
  await first.dispose();
  const fresh = await mount({ workspace, instanceId: 'main' }, true);
  const commits = vi.fn();
  fresh.on('commit', commits);
  deliver.resolve();
  await aborted;
  expect(fresh.hasSource('pending')).toBe(false);
  expect(commits).not.toHaveBeenCalled();
  expect(fresh.canUndo()).toBe(false);
  await locations(fresh, 'pending');
  expect(fresh.getSources().map((s) => s.id)).toEqual(['pending']);
  await fresh.dispose();
  await workspace.dispose();
  expect(closed).toHaveBeenCalledOnce();
});

it('retains a service configuration and its independent map-owned control across provider replacement', async () => {
  const map = await mount();
  const trace: string[] = [];
  const control = {
    onAdd() {
      trace.push('attach');
      return document.createElement('output');
    },
    onRemove() {
      trace.push('remove');
    },
  };
  const consumer = map.use({
    name: 'localized-control',
    inject: ['clientMap', 'locale'],
    apply(ctx) {
      const client = ctx.clientMap;
      client.addControl(control);
      ctx.effect(() => () => {
        client.removeControl(control);
      });
    },
  });
  const provider = map.use((ctx) => {
    ctx.provide('locale', { id: 'en' });
  });
  await Promise.all([consumer.ready, provider.ready]);
  expect(trace).toEqual(['attach']);
  await expect(provider.dispose()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
  await consumer.dispose();
  expect(trace).toEqual(['attach', 'remove']);
  await provider.dispose();
});

it('cleans an unavailable renderer bootstrap and allows the same element, workspace and instance name to mount again', async () => {
  const workspace = await createWorkspace();
  onTestFinished(() => workspace.dispose());
  const { container } = host();
  const before = container.childElementCount;
  const api: { getContext(type: string): unknown } = HTMLCanvasElement.prototype;
  const getContext = vi.spyOn(api, 'getContext').mockReturnValue(null);
  try {
    await expect(
      createViewer({
        workspace,
        container,
        instanceId: 'retry',
        renderer: 'canvas2d',
        autoResize: false,
      }),
    ).rejects.toThrow();
    expect(container.childElementCount).toBe(before);
  } finally {
    getContext.mockRestore();
  }
  const recovered = await mount({ workspace, container, instanceId: 'retry' });
  expect(recovered.services.has('rendering')).toBe(true);
  expect(recovered.tools.list()).toEqual(expect.arrayContaining(['pan', 'wheel']));
});

it('keeps a minimal map headless until its rendering provider is present', async () => {
  const preset = removePlugin(viewerPreset, renderPlugin);
  const map = await mount({ preset: { workspace: preset.workspace, emap: [] } });
  expect(map.getContainer().querySelector('canvas')).toBeNull();
  expect(map.services.has('rendering')).toBe(false);
  const plugin = map.use(renderPlugin);
  await plugin.ready;
  expect(map.getContainer().querySelector('canvas')).toBeTruthy();
  await plugin.dispose();
  expect(map.getContainer().querySelector('canvas')).toBeNull();
  expect(map.hasSource('missing')).toBe(false);
});
