// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { removePlugin, type EmapOptions } from '../../../src';
import { editingPlugin, editorPreset } from '../../../src/runtime/presets/editor';
import { layer, locations, mount, nextFrame } from '../sdk/display-host';

function mountWithoutEditing(authorize?: EmapOptions['authorize']) {
  return mount({ preset: removePlugin(editorPreset, editingPlugin), authorize }, true);
}

it.each(['vertex', 'draw'])(
  'rolls back an editor installation blocked by a host-owned %s tool',
  async (id) => {
    const map = await mountWithoutEditing();
    const canvases = () => [...map.getContainer().querySelectorAll('canvas')];
    const original = canvases();
    const tools = map.interactions.list();
    const release = map.interactions.register({ id });
    map.interactions.activate(id);
    const failed = map.use(editingPlugin);
    await expect(failed.ready).rejects.toThrow();
    expect(map.services.has('editing')).toBe(false);
    expect.soft(map.interactions.list()).toEqual([...tools, id]);
    expect(map.interactions.active()).toBe(id);
    expect.soft(canvases()).toHaveLength(original.length);

    release();
    const retry = map.use(editingPlugin);
    await retry.ready;
    expect(map.interactions.list()).toEqual([...tools, 'vertex', 'draw']);
    expect(canvases()).toHaveLength(original.length + 1);
    map.interactions.activate('draw');
    await retry.dispose();
    expect(map.interactions.list()).toEqual(tools);
    expect(map.interactions.active()).toBeUndefined();
    expect(canvases()).toEqual(original);
  },
);

it('releases the session if binding keyboard input fails after registration', async () => {
  const map = await mountWithoutEditing();
  const container = map.getContainer();
  const tools = map.interactions.list();
  const original = [...container.querySelectorAll('canvas')];
  const listener = vi.spyOn(container, 'addEventListener').mockImplementationOnce(() => {
    throw new Error('Host refused keyboard input');
  });
  try {
    await expect(map.use(editingPlugin).ready).rejects.toThrow('Host refused keyboard input');
  } finally {
    listener.mockRestore();
  }
  expect(map.services.has('editing')).toBe(false);
  expect(map.interactions.list()).toEqual(tools);
  expect([...container.querySelectorAll('canvas')]).toEqual(original);
  await map.use(editingPlugin).ready;
});

it('releases tools and the overlay when installation is cancelled before readiness', async () => {
  const map = await mountWithoutEditing();
  const tools = map.interactions.list();
  const count = map.getContainer().querySelectorAll('canvas').length;
  const session = map.use(editingPlugin);
  const cancelled = expect(session.ready).rejects.toMatchObject({ code: 'SERVICE_DISPOSED' });
  await session.dispose();
  await cancelled;
  expect(map.services.has('editing')).toBe(false);
  expect(map.interactions.list()).toEqual(tools);
  expect(map.getContainer().querySelectorAll('canvas')).toHaveLength(count);
  const retry = map.use(editingPlugin);
  await retry.ready;
  expect(map.services.has('editing')).toBe(true);
});

it('cancels a pending vertex edit on unload even when neither tool is active', async () => {
  const approval = Promise.withResolvers<boolean>();
  const map = await mountWithoutEditing(({ operation }) =>
    operation === 'vertex.move' ? approval.promise : true,
  );
  const { target, ref } = await locations(map);
  map.addLayer(layer()).jumpTo({ center: [0, 0], scale: 6 });
  await nextFrame(map);
  const session = map.use(editingPlugin);
  await session.ready;
  map.editing.setTarget(target);
  const vertex = map.editing.nearestVertex(map.project(-12, 0))!;
  const start = map.editing.beginVertex(vertex);
  map.editing.preview([2, 3]);
  const finish = map.editing.finish();
  expect(map.editing.previewing).toBe(true);
  await session.dispose();
  const fresh = map.use(editingPlugin);
  await fresh.ready;
  approval.resolve(true);
  await start;
  await expect(finish).resolves.toEqual({ changed: false });
  expect(map.editing.previewing).toBe(false);
  expect(map.features.bounds(ref('a'))).toEqual([-12, 0, -12, 0]);
});
