// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import * as emap from '../../src/browser';
import { mountCordisRuntimeDemo } from '../../packages/examples/src/cordis-runtime-demo';
import { drawing } from '../integration/rendering/frame-probe';

vi.mock('../../packages/examples/src/renderer-choice', () => ({
  getExampleRenderer: () => 'canvas2d',
  installExampleRendererToolbar: vi.fn(),
}));
vi.mock('../../packages/examples/src/performance-render-source', () => ({
  monitorExampleMap: vi.fn(),
}));
vi.mock('../../packages/examples/src/example-runtime', async (load) => ({
  ...(await load<typeof import('../../packages/examples/src/example-runtime')>()),
  loadExampleRuntime: () => emap,
  fixtureUrl: (file: string) => file,
}));

afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function node(id: string) {
  return document.getElementById(id)!;
}
async function open(focus: 'install' | 'capability') {
  const html = readFileSync(`packages/examples/examples/plugin-${focus}/index.html`, 'utf8');
  document.body.innerHTML = new DOMParser().parseFromString(html, 'text/html').body.innerHTML;
  vi.stubGlobal('emap', emap);
  vi.stubGlobal(
    'fetch',
    async (path: string) => new Response(readFileSync('packages/examples/public/' + path)),
  );
  const canvas: { getContext(type: string): unknown } = HTMLCanvasElement.prototype;
  vi.spyOn(canvas, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
    type: string,
  ) {
    return type === '2d' ? drawing(this).api : null;
  });
  await mountCordisRuntimeDemo(focus);
  expect(node('runtime-proof').dataset.state).toBe('ready');
  return Reflect.get(window, 'emapHarness') as {
    map: emap.MapInstance;
    inspect: () => ReturnType<typeof emap.inspectContext>;
  };
}

async function click(id: string) {
  node(id).click();
  const ready = id === 'dispose-plugin' ? 'reinstall-plugin' : 'dispose-plugin';
  await vi.waitFor(() =>
    expect(document.querySelector<HTMLButtonElement>('#invoke-read, #' + ready)?.disabled).toBe(
      false,
    ),
  );
  expect(node('action-state').dataset.state, node('action-state').textContent ?? '').toBe('ready');
}

it('tracks native format ownership and DuckDB dependency transitions in the install page', async () => {
  const { inspect, map } = await open('install');
  expect(map.services.has('interactions')).toBe(true);
  await click('dispose-plugin');
  expect(map.services.has('interactions')).toBe(false);
  await click('reinstall-plugin');
  expect(map.services.has('interactions')).toBe(true);
  await click('restart-plugin');
  expect(map.services.has('interactions')).toBe(true);
  const count = () => Number(node('metric-capabilities').textContent);
  const baseline = map.operations.list().length;
  expect(count()).toBe(baseline);
  expect(node('metric-formats').textContent).toBe('0');
  await click('install-arrow');
  expect(node('metric-formats').textContent).toBe('1');
  await click('preview-arrow');
  expect(node('action-state').textContent).toMatch(/GeoArrow · [1-9]\d* 字节/);
  await click('dispose-plugin');
  expect(node('metric-formats').textContent).toBe('0');
  await click('reinstall-plugin');
  expect(node('metric-formats').textContent).toBe('1');
  await click('install-duckdb');
  expect(count()).toBe(baseline + (await import('@mapseekai/emap/duckdb')).duckDbToolIds.length);
  expect(node('service-state').textContent).toContain('尚未初始化');
  await click('dispose-plugin');
  expect(count()).toBe(baseline);
  expect(
    inspect().some(
      (item) => item.name.startsWith('capability.duckdb.') && item.state === 'PENDING',
    ),
  ).toBe(true);
  await click('reinstall-plugin');
  expect(count()).toBe(baseline + (await import('@mapseekai/emap/duckdb')).duckDbToolIds.length);
});

it('runs the feature query and reads the current display CRS', async () => {
  const { map } = await open('capability');
  await map.setDisplayCRS('EPSG:3857');
  await click('invoke-read');
  expect(JSON.parse(node('capability-result').textContent!)).toMatchObject({
    value: map.getDisplayCRS().coordinateSystem,
    count: 3,
  });
});

it('clears stale results for lines and selects the point layer in a mixed upload', async () => {
  const { map } = await open('capability');
  await click('invoke-read');
  const line = {
    type: 'LineString',
    coordinates: [
      [0, 0],
      [3, 4],
    ],
  };
  const point = { type: 'Point', coordinates: [1, 2] };
  const input = node('file-input');
  const result = node('capability-result');
  const invoke = node('invoke-read') as HTMLButtonElement;
  async function upload(name: string, geometries: object[]) {
    const data = {
      type: 'FeatureCollection',
      features: geometries.map((geometry) => ({ type: 'Feature', geometry, properties: {} })),
    };
    Object.defineProperty(input, 'files', {
      configurable: true,
      value: [new File([JSON.stringify(data)], name, { type: 'application/geo+json' })],
    });
    input.dispatchEvent(new Event('change'));
    expect(result.textContent).not.toContain('"count"');
    expect(invoke.disabled).toBe(true);
    await vi.waitFor(() => expect(node('fixture-state').textContent).toContain(name + ' · '));
  }
  await upload('line.geojson', [line]);
  expect(invoke.disabled).toBe(true);
  expect(result.textContent).toContain('点图层');
  await upload('mixed.geojson', [line, point]);
  expect(
    map
      .getSource('runtime-demo')
      ?.getLayers()
      .map((layer) => layer.geometry_type),
  ).toEqual(['polyline', 'point']);
  await click('invoke-read');
  expect(JSON.parse(result.textContent!)).toMatchObject({ count: 1 });
});
