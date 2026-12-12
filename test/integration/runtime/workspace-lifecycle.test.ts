import { describe, expect, it, vi } from 'vitest';
import type { Plugin } from 'cordis';
import { Bounds } from '../../../src/domain/geo/bounds';
import { Viewport } from '../../../src/domain/geo/viewport';
import { FormatRegistry } from '../../../src/domain/source/format-registry';
import { Emap } from '../../../src/engine/map/map';
import { Projection } from '../../../src/engine/map/projection';
import { TopologySource } from '../../../src/engine/map/topology-source';
import { eventsPlugin } from '../../../src/engine/providers/workspace/base-plugins';
import { documentPlugin } from '../../../src/engine/providers/workspace/document-plugin';
import { sourcePlugin } from '../../../src/engine/providers/workspace/source-plugin';
import { viewPlugin } from '../../../src/engine/providers/workspace/view-plugin';
import { getDefaultMapshaperAdapter } from '../../../src/integrations/mapshaper/adapter';
import { settleContext } from '../../../src/runtime/context/settle';
import { formatsPlugin } from '../../../src/runtime/providers/formats/plugin';
import type { ViewContract } from '../../../src/runtime/services/contracts/view';
import type { MapshaperDataset } from '../../../src/shared/types/mapshaper-types';

function points(x = 1, crs = 'EPSG:4326'): MapshaperDataset {
  return {
    info: { crs_string: crs },
    layers: [{ name: 'points', geometry_type: 'point', shapes: [[[x, 2]], [[x + 2, 3]]] }],
  };
}

function publicViewPlugin(view: ViewContract): Plugin.Object {
  const publicView = Object.fromEntries(
    Object.entries(Object.getOwnPropertyDescriptors(Object.getPrototypeOf(view)))
      .filter(
        ([name, descriptor]) =>
          name !== 'constructor' && !name.startsWith('_') && typeof descriptor.value === 'function',
      )
      .map(([name, descriptor]) => [name, descriptor.value.bind(view)]),
  );
  return {
    name: 'provider.view',
    provide: ['view'],
    apply(ctx) {
      ctx.effect(function* () {
        yield ctx.provide('view', publicView);
      });
    },
  };
}

describe('workspace source registrations', () => {
  it.each([
    'duplicate',
    'isolated',
  ] as const)('keeps the active source processing data after %s registration', async (registration) => {
    const map = await Emap.create({ preset: 'headless' });
    const source = new TopologySource('points');
    try {
      await source.replaceDataset(points());
      await map.addSource('points', source);
      const original = map.ctx.source;
      const onData = vi.fn();
      map.on('data', onData);

      const providerContext = registration === 'isolated' ? map.ctx.isolate('source') : map.ctx;
      const fiber = providerContext.plugin(sourcePlugin);
      try {
        if (registration === 'duplicate') {
          await expect(fiber.await()).rejects.toThrow(/service "source" has been registered/);
        } else {
          await fiber.await();
          expect(providerContext.get('source')).not.toBe(original);
          await source.replaceDataset(points(4));
          expect(source.getExtent().xmin).toBe(4);
          expect(onData).toHaveBeenCalledOnce();
          onData.mockClear();
        }
      } finally {
        await fiber.dispose();
      }

      expect(map.ctx.source).toBe(original);
      expect(map.getSource('points')).toBe(source);
      await source.replaceDataset(points(6));
      expect(source.getExtent().xmin).toBe(6);
      expect(onData).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sourceId: 'points', origin: 'external' }),
      );
    } finally {
      await map.dispose();
    }
  });

  it('blocks external replacements while the workspace source provider restarts', async () => {
    const map = await Emap.create({ preset: 'headless' });
    const source = new TopologySource('points');
    try {
      await source.replaceDataset(points());
      await map.addSource('points', source);
      const restarting = [...map.ctx.registry.get(sourcePlugin)!.fibers][0].restart();
      try {
        expect(map.ctx.get('source')).toBeUndefined();
        await expect(source.replaceDataset(points(4))).rejects.toThrow(
          /source service is unavailable/,
        );
      } finally {
        await restarting;
      }

      await source.replaceDataset(points(4));
      expect(source.getExtent().xmin).toBe(4);
    } finally {
      await map.dispose();
    }
  });

  it.each([
    'workspace source restart',
    'isolated source disposal',
  ] as const)('receives source data once after %s', async (action) => {
    const map = await Emap.create({ preset: 'headless' });
    const ctx = map.ctx.isolate('source');
    const fiber = ctx.plugin(sourcePlugin);
    try {
      await fiber.await();
      const source = new TopologySource('points');
      await source.replaceDataset(points());
      await ctx.source.addSource('points', source);
      expect(map.getSource('points')).toBe(source);

      const onData = vi.fn();
      map.on('data', onData);
      await source.replaceDataset(points(4));
      expect(onData).toHaveBeenCalledOnce();

      if (action === 'workspace source restart') {
        await [...map.ctx.registry.get(sourcePlugin)!.fibers][0].restart();
      } else {
        await fiber.dispose();
      }

      onData.mockClear();
      await source.replaceDataset(points(6));
      expect(map.getSource('points')).toBe(source);
      expect(onData).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sourceId: 'points', origin: 'external' }),
      );
    } finally {
      await map.dispose();
    }
  });

  it('holds the format binding across a provider gap seen by another engine instance', async () => {
    const owner = await Emap.create({ preset: 'headless' });
    const source = new TopologySource('points');
    const bindFormats = source.bindFormatRegistry.bind(source);
    const release = vi.fn();
    const bind = vi.spyOn(source, 'bindFormatRegistry').mockImplementation((formats) => {
      const detach = bindFormats(formats);
      return () => {
        detach();
        release(formats);
      };
    });
    try {
      await source.replaceDataset(points());
      await owner.addSource('points', source);
      await [...owner.ctx.registry.get(sourcePlugin)!.fibers][0].dispose();
      expect(owner.ctx.get('source')).toBeUndefined();

      vi.resetModules();
      const { Emap: OtherEmap } = await import('../../../src/engine/map/map');
      expect(OtherEmap).not.toBe(Emap);
      const other = await OtherEmap.create({ preset: 'headless' });
      try {
        await expect(other.addSource('points', source)).rejects.toThrow(/belongs to a workspace/);
        expect(other.getSource('points')).toBeUndefined();

        owner.ctx.plugin(sourcePlugin);
        await settleContext(owner.ctx);
        expect(owner.getSource('points')).toBe(source);
        expect(bind).toHaveBeenCalledTimes(2);
        expect(bind.mock.calls[0][0]).toBe(owner.formats);
        expect(bind.mock.calls[1][0]).toBe(other.formats);
        expect(release).not.toHaveBeenCalled();
        owner.removeSource('points');
        expect(release).toHaveBeenCalledExactlyOnceWith(owner.formats);

        await other.addSource('points', source);
        expect(other.getSource('points')).toBe(source);
      } finally {
        await other.dispose();
      }
    } finally {
      await owner.dispose();
    }
  });

  it('restores the exclusive format binding when a new registry cannot be bound', async () => {
    const map = await Emap.create({ preset: 'headless' });
    const source = new TopologySource('points');
    const otherFormats = new FormatRegistry();
    const failure = new Error('New format registry unavailable');
    try {
      await source.replaceDataset(points());
      await map.addSource('points', source);
      const previousFormats = map.formats;
      const bind = vi.spyOn(source, 'bindFormatRegistry').mockImplementationOnce(() => {
        throw failure;
      });
      await [...map.ctx.registry.get(formatsPlugin)!.fibers][0].restart();
      await expect(settleContext(map.ctx)).rejects.toThrow(failure);
      expect(bind).toHaveBeenNthCalledWith(1, map.formats);
      expect(bind).toHaveBeenNthCalledWith(2, previousFormats);
      expect(() => source.bindFormatRegistry(otherFormats)).toThrow(/belongs to a workspace/);
      expect(map.ctx.document._sources.get('points')).toBe(source);
    } finally {
      await map.dispose();
    }

    const release = source.bindFormatRegistry(otherFormats);
    release();
  });

  it('leaves source hooks intact when an existing format binding rejects admission', async () => {
    const map = await Emap.create({ preset: 'headless' });
    const source = new TopologySource('points');
    const releaseFormats = source.bindFormatRegistry(new FormatRegistry());
    try {
      source.setDataset(points(), false);
      source.setDatasetNormalizer(async () => {
        throw new Error('Existing owner rejected the replacement');
      });
      source.setManagedCRS(() => 'EPSG:4326');

      await expect(map.addSource('points', source)).rejects.toThrow(/belongs to a workspace/);
      expect(map.getSource('points')).toBeUndefined();
      await expect(source.replaceDataset(points(4))).rejects.toThrow(
        'Existing owner rejected the replacement',
      );
      await expect(source.reproject('EPSG:3857')).rejects.toThrow(/managed by a map/);

      releaseFormats();
      await map.addSource('points', source);
      expect(map.getSource('points')).toBe(source);
    } finally {
      releaseFormats();
      await map.dispose();
    }
  });
  it.each([
    'restart',
    'provider gap',
    'formats restart',
  ] as const)('preserves exclusive ownership and transaction guards across a source %s', async (lifecycle) => {
    const owner = await Emap.create({ preset: 'headless' });
    const other = await Emap.create({ preset: 'headless' });
    const source = new TopologySource('points');
    try {
      await source.replaceDataset(points());
      const binds = vi.spyOn(source, 'bindFormatRegistry');
      await owner.addSource('points', source);
      const initial = source.getDataset();
      const onData = vi.fn();
      owner.on('data', onData);
      await expect(other.addSource('points', source)).rejects.toThrow(/belongs to a workspace/);
      const transaction = owner.beginTransaction();
      try {
        const fiber = [...owner.ctx.registry.get(sourcePlugin)!.fibers][0];
        if (lifecycle === 'provider gap') {
          await fiber.dispose();
          expect(owner.ctx.get('source')).toBeUndefined();
        } else {
          const restart =
            lifecycle === 'restart' ? fiber : [...owner.ctx.registry.get(formatsPlugin)!.fibers][0];
          await restart.restart();
          await settleContext(owner.ctx);
        }
        await expect(source.replaceDataset(points(4))).rejects.toThrow(/active transaction/);
        await expect(other.addSource('points', source)).rejects.toThrow(/belongs to a workspace/);
        expect(source.getDataset()).toBe(initial);
      } finally {
        await transaction.rollback();
      }

      if (lifecycle === 'provider gap') {
        await expect(source.replaceDataset(points(4))).rejects.toThrow(
          /source service is unavailable/,
        );
        owner.ctx.plugin(sourcePlugin);
        await settleContext(owner.ctx);
      }
      expect(owner.getSource('points')).toBe(source);
      expect(binds).toHaveBeenLastCalledWith(owner.formats);
      await source.replaceDataset(points(4));
      expect(source.getExtent().xmin).toBe(4);
      expect(onData).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sourceId: 'points', origin: 'external' }),
      );

      owner.removeSource('points');
      await other.addSource('points', source);
      expect(other.getSource('points')).toBe(source);
    } finally {
      await other.dispose();
      await owner.dispose();
    }
  });

  it('releases ownership without querying the capabilities of a registered source again', async () => {
    const map = await Emap.create({ preset: 'headless' });
    const source = new TopologySource('points');
    const detach = vi.spyOn(source, 'setDatasetNormalizer');
    try {
      await source.replaceDataset(points());
      await map.addSource('points', source);
      Object.defineProperty(source, 'getDisplayArcs', {
        configurable: true,
        get() {
          throw new Error('display arcs unavailable');
        },
      });

      expect(() => map.removeSource('points')).not.toThrow();
      expect(map.getSource('points')).toBeUndefined();
      expect(detach.mock.calls.filter(([normalizer]) => normalizer === null)).toHaveLength(1);

      Reflect.deleteProperty(source, 'getDisplayArcs');
      await map.addSource('points', source);
      expect(map.getSource('points')).toBe(source);
    } finally {
      Reflect.deleteProperty(source, 'getDisplayArcs');
      await map.dispose();
    }
  });
});

describe('workspace projection history', () => {
  it('keeps isolated view state separate from the workspace view', async () => {
    const map = await Emap.create({ preset: 'headless' });
    const ctx = map.ctx.isolate('view');
    const extent = new Bounds(0, 0, 10, 10);
    const isolatedExtent = new Bounds(80, 80, 90, 90);
    try {
      map.setCRS('EPSG:3857');
      map.setExtent(extent);
      const fiber = ctx.plugin(viewPlugin);
      await fiber.await();

      expect(ctx.view.getCRS()).toBe('EPSG:4326');
      expect(ctx.view.getExtent().hasBounds()).toBe(false);
      ctx.view.setExtent(isolatedExtent);
      expect(ctx.view.getExtent()).toEqual(isolatedExtent);
      expect(map.getExtent()).toEqual(extent);

      await fiber.dispose();
      expect(map.getExtent()).toEqual(extent);
    } finally {
      await map.dispose();
    }
  });

  it.each([
    'duplicate',
    'isolated',
  ] as const)('keeps zoom move events after %s view registration', async (registration) => {
    const map = await Emap.create({ preset: 'headless' });
    try {
      const original = map.ctx.view;
      const onMove = vi.fn();
      map.on('move', onMove);
      vi.useFakeTimers();

      const providerContext = registration === 'isolated' ? map.ctx.isolate('view') : map.ctx;
      const fiber = providerContext.plugin(viewPlugin);
      try {
        if (registration === 'duplicate') {
          await expect(fiber.await()).rejects.toThrow(/service "view" has been registered/);
        } else {
          await fiber.await();
          expect(providerContext.get('view')).not.toBe(original);
        }
        map.zoomIn();
      } finally {
        await fiber.dispose();
      }

      expect(map.ctx.view).toBe(original);
      expect(onMove).not.toHaveBeenCalled();
      vi.runAllTimers();
      expect(onMove).toHaveBeenCalled();
    } finally {
      try {
        await map.dispose();
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it.each([
    'empty',
    'headless',
  ] as const)('supports public view methods with the %s preset', async (preset) => {
    const donor = await Emap.create({ preset: 'headless' });
    const plugin = publicViewPlugin(donor.ctx.view);

    try {
      const map = await Emap.create({ preset, plugins: [documentPlugin, plugin] });
      try {
        expect(map.getCRS()).toBe('EPSG:4326');
        if (preset === 'headless') {
          const onCrsChange = vi.fn();
          map.on('crschange', onCrsChange);
          expect(() => map.setCRS('EPSG:3857')).toThrow(/projection and viewport/);
          await expect(map.reproject('EPSG:3857')).rejects.toThrow(/projection and viewport/);
          expect(onCrsChange).not.toHaveBeenCalled();
          expect(map.undo()).toBe(false);
        }
        await [...map.ctx.registry.get(plugin)!.fibers][0].restart();
        expect(map.getCRS()).toBe('EPSG:4326');
        expect(map.ctx.document._projection.crs).toBe('EPSG:4326');
        expect(map.ctx.document._viewport.extent.hasBounds()).toBe(false);
      } finally {
        await map.dispose();
      }
      expect(map.ctx.get('view')).toBeUndefined();
    } finally {
      await donor.dispose();
    }
  });

  it.each([
    false,
    true,
  ])('rejects first source CRS adoption with a public view (restarted=%s)', async (restart) => {
    const donor = await Emap.create({ preset: 'headless' });
    const plugin = publicViewPlugin(donor.ctx.view);
    try {
      const map = await Emap.create({ preset: 'headless', plugins: [plugin] });
      try {
        const fiber = [...map.ctx.registry.get(plugin)!.fibers][0];
        if (restart) {
          await fiber.restart();
          await settleContext(map.ctx);
        }
        const source = new TopologySource('points');
        await source.replaceDataset(points(1, 'EPSG:3857'));
        const dataset = source.getDataset();
        const bindFormats = vi.spyOn(source, 'bindFormatRegistry');
        const onCrsChange = vi.fn();
        map.on('crschange', onCrsChange);

        await expect(map.addSource('points', source)).rejects.toThrow(/projection and viewport/);
        expect(map.getSource('points')).toBeUndefined();
        expect(source.getDataset()).toBe(dataset);
        expect(bindFormats).not.toHaveBeenCalled();
        expect(map.ctx.document._projection.crs).toBe(map.getCRS());
        expect(onCrsChange).not.toHaveBeenCalled();

        await fiber.dispose();
        expect(map.ctx.get('view')).toBeUndefined();
        map.ctx.plugin(viewPlugin);
        await settleContext(map.ctx);
        await map.addSource('points', source);
        expect(map.getSource('points')).toBe(source);
        expect(map.getCRS()).toBe('EPSG:3857');
      } finally {
        await map.dispose();
      }
    } finally {
      await donor.dispose();
    }
  });

  it('preserves workspace history when a public view cannot adopt a snapshot CRS', async () => {
    const donor = await Emap.create({ preset: 'headless' });
    const plugin = publicViewPlugin(donor.ctx.view);
    try {
      const map = await Emap.create({ preset: 'headless', plugins: [plugin] });
      try {
        const adapter = getDefaultMapshaperAdapter();
        const packed = await adapter.exportDatasetsToPack([points(1, 'EPSG:3857'), points()], {
          compact: false,
        });
        const sources = adapter.pack(packed);
        map.pushCommand({ do() {}, undo() {} });
        const register = vi.spyOn(map.ctx.document, '_registerSource');
        const onChange = vi.fn();
        map.on('crschange', onChange);
        map.on('historychange', onChange);
        map.on('data', onChange);

        await expect(map.loadSnapshot(sources)).rejects.toThrow(/projection and viewport/);
        expect(register).not.toHaveBeenCalled();
        expect(map.getSource('snapshot-0')).toBeUndefined();
        expect(map.getSource('snapshot-1')).toBeUndefined();
        expect(map.ctx.document._projection.crs).toBe(map.getCRS());
        expect(map.canUndo()).toBe(true);
        expect(onChange).not.toHaveBeenCalled();
      } finally {
        await map.dispose();
      }
    } finally {
      await donor.dispose();
    }
  });

  it.each([
    'addSource',
    'loadSnapshot',
    'replaceDataset',
  ] as const)('preserves the projected workspace when a public view rejects %s', async (method) => {
    const map = await Emap.create({ preset: 'headless' });
    const donor = await Emap.create({ preset: 'headless' });
    try {
      const source = new TopologySource('points');
      await source.replaceDataset(points());
      await map.addSource('points', source);
      await map.reproject('EPSG:3857');
      map.select([{ source: 'points', layer: 'points', id: 0 }]);
      const selection = map.getSelection();
      expect(selection).toHaveLength(1);
      const original = source.getDataset();

      const incoming = points(100_000, 'EPSG:3857');
      const candidate = new TopologySource('incoming');
      await candidate.replaceDataset(incoming);
      const adapter = getDefaultMapshaperAdapter();
      const snapshot = adapter.pack(
        await adapter.exportDatasetsToPack([incoming], { compact: false }),
      );
      const operation = {
        addSource: () => map.addSource('incoming', candidate),
        loadSnapshot: () => map.loadSnapshot(snapshot),
        replaceDataset: () => source.replaceDataset(incoming),
      }[method];

      await [...map.ctx.registry.get(viewPlugin)!.fibers][0].dispose();
      const replacement = map.ctx.plugin(publicViewPlugin(donor.ctx.view));
      await settleContext(map.ctx);
      expect(map.getCRS()).toBe('EPSG:4326');
      const register = vi.spyOn(map.ctx.document, '_registerSource');
      const onChange = vi.fn();
      map.on('crschange', onChange);
      map.on('historychange', onChange);
      map.on('selectionchange', onChange);
      map.on('data', onChange);

      await expect(operation()).rejects.toThrow(/view CRS/);
      expect(map.getSource('incoming')).toBeUndefined();
      expect(map.getSource('snapshot-0')).toBeUndefined();
      expect(map.getSource('points')).toBe(source);
      expect(source.getDataset()).toBe(original);
      expect(candidate.getDataset()).toBe(incoming);
      expect(map.getSelection()).toEqual(selection);
      expect(map.canUndo()).toBe(true);
      expect(register).not.toHaveBeenCalled();
      expect(onChange).not.toHaveBeenCalled();

      await replacement.dispose();
      map.ctx.plugin(viewPlugin);
      await settleContext(map.ctx);
      expect(map.getCRS()).toBe('webmercator');
      expect(map.undo()).toBe(true);
      expect(source.getCRS()).toBe('EPSG:4326');
      expect(map.redo()).toBe(true);
      expect(source.getCRS()).toBe('EPSG:3857');
      await operation();
      if (method === 'replaceDataset') {
        expect(source.getExtent().xmin).toBe(100_000);
      } else {
        const id = method === 'addSource' ? 'incoming' : 'snapshot-0';
        expect(map.getSource(id)?.getCRS?.()).toBe('EPSG:3857');
      }
    } finally {
      await map.dispose();
      await donor.dispose();
    }
  });

  it('admits source writes through an equivalent public view and checks its current CRS', async () => {
    const map = await Emap.create({ preset: 'headless' });
    const donor = await Emap.create({ preset: 'headless' });
    try {
      await map.reproject('EPSG:3857');
      const source = new TopologySource('points');
      await source.replaceDataset(points(5, 'EPSG:3857'));
      donor.setCRS('EPSG:3857');
      await [...map.ctx.registry.get(viewPlugin)!.fibers][0].dispose();
      map.ctx.plugin(publicViewPlugin(donor.ctx.view));
      await settleContext(map.ctx);
      expect(map.getCRS()).toBe('EPSG:3857');

      const preview = await map.preflightSource({ id: 'points', source });
      expect(preview.status).toBe('ready');
      if (preview.status !== 'ready') throw new Error('Expected a ready source plan');
      donor.setCRS('EPSG:4326');
      const rejected = await map.preflightSource({ id: 'points', source });
      expect(rejected).toMatchObject({
        status: 'rejected',
        diagnostics: [{ code: 'source-load-rejected', message: expect.stringMatching(/view CRS/) }],
      });
      await expect(map.confirmSource(preview.plan)).rejects.toThrow(/view CRS/);
      expect(map.getSource('points')).toBeUndefined();
      expect(map.canUndo()).toBe(true);

      donor.setCRS('EPSG:3857');
      await map.addSource('points', source);
      expect(map.getSource('points')).toBe(source);
      await source.replaceDataset(points(10, 'EPSG:3857'));
      expect(source.getExtent().xmin).toBe(10);
      const adapter = getDefaultMapshaperAdapter();
      const snapshot = adapter.pack(
        await adapter.exportDatasetsToPack([points(20, 'EPSG:3857')], { compact: false }),
      );
      await expect(map.loadSnapshot(snapshot)).resolves.toEqual(['snapshot-0']);
      expect(map.getSource('snapshot-0')?.getExtent().xmin).toBe(20);
      expect(map.getCRS()).toBe('EPSG:3857');
    } finally {
      await map.dispose();
      await donor.dispose();
    }
  });

  it.each([
    ['+datum=WGS84', '', '+pm=greenwich', '+pm=paris'],
    ['+ellps=clrk66', '+pm=paris', `+pm=2d20'14.025"E`, '+pm=0'],
    ['+datum=WGS84', '+pm=2.3375', `+pm=2d20'15"E`, '+pm=2.33750000000001'],
    ['+datum=WGS84', '+pm=100.0191666666775', `+pm=100d1'9.000000039"E`, '+pm=greenwich'],
    ['+datum=WGS84', '+pm=100', '+pm=100.00', '+pm=100.0000000000001'],
    ['+datum=WGS84', '+pm=9.019444444444444', `+pm=9d1'10"E`, '+pm=greenwich'],
    ['+datum=WGS84', '+pm=0', '+pm=greenwich', `+pm=${'9'.repeat(309)}`],
  ] as const)('compares the prime meridian of a public view with %s %s', async (datum, original, alias, different) => {
    const map = await Emap.create({ preset: 'headless' });
    const donor = await Emap.create({ preset: 'headless' });
    try {
      const utm = `+proj=utm +zone=33 ${datum} +units=m`;
      const target = `${utm} ${original}`.trim();
      const equivalent = `${utm} ${alias}`;
      const source = new TopologySource('points');
      await source.replaceDataset(points(100_000, target));
      await map.reproject(target);
      donor.setCRS(equivalent);
      await [...map.ctx.registry.get(viewPlugin)!.fibers][0].dispose();
      map.ctx.plugin(publicViewPlugin(donor.ctx.view));
      await settleContext(map.ctx);

      const preview = await map.preflightSource({ id: 'points', source });
      expect(preview.status).toBe('ready');
      if (preview.status !== 'ready') throw new Error('Expected a ready source plan');
      const dataset = source.getDataset();
      const onChange = vi.fn();
      map.on('data', onChange);
      map.on('historychange', onChange);
      donor.setCRS(`${utm} ${different}`);

      await expect(map.confirmSource(preview.plan)).rejects.toThrow(/view CRS/);
      expect(map.getSource('points')).toBeUndefined();
      expect(source.getDataset()).toBe(dataset);
      expect(map.canUndo()).toBe(true);
      expect(onChange).not.toHaveBeenCalled();

      donor.setCRS(equivalent);
      await map.addSource('points', source);
      expect(map.getSource('points')).toBe(source);
    } finally {
      await map.dispose();
      await donor.dispose();
    }
  });

  it('revalidates the view CRS after a registered dataset is prepared', async () => {
    const map = await Emap.create({ preset: 'headless' });
    const donor = await Emap.create({ preset: 'headless' });
    try {
      const source = new TopologySource('points');
      await source.replaceDataset(points());
      await map.addSource('points', source);
      await map.reproject('EPSG:3857');
      const original = source.getDataset();
      donor.setCRS('EPSG:3857');
      await [...map.ctx.registry.get(viewPlugin)!.fibers][0].dispose();
      map.ctx.plugin(publicViewPlugin(donor.ctx.view));
      await settleContext(map.ctx);

      const prepare = source.prepareReprojectDataset.bind(source);
      vi.spyOn(source, 'prepareReprojectDataset').mockImplementation(async (...args) => {
        const dataset = await prepare(...args);
        donor.setCRS('EPSG:4326');
        return dataset;
      });
      await expect(source.replaceDataset(points(12))).rejects.toThrow(/view CRS/);
      expect(map.getCRS()).toBe('EPSG:4326');
      expect(source.getDataset()).toBe(original);
      expect(map.canUndo()).toBe(true);
    } finally {
      await map.dispose();
      await donor.dispose();
    }
  });

  it.each([
    'undo',
    'redo',
  ] as const)('preserves the reprojection history cursor when a public view rejects %s', async (action) => {
    const map = await Emap.create({ preset: 'headless' });
    const donor = await Emap.create({ preset: 'headless' });
    try {
      const source = new TopologySource('points');
      await source.replaceDataset(points());
      await map.addSource('points', source);
      await map.reproject('EPSG:3857');
      if (action === 'redo') expect(map.undo()).toBe(true);
      const crs = map.getCRS();
      const dataset = source.getDataset();
      donor.setCRS(crs);
      await [...map.ctx.registry.get(viewPlugin)!.fibers][0].dispose();
      const replacement = map.ctx.plugin(publicViewPlugin(donor.ctx.view));
      await settleContext(map.ctx);
      const onChange = vi.fn();
      map.on('crschange', onChange);
      map.on('historychange', onChange);
      map.on('data', onChange);
      const setDataset = vi.spyOn(source, 'setDataset');

      expect(() => map[action]()).toThrow(/projection and viewport/);
      expect(setDataset).not.toHaveBeenCalled();
      expect(source.getDataset()).toBe(dataset);
      expect(map.ctx.document._projection.crs).toBe(crs);
      expect(map.getCRS()).toBe(crs);
      expect(map.canUndo()).toBe(action === 'undo');
      expect(map.canRedo()).toBe(action === 'redo');
      expect(onChange).not.toHaveBeenCalled();

      await replacement.dispose();
      map.ctx.plugin(viewPlugin);
      await settleContext(map.ctx);
      expect(map[action]()).toBe(true);
      expect(source.getCRS()).toBe(action === 'undo' ? 'EPSG:4326' : 'EPSG:3857');
    } finally {
      await map.dispose();
      await donor.dispose();
    }
  });

  it('provides the document by itself in the empty preset', async () => {
    const map = await Emap.create({ preset: 'empty', plugins: [documentPlugin] });
    try {
      expect(map.ctx.get('view')).toBeUndefined();
      expect(map.ctx.document._projection.crs).toBe('EPSG:4326');
    } finally {
      await map.dispose();
    }
  });

  it('uses a replacement view’s own projection and viewport across restart and replay', async () => {
    const donor = await Emap.create({ preset: 'headless' });
    const initialExtent = new Bounds(0, 0, 4, 4);
    const plugin: Plugin.Object = {
      name: 'provider.view',
      provide: ['view'],
      apply(ctx) {
        ctx.effect(function* () {
          const projection = new Projection();
          projection.setCRS('EPSG:3395');
          const viewport = new Viewport();
          viewport.setCRS('EPSG:3395');
          viewport.updateSize(800, 600);
          viewport.setExtent(initialExtent);
          const view: ViewContract = Object.create(donor.ctx.view, {
            _projection: { value: projection },
            _viewport: { value: viewport },
          });
          yield ctx.provide('view', view);
          yield () => {
            projection.setCRS('EPSG:3395');
            Viewport.restoreUnfittedView(viewport, new Viewport().transform);
          };
        });
      },
    };

    try {
      const map = await Emap.create({ preset: 'headless', plugins: [plugin] });
      try {
        const firstView = map.ctx.view;
        expect(map.getCRS()).toBe('EPSG:3395');
        expect(map.getExtent()).toEqual(initialExtent);
        map.setCRS('EPSG:4326');
        expect(map.getCRS()).toBe('EPSG:4326');
        const source = new TopologySource('points');
        await source.replaceDataset(points());
        await map.addSource('points', source);

        await map.reproject('EPSG:3857');
        const projectedExtent = map.getExtent();
        map.ctx.view._viewport.pan(30, 50);
        const projectedTransform = map.getTransform();
        const fitScale = map.ctx.view._viewport.initialMX;
        expect(map.getCRS()).toBe('webmercator');
        expect(source.getCRS()).toBe('EPSG:3857');
        expect(projectedExtent.xmin).toBeGreaterThan(100_000);

        await [...map.ctx.registry.get(plugin)!.fibers][0].restart();
        await settleContext(map.ctx);
        expect(map.ctx.view).not.toBe(firstView);
        expect(map.getCRS()).toBe('webmercator');
        expect(map.getExtent()).toEqual(projectedExtent);
        expect(map.getTransform()).toEqual(projectedTransform);
        expect(map.ctx.view._viewport.initialMX).toBe(fitScale);
        expect(map.undo()).toBe(true);
        expect(map.getCRS()).toBe('EPSG:4326');
        expect(map.getExtent()).toEqual(initialExtent);
        expect(source.getCRS()).toBe('EPSG:4326');
        expect(map.redo()).toBe(true);
        expect(map.getCRS()).toBe('webmercator');
        expect(map.getExtent()).toEqual(projectedExtent);
        expect(source.getCRS()).toBe('EPSG:3857');
        expect(firstView.getCRS()).toBe('EPSG:3395');
        expect(firstView.getExtent().hasBounds()).toBe(false);
        expect(donor.getCRS()).toBe('EPSG:4326');
        expect(donor.getExtent().hasBounds()).toBe(false);
      } finally {
        await map.dispose();
      }
    } finally {
      await donor.dispose();
    }
  });
  it('restores an uninitialized extent when undoing reprojection', async () => {
    const map = await Emap.create({ preset: 'headless' });
    try {
      const source = new TopologySource('points');
      await source.replaceDataset(points());
      await map.addSource('points', source);
      map.ctx.view._viewport.updateSize(800, 600);
      expect(map.getExtent().hasBounds()).toBe(false);
      map.jumpTo({ center: [3, 7], scale: 20 });
      const initialTransform = map.getTransform();
      await map.reproject('EPSG:3857');
      expect(map.getExtent().hasBounds()).toBe(true);

      await [...map.ctx.registry.get(viewPlugin)!.fibers][0].restart();
      await settleContext(map.ctx);
      expect(map.undo()).toBe(true);
      expect(map.getExtent().hasBounds()).toBe(false);
      expect(map.getTransform()).toEqual(initialTransform);
    } finally {
      await map.dispose();
    }
  });

  it('publishes projection history to the current event provider', async () => {
    const map = await Emap.create({ preset: 'headless' });
    try {
      map.ctx.view._viewport.updateSize(800, 600);
      map.jumpTo({ center: [3, 7], scale: 20 });
      const initialTransform = map.getTransform();
      await map.reproject('EPSG:3857');
      expect(map.getTransform()).toEqual(initialTransform);

      await [...map.ctx.registry.get(eventsPlugin)!.fibers][0].restart();
      await settleContext(map.ctx);

      const onChange = vi.fn(() => map.getCRS());
      map.on('crschange', onChange);
      expect(map.undo()).toBe(true);
      expect(map.redo()).toBe(true);
      expect(onChange.mock.results.map(({ value }) => value)).toEqual(['EPSG:4326', 'webmercator']);
      expect(map.getTransform()).toEqual(initialTransform);
    } finally {
      await map.dispose();
    }
  });

  it.each([
    false,
    true,
  ])('retains the CRS, extent and history after restarting view (populated=%s)', async (populated) => {
    const map = await Emap.create({ preset: 'headless' });
    try {
      const source = new TopologySource('points');
      if (populated) {
        await source.replaceDataset(points());
        await map.addSource('points', source);
      }

      map.ctx.view._viewport.updateSize(800, 600);
      const initialExtent = new Bounds(0, 0, 4, 4);
      map.setExtent(initialExtent);
      await map.reproject('EPSG:3857');
      expect(map.getCRS()).toBe('webmercator');
      const projectedExtent = map.getExtent();
      const projectedTransform = map.getTransform();
      const projectedX = populated ? source.getExtent().xmin : undefined;
      if (populated) {
        expect(source.getCRS()).toBe('EPSG:3857');
        expect(projectedX).toBeCloseTo(111319.490793, 4);
      }

      await [...map.ctx.registry.get(viewPlugin)!.fibers][0].restart();
      await settleContext(map.ctx);
      expect(map.getCRS()).toBe('webmercator');
      expect(map.getExtent()).toEqual(projectedExtent);
      expect(map.getTransform()).toEqual(projectedTransform);
      expect(map.undo()).toBe(true);
      expect(map.getCRS()).toBe('EPSG:4326');
      expect(map.getExtent()).toEqual(initialExtent);
      if (populated) {
        expect(source.getCRS()).toBe('EPSG:4326');
        expect(source.getExtent().xmin).toBe(1);
      }

      expect(map.redo()).toBe(true);
      expect(map.getCRS()).toBe('webmercator');
      expect(map.getExtent()).toEqual(projectedExtent);
      if (populated) {
        expect(source.getCRS()).toBe('EPSG:3857');
        expect(source.getExtent().xmin).toBe(projectedX);
      }
    } finally {
      await map.dispose();
    }
  });
});
