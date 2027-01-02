// @vitest-environment jsdom
import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FeatureRef } from '../../src/index';

async function mount() {
  const html = await readFile('packages/examples/examples/split-features/index.html', 'utf8');
  const page = new DOMParser().parseFromString(html, 'text/html');
  document.body.innerHTML = page.body.innerHTML;
  const script = page
    .querySelector('script[type="module"]')!
    .textContent!.replace(/import\s+\{[^}]+\}\s+from\s+['"][^'"]+['"];/g, '');
  let refs: FeatureRef[] = [];
  let notify: () => void = () => {};
  let tool!: {
    click: (event: { coordinate: number[] }) => void;
    key: (key: string) => boolean;
    cancel: () => void;
  };
  let active = 'select';
  const advanced = vi.fn(async () => ({ changed: true }));
  const map = {
    selection: {
      getAll: () => refs,
      clear: () => {
        refs = [];
        notify();
      },
    },
    features: {
      describe: ({ dataLayerId }: { dataLayerId: string }) => ({
        geometryType: dataLayerId === 'roads' ? 'polyline' : 'polygon',
        count: advanced.mock.calls.length + 1,
      }),
    },
    editing: { advanced },
    tools: {
      register: (next: typeof tool) => {
        tool = next;
      },
      activate: (id: string) => {
        active = id;
      },
      active: () => active,
    },
    on: (id: string, callback: () => void) => {
      if (id === 'selection') notify = callback;
    },
    addControl: vi.fn(),
  };
  const runtime = {
    Emap: { create: async () => map },
    NavigationControl: class {},
    HistoryControl: class {},
  };
  const load = vi.fn(async (_map: unknown, id: string) => ({ id }));
  const unload = vi.fn();
  const imports = {
    loadExampleRuntime: async () => runtime,
    getExampleRenderer: () => 'canvas2d',
    editorExamplePreset: vi.fn(),
    installExampleMapUi: vi.fn(),
    autoLoadExampleFixtures: vi.fn(),
    exampleLayer: (sourceId: string, dataLayerId: string) => ({ sourceId, dataLayerId }),
    loadExampleVector: load,
    unloadExampleSource: unload,
  };
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  await new AsyncFunction(...Object.keys(imports), script)(...Object.values(imports));
  return {
    map,
    tool,
    load,
    unload,
    select(dataLayerId: string, sourceId = 'source') {
      refs.push({ sourceId, dataLayerId, featureId: refs.length + 1 });
      notify();
    },
  };
}
const button = (id: string) => document.querySelector<HTMLButtonElement>('#' + id)!;
const status = () => document.querySelector('#status')!.textContent;

describe('split-features example', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });
  it('checks layer and source, submits selected IDs and resets the cutter', async () => {
    const { map, tool, select } = await mount();
    expect(button('enable-split').disabled).toBe(true);
    select('roads');
    select('roads');
    button('point-mode').click();
    button('enable-split').click();
    expect(map.tools.active()).toBe('cut');
    tool.click({ coordinate: [1, 2] });
    await vi.waitFor(() => expect(status()).toContain('1 → 2'));
    expect(map.editing.advanced).toHaveBeenCalledWith({
      type: 'splitSelected',
      target: { sourceId: 'source', dataLayerId: 'roads' },
      featureIds: [1, 2],
      cutter: { type: 'point', coordinates: [1, 2] },
    });
    expect(map.tools.active()).toBe('select');
    select('roads', 'other');
    expect(button('enable-split').disabled).toBe(true);
    button('clear-selection').click();
    select('parcels');
    expect(button('point-mode').disabled).toBe(true);
    select('roads');
    expect(button('enable-split').disabled).toBe(true);
  });
  it('requires two coordinates, cancels drafts and surfaces operation failures', async () => {
    const { map, tool, select } = await mount();
    select('parcels');
    button('enable-split').click();
    tool.click({ coordinate: [1, 2] });
    tool.key('Enter');
    expect(map.editing.advanced).not.toHaveBeenCalled();
    tool.cancel();
    expect(document.querySelector('#cut-list')!.childElementCount).toBe(0);
    button('enable-split').click();
    map.editing.advanced.mockRejectedValueOnce(new Error('split failed'));
    tool.click({ coordinate: [1, 1] });
    tool.click({ coordinate: [3, 2] });
    tool.key('Enter');
    await vi.waitFor(() => expect(status()).toContain('split failed'));
    expect(button('enable-split').disabled).toBe(false);
  });
  it('releases only previously loaded files on replacement', async () => {
    const { load, unload, map } = await mount();
    const input = document.querySelector<HTMLInputElement>('#file-input')!;
    async function upload(...files: string[]) {
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: files.map((name) => new File([], name)),
      });
      await input.onchange!.call(input, new Event('change'));
    }
    await upload('roads.geojson', 'parcels.geojson');
    await upload('new.geojson');
    expect(unload.mock.calls).toEqual(load.mock.calls.slice(0, 2).map(([, id]) => [map, id]));
    expect(load).toHaveBeenCalledTimes(3);
  });
});
