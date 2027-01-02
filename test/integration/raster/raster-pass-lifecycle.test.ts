// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { composePresets } from '@mapseekai/emap/runtime';
import { viewerPreset, createViewer, type MapInstance } from '../../../src/runtime/presets/viewer';
import {
  rasterPlugin,
  createWorkspace,
  type Workspace,
} from '../../../src/runtime/presets/headless';
import { rasterDisplayPlugin } from '../../../src/runtime/plugins/display/raster';
import * as geotiff from '../../../src/integrations/geotiff/source';
import { GeoTIFFReader } from '../../../src/integrations/geotiff/reader';
import { makeRasterFixture } from '../../utils/raster-fixture';

const maps: MapInstance[] = [];
const borrowed: GeoTIFFReader[] = [];
function file(id: string) {
  return new File([makeRasterFixture()], id + '.tif', { lastModified: 15 });
}
async function display(workspace?: Workspace, limits?: { maxInputBytes: number }) {
  const host = document.createElement('div');
  Object.defineProperties(host, { clientWidth: { value: 256 }, clientHeight: { value: 256 } });
  document.body.append(host);
  const map = await createViewer({
    container: host,
    preset: composePresets(viewerPreset, { workspace: [rasterPlugin] }),
    workspace,
    limits,
    readOnly: false,
    autoResize: false,
    crs: 'EPSG:4326',
  });
  maps.push(map);
  const plugin = map.use(rasterDisplayPlugin);
  await plugin.ready;
  return { map, plugin };
}
async function show(map: MapInstance, id: string) {
  const data = await GeoTIFFReader.open(file(id));
  borrowed.push(data);
  const release = vi.spyOn(data, 'dispose');
  await map.addSource(id, { type: 'raster', data });
  map.addLayer({ type: 'raster', id, source: id });
  return { data, release };
}
beforeEach(() => {
  vi.spyOn(geotiff, 'openGeoTIFF').mockImplementation((input) => GeoTIFFReader.open(input));
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn((_fn: FrameRequestCallback) => 1),
  );
  vi.stubGlobal('cancelAnimationFrame', () => {});
  const canvas: { getContext(type: string): unknown } = HTMLCanvasElement.prototype;
  vi.spyOn(canvas, 'getContext').mockReturnValue({
    clearRect: vi.fn(),
    setTransform: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    setLineDash: vi.fn(),
    drawImage: vi.fn(),
    putImageData: vi.fn(),
  });
});
afterEach(async () => {
  await Promise.all(maps.splice(0).map((m) => m.dispose()));
  for (const source of borrowed.splice(0)) source.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('orders raster and vector displays together while retaining only independent JSON references and styles', async () => {
  const { map } = await display();
  const errors = vi.fn();
  map.on('error', errors);
  const { release } = await show(map, 'base');
  await map.addSource('places', {
    type: 'vector',
    data: { type: 'Point', coordinates: [116, 40] },
  });
  map.addLayer({ id: 'pin', source: 'places', type: 'circle' });
  await show(map, 'top');
  expect(map.getLayers().map((l) => l.id)).toEqual(['base', 'pin', 'top']);
  map.moveLayer('base');
  expect(map.raster.getLayers().map((l) => l.id)).toEqual(['top', 'base']);
  map.moveLayer('base', 'pin');
  expect(map.getLayers().map((l) => l.id)).toEqual(['base', 'pin', 'top']);
  map.setLayerVisibility('top', false);
  expect(map.raster.getLayers()[1].layout?.visibility).toBe('none');
  const refs = map.raster.toReferences();
  expect(refs.map((item) => item.filename)).toEqual(['base.tif', 'top.tif']);
  expect(JSON.stringify(refs)).not.toMatch(/samples|Blob|palette|levels|data/);
  Reflect.set(refs[0], 'filename', 'mutated.tif');
  expect(map.raster.toReferences()[0].filename).toBe('base.tif');
  map.jumpTo({ center: [116.04, 39.96], scale: 2500 });
  vi.mocked(requestAnimationFrame).mock.calls.at(-1)![0](42);
  expect(errors).not.toHaveBeenCalled();
  await expect(map.readPixel('base', map.project(116.005, 39.995))).resolves.toMatchObject({
    col: 0,
    row: 0,
    samples: [180, 0, 0],
  });
  await expect(map.readPixel('base', map.project(0, 0))).resolves.toBeUndefined();
  await map.raster.remove('base');
  expect(map.getLayers().map((l) => l.id)).toEqual(['pin', 'top']);
  expect(map.hasSource('base')).toBe(true);
  await map.removeSource('base');
  await map.dispose();
  await map.dispose();
  expect(release).not.toHaveBeenCalled();
});
it('samples the current display CRS before the next paint and rejects superseded reads', async () => {
  const { map } = await display();
  await show(map, 'base');
  await map.setDisplayCRS('EPSG:3857');
  const bounds = await map.raster.getBounds('base');
  map.fitBounds(bounds);
  const pixel = map.project(bounds[0] + 500, bounds[3] - 500);
  await expect(map.readPixel('base', pixel)).resolves.toMatchObject({
    col: 0,
    row: 0,
    samples: [180, 0, 0],
  });
  const pending = map.readPixel('base', pixel);
  map.setLayerVisibility('base', false);
  await expect(pending).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  await expect(map.readPixel('base', pixel)).resolves.toBeUndefined();
});

it('counts the native overview and the main file against the same workspace limit', async () => {
  const main = file('survey');
  const overviewFile = file('overview');
  const limit = main.size + overviewFile.size;
  const { map } = await display(undefined, { maxInputBytes: limit - 1 });
  await expect(map.raster.addFile('survey', main, { overviewFile })).rejects.toMatchObject({
    code: 'RASTER_FILE_TOO_LARGE',
  });
  expect(map.hasSource('survey')).toBe(false);
  expect(geotiff.openGeoTIFF).not.toHaveBeenCalled();
  await map.raster.addFile('survey', main);
  expect(map.hasSource('survey')).toBe(true);
});

it('enforces the lender budget before reading and refuses map-level overrides', async () => {
  const workspace = await createWorkspace({
    preset: viewerPreset,
    plugins: [rasterPlugin],
    limits: { maxInputBytes: 1 },
  });
  try {
    const { map } = await display(workspace);
    const arrayBuffer = vi.fn(async () => new ArrayBuffer(2));
    await expect(map.raster.addFile('huge', { size: 2, arrayBuffer })).rejects.toMatchObject({
      code: 'RASTER_FILE_TOO_LARGE',
    });
    expect(arrayBuffer).not.toHaveBeenCalled();
    await expect(display(workspace, { maxInputBytes: 2 })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await map.dispose();
  } finally {
    await workspace.dispose();
  }
});

it('preserves shared resources and native layers across removal and reinstallation of the display service', async () => {
  const { map, plugin } = await display();
  const { release } = await show(map, 'earth');
  const former = map.raster;
  await plugin.dispose();
  expect(map.services.has('raster')).toBe(false);
  expect(() => former.getLayers()).toThrow();
  expect(map.getLayer('earth')?.type).toBe('raster');
  expect(release).not.toHaveBeenCalled();
  await map.use(rasterDisplayPlugin).ready;
  expect(map.raster.getLayers()).toHaveLength(1);
  expect(map.raster.toReferences()[0].filename).toBe('earth.tif');
  await map.raster.remove('earth');
  expect(map.hasSource('earth')).toBe(true);
  expect(map.raster.getStats()).toMatchObject({ cachedBytes: 0, activeReads: 0 });
  expect(map.raster.getLayers()).toEqual([]);
});
it('unloads an imported file after reinstall and allows its ID to be reused', async () => {
  const { map, plugin } = await display();
  const dem = file('dem');
  const reader = await GeoTIFFReader.open(dem);
  const release = vi.spyOn(reader, 'dispose');
  vi.mocked(geotiff.openGeoTIFF).mockResolvedValueOnce(reader);
  await map.raster.addFile('dem', dem);
  await plugin.dispose();
  expect(map.hasSource('dem')).toBe(true);
  expect(release).not.toHaveBeenCalled();
  await map.use(rasterDisplayPlugin).ready;
  await map.raster.remove('dem');
  expect(map.hasSource('dem')).toBe(false);
  expect(release).toHaveBeenCalledTimes(1);
  await map.raster.addFile('dem', dem);
  expect(map.getLayer('dem')?.source).toBe('dem');
});
it('releases the imported source only when its last local layer is removed', async () => {
  const { map, plugin } = await display();
  await map.raster.addFile('dem', file('dem'));
  map.addLayer({ type: 'raster', id: 'detail', source: 'dem' });
  await plugin.dispose();
  await map.use(rasterDisplayPlugin).ready;
  await map.raster.remove('dem');
  expect(map.hasSource('dem')).toBe(true);
  await map.raster.remove('detail');
  expect(map.hasSource('dem')).toBe(false);
});
it('keeps a replacement source under the same ID after reinstall', async () => {
  const { map, plugin } = await display();
  await map.raster.addFile('dem', file('dem'));
  await plugin.dispose();
  map.removeLayer('dem');
  await map.removeSource('dem');
  const { release } = await show(map, 'dem');
  await map.use(rasterDisplayPlugin).ready;
  await map.raster.remove('dem');
  expect(map.hasSource('dem')).toBe(true);
  expect(release).not.toHaveBeenCalled();
});
it('keeps a replacement registered while removal is awaiting authorization', async () => {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const workspace = await createWorkspace({
    preset: viewerPreset,
    plugins: [rasterPlugin],
    authorize: async ({ instanceId, operation }) => {
      if (instanceId && operation === 'sources.remove') {
        entered.resolve();
        await resume.promise;
      }
      return true;
    },
  });
  try {
    const { map } = await display(workspace);
    await map.raster.addFile('dem', file('dem'));
    const removal = map.raster.remove('dem');
    await entered.promise;
    await workspace.removeSource('dem');
    await workspace.addSource('dem', { type: 'raster', data: file('replacement') });
    resume.resolve();
    await removal;
    expect(workspace.hasSource('dem')).toBe(true);
  } finally {
    resume.resolve();
    await Promise.all(maps.splice(0).map((map) => map.dispose()));
    await workspace.dispose();
  }
});
it('keeps ownership local when another map displays the same import', async () => {
  const workspace = await createWorkspace({ preset: viewerPreset, plugins: [rasterPlugin] });
  try {
    const { map, plugin } = await display(workspace);
    const { map: peer } = await display(workspace);
    await map.raster.addFile('dem', file('dem'));
    await plugin.dispose();
    await map.use(rasterDisplayPlugin).ready;
    peer.addLayer({ type: 'raster', id: 'dem', source: 'dem' });
    await expect(map.raster.remove('dem')).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
    expect(peer.getLayer('dem')?.source).toBe('dem');
    await peer.raster.remove('dem');
    expect(workspace.hasSource('dem')).toBe(true);
    map.addLayer({ type: 'raster', id: 'retry', source: 'dem' });
    await map.raster.remove('retry');
    expect(workspace.hasSource('dem')).toBe(false);
  } finally {
    await Promise.all(maps.splice(0).map((map) => map.dispose()));
    await workspace.dispose();
  }
});
it('rejects duplicate identities and malformed paint before replacing a live raster source', async () => {
  const { map } = await display();
  const { release } = await show(map, 'existing');
  const version = map.sources.getVersion('existing');
  const read = vi.fn(async () => new ArrayBuffer(0));
  await expect(
    map.raster.addFile('existing', { name: 'other.tif', size: 0, arrayBuffer: read }),
  ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  expect(read).not.toHaveBeenCalled();
  expect(map.sources.isCurrent(version)).toBe(true);
  expect(release).not.toHaveBeenCalled();
  expect(map.raster.toReferences()[0].filename).toBe('existing.tif');
});
it.each([
  { opacity: NaN },
  { opacity: 1.25 },
  { bands: [3] },
  { bands: [0, 1] },
  { ranges: [[0, 0]] },
  { ranges: [[NaN, 3]] },
] as const)(
  'rejects invalid style %j without publishing a partial layer or a phantom change',
  async (invalid) => {
    const { map } = await display();
    await show(map, 'rgb');
    map.raster.setStyle('rgb', { opacity: 0.75 });
    const change = vi.fn();
    map.on('style', change);
    expect(() => map.raster.setStyle('rgb', invalid)).toThrow();
    expect(change).not.toHaveBeenCalled();
    expect(map.raster.getLayers()[0].paint).toEqual({ opacity: 0.75 });
  },
);
it('deeply separates the paint input, layer readback and source metadata', async () => {
  const { map } = await display();
  await show(map, 'rgb');
  const bands = [0],
    ranges: [[number, number]] = [[0, 180]];
  map.raster.setStyle('rgb', { bands, ranges });
  bands[0] = 1;
  ranges[0][1] = 9;
  const output = map.raster.getLayers()[0].paint!;
  expect(output).toMatchObject({ bands: [0], ranges: [[0, 180]] });
  Reflect.set(output.bands!, 0, 2);
  Reflect.set(output.ranges![0], 1, 20);
  expect(map.raster.getLayers()[0].paint).toEqual({ bands: [0], ranges: [[0, 180]] });
});
it('clears inherited ranges on a band change, preserves them on identical bands and accepts explicit replacements', async () => {
  const { map } = await display();
  await show(map, 'rgb');
  const rgb = {
    bands: [0, 1, 2],
    ranges: [
      [0, 255],
      [0, 200],
      [0, 100],
    ],
  } as const;
  map.raster.setStyle('rgb', rgb);
  map.raster.setStyle('rgb', { bands: [0, 1, 2], opacity: 0.65 });
  expect(map.raster.getLayers()[0].paint?.ranges).toEqual(rgb.ranges);
  map.raster.setStyle('rgb', { bands: [2, 1, 0] });
  expect(map.raster.getLayers()[0].paint?.ranges).toBeUndefined();
  map.raster.setStyle('rgb', rgb);
  map.raster.setStyle('rgb', { bands: [1] });
  expect(map.raster.getLayers()[0].paint).toEqual({ bands: [1], opacity: 0.65 });
  map.raster.setStyle('rgb', { bands: [2], ranges: [[0, 155]] });
  expect(map.raster.getLayers()[0].paint?.ranges).toEqual([[0, 155]]);
  map.raster.setStyle('rgb', { bands: undefined });
  expect(map.raster.getLayers()[0].paint?.ranges).toBeUndefined();
});
