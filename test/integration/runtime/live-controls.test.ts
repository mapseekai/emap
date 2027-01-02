// @vitest-environment jsdom
import { it, expect, vi } from 'vitest';
import { mount, locations, layer } from '../sdk/display-host';

import {
  NavigationControl,
  StatusControl,
  ScaleControl,
  LayerControl,
  BasemapControl,
  HistoryControl,
  VertexEditControl,
  DrawFeatureControl,
  EditToolbar,
  MeasureControl,
  ToolControl,
} from '@mapseekai/emap/controls';
import { measurePlugin } from '@mapseekai/emap/display';
import { createWorkspace, editorPreset, type MapInstance } from '@mapseekai/emap';
import { onTestFinished } from 'vitest';

function action(map: MapInstance, title: string) {
  const button = map
    .getContainer()
    .querySelector<HTMLButtonElement>('button[aria-label="' + title + '"]');
  if (!button) throw new Error('Missing control button ' + title);
  return button;
}

it('installs an accessible navigation control, preserves its center through zoom in and out, and returns to the imported home bounds', async () => {
  const map = await mount();
  await locations(map);
  const nav = new NavigationControl();
  map.addControl(nav);
  const initial = map.getCamera();
  const center: [number, number] = [2, 1];
  map.jumpTo({ center, scale: 12 });
  action(map, 'Zoom In').click();
  expect(map.getCamera()).toEqual({ center, scale: 24 });
  action(map, 'Zoom Out').click();
  expect(map.getCamera()).toEqual({ center, scale: 12 });
  action(map, 'Reset View').click();
  expect(map.getCamera()).toEqual(initial);
  map.removeControl(nav);
  map.addControl(new NavigationControl({ showHome: false }));
  expect(action(map, 'Zoom In').querySelector('svg')).not.toBeNull();
  expect(map.getContainer().querySelector('button[aria-label="Reset View"]')).toBeNull();
});

it('keeps the pointer reading in display coordinates across camera changes, then drops its listener on removal', async () => {
  const map = await mount({ crs: 'EPSG:4490' });
  const status = new StatusControl({ alignment: 'right', decimals: 2 });
  map.addControl(status);
  map.jumpTo({ center: [110, 30], scale: 100 });
  const host = map.getContainer();
  const text = host.querySelector('.emap-status-mousepos');
  host.dispatchEvent(new MouseEvent('pointermove', { clientX: 250, clientY: 120 }));
  expect(text?.textContent).toBe('110.50, 29.80');
  expect(host.textContent).toContain('EPSG:4490');
  map.jumpTo({ center: [111, 31], scale: 100 });
  expect(text?.textContent).toBe('111.50, 30.80');
  map.removeControl(status);
  host.dispatchEvent(new MouseEvent('pointermove', { clientX: 0, clientY: 0 }));
  expect(text?.textContent).toBe('111.50, 30.80');
  expect(text?.isConnected).toBe(false);
});

it.each([
  ['compact', false, false],
  ['scale', true, false],
  ['zoom', false, true],
] as const)('can hide the %s readout fields independently', async (_, showScale, showZoom) => {
  const map = await mount();
  map.addControl(new ScaleControl({ style: 'minimal', showScale, showZoom, units: 'dual' }));
  map.addControl(new StatusControl({ showEPSG: false, showMousePos: false }));
  const root = map.getContainer();
  expect(root.querySelector('.emap-status-mousepos')).toBeNull();
  expect(root.querySelector('.emap-status-epsg')).toBeNull();
  const summary = root.querySelector('.emap-scale-summary');
  expect(summary?.textContent?.includes('1:')).toBe(showScale);
  expect(summary?.textContent?.includes('z')).toBe(showZoom);
  expect(summary?.hasAttribute('hidden')).toBe(!showScale && !showZoom);
  expect(root.querySelectorAll('.emap-scale-labels span')).toHaveLength(1);
});

it.each([0, -1, Infinity, NaN])(
  'rejects invalid scale dimensions %s and removes partial DOM',
  async (value) => {
    const map = await mount();
    expect(() => map.addControl(new ScaleControl({ dpi: value }))).toThrow(RangeError);
    expect(() => map.addControl(new ScaleControl({ maxWidth: value }))).toThrow(RangeError);
    expect(map.getContainer().querySelector('.emap-scale-ctrl')).toBeNull();
  },
);

it('updates the open layer chooser in display order, retains keyboard focus, and dismisses on Escape', async () => {
  const map = await mount();
  await locations(map);
  const control = new LayerControl();
  map.addControl(control);
  const toggle = action(map, 'Layers');
  toggle.click();
  const panel = map
    .getContainer()
    .querySelector<HTMLElement>('[aria-label="Layers"][role="group"]');
  if (!panel) throw new Error('No layers panel');
  expect(panel.textContent).toContain('No layers');
  map.addLayer(layer('below')).addLayer(layer('<top>'));
  const fields = () => Array.from(panel.querySelectorAll('input'));
  expect(fields().map((f) => f.value)).toEqual(['<top>', 'below']);
  expect(panel.textContent).toContain('<top>');
  expect(panel.querySelector('top')).toBeNull();
  fields()[0].focus();
  fields()[0].click();
  expect(map.getLayer('<top>')?.layout?.visibility).toBe('none');
  expect(document.activeElement).toBe(fields()[0]);
  map.setLayerVisibility('<top>', true);
  expect(fields()[0].checked).toBe(true);
  map.removeLayer('<top>');
  expect(fields()).toHaveLength(1);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  expect(panel.hidden).toBe(true);
  expect(document.activeElement).toBe(toggle);
  toggle.click();
  document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
});

it('chooses one raster base per map and preserves independent business display layers and per-panel radio scopes', async () => {
  const map = await mount();
  await locations(map);
  map.addLayer(layer('business'));
  for (const id of ['streets', 'satellite']) {
    await map.addSource(id, {
      type: 'raster-tile',
      tiles: ['https://tiles.invalid/{z}/{x}/{y}.png'],
    });
    map.addLayer({ id, type: 'raster', source: id, layout: { visibility: 'none' } });
  }
  const before = map.getLayer('business');
  map.addControl(new BasemapControl());
  const toggle = action(map, 'Basemap');
  toggle.click();
  const radio = () =>
    Array.from(map.getContainer().querySelectorAll<HTMLInputElement>('input[type="radio"]'));
  expect(radio().map((r) => r.value)).toEqual(['none', 'layer/streets', 'layer/satellite']);
  expect(radio()[0].checked).toBe(true);
  for (const index of [1, 2, 0]) {
    radio()[index].click();
    expect(radio().map((r) => r.checked)).toEqual([index === 0, index === 1, index === 2]);
    expect(map.getLayer('business')).toEqual(before);
  }
  expect(map.getSource('streets')?.status).toBe('ready');
});

it('switches between two draw owners sharing a tool and ignores detached button clicks', async () => {
  const map = await mount({}, true);
  const first = await locations(map, 'first'),
    second = await locations(map, 'second');
  const a = new DrawFeatureControl({ source: 'first', type: 'point' });
  const b = new DrawFeatureControl({ source: 'second', type: 'point' });
  map.addControl(a).addControl(b);
  const [firstButton, secondButton] = map
    .getContainer()
    .querySelectorAll<HTMLButtonElement>('[aria-label="Draw point"]');
  firstButton.click();
  expect(map.editing.getTarget()).toEqual(first.target);
  secondButton.click();
  expect(map.editing.getTarget()).toEqual(second.target);
  expect(firstButton.getAttribute('aria-pressed')).toBe('false');
  expect(secondButton.getAttribute('aria-pressed')).toBe('true');
  map.removeControl(a);
  expect(map.tools.active()).toBe('draw');
  firstButton.click();
  expect(map.editing.getTarget()).toEqual(second.target);
  map.removeControl(b);
  expect(map.tools.active()).toBeUndefined();
});

it('reacts to a sibling editor commit and runs a single undo and redo while the history control is busy', async () => {
  const workspace = await createWorkspace({ preset: editorPreset });
  onTestFinished(() => workspace.dispose());
  const author = await mount({ workspace }, true);
  const peer = await mount({ workspace }, true);
  const { target, ref } = await locations(author);
  await author.history.clear();
  const control = new HistoryControl({ undoTitle: 'Back', redoTitle: 'Forward' });
  peer.addControl(control);
  const undo = action(peer, 'Back'),
    redo = action(peer, 'Forward');
  expect(undo.disabled && redo.disabled).toBe(true);
  await author.attributes.update(ref('a'), { population: 33 });
  expect(undo.disabled).toBe(false);
  undo.click();
  undo.click();
  expect(undo.disabled && redo.disabled).toBe(true);
  await vi.waitFor(() => expect(redo.disabled).toBe(false));
  expect(author.getProperties(ref('a')).population).toBe(8);
  redo.click();
  await vi.waitFor(() => expect(undo.disabled).toBe(false));
  expect(author.getProperties(ref('a')).population).toBe(33);
  await author.history.clear();
  expect(undo.disabled && redo.disabled).toBe(true);
  await author.attributes.update(ref('a'), { population: 34 });
  expect(undo.disabled).toBe(false);
  peer.removeControl(control);
  await author.undoAsync();
  expect(author.features.describe(target).count).toBe(3);
  expect(redo.disabled).toBe(true);
});

it('mounts a custom toolbar, unwinds children after a failed mount, and leaves external tools alone', async () => {
  const map = await mount({ plugins: [measurePlugin] }, true);
  const custom = document.createElement('span');
  const cleanup = vi.fn();
  const first = { onAdd: () => custom, onRemove: cleanup };
  const fail = {
    onAdd() {
      throw new Error('missing provider');
    },
    onRemove: vi.fn(),
  };
  expect(() => map.addControl(new EditToolbar({ controls: [first, fail] }))).toThrow(
    'missing provider',
  );
  expect(cleanup).toHaveBeenCalledOnce();
  expect(custom.isConnected).toBe(false);
  const toolbar = new EditToolbar({
    controls: [
      first,
      new VertexEditControl(),
      new MeasureControl({ mode: 'area' }),
      new ToolControl({ tool: 'box', title: 'Select rows', icon: 'point' }),
    ],
  });
  map.addControl(toolbar);
  expect(custom.isConnected).toBe(true);
  const area = action(map, 'Measure area'),
    vertex = action(map, 'Edit Vertices');
  area.click();
  expect(area.getAttribute('aria-pressed')).toBe('true');
  vertex.click();
  expect(area.getAttribute('aria-pressed')).toBe('false');
  expect(vertex.getAttribute('aria-pressed')).toBe('true');
  action(map, 'Select rows').click();
  expect(map.tools.active()).toBe('box');
  map.tools.activate('select');
  map.removeControl(toolbar);
  expect(map.tools.active()).toBe('select');
  expect(cleanup).toHaveBeenCalledTimes(2);
});
