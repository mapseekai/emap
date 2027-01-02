import { describe, expect, it } from 'vitest';
import { CRSDefinitions } from '../../domain/geo/crs/crs';
import { stageGeoJSON } from '../data/vector';
import { Catalog, type Publication } from './catalog';
import { ComputeMemory } from '../compute/memory';

function prepare(catalog: Catalog, id = 'roads'): Publication {
  const { layers } = stageGeoJSON(
    { type: 'Point', coordinates: [1, 2] },
    { sourceId: id, layerId: id + '-layer', name: 'test' },
  );
  return {
    base: catalog.state,
    origin: 'system',
    sourceIds: [id],
    sources: new Map([
      [id, { snapshot: { id, name: id, type: 'vector', config: {} }, generation: 'one' }],
    ]),
    datasets: new Map([
      [id, { dataset: { kind: 'vector', id, name: id, layers, info: {} }, changed: ['geometry'] }],
    ]),
  };
}
describe('atomic catalog publication', () => {
  it('reserves both generations before publication and releases a rejected candidate', () => {
    const probe = new ComputeMemory(1024);
    const unpin = probe.pinDatasets('source', [
      prepare(new Catalog()).datasets.get('roads')!.dataset,
    ]);
    unpin();
    const memory = new ComputeMemory(probe.stats.peak);
    const catalog = new Catalog(undefined, undefined, undefined, memory);
    catalog.publish(prepare(catalog));
    const before = catalog.state;
    const retained = memory.stats.used;
    expect(retained).toBeGreaterThan(20);
    expect(() => catalog.publish(prepare(catalog))).toThrow(
      expect.objectContaining({ code: 'RESOURCE_LIMIT' }),
    );
    expect(catalog.state).toBe(before);
    expect(memory.stats.used).toBe(retained);
    catalog.dispose();
    expect(memory.stats.used).toBe(0);
  });
  it('lists map, history, task and read blockers without exposing other map identities', () => {
    const catalog = new Catalog();
    catalog.publish(prepare(catalog));
    catalog.bind({
      references: () => [{ instanceId: 'peer', layerId: 'line' }],
      detach: () => {},
    });
    const release = catalog.retainHistory(['roads'], 'commit-2');
    const job = catalog.pin(['roads'], 'operation-1', 'task');
    const snapshot = catalog.pin(['roads'], 'snapshot');
    expect(() => catalog.assertUnused('roads')).toThrowError(
      expect.objectContaining({
        details: {
          sourceId: 'roads',
          blockers: expect.arrayContaining([
            { kind: 'map', instanceId: 'peer', layerId: 'line' },
            { kind: 'history', id: 'commit-2' },
            { kind: 'task', id: 'operation-1' },
            { kind: 'read', id: 'snapshot' },
          ]),
        },
      }),
    );
    expect(catalog.blockers('roads', { instanceId: 'own' })).toEqual([
      { kind: 'map' },
      { kind: 'history' },
      { kind: 'task' },
      { kind: 'read' },
    ]);
    job.release();
    snapshot.release();
    release();
    expect(catalog.blockers('roads')).toEqual([
      { kind: 'map', instanceId: 'peer', layerId: 'line' },
    ]);
  });
  it('rebuilds a prepared publication after unrelated writes and rejects a stale target', () => {
    const catalog = new Catalog();
    catalog.publish(prepare(catalog));
    catalog.publish(prepare(catalog, 'park'));
    const update = (id: string): Publication => {
      const base = catalog.state;
      const dataset = base.datasets.get(id)!.dataset;
      return {
        origin: 'local',
        base,
        sourceIds: [id],
        datasets: new Map([[id, { dataset, changed: ['geometry'] }]]),
      };
    };
    const roads = update('roads');
    const candidate = catalog.prepare(roads);
    expect(catalog.state).toBe(roads.base);
    catalog.publish(update('park'));
    const park = catalog.state.datasets.get('park');
    catalog.publish(roads, candidate);
    expect(catalog.state.datasets.get('park')).toBe(park);
    expect(catalog.state.datasets.get('roads')?.revision).toBe(
      candidate.after.datasets.get('roads')?.revision,
    );
    const current = catalog.state;
    expect(() => catalog.publish(roads, candidate)).toThrow();
    expect(catalog.state).toBe(current);
  });
  it('describes insertion, reprojection and deletion in the corresponding native generations', () => {
    const catalog = new Catalog();
    const a = prepare(catalog);
    const west = a.datasets.get('roads')!;
    const before = {
      ...west,
      dataset: { ...west.dataset, info: { crs: CRSDefinitions.CGCS2000 } },
    };
    const created = catalog.publish({ ...a, datasets: new Map([['roads', before]]) });
    const added = {
      generation: created.after[0].generation,
      crs: CRSDefinitions.CGCS2000,
      bounds: [1, 2, 1, 2],
    };
    expect(created.impact.datasets).toEqual([{ datasetId: 'roads', after: added }]);
    const { layers } = stageGeoJSON(
      { type: 'Point', coordinates: [120, 220] },
      { sourceId: 'roads', layerId: 'roads-layer', name: 'test' },
    );
    const projected = {
      ...west,
      replace: true,
      dataset: { ...west.dataset, layers, info: { crs: CRSDefinitions.WebMercator } },
    };
    const changed = catalog.publish({
      base: catalog.state,
      sourceIds: ['roads'],
      origin: 'local',
      datasets: new Map([['roads', projected]]),
    });
    const removed = {
      generation: changed.after[0].generation,
      crs: CRSDefinitions.WebMercator,
      bounds: [120, 220, 120, 220],
    };
    expect(changed.impact.datasets).toEqual([
      { datasetId: 'roads', before: added, after: removed },
    ]);
    expect(changed.after[0].generation).not.toBe(created.after[0].generation);
    const dropped = catalog.publish({
      base: catalog.state,
      sourceIds: ['roads'],
      origin: 'system',
      datasets: new Map([['roads', undefined]]),
      sources: new Map([['roads', undefined]]),
    });
    expect(dropped.impact.datasets).toEqual([{ datasetId: 'roads', before: removed }]);
    expect(dropped.impact.dataLayerIds).toEqual(['roads-layer']);
  });
  it('keeps attributes non-spatial and requests a full refresh if coordinates have no CRS', () => {
    const catalog = new Catalog();
    const first = prepare(catalog);
    expect(catalog.publish(first).impact.datasets).toEqual([
      { datasetId: 'roads', fullRefresh: true },
    ]);
    const write = { ...first.datasets.get('roads')!, changed: ['attributes'] as const };
    expect(
      catalog.publish({
        base: catalog.state,
        sourceIds: ['roads'],
        origin: 'local',
        datasets: new Map([['roads', write]]),
      }).impact.datasets,
    ).toEqual([{ datasetId: 'roads' }]);
  });
  it('rejects invalid cross-dataset ownership before any notification', () => {
    const catalog = new Catalog();
    let changed = 0;
    catalog.on('commit', () => {
      changed++;
    });
    const first = prepare(catalog);
    const second = prepare(catalog, 'b');
    const writes = new Map([...first.datasets, ...second.datasets]);
    const base = catalog.state;
    expect(() => catalog.publish({ ...first, datasets: writes })).toThrow();
    expect(catalog.state).toBe(base);
    expect(changed).toBe(0);
  });
  it('keeps revisions monotonic, rejects stale writes, and separates layer counters', () => {
    const catalog = new Catalog();
    const start = prepare(catalog);
    catalog.publish(start);
    const base = catalog.state;
    const old = base.datasets.get('roads')!;
    const layerId = old.dataset.layers[0].id;
    const write: Publication = {
      base,
      origin: 'local',
      sourceIds: ['roads'],
      datasets: new Map([
        [
          'roads',
          {
            dataset: old.dataset,
            changed: ['attributes'],
            layers: new Map([[layerId, ['attributes']]]),
          },
        ],
      ]),
    };
    catalog.publish(write);
    const current = catalog.state.datasets.get('roads')!;
    expect(current.revision).toBe(old.revision + 1);
    expect(current.geometryRevision).toBe(old.geometryRevision);
    expect(current.layers.get(layerId)?.attributeRevision).toBe(1);
    expect(() => catalog.publish(write)).toThrowError(
      expect.objectContaining({ code: 'VERSION_CONFLICT' }),
    );
    expect(catalog.state.datasets.get('roads')).toBe(current);
  });
  it('publishes once even when a listener fails, then holds a source until the lease ends', () => {
    const catalog = new Catalog();
    catalog.on('commit', () => {
      throw new Error('broken consumer');
    });
    let count = 0;
    catalog.on('commit', () => {
      count++;
    });
    catalog.publish(prepare(catalog));
    const lease = catalog.pin(['roads'], 'read');
    expect(() => catalog.assertUnused('roads')).toThrowError(
      expect.objectContaining({ code: 'RESOURCE_IN_USE' }),
    );
    lease.release();
    lease.release();
    catalog.assertUnused('roads');
    expect(count).toBe(1);
  });
});
