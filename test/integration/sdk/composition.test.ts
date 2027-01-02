// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import type { MapControl, MapInstance, ControlPosition } from '../../../src';
import { createWorkspace, createRuntime } from '../../../src';
import { host, mount, locations, layer } from './display-host';
import { editorPreset } from '../../../src/runtime/presets/editor';
import { removePlugin, defineComponent, publish } from '../../../src/runtime/sdk/runtime';
import { viewerPreset, navigationPlugin } from '../../../src/runtime/presets/viewer';
import type { InteractionService } from '../../../src/runtime/contracts';
import { ToolControl } from '../../../src/ui/map-controls';

function probe(position?: ControlPosition) {
  const element = document.createElement('button');
  const control = {
    position,
    onAdd: vi.fn((_client: MapInstance) => element),
    onRemove: vi.fn((_client: MapInstance) => {}),
  } satisfies MapControl;
  return { element, control };
}
it.each(['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const)(
  'owns a %s control from attachment through teardown',
  async (position) => {
    const map = await mount();
    const { control, element } = probe(position);
    expect(map.addControl(control)).toBe(map);
    expect(control.onAdd).toHaveBeenCalledWith(map);
    const parent = element.parentElement!;
    expect(parent.classList.contains('emap-ctrl-' + position)).toBe(true);
    expect(parent.parentElement).toBe(map.getContainer());
    expect(parent.style.pointerEvents).toBe('none');
    expect(element.style.pointerEvents).toBe('auto');
    expect(() => map.addControl(control)).toThrow(
      expect.objectContaining({ code: 'RESOURCE_IN_USE' }),
    );
    expect(control.onAdd).toHaveBeenCalledOnce();
    expect(map.removeControl(control)).toBe(map);
    expect(control.onRemove).toHaveBeenCalledWith(map);
    expect(element.isConnected).toBe(false);
    expect(parent.isConnected).toBe(false);
    map.removeControl(control);
    expect(control.onRemove).toHaveBeenCalledOnce();
    map.addControl(control, 'bottom-left');
    expect(element.parentElement?.className).toBe('emap-ctrl-bottom-left');
    await map.dispose();
    expect(control.onRemove).toHaveBeenCalledTimes(2);
    expect(element.isConnected).toBe(false);
  },
);

it('maintains sibling order and releases only the empty control corner', async () => {
  const map = await mount();
  const first = probe(),
    second = probe(),
    third = probe('top-left');
  map.addControl(first.control).addControl(second.control).addControl(third.control);
  const corner = first.element.parentElement!;
  expect([...corner.children]).toEqual([first.element, second.element]);
  expect(corner).not.toBe(third.element.parentElement);
  map.removeControl(first.control);
  expect([...corner.children]).toEqual([second.element]);
  map.removeControl(second.control);
  expect(corner.isConnected).toBe(false);
  expect(third.element.isConnected).toBe(true);
});

it('unwinds a control if its DOM cannot be attached and allows a clean retry', async () => {
  const map = await mount();
  const { control, element } = probe();
  const container = map.getContainer();
  const fail = vi.spyOn(container, 'appendChild').mockImplementationOnce(() => {
    throw new Error('dom refused control');
  });
  try {
    expect(() => map.addControl(control)).toThrow('dom refused control');
    expect(control.onRemove).toHaveBeenCalledWith(map);
    expect(element.isConnected).toBe(false);
    expect(container.querySelector('.emap-ctrl-top-right')).toBeNull();
  } finally {
    fail.mockRestore();
  }
  expect(map.addControl(control)).toBe(map);
  expect(element.isConnected).toBe(true);
});

it('detaches a failed removal before the next attachment and leaves other maps alone', async () => {
  const map = await mount();
  const peer = await mount();
  const first = probe(),
    second = probe();
  map.addControl(first.control);
  peer.addControl(second.control);
  first.control.onRemove.mockImplementationOnce(() => {
    throw new Error('release failed');
  });
  expect(() => map.removeControl(first.control)).toThrow('release failed');
  expect(first.element.isConnected).toBe(false);
  expect(second.element.isConnected).toBe(true);
  map.addControl(first.control);
  expect(first.control.onAdd).toHaveBeenCalledTimes(2);
  await map.dispose();
  expect(second.element.isConnected).toBe(true);
  expect(second.control.onRemove).not.toHaveBeenCalled();
});

it('tears down a shared control shell once and blocks use while the view is closing', async () => {
  const map = await mount();
  const teardown = vi.fn();
  const installation = map.use((ctx) => {
    ctx.effect(() => () => {
      teardown();
    });
  });
  await installation.ready;
  const first = probe(),
    second = probe();
  map.addControl(first.control).addControl(second.control);
  const release = map.dispose();
  expect(() => map.addControl(probe().control)).toThrow();
  await Promise.all([release, map.dispose(), map.remove()]);
  expect(first.control.onRemove).toHaveBeenCalledOnce();
  expect(second.control.onRemove).toHaveBeenCalledOnce();
  expect(teardown).toHaveBeenCalledOnce();
  expect(map.getContainer().querySelectorAll('canvas')).toHaveLength(0);
  expect(map.getContainer().querySelectorAll('[class^="emap-ctrl-"]')).toHaveLength(0);
});

it('revokes a control hosted by a disabled tool without removing provider-owned registrations', async () => {
  const map = await mount();
  const control = new ToolControl({
    tool: 'choose',
    title: 'Choose rows',
    icon: document.createElement('span'),
  });
  const handle = map.use({
    inject: ['clientMap'],
    apply() {
      return map.tools.register({ id: 'choose' });
    },
  });
  await handle.ready;
  map.addControl(control);
  const button = map
    .getContainer()
    .querySelector<HTMLButtonElement>('button[aria-label="Choose rows"]')!;
  button.click();
  expect(map.tools.active()).toEqual('choose');
  await handle.dispose();
  expect(map.tools.active()).toBeUndefined();
  expect(button.disabled).toBe(true);
  expect(button.getAttribute('aria-pressed')).toBe('false');
  const second = map.use(() => map.tools.register({ id: 'choose' }));
  await second.ready;
  expect(button.disabled).toBe(false);
  map.removeControl(control);
  map.addControl(control);
  expect(button.isConnected).toBe(false);
  expect(map.getContainer().querySelector('button')!.disabled).toBe(false);
  map.removeControl(control);
  expect(map.tools.list()).toContain('choose');
  await second.dispose();
});

it('scopes controls, tools, commits and display ownership to each active view', async () => {
  const runtime = createRuntime({ plugins: editorPreset.runtime });
  const workspace = await createWorkspace({ runtime, preset: editorPreset });
  const left = await mount({ workspace, instanceId: 'left' }, true);
  const right = await mount({ workspace, instanceId: 'right' }, true);
  try {
    const { ref } = await locations(workspace);
    const leftEvents = vi.fn(),
      rightEvents = vi.fn();
    const release = left.on('selection', leftEvents);
    right.on('selection', rightEvents);
    left.selection.set([ref('a')]);
    right.selection.set([ref('b')]);
    expect(left.selection.getAll()).toEqual([ref('a')]);
    expect(right.selection.getAll()).toEqual([ref('b')]);
    expect(leftEvents).toHaveBeenCalledExactlyOnceWith([ref('a')]);
    expect(rightEvents).toHaveBeenCalledExactlyOnceWith([ref('b')]);
    left.addLayer(layer('west'));
    right.addLayer(layer('east'));
    expect(left.getLayers().map((l) => l.id)).toEqual(['west']);
    expect(right.getLayers().map((l) => l.id)).toEqual(['east']);
    release();
    await left.dispose();
    expect(workspace.getSource('cities')?.getLayers()[0].featureCount).toBe(3);
    await new Promise<void>((resolve) => right.once('render', () => resolve()));
    expect(right.queryFeatures(right.project(12, 0))[0]).toMatchObject({
      kind: 'vector',
      feature: ref('b'),
    });
    expect(right.selection.getAll()).toEqual([ref('b')]);
    expect(leftEvents).toHaveBeenCalledTimes(1);
    await expect(workspace.dispose()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
  } finally {
    await Promise.all([left.dispose(), right.dispose()]);
    await workspace.dispose();
    await runtime.dispose();
  }
});
it('keeps a host-owned child when replacing a control or removing the map', async () => {
  const { container } = host();
  const sibling = container.appendChild(document.createElement('aside'));
  const map = await mount({ container });
  const { control } = probe();
  map.addControl(control);
  await map.dispose();
  expect(container.children).toHaveLength(1);
  expect(container.firstElementChild).toBe(sibling);
  expect(() => map.getCamera()).toThrow(expect.objectContaining({ code: 'SERVICE_DISPOSED' }));
});

it('reserves an installation before calling user code and releases the reservation when setup fails', async () => {
  const map = await mount();
  const { control, element } = probe();
  control.onAdd.mockImplementationOnce(() => {
    expect(() => map.addControl(control)).toThrow(
      expect.objectContaining({ code: 'RESOURCE_IN_USE' }),
    );
    throw new Error('partial host');
  });
  expect(() => map.addControl(control)).toThrow('partial host');
  expect(control.onAdd).toHaveBeenCalledOnce();
  expect(control.onRemove).not.toHaveBeenCalled();
  map.addControl(control);
  expect(element.isConnected).toBe(true);
  map.removeControl(control);
  expect(control.onRemove).toHaveBeenCalledOnce();
});

it('releases a control which synchronously closes its map during onAdd', async () => {
  const map = await mount();
  const { control, element } = probe();
  control.onAdd.mockImplementationOnce((view) => {
    void view.dispose();
    return element;
  });
  expect(() => map.addControl(control)).toThrow(
    expect.objectContaining({ code: 'SERVICE_DISPOSED' }),
  );
  await map.dispose();
  expect(element.isConnected).toBe(false);
  expect(control.onRemove).toHaveBeenCalledOnce();
  expect(map.getContainer().querySelector('[class^="emap-ctrl-"]')).toBeNull();
});

it('releases the owned tool in a closing view without reopening external service handles or controls', async () => {
  const map = await mount();
  const controls = map.tools;
  const cleanup = vi.fn();
  const install = map.use(() => controls.register({ id: 'preview', cancel: cleanup }));
  await install.ready;
  const control = new ToolControl({
    tool: 'preview',
    title: 'Preview',
    icon: document.createElement('span'),
  });
  const observed = vi.fn();
  const callback = probe();
  callback.control.onRemove.mockImplementation(() => {
    observed();
    expect(() => controls.list()).toThrow(expect.objectContaining({ code: 'SERVICE_DISPOSED' }));
    expect(() => map.addControl(probe().control)).toThrow();
    expect(() => map.use(() => {})).toThrow();
  });
  map.addControl(control).addControl(callback.control);
  map.getContainer().querySelector<HTMLButtonElement>('[aria-label="Preview"]')!.click();
  expect(controls.active()).toEqual('preview');
  const stop = map.dispose();
  expect(() => controls.list()).toThrow(expect.objectContaining({ code: 'SERVICE_DISPOSED' }));
  await stop;
  expect(cleanup).toHaveBeenCalledOnce();
  expect(observed).toHaveBeenCalledOnce();
});

it('uses an independent InteractionService from a real ToolControl after navigation replacement and reinstallation', async () => {
  const map = await mount({ preset: removePlugin(viewerPreset, navigationPlugin) });
  const acquire = vi.fn(),
    release = vi.fn(),
    stop = vi.fn();
  const alternate = defineComponent({
    name: 'fixture.host-tools',
    provides: ['interactions'],
    apply(ctx) {
      let mode: string | undefined;
      const api: InteractionService = {
        register: () => () => {},
        list: () => ['inspect'],
        active: () => mode,
        acquire(id) {
          acquire(id);
          mode = id;
          return () => {
            release(id);
            mode = undefined;
          };
        },
        activate(id) {
          mode = id;
        },
        enable(id) {
          mode = id;
        },
        disable(id) {
          if (id === mode) mode = undefined;
        },
        enabled(id) {
          return id === mode;
        },
        cancel() {
          mode = undefined;
        },
      };
      ctx.effect(() => stop);
      publish(ctx, 'interactions', api);
    },
  });
  const control = new ToolControl({
    tool: 'inspect',
    title: 'Inspect only',
    icon: document.createElement('span'),
  });
  for (const count of [1, 2]) {
    const plugin = map.use(alternate);
    await plugin.ready;
    expect(map.services.has('editing')).toBe(false);
    const tools = map.tools;
    map.addControl(control);
    const button = map
      .getContainer()
      .querySelector<HTMLButtonElement>('button[aria-label="Inspect only"]')!;
    button.click();
    expect(acquire).toHaveBeenCalledTimes(count);
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(map.tools.active()).toBe('inspect');
    map.removeControl(control);
    expect(release).toHaveBeenCalledTimes(count);
    await plugin.dispose();
    expect(stop).toHaveBeenCalledTimes(count);
    expect(map.services.has('interactions')).toBe(false);
    expect(() => tools.active()).toThrowError(
      expect.objectContaining({ code: 'SERVICE_DISPOSED' }),
    );
    button.click();
    expect(acquire).toHaveBeenCalledTimes(count);
  }
  await map.use(navigationPlugin).ready;
  expect(map.tools.list()).not.toContain('inspect');
  const { ref } = await locations(map);
  map.addLayer(layer());
  await new Promise<void>((resolve) => map.once('render', () => resolve()));
  expect(map.queryFeatures(map.project(-12, 0))[0]).toMatchObject({ feature: ref('a') });
});
