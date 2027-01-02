// @vitest-environment jsdom
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { examples } from '../../docs-meta/examples';

const topojson = 'https://geojson.cn/api/data/atlas/china/1.6.3/100000.topo.json';
const geojson = 'https://geojson.cn/api/data/atlas/china/1.6.3/100000.json';
const shapefile =
  'https://naturalearth.s3.amazonaws.com/110m_cultural/ne_110m_admin_0_countries.zip';

async function openExample() {
  const html = await readFile(
    resolve('packages/examples/examples/online-vector-data/index.html'),
    'utf8',
  );
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const script = parsed
    .querySelector<HTMLScriptElement>('script[type="module"]')
    ?.textContent?.replace(/^\s*import\s+\{[^}]+\}\s+from\s+['"][^'"]+['"];\s*$/gm, '');
  if (!script) throw new Error('Online data example has no module script');
  const oldHead = document.head.innerHTML;
  const oldBody = document.body.innerHTML;
  document.head.innerHTML = parsed.head.innerHTML;
  document.body.innerHTML = parsed.body.innerHTML;
  const calls: string[] = [];
  const failed = new Set<string>();
  const sources = new Map<string, unknown>();
  const options: unknown[] = [];
  const fetchFile = vi.fn(async (url: URL, options: RequestInit) => {
    const key = String(url);
    expect(options.credentials).toBe('omit');
    calls.push(key);
    if (failed.has(key)) return { ok: false, status: 503 };
    const read = vi
      .fn()
      .mockResolvedValueOnce({ done: false, value: new Uint8Array([1, 2, 3]) })
      .mockResolvedValue({ done: true });
    return { ok: true, body: { getReader: () => ({ read, cancel: vi.fn() }) } };
  });
  const map = {
    addControl: vi.fn(),
    addSource: vi.fn(async (id: string, source: unknown) => {
      sources.set(id, source);
    }),
    removeSource: vi.fn((id: string) => {
      sources.delete(id);
    }),
    setExtent: vi.fn(),
    resize: vi.fn(),
    dispose: vi.fn(async () => {}),
  };
  const runtime = {
    createViewer: vi.fn(async (value: unknown) => {
      options.push(value);
      return map;
    }),
    autoStylePlugin: { name: 'auto-style' },
    readVector: vi.fn(async (file: File) => ({ name: file.name })),
    NavigationControl: class {},
  };
  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    await new AsyncFunction(
      'getExampleRenderer',
      'installExampleMapUi',
      'loadExampleRuntime',
      'fetch',
      'fitExampleSource',
      'unloadExampleSource',
      script,
    )(
      () => 'canvas2d',
      async () => {},
      async () => runtime,
      fetchFile,
      vi.fn(),
      async (_map: unknown, id: string) => map.removeSource(id),
    );
  } catch (error) {
    document.head.innerHTML = oldHead;
    document.body.innerHTML = oldBody;
    throw error;
  }
  return {
    calls,
    runtime,
    failed,
    sources,
    options,
    map,
    dispose() {
      document.head.innerHTML = oldHead;
      document.body.innerHTML = oldBody;
    },
  };
}

describe('online vector data example', () => {
  it('loads China TopoJSON in the viewer preset without edit controls', async () => {
    const result = await openExample();
    try {
      expect(result.calls).toEqual([topojson]);
      expect(result.runtime.createViewer).toHaveBeenCalledOnce();
      expect(result.runtime.readVector).toHaveBeenCalledWith(
        expect.objectContaining({ name: '100000.topo.json' }),
        expect.objectContaining({
          resourceLimits: { maxInputBytes: 67108864 },
          signal: expect.any(AbortSignal),
        }),
      );
      expect(result.options).toEqual([
        expect.objectContaining({ container: 'map', plugins: [result.runtime.autoStylePlugin] }),
      ]);
      expect(result.map.addControl).toHaveBeenCalledTimes(1);
      expect(result.sources.size).toBe(1);
      expect(document.querySelector('#status')?.textContent).toContain('已加载');
      expect(examples.find((example) => example.id === 'online-vector-data')).toMatchObject({
        category: 'data-layers',
        api: expect.arrayContaining(['readVector']),
        fixtures: [],
      });
    } finally {
      result.dispose();
    }
  });
  it('switches between online GeoJSON and Shapefile ZIP', async () => {
    const result = await openExample();
    try {
      const selector = document.querySelector<HTMLSelectElement>('#online-source')!;
      for (const [kind, url] of [
        ['geojson', geojson],
        ['shapefile', shapefile],
      ] as const) {
        selector.value = kind;
        selector.dispatchEvent(new Event('change', { bubbles: true }));
        await vi.waitFor(() =>
          expect(document.querySelector('#status')?.textContent).toContain('已加载'),
        );
        expect(result.calls.at(-1)).toBe(url);
        expect(result.sources.size).toBe(1);
      }
      expect(result.map.removeSource).toHaveBeenCalledTimes(2);
    } finally {
      result.dispose();
    }
  });
  it('keeps the current map if an online load fails and allows a custom URL retry', async () => {
    const result = await openExample();
    try {
      const initialSource = [...result.sources.values()][0];
      result.failed.add(geojson);
      const selector = document.querySelector<HTMLSelectElement>('#online-source')!;
      selector.value = 'geojson';
      selector.dispatchEvent(new Event('change', { bubbles: true }));
      await vi.waitFor(() =>
        expect(document.querySelector('#status')?.textContent).toContain('503'),
      );
      expect([...result.sources.values()]).toEqual([initialSource]);
      expect(result.map.removeSource).not.toHaveBeenCalled();
      const input = document.querySelector<HTMLInputElement>('#source-url')!;
      input.value = 'https://example.test/custom.geojson';
      document.querySelector<HTMLButtonElement>('#load-data')!.click();
      await vi.waitFor(() =>
        expect(document.querySelector('#status')?.textContent).toContain('已加载'),
      );
      expect(result.calls.at(-1)).toBe('https://example.test/custom.geojson');
      expect(result.sources.size).toBe(1);
    } finally {
      result.dispose();
    }
  });
  it('rejects non-HTTP URLs without replacing data', async () => {
    const result = await openExample();
    try {
      document.querySelector<HTMLInputElement>('#source-url')!.value =
        'ftp://example.test/data.json';
      document.querySelector<HTMLButtonElement>('#load-data')!.click();
      await vi.waitFor(() =>
        expect(document.querySelector('#status')?.textContent).toContain('HTTP 或 HTTPS'),
      );
      expect(result.calls).toEqual([topojson]);
      expect(result.sources.size).toBe(1);
    } finally {
      result.dispose();
    }
  });
});
