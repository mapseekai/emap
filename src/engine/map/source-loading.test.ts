import { createTestMap, fixtureSet } from '../../../test/utils/plugin-test-map';
import { describe, expect, it, vi } from 'vitest';
import { Projection } from './projection';
import { Viewport } from '../../domain/geo/viewport';
import { EditHistory } from '../../domain/edit/edit-history';
import { TopologySource } from './topology-source';
import type { MapshaperDataset } from '../../shared/types/mapshaper-types';
import { Emap } from './map';
import { Selection } from './selection';
function setPrivate(target: object, key: string, value: unknown): void {
  fixtureSet(target, key, value);
}
async function createBareMap(): Promise<{
  readonly map: Emap;
  readonly scheduleRender: ReturnType<typeof vi.fn>;
  readonly viewportSetCrs: ReturnType<typeof vi.spyOn>;
}> {
  const map = (await createTestMap()) as Emap;
  const projection = new Projection();
  const viewport = new Viewport();
  const scheduleRender = vi.fn();
  const viewportSetCrs = vi.spyOn(viewport, 'setCRS');
  setPrivate(map, '_sources', new globalThis.Map());
  setPrivate(map, '_sourceListeners', new globalThis.Map());
  setPrivate(map, '_pendingSourceCommits', new globalThis.Map());
  setPrivate(map, '_projection', projection);
  setPrivate(map, '_viewport', viewport);
  setPrivate(map, '_crsEstablished', false);
  setPrivate(map, '_layers', []);
  setPrivate(map, '_effectiveLayersCache', []);
  setPrivate(map, '_defaultLayersDirty', false);
  setPrivate(map, '_layerArcIdsCache', new globalThis.Map());
  setPrivate(map, '_selection', new Selection());
  setPrivate(map, '_history', new EditHistory());
  setPrivate(map, '_featureQuery', { clear: vi.fn(), prebuildForRendering: vi.fn() });
  setPrivate(map, '_highlightManager', { removeSource: vi.fn() });
  setPrivate(map, '_scheduleRender', scheduleRender);
  setPrivate(map, '_listeners', {});
  setPrivate(map, '_removed', false);
  setPrivate(map, '_rafId', 0);
  setPrivate(map, '_wheelSettleTimer', null);
  setPrivate(map, '_controlContainers', new globalThis.Map());
  return { map, scheduleRender, viewportSetCrs };
}
function sourceWithDataset(id: string, dataset: MapshaperDataset): TopologySource {
  const source = new TopologySource(id);
  source.setDataset(dataset, false);
  return source;
}
function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolvePromise: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return {
    promise,
    resolve: (value) => resolvePromise?.(value),
  };
}
describe('source loading preflight', () => {
  const utm = '+proj=utm +zone=33 +datum=WGS84 +units=m';
  const decimalMeridianCrs = utm + ' +pm=2.3375';
  const dmsMeridianCrs = utm + ` +pm=2d20'15"E`;

  it('creates and registers an empty layer using the existing project CRS', async () => {
    const { map } = await createBareMap();
    const first = await map.createLayer('draft', {
      name: 'Draft',
      geometryType: 'polygon',
      crs: 'EPSG:3857',
    });
    expect(map.getSource('draft')).toBe(first);
    expect(map.getCRS()).toBe('EPSG:3857');
    const second = await map.createLayer('points', {
      name: 'Points',
      geometryType: 'point',
      crs: 'EPSG:4326',
      fields: [{ name: 'label', type: 'string' }],
    });
    expect(second.getCRS()).toBe('EPSG:3857');
    expect(second.getLayers()[0].data?.getFields?.()).toEqual(['label']);
    await expect(
      map.createLayer('draft', { name: 'Other', geometryType: 'point', crs: 'EPSG:4326' }),
    ).rejects.toThrow();
    expect(map.getSource('draft')).toBe(first);
  });
  it('requires sourceCrs without changing state for a Shapefile missing its .prj', async () => {
    const { map, viewportSetCrs } = await createBareMap();
    const dataset: MapshaperDataset = { layers: [], info: { input_files: ['unknown.shp'] } };
    const source = sourceWithDataset('missing-crs', dataset);
    const crsChange = vi.fn();
    const data = vi.fn();
    map.on('crschange', crsChange);
    map.on('data', data);
    const beforeCrs = map.getCRS();
    const result = await map.preflightSource({ id: 'missing-crs', source });
    expect(result.status).toBe('needs-input');
    if (result.status !== 'needs-input') throw new Error('expected sourceCrs requirement');
    expect(result.requirements).toEqual([
      { code: 'source-crs', field: 'sourceCrs', reason: 'missing' },
    ]);
    expect(map.getSource('missing-crs')).toBeUndefined();
    expect(map.getCRS()).toBe(beforeCrs);
    expect(viewportSetCrs).not.toHaveBeenCalled();
    expect(source.getDataset()).toBe(dataset);
    expect(dataset.info).toEqual({ input_files: ['unknown.shp'] });
    expect(crsChange).not.toHaveBeenCalled();
    expect(data).not.toHaveBeenCalled();
  });
  it('reuses a draft after the caller supplies the missing source CRS', async () => {
    const { map } = await createBareMap();
    const dataset: MapshaperDataset = { layers: [], info: {} };
    const source = sourceWithDataset('draft', dataset);
    const first = await map.preflightSource({ id: 'draft', source });
    if (first.status !== 'needs-input') throw new Error('expected sourceCrs requirement');
    const second = await map.preflightSource(first.draft, { sourceCrs: 'EPSG:3857' });
    expect(second.status).toBe('ready');
    if (second.status !== 'ready') throw new Error('expected ready source plan');
    expect(second.summary.sourceCrs).toBe('EPSG:3857');
    expect(source.getDataset()).toBe(dataset);
    expect(dataset.info).toEqual({});
  });
  it('reports a structured warning when explicit CRS overrides different metadata', async () => {
    const { map } = await createBareMap();
    const dataset: MapshaperDataset = { layers: [], info: { crs_string: 'EPSG:4326' } };
    const source = sourceWithDataset('override', dataset);
    const result = await map.preflightSource({
      id: 'override',
      source,
      sourceCrs: 'EPSG:3857',
    });
    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('expected ready source plan');
    expect(result.diagnostics).toEqual([
      {
        code: 'source-crs-overrides-metadata',
        severity: 'warning',
        suppliedCrs: 'EPSG:3857',
        metadataCrs: 'EPSG:4326',
        effectiveCrs: 'EPSG:3857',
      },
    ]);
    expect(source.getDataset()).toBe(dataset);
    expect(dataset.info?.crs_string).toBe('EPSG:4326');
  });
  it('returns needs-input instead of falling back when an explicit CRS is invalid', async () => {
    const { map } = await createBareMap();
    const source = sourceWithDataset('invalid', {
      layers: [],
      info: { crs_string: 'EPSG:4326' },
    });
    const result = await map.preflightSource({
      id: 'invalid',
      source,
      sourceCrs: 'EPSG:999999999',
    });
    expect(result.status).toBe('needs-input');
    if (result.status !== 'needs-input') throw new Error('expected invalid sourceCrs requirement');
    expect(result.requirements).toEqual([
      { code: 'source-crs', field: 'sourceCrs', reason: 'invalid' },
    ]);
    expect(result.diagnostics[0]).toMatchObject({
      code: 'source-crs-invalid',
      severity: 'error',
      suppliedCrs: 'EPSG:999999999',
    });
  });
  it('rejects arbitrary text that is not a parseable projection', async () => {
    const { map } = await createBareMap();
    const source = sourceWithDataset('invalid-text', {
      layers: [],
      info: { crs_string: 'EPSG:4326' },
    });
    const result = await map.preflightSource({
      id: 'invalid-text',
      source,
      sourceCrs: 'not-a-coordinate-system',
    });
    expect(result.status).toBe('needs-input');
    if (result.status !== 'needs-input') throw new Error('expected invalid sourceCrs requirement');
    expect(result.requirements).toEqual([
      { code: 'source-crs', field: 'sourceCrs', reason: 'invalid' },
    ]);
    expect(result.diagnostics[0]).toMatchObject({
      code: 'source-crs-invalid',
      severity: 'error',
      suppliedCrs: 'not-a-coordinate-system',
    });
  });
  it('treats EPSG and equivalent Proj.4 definitions as the same CRS', async () => {
    const { map } = await createBareMap();
    map.setCRS('EPSG:4326');
    const source = sourceWithDataset('equivalent', {
      layers: [],
      info: { crs_string: '+proj=longlat +ellps=WGS84 +no_defs' },
    });
    const prepare = vi.spyOn(source, 'prepareReprojectDataset');
    const result = await map.preflightSource({
      id: 'equivalent',
      source,
      sourceCrs: 'EPSG:4326',
    });
    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('expected ready source plan');
    expect(result.diagnostics).toEqual([]);
    await map.confirmSource(result.plan);
    expect(prepare).not.toHaveBeenCalled();
  });
  it.each([
    'implicit',
    'explicit',
  ])('preserves coordinates when an %s source CRS has an equivalent prime meridian', async (mode) => {
    const map = await Emap.create({ preset: 'headless' });
    const source = new TopologySource('points');
    const datasetAt = (x: number): MapshaperDataset => ({
      layers: [{ name: 'points', geometry_type: 'point', shapes: [[[x, 5000]]] }],
      info: { crs_string: dmsMeridianCrs },
    });
    try {
      map.setCRS(decimalMeridianCrs);
      await source.replaceDataset(datasetAt(501090));
      const prepare = vi.spyOn(source, 'prepareReprojectDataset');
      const result = await map.preflightSource({
        id: 'points',
        source,
        sourceCrs: mode === 'explicit' ? decimalMeridianCrs : undefined,
      });
      if (result.status !== 'ready') throw new Error('expected ready source plan');
      expect.soft(result.diagnostics).toEqual([]);
      await map.confirmSource(result.plan);
      expect.soft(prepare).not.toHaveBeenCalled();
      expect.soft(source.getLayers()[0].shapes).toEqual([[[501090, 5000]]]);

      prepare.mockClear();
      await source.replaceDataset(datasetAt(501100));
      expect.soft(prepare).not.toHaveBeenCalled();
      expect(source.getLayers()[0].shapes).toEqual([[[501100, 5000]]]);
    } finally {
      await map.dispose();
    }
  });
  it('requires a valid source CRS when the metadata prime meridian is non-finite', async () => {
    const map = await Emap.create({ preset: 'headless' });
    const source = new TopologySource('points');
    const dataset: MapshaperDataset = {
      layers: [{ name: 'points', geometry_type: 'point', shapes: [[[501090, 5000]]] }],
      info: { crs_string: `${utm} +pm=${'9'.repeat(309)}` },
    };
    try {
      map.setCRS(decimalMeridianCrs);
      await source.replaceDataset(dataset);

      const result = await map.preflightSource({ id: 'points', source });

      expect(result).toMatchObject({
        status: 'needs-input',
        requirements: [{ code: 'source-crs', field: 'sourceCrs', reason: 'invalid' }],
        diagnostics: [{ code: 'source-crs-invalid', severity: 'error' }],
      });
      expect(map.getSource('points')).toBeUndefined();
      expect(source.getDataset()).toBe(dataset);
    } finally {
      await map.dispose();
    }
  });
  it('preserves a registered dataset and its edit history when replacement has a non-finite prime meridian', async () => {
    const map = await Emap.create({ preset: 'headless' });
    const source = new TopologySource('points');
    try {
      map.setCRS(decimalMeridianCrs);
      await source.replaceDataset({
        layers: [{ name: 'points', geometry_type: 'point', shapes: [[[501090, 5000]]] }],
        info: { crs_string: decimalMeridianCrs },
      });
      await map.addSource('points', source);
      const registered = source.getDataset();
      const undo = vi.fn();
      map.pushCommand({ do: vi.fn(), undo });

      await expect
        .soft(
          source.replaceDataset({
            layers: [{ name: 'points', geometry_type: 'point', shapes: [[[501100, 5000]]] }],
            info: { crs_string: `${utm} +pm=${'9'.repeat(309)}` },
          }),
        )
        .rejects.toThrow(/prime meridian/i);

      expect.soft(source.getDataset()).toBe(registered);
      expect.soft(source.getLayers()[0].shapes).toEqual([[[501090, 5000]]]);
      expect.soft(map.undo()).toBe(true);
      expect(undo).toHaveBeenCalledOnce();
    } finally {
      await map.dispose();
    }
  });
  it.each([
    ['EPSG:3857', 'EPSG:3857'],
    [decimalMeridianCrs, dmsMeridianCrs],
  ])('normalizes a custom mutable source to %s without consulting getCRS', async (targetCrs, preparedCrs) => {
    const { map } = await createBareMap();
    map.setCRS(targetCrs);
    const source = sourceWithDataset('custom-no-get-crs', {
      layers: [],
      info: { crs_string: 'EPSG:4326' },
    });
    Reflect.set(source, 'getCRS', undefined);
    const projected: MapshaperDataset = {
      layers: [],
      info: { crs_string: preparedCrs },
    };
    const prepare = vi.spyOn(source, 'prepareReprojectDataset').mockResolvedValue(projected);
    const result = await map.preflightSource({ id: 'custom-no-get-crs', source });
    if (result.status !== 'ready') throw new Error('expected ready source plan');
    await map.confirmSource(result.plan);
    expect(prepare).toHaveBeenCalledWith(expect.any(Object), targetCrs, targetCrs);
    expect(source.getDataset()).toBe(projected);
  });
  it('treats an explicit whitespace CRS as invalid instead of falling back to metadata', async () => {
    const { map } = await createBareMap();
    const dataset: MapshaperDataset = {
      layers: [],
      info: { crs_string: 'EPSG:4326' },
    };
    const source = sourceWithDataset('blank-explicit', dataset);
    const result = await map.preflightSource({
      id: 'blank-explicit',
      source,
      sourceCrs: '   ',
    });
    expect(result.status).toBe('needs-input');
    if (result.status !== 'needs-input') throw new Error('expected invalid sourceCrs requirement');
    expect(result.requirements).toEqual([
      { code: 'source-crs', field: 'sourceCrs', reason: 'invalid' },
    ]);
    expect(result.diagnostics[0]).toMatchObject({
      code: 'source-crs-invalid',
      severity: 'error',
    });
    expect(source.getDataset()).toBe(dataset);
    expect(dataset.info?.crs_string).toBe('EPSG:4326');
  });
  it('parses a raw input into a detached ready plan without registering it', async () => {
    const { map } = await createBareMap();
    const content = new TextEncoder().encode(
      JSON.stringify({ type: 'FeatureCollection', features: [] }),
    );
    const result = await map.preflightSource({
      id: 'input',
      input: { filename: 'input.geojson', content },
    });
    expect(result.status).toBe('ready');
    expect(map.getSource('input')).toBeUndefined();
    expect(map.getCRS()).toBe('EPSG:4326');
  });
});
describe('source loading confirmation', () => {
  it('rejects a second CRS change after a first-source plan targets the winning CRS', async () => {
    const { map } = await createBareMap();
    const dataset = { layers: [], info: { crs_string: 'EPSG:3857' } };
    const source = sourceWithDataset('candidate', dataset);
    const result = await map.preflightSource({ id: 'candidate', source });
    if (result.status !== 'ready') throw new Error('expected a ready source plan');
    map.setCRS('EPSG:4326');
    const prepare = vi.spyOn(source, 'prepareReprojectDataset').mockImplementation(async () => {
      map.setCRS('EPSG:3857');
      return { layers: [], info: { crs_string: 'EPSG:4326' } };
    });
    await expect(map.confirmSource(result.plan)).rejects.toMatchObject({
      code: 'source-plan-stale',
    });
    expect(prepare).toHaveBeenCalledOnce();
    expect(map.getSource('candidate')).toBeUndefined();
    expect(source.getDataset()).toBe(dataset);
  });
  it('keeps a committed source and publishes its load when cache preparation fails', async () => {
    const { map } = await createBareMap();
    const source = sourceWithDataset('road', { layers: [], info: { crs_string: 'EPSG:4326' } });
    const error = new Error('index preparation failed');
    setPrivate(map, '_featureQuery', {
      clear: vi.fn(),
      prebuildForRendering: () => {
        throw error;
      },
    });
    const reported = vi.fn();
    const loaded = vi.fn();
    map.on('error', reported);
    map.on('data', loaded);
    await map.addSource('road', source);
    expect(map.getSource('road')).toBe(source);
    expect(reported).toHaveBeenCalledWith(expect.objectContaining({ error }));
    expect(loaded).toHaveBeenCalledWith(
      expect.objectContaining({ sourceId: 'road', reason: 'load' }),
    );
  });
  it('publishes first-source events only after source and map CRS state commit together', async () => {
    const { map, scheduleRender } = await createBareMap();
    const source = sourceWithDataset('first', {
      layers: [],
      info: { crs_string: 'EPSG:3857' },
    });
    const states: string[] = [];
    map.on('crschange', () => {
      states.push(`${map.getSource('first') === source}:${map.getCRS()}`);
    });
    map.on('data', () => {
      states.push(`${map.getSource('first') === source}:${map.getCRS()}`);
    });
    const result = await map.preflightSource({ id: 'first', source });
    if (result.status !== 'ready') throw new Error('expected ready source plan');
    await map.confirmSource(result.plan);
    expect(map.getSource('first')).toBe(source);
    expect(map.getCRS()).toBe('EPSG:3857');
    expect(states).toEqual(['true:EPSG:3857', 'true:EPSG:3857']);
    expect(scheduleRender).toHaveBeenCalledOnce();
  });
  it('normalizes a losing first-load candidate to the CRS established by the winner', async () => {
    const { map } = await createBareMap();
    const winner = sourceWithDataset('winner', {
      layers: [],
      info: { crs_string: 'EPSG:4326' },
    });
    const loser = sourceWithDataset('loser', {
      layers: [],
      info: { crs_string: 'EPSG:3857' },
    });
    const projected: MapshaperDataset = {
      layers: [],
      info: { crs_string: 'EPSG:4326' },
    };
    const prepare = vi.spyOn(loser, 'prepareReprojectDataset').mockResolvedValue(projected);
    const winnerResult = await map.preflightSource({ id: 'winner', source: winner });
    const loserResult = await map.preflightSource({ id: 'loser', source: loser });
    if (winnerResult.status !== 'ready' || loserResult.status !== 'ready') {
      throw new Error('expected both source plans to be ready');
    }
    await map.confirmSource(winnerResult.plan);
    await map.confirmSource(loserResult.plan);
    expect(map.getCRS()).toBe('EPSG:4326');
    expect(loser.getDataset()).toBe(projected);
    expect(prepare).toHaveBeenCalledWith(expect.any(Object), 'EPSG:4326', 'EPSG:4326');
  });
  it('keeps the committed source and continues notifications when a listener throws', async () => {
    const { map, scheduleRender } = await createBareMap();
    const dataset: MapshaperDataset = {
      layers: [],
      info: { crs_string: 'EPSG:3857' },
    };
    const source = sourceWithDataset('listener-error', dataset);
    const data = vi.fn();
    const remainingCrsListener = vi.fn();
    const reported = vi.fn();
    map.on('crschange', () => {
      throw new Error('listener failed');
    });
    map.on('crschange', remainingCrsListener);
    map.on('data', data);
    map.on('error', reported);
    const result = await map.preflightSource({ id: 'listener-error', source });
    if (result.status !== 'ready') throw new Error('expected ready source plan');
    await expect(map.confirmSource(result.plan)).resolves.toBeUndefined();
    expect(map.getSource('listener-error')).toBe(source);
    expect(map.getCRS()).toBe('EPSG:3857');
    expect(remainingCrsListener).toHaveBeenCalledOnce();
    expect(data).toHaveBeenCalledOnce();
    expect(reported).toHaveBeenCalledWith({
      type: 'error',
      error: expect.objectContaining({ message: 'listener failed' }),
    });
    expect(scheduleRender).toHaveBeenCalledOnce();
  });
  it('rejects a candidate superseded while asynchronous normalization is in flight', async () => {
    const { map } = await createBareMap();
    const established = sourceWithDataset('established', {
      layers: [],
      info: { crs_string: 'EPSG:3857' },
    });
    const establishedResult = await map.preflightSource({ id: 'established', source: established });
    if (establishedResult.status !== 'ready') throw new Error('expected ready source plan');
    await map.confirmSource(establishedResult.plan);
    const candidate = sourceWithDataset('superseded', {
      layers: [],
      info: { crs_string: 'EPSG:4326' },
    });
    const pending = deferred<MapshaperDataset>();
    const prepare = vi.spyOn(candidate, 'prepareReprojectDataset').mockReturnValue(pending.promise);
    const result = await map.preflightSource({ id: 'superseded', source: candidate });
    if (result.status !== 'ready') throw new Error('expected ready source plan');
    const confirmation = map.confirmSource(result.plan);
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
    candidate.setDataset({ layers: [], info: { crs_string: 'EPSG:4326' } }, false);
    pending.resolve({ layers: [], info: { crs_string: 'EPSG:3857' } });
    await expect(confirmation).rejects.toMatchObject({ code: 'source-plan-stale' });
    expect(map.getSource('superseded')).toBeUndefined();
    expect(map.getCRS()).toBe('EPSG:3857');
  });
  it('cancels an in-flight confirmation when removeSource is called for its id', async () => {
    const { map } = await createBareMap();
    const established = sourceWithDataset('established', {
      layers: [],
      info: { crs_string: 'EPSG:3857' },
    });
    const establishedResult = await map.preflightSource({ id: 'established', source: established });
    if (establishedResult.status !== 'ready') throw new Error('expected ready source plan');
    await map.confirmSource(establishedResult.plan);
    const candidate = sourceWithDataset('cancelled', {
      layers: [],
      info: { crs_string: 'EPSG:4326' },
    });
    const pending = deferred<MapshaperDataset>();
    const prepare = vi.spyOn(candidate, 'prepareReprojectDataset').mockReturnValue(pending.promise);
    const result = await map.preflightSource({ id: 'cancelled', source: candidate });
    if (result.status !== 'ready') throw new Error('expected ready source plan');
    const confirmation = map.confirmSource(result.plan);
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
    map.removeSource('cancelled');
    pending.resolve({ layers: [], info: { crs_string: 'EPSG:3857' } });
    await expect(confirmation).rejects.toMatchObject({ code: 'source-load-cancelled' });
    expect(map.getSource('cancelled')).toBeUndefined();
    expect(map.getCRS()).toBe('EPSG:3857');
  });
  it('consumes each ready plan exactly once', async () => {
    const { map } = await createBareMap();
    const source = sourceWithDataset('single-use', {
      layers: [],
      info: { crs_string: 'EPSG:4326' },
    });
    const result = await map.preflightSource({ id: 'single-use', source });
    if (result.status !== 'ready') throw new Error('expected ready source plan');
    await map.confirmSource(result.plan);
    await expect(map.confirmSource(result.plan)).rejects.toMatchObject({
      code: 'source-plan-invalid',
    });
  });
  it('rejects a ready plan after map removal', async () => {
    const { map } = await createBareMap();
    const source = sourceWithDataset('removed-map', {
      layers: [],
      info: { crs_string: 'EPSG:4326' },
    });
    const result = await map.preflightSource({ id: 'removed-map', source });
    if (result.status !== 'ready') throw new Error('expected ready source plan');
    await map.dispose();
    await expect(map.confirmSource(result.plan)).rejects.toMatchObject({
      code: 'source-load-cancelled',
    });
    expect(map.getSource('removed-map')).toBeUndefined();
  });
  it('rejects an in-place dataset edit made after preflight', async () => {
    const { map } = await createBareMap();
    const dataset: MapshaperDataset = {
      layers: [],
      info: { crs_string: 'EPSG:4326' },
      editVersion: 3,
    };
    const source = sourceWithDataset('edited', dataset);
    const result = await map.preflightSource({ id: 'edited', source });
    if (result.status !== 'ready') throw new Error('expected ready source plan');
    dataset.editVersion = 4;
    await expect(map.confirmSource(result.plan)).rejects.toMatchObject({
      code: 'source-plan-stale',
    });
    expect(map.getSource('edited')).toBeUndefined();
  });
  it('keeps addSource as a preflight and confirm wrapper with an explicit CRS answer', async () => {
    const { map } = await createBareMap();
    const source = sourceWithDataset('wrapper', { layers: [], info: {} });
    await map.addSource('wrapper', source, { sourceCrs: 'EPSG:3857' });
    expect(map.getSource('wrapper')).toBe(source);
    expect(map.getCRS()).toBe('EPSG:3857');
    expect(source.getDataset()?.info?.crs_string).toBe('EPSG:3857');
  });
});
