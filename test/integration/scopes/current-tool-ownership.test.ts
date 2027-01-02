// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createViewer } from '../../../src/runtime/presets/viewer';
import { ToolControl } from '../../../src/ui/map-controls';
import { ToolController } from '../../../src/engine/view/tools';

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

it('validates tool identity and lets only its own registration remove a tool', () => {
  const modes = new ToolController();
  const first = modes.register({ id: 'inspect' });
  expect(modes.list()).toEqual(['inspect']);
  expect(() => modes.register({ id: 'inspect' })).toThrow(
    expect.objectContaining({ code: 'INVALID_INPUT' }),
  );
  expect(() => modes.register({ id: '   ' })).toThrow(
    expect.objectContaining({ code: 'INVALID_INPUT' }),
  );
  first();
  const start = vi.fn();
  const current = modes.register({ id: 'inspect', activate: start });
  first();
  modes.enable('inspect');
  modes.enable('inspect');
  expect(start).toHaveBeenCalledOnce();
  expect(modes.active()).toBe('inspect');
  current();
  expect(modes.list()).toEqual([]);
  expect(() => modes.activate('inspect')).toThrow(
    expect.objectContaining({ code: 'SERVICE_UNAVAILABLE' }),
  );
  modes.dispose();
});

it('restores the active gesture after a competing tool fails, keeping navigation enabled', () => {
  const actions: string[] = [];
  const tools = new ToolController();
  tools.register({
    id: 'pan',
    mode: 'navigation',
    activate: () => {
      actions.push('pan');
    },
  });
  tools.register({
    id: 'move',
    activate: () => {
      actions.push('move');
    },
    cancel: () => {
      actions.push('cancel');
    },
    deactivate: () => {
      actions.push('release');
    },
  });
  tools.register({
    id: 'bad',
    activate() {
      throw new Error('setup aborted');
    },
  });
  tools.activate('pan');
  tools.activate('move');
  expect(() => tools.activate('bad')).toThrow('setup aborted');
  expect(tools.active()).toBe('move');
  expect(tools.enabled('pan')).toBe(true);
  expect(actions).toEqual(['pan', 'move', 'cancel', 'release', 'move']);
  tools.dispose();
  expect(tools.list()).toEqual([]);
  expect(actions.slice(-2)).toEqual(['cancel', 'release']);
});

it('removes every interaction after one cancel handler throws and reports cleanup failure', () => {
  const controller = new ToolController();
  const release = vi.fn();
  controller.register({
    id: 'drag',
    mode: 'navigation',
    cancel() {
      throw new Error('preview failure');
    },
  });
  controller.register({ id: 'click', deactivate: release });
  controller.enable('drag');
  controller.activate('click');
  expect(() => controller.dispose()).toThrow();
  expect(release).toHaveBeenCalledOnce();
  expect(controller.list()).toEqual([]);
  expect(controller.active()).toBeUndefined();
});

it('synchronizes a display control and releases only the tool activated through its own button', async () => {
  const surface = {
    resetTransform: vi.fn(),
    clearRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    setTransform: vi.fn(),
  };
  const canvas: { getContext(key: string): unknown } = HTMLCanvasElement.prototype;
  vi.spyOn(canvas, 'getContext').mockReturnValue(surface);
  const container = document.body.appendChild(document.createElement('section'));
  const map = await createViewer({ container, renderer: 'canvas2d', autoResize: false });
  try {
    const release = map.tools.register({ id: 'select-box' });
    const widget = new ToolControl({
      tool: 'select-box',
      title: 'Box select',
      icon: document.createElement('span'),
    });
    map.addControl(widget);
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="Box select"]')!;
    expect(button.disabled).toBe(false);
    expect(button.getAttribute('aria-pressed')).toBe('false');
    button.click();
    expect(map.tools.active()).toBe('select-box');
    expect(button.getAttribute('aria-pressed')).toBe('true');
    map.removeControl(widget);
    expect(map.tools.enabled('select-box')).toBe(false);
    expect(button.isConnected).toBe(false);
    button.click();
    expect(map.tools.enabled('select-box')).toBe(false);
    map.tools.activate('select-box');
    map.addControl(widget);
    map.removeControl(widget);
    expect(map.tools.active()).toBe('select-box');
    release();
  } finally {
    await map.dispose();
  }
});
