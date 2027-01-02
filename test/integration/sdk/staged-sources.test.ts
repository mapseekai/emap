// @vitest-environment jsdom
import { expect, it, onTestFinished, vi } from 'vitest';
import { createWorkspace, editorPreset, CRSDefinitions } from '../../../src';
import { hits, layer, locations, mount, nextFrame, point } from './display-host';
async function stage() {
  const workspace = await createWorkspace({ preset: editorPreset });
  onTestFinished(() => workspace.dispose());
  const map = await mount({ workspace }, true);
  const { ref, target } = await locations(map);
  map.addLayer(layer()).jumpTo({ center: [0, 0], scale: 10 });
  map.selection.set([ref('a')]);
  map.highlight.set([ref('b')]);
  const entry = {
    id: 'projected',
    type: 'vector' as const,
    crs: CRSDefinitions.WebMercator,
    target: { source: 'cities' },
    data: {
      type: 'Feature',
      id: 90,
      properties: { status: 'captured' },
      geometry: point(100, 200),
    },
  };
  const result = await map.sources.preflightSource({ entry });
  if (result.status !== 'ready') throw Error('Could not preflight source');
  const publish = vi.fn();
  map.on('sources', publish);
  await map.history.clear();
  return { workspace, map, target, ref, entry, plan: result.plan, publish };
}
it('binds a source payload before initial publication, then paints only after confirmation and the next animation frame', async () => {
  const { map, publish, plan, entry } = await stage();
  expect(plan.items[0].transform).toBe(true);
  expect(map.hasSource('projected')).toBe(false);
  expect(() => map.addLayer(layer('pending', 'projected'))).toThrow();
  expect(map.getLayer('pending')).toBeUndefined();
  entry.data.properties.status = 'later';
  entry.data.geometry.coordinates[0] = -100;
  await map.sources.confirmSource(plan);
  expect(publish).toHaveBeenCalledOnce();
  const source = map.getSource('projected')!;
  const ref = { sourceId: 'projected', dataLayerId: source.getLayers()[0].id, featureId: 90 };
  expect(map.getProperties(ref)).toEqual({ status: 'captured' });
  const [x, y] = source.getBounds()!;
  expect(x).toBeGreaterThan(0);
  expect(x).toBeLessThan(1);
  expect(y).toBeGreaterThan(0);
  map.addLayer(layer('pending', 'projected'));
  expect(hits(map, x, y)).toEqual([]);
  await nextFrame(map);
  expect(hits(map, x, y)[0]).toEqual({ id: 'pending', ref });
  await expect(map.sources.confirmSource(plan)).rejects.toMatchObject({ code: 'STALE_REFERENCE' });
  expect(publish).toHaveBeenCalledOnce();
});
it.each(['record', 'field', 'geometry', 'deletion', 'ordering'] as const)(
  'rejects an already prepared projection after a competing %s edit and preserves the winning selection, display and history state',
  async (kind) => {
    const { map, publish, plan, target, ref } = await stage();
    const change = {
      record: { type: 'attribute.update', target: ref('a'), set: { name: 'edited' } },
      field: { type: 'field.rename', target, fields: { name: 'subject' } },
      geometry: {
        type: 'feature.translate',
        target,
        ids: ['b'],
        delta: [2, 1] as [number, number],
      },
      deletion: { type: 'feature.delete', target: ref('c') },
      ordering: { type: 'feature.reorder', target, ids: ['c', 'b', 'a'] },
    } as const;
    await map.mutation.apply({ base: [map.features.snapshot(target)], changes: [change[kind]] });
    const actual = map.features.page(target, { geometry: true }).items;
    const token = map.sources.getVersion('cities');
    publish.mockClear();
    await expect(map.sources.confirmSource(plan)).rejects.toMatchObject({
      code: 'VERSION_CONFLICT',
    });
    expect(map.getSource('projected')).toBeUndefined();
    expect(map.sources.isCurrent(token)).toBe(true);
    expect(map.features.page(target, { geometry: true }).items).toEqual(actual);
    expect(map.getLayer('dots')).toMatchObject(layer());
    expect(map.selection.getAll()).toEqual([ref('a')]);
    expect(map.highlight.getAll()).toEqual([ref('b')]);
    expect(publish).not.toHaveBeenCalled();
    expect(await map.undoAsync()).toBe(true);
    expect(map.getProperties(ref('a'))).toEqual({ name: 'left', population: 8 });
    expect(map.features.ids(target).items).toEqual(['a', 'b', 'c']);
    expect(map.canUndo()).toBe(false);
  },
);
it.each(['cancel', 'invalidation', 'caller', 'disposed'] as const)(
  'rejects stale source staging on %s while publishing no transient source shell',
  async (reason) => {
    const { workspace, map, plan, publish } = await stage();
    const observer = await mount({ workspace, readOnly: false });
    if (reason === 'cancel') map.sources.cancelPlan(plan.planId);
    if (reason === 'invalidation') await workspace.invalidateAccess();
    if (reason === 'disposed') await map.dispose();
    publish.mockClear();
    const actor = reason === 'caller' ? observer : map;
    await expect(async () => actor.sources.confirmSource(plan)).rejects.toThrow();
    expect(observer.hasSource('projected')).toBe(false);
    expect(publish).not.toHaveBeenCalled();
    if (reason === 'caller') {
      await map.sources.confirmSource(plan);
      expect(observer.hasSource('projected')).toBe(true);
    }
  },
);
it('refuses a source removal prepared before an additional visible reference was attached', async () => {
  const { map, target, ref } = await stage();
  const plan = await map.sources.preflightRemoveSource('cities');
  map.addLayer(layer('late'));
  await expect(map.sources.confirmRemoveSource(plan, { detachLayers: true })).rejects.toMatchObject(
    { code: 'VERSION_CONFLICT' },
  );
  expect(map.getLayers().map((l) => l.id)).toEqual(['dots', 'late']);
  expect(map.selection.has(ref('a'))).toBe(true);
  await map.sources.confirmRemoveSource(await map.sources.preflightRemoveSource('cities'), {
    detachLayers: true,
  });
  expect(map.getLayers()).toEqual([]);
  expect(map.selection.getAll()).toEqual([]);
  expect(map.highlight.getAll()).toEqual([]);
  expect(() => map.features.snapshot(target)).toThrow();
  await locations(map);
  expect(() => map.getProperties(ref('a'))).toThrow();
});
