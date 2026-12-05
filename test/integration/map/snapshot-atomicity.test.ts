import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Bounds } from '../../../src/domain/geo/bounds';
import type {
  EditableTopologySource,
  TopologySource as TopologySourceContract,
} from '../../../src/domain/source/source';
import { TopologySource } from '../../../src/engine/map/topology-source';
import { contextFibers } from '../../../src/runtime/context/inspection';
import { Emap } from '../../../src/engine/map/map';
import { getDefaultMapshaperAdapter } from '../../../src/integrations/mapshaper/adapter';
import { EventDispatcher } from '../../../src/shared/events';
import type { MapshaperDataset } from '../../../src/shared/types/mapshaper-types';

const adapter = getDefaultMapshaperAdapter();
const ref = { source: 'first', layer: 'points', id: 0 };

function points(crs = 'EPSG:4326'): MapshaperDataset {
  return {
    layers: [
      {
        name: 'points',
        geometry_type: 'point',
        shapes: [[[1, 2]]],
        data: adapter.createDataTable([{ value: 'original' }]),
      },
    ],
    info: crs ? { crs_string: crs } : {},
  };
}

async function pack(datasets: MapshaperDataset[], ids?: string[]) {
  const packed = await adapter.exportDatasetsToPack(datasets, { compact: false });
  if (ids) packed.emap = { version: 1, sources: ids.map((id) => ({ id })) };
  return adapter.pack(packed);
}

describe('atomic snapshot restore', () => {
  let map: Emap;
  beforeEach(async () => {
    map = await Emap.create({ preset: 'headless' });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await map.dispose();
  });

  async function add(id: string) {
    const source = new TopologySource(id);
    source.setDataset(points(), false);
    await map.addSource(id, source);
    return source;
  }

  it('imports and restores editable sources supplied by an independent factory', async () => {
    const makeSource = (id: string, initial: MapshaperDataset) => {
      let dataset = initial;
      const events = new EventDispatcher();
      const setDataset = (next: MapshaperDataset) => {
        dataset = next;
      };
      return {
        id,
        type: 'topology',
        on(type, listener) {
          events.on(type, listener);
          return this;
        },
        once(type, listener) {
          events.once(type, listener);
          return this;
        },
        off(type, listener) {
          events.off(type, listener);
          return this;
        },
        fire(type, data) {
          events.fire(type, data);
          return this;
        },
        getExtent: () => new Bounds(1, 2, 1, 2),
        getArcs: () => dataset.arcs,
        getLayers: () => dataset.layers,
        getDataset: () => dataset,
        export: async () => new Blob(),
        replaceDataset: async (next: MapshaperDataset) => setDataset(next),
        getDisplayArcs: () => null,
        refreshDisplayArcs: vi.fn(),
        setDataset,
        setDatasetNormalizer: vi.fn(),
        setManagedCRS: vi.fn(),
        getSimplifyFloor: () => 0,
        prepareReproject: async () => dataset,
        prepareReprojectDataset: async (next: MapshaperDataset) => next,
      } satisfies EditableTopologySource;
    };
    const imported = makeSource('imported', points());
    const input = { filename: 'points.geojson', content: new Uint8Array() };
    const { sourceFactory } = map.ctx;
    vi.spyOn(sourceFactory, 'fromInput').mockResolvedValue(imported);
    const restore = vi.spyOn(sourceFactory, 'fromDataset').mockImplementation(makeSource);

    const result = await map.preflightSource({ id: 'imported', input });
    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('Fixture must produce a ready import');
    await map.confirmSource(result.plan);
    expect(map.getSource('imported')).toBe(imported);
    expect(imported.setDatasetNormalizer).toHaveBeenCalledWith(expect.any(Function));
    const onData = vi.fn();
    map.on('data', onData);
    imported.fire('data', { reason: 'edit' });
    expect(onData).toHaveBeenCalledWith(expect.objectContaining({ sourceId: 'imported' }));

    await expect(
      map.loadSnapshot(await pack([points()], ['restored']), { replace: false }),
    ).resolves.toEqual(['restored']);
    const restored = map.getSource('restored');
    expect(restored).toBe(restore.mock.results[0].value);
    expect(restored?.getDataset()?.layers[0].name).toBe('points');
    expect(restored).not.toBeInstanceOf(TopologySource);
  });

  it.each([
    'remove',
    'dispose',
  ] as const)('releases all source owners when a format cleanup fails during %s', async (action) => {
    const first = new TopologySource('first');
    first.setDataset(points(), false);
    const bind = first.bindFormatRegistry.bind(first);
    vi.spyOn(first, 'bindFormatRegistry').mockImplementation((formats) => {
      const unbind = bind(formats);
      return () => {
        unbind();
        throw new Error('format cleanup failed');
      };
    });
    await map.addSource('first', first);
    const second = new TopologySource('second');
    Object.defineProperty(second, 'bindFormatRegistry', { value: undefined });
    second.setDataset(points(), false);
    await map.addSource('second', second);
    if (action === 'remove') {
      map.removeSource('first');
      expect(map.getSource('first')).toBeUndefined();
    }
    await map.dispose();
    const next = await Emap.create({ preset: 'headless' });
    try {
      await next.addSource('second', second);
      expect(next.getSource('second')).toBe(second);
    } finally {
      await next.dispose();
    }
  });

  it.each([
    true,
    false,
  ])('retains sources, styles, selection and functional undo/redo on missing CRS (replace=%s)', async (replace) => {
    const incumbent = await add('first');
    const ds = incumbent.getDataset()!;
    const layer = ds.layers[0];
    const identity = { ...ref, layer: layer.id! };
    const incoming = replace ? 'first' : 'new';
    const invalid = points('');
    invalid.layers[0].shapes = [[[500000, 5000000]]];
    const bytes = await pack([points(), invalid], [incoming, 'second']);
    const style = {
      id: 'styled',
      type: 'circle' as const,
      source: 'first',
      'source-layer': 'points',
    };
    map.addLayer(style);
    map.setHighlightedFeatures([ref]);
    map.select([ref]);
    expect(map.attributes.setFeatureProperty(ref, 'value', 'one').ok).toBe(true);
    expect(map.attributes.setFeatureProperty(ref, 'another', 2).ok).toBe(true);
    expect(map.undo()).toBe(true);
    const read = () => layer.data!.getRecords!()[0];
    const event = vi.fn();
    for (const type of [
      'historychange',
      'selectionchange',
      'data',
      'crschange',
      'layerchange',
      'rendercacheclear',
    ] as const)
      map.on(type, event);
    await expect(map.loadSnapshot(bytes, { replace })).rejects.toMatchObject({
      code: 'source-crs-required',
    });
    expect(event).not.toHaveBeenCalled();
    expect(map.getSource('first')).toBe(incumbent);
    expect(incumbent.getDataset()).toBe(ds);
    expect(map.layers.resolve('first', 'points')).toBe(layer);
    expect(map.getSource('second')).toBeUndefined();
    expect(map.getSource('new')).toBeUndefined();
    expect(map.getLayer('styled')).toEqual({ ...style, 'source-layer': identity.layer });
    expect(map.ctx.document._highlightManager.getByLayer('first', identity.layer)).toEqual([0]);
    expect(map.getSelection()).toEqual([identity]);
    expect(map.getCRS()).toBe('EPSG:4326');
    expect(map.canUndo()).toBe(true);
    expect(map.canRedo()).toBe(true);
    expect(map.redo()).toBe(true);
    expect(read()).toMatchObject({ value: 'one', another: 2 });
    expect(map.undo()).toBe(true);
    expect(map.undo()).toBe(true);
    expect(read()).toEqual({ value: 'original' });
    event.mockClear();
    incumbent.fire('data', { reason: 'edit' });
    expect(event).toHaveBeenCalledTimes(1);
  });

  it('installs a mixed-CRS batch before notifying observers and retires only replaced bindings', async () => {
    const registry = map.layers;
    const original = await add('first');
    const untouched = await add('kept');
    map.addLayer({ id: 'old-style', type: 'circle', source: 'first' });
    map.setHighlightedFeatures([ref, { ...ref, source: 'kept' }]);
    map.select([ref]);
    map.attributes.setFeatureProperty(ref, 'value', 'previous');
    const bytes = await pack([points(), points('EPSG:3857')], ['first', 'second']);
    const observations: unknown[] = [];
    const history = vi.fn();
    map.on('historychange', history);
    map.once('selectionchange', (event) => {
      observations.push({
        first: map.getSource('first') === original,
        second: !!registry.resolve('second', 'points'),
        previousStyle: map.getLayer('old-style'),
        selected: event.selected,
        removed: event.removed,
        history: map.canUndo(),
      });
    });
    const data = vi.fn();
    map.on('data', data);
    expect(await map.loadSnapshot(bytes)).toEqual(['first', 'second']);
    expect(observations).toEqual([
      {
        first: false,
        second: true,
        previousStyle: undefined,
        selected: [],
        removed: [{ ...ref, layer: original.getLayers()[0].id }],
        history: false,
      },
    ]);
    expect(history).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ canUndo: false, canRedo: false, staleCount: 0, topIsStale: false }),
    );
    expect(data.mock.calls.map(([event]) => event.sourceId)).toEqual(['first', 'second']);
    const projected = registry.resolve('second', 'points')!;
    const shape = projected.shapes![0]![0]!;
    if (!Array.isArray(shape)) throw new Error('Expected a point coordinate');
    expect(shape[0]).toBeCloseTo(0.00000898315, 10);
    expect(shape[1]).toBeCloseTo(0.0000179663, 10);
    expect(map.getSource('kept')).toBe(untouched);
    expect(
      map.ctx.document._highlightManager.getByLayer('first', original.getLayers()[0].id!),
    ).toEqual([]);
    expect(
      map.ctx.document._highlightManager.getByLayer('kept', untouched.getLayers()[0].id!),
    ).toEqual([0]);
    data.mockClear();
    original.fire('data', { reason: 'edit' });
    map.getSource('first')!.fire('data', { reason: 'edit' });
    expect(data).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sourceId: 'first', reason: 'edit' }),
    );
  });

  it('keeps edits from load observers and skips notifications for a source they removed', async () => {
    const bytes = await pack([points(), points(), points()], ['first', 'second', 'third']);
    const observed: string[] = [];
    map.on('data', ({ sourceId, reason }) => {
      if (reason !== 'load' || sourceId === undefined) return;
      observed.push(sourceId);
      if (sourceId === 'first') {
        map.removeSource('second');
        map.select([ref]);
        map.attributes.setFeatureProperty(ref, 'value', 'observer');
      }
    });
    await expect(map.loadSnapshot(bytes)).resolves.toEqual(['first', 'second', 'third']);
    expect(observed).toEqual(['first', 'third']);
    expect(map.getSource('second')).toBeUndefined();
    expect(map.getSelection()).toEqual([
      { ...ref, layer: map.getSource('first')?.getLayers()[0].id },
    ]);
    expect(map.undo()).toBe(true);
    expect(map.layers.resolve('first', 'points')!.data!.getRecords!()[0].value).toBe('original');
  });

  it('stops publishing when the map is removed by the first observer', async () => {
    const bytes = await pack([points(), points()], ['first', 'second']);
    const seen = vi.fn();
    map.on('data', seen);
    map.once('historychange', () => map.remove());
    await expect(map.loadSnapshot(bytes)).resolves.toEqual(['first', 'second']);
    expect(seen).not.toHaveBeenCalled();
  });

  it('rejects duplicate final IDs and mismatched version 1 source records before changing history', async () => {
    const first = await add('first');
    map.attributes.setFeatureProperty(ref, 'value', 'kept');
    const bare = await pack([points(), points()]);
    await expect(
      map.loadSnapshot(bare, { defaultIds: ['snapshot-1'], idPrefix: 'ns:' }),
    ).rejects.toMatchObject({ code: 'source-id-conflict' });
    const mismatched = await pack([points(), points()], ['first']);
    await expect(map.loadSnapshot(mismatched)).rejects.toThrow(/one source ID per dataset/);
    const collision = await pack([points(), points()], ['new', 'first']);
    await expect(map.loadSnapshot(collision, { replace: false })).rejects.toThrow(/already exists/);
    expect(map.getSource('new')).toBeUndefined();
    expect(map.getSource('first')).toBe(first);
    expect(map.canUndo()).toBe(true);
  });

  it('unwinds partially installed subscriptions and format ownership when later binding fails', async () => {
    const incumbent = await add('first');
    const bytes = await pack([points(), points()], ['first', 'second']);
    const fromDataset = map.ctx.sourceFactory.fromDataset;
    const detached: TopologySourceContract[] = [];
    vi.spyOn(map.ctx.sourceFactory, 'fromDataset').mockImplementation((id, dataset) => {
      const source = fromDataset(id, dataset);
      detached.push(source);
      if (id === 'second') {
        const subscribe = source.on;
        vi.spyOn(source, 'on').mockImplementation(function (type, listener) {
          subscribe.call(source, type, listener);
          if (type === 'display') throw new Error('display unavailable');
          return source;
        });
      }
      return source;
    });
    const data = vi.fn();
    map.on('data', data);
    await expect(map.loadSnapshot(bytes)).rejects.toThrow('display unavailable');
    expect(map.getSource('first')).toBe(incumbent);
    expect(map.getSource('second')).toBeUndefined();
    expect(data).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    await map.addSource('staged', detached[0]);
    await map.addSource('second', detached[1]);
    data.mockClear();
    for (const source of detached) source.fire('data', { reason: 'edit' });
    incumbent.fire('data', { reason: 'edit' });
    expect(data.mock.calls.map(([event]) => event.sourceId)).toEqual(['staged', 'second', 'first']);
  });

  it('reports failed cache preparation and continues publishing an installed batch', async () => {
    const bytes = await pack([points(), points()], ['first', 'second']);
    const error = new Error('index unavailable');
    vi.spyOn(map.ctx.cache._featureQuery, 'prebuildForRendering').mockImplementationOnce(() => {
      throw error;
    });
    const faults = vi.fn();
    const loads = vi.fn();
    map.on('error', faults);
    map.on('data', loads);
    await expect(map.loadSnapshot(bytes)).resolves.toEqual(['first', 'second']);
    expect(faults).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error }));
    expect(loads.mock.calls.map(([event]) => event.sourceId)).toEqual(['first', 'second']);
    expect(map.layers.resolve('second', 'points')).toBeDefined();
  });

  it.each([
    true,
    false,
  ])('preserves another workspace owner (format binding=%s)', async (withFormats) => {
    const other = await Emap.create({ preset: 'headless' });
    try {
      const foreign = new TopologySource('foreign');
      if (!withFormats) Object.defineProperty(foreign, 'bindFormatRegistry', { value: undefined });
      foreign.setDataset(points(), false);
      await other.addSource('foreign', foreign);
      vi.spyOn(map.ctx.sourceFactory, 'fromDataset').mockReturnValue(foreign);
      const bytes = await pack([points()], ['first']);
      await expect(map.loadSnapshot(bytes)).rejects.toThrow(/belongs to a workspace/);
      expect(map.getSource('first')).toBeUndefined();
      await expect(foreign.replaceDataset(points(''))).rejects.toThrow(/no explicit CRS/);
      const events = vi.fn();
      other.on('data', events);
      foreign.fire('data', { reason: 'edit' });
      expect(events).toHaveBeenCalledTimes(1);
    } finally {
      await other.dispose();
    }
  });

  it.each([
    'remove/re-add',
    'edit',
    'transaction',
    'unload',
    'projection failure',
    'concurrent admission',
  ] as const)('revalidates outstanding source reservations and owner lifetime after %s', async (action) => {
    const incumbent = await add('first');
    const bytes = await pack([points(), points('EPSG:3857')], ['first', 'second']);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    vi.spyOn(TopologySource.prototype, 'prepareReprojectDataset').mockImplementation(
      async (dataset, _target, metadata) => {
        entered();
        await gate;
        if (action === 'projection failure') throw new Error('projection unavailable');
        return { ...dataset, info: { crs_string: metadata } };
      },
    );
    const result = map.loadSnapshot(bytes);
    const checked =
      action === 'concurrent admission'
        ? expect(result).resolves.toEqual(['first', 'second'])
        : expect(result).rejects.toThrow(/changed|cancelled|transaction|projection unavailable/i);
    await started;
    let transaction: ReturnType<Emap['beginTransaction']> | undefined;
    let expected = incumbent;
    if (action === 'remove/re-add') {
      map.removeSource('first');
      expected = await add('first');
    }
    if (action === 'edit') map.attributes.setFeatureProperty(ref, 'value', 'in-flight');
    if (action === 'transaction') transaction = map.beginTransaction();
    if (action === 'unload')
      await contextFibers(map.ctx)
        .find((fiber) => fiber.name === 'provider.snapshot')!
        .dispose();
    if (action === 'concurrent admission') {
      await expect(add('second')).rejects.toMatchObject({ code: 'source-id-conflict' });
      await expect(map.loadSnapshot(bytes)).rejects.toMatchObject({ code: 'source-id-conflict' });
      await add('unrelated');
    }
    if (action === 'unload') await checked;
    release();
    await checked;
    if (action === 'concurrent admission') {
      expect(map.getSource('unrelated')).toBeDefined();
    } else {
      expect(map.getSource('first')).toBe(expected);
      expect(map.getSource('second')).toBeUndefined();
      if (action === 'edit') expect(map.undo()).toBe(true);
      if (transaction) await transaction.rollback();
      await expect(add('second')).resolves.toBeDefined();
    }
  });
});
