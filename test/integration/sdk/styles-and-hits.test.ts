// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { createWorkspace, type LayerSpecification } from '../../../src';
import { autoStylePlugin } from '../../../src/runtime/plugins/display/plugin';
import { layer, layerIds, mount, locations, nextFrame, hits, point } from './display-host';

it('registers only sources and layers of this display and resolves a native layer from its source', async () => {
  const map = await mount();
  const { target, source } = await locations(map);
  expect(source.getLayers()[0]).toMatchObject({ featureCount: 3, geometry_type: 'point' });
  expect(map.getLayers()).toHaveLength(0);
  const style = layer();
  expect(map.addLayer(style)).toBe(map);
  expect(map.getLayer('dots')).toMatchObject({ ...style, 'source-layer': target.dataLayerId });
  expect(map.getSource('cities')?.getBounds()).toEqual([-12, 0, 12, 0]);
  expect(map.getLayer('unknown')).toBeUndefined();
  expect(map.getSource('unknown')).toBeUndefined();
  expect(map.hasSource('cities')).toBe(true);
  expect(map.getSources().map((s) => s.id)).toEqual(['cities']);
});

it('does not use an earlier source or layer handle for a replacement with the same identifier', async () => {
  const map = await mount();
  const { source } = await locations(map);
  const token = map.sources.getVersion('cities');
  map.addLayer(layer());
  await expect(map.removeSource('cities')).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
  expect(map.getLayer('dots')).toBeDefined();
  map.removeLayer('dots');
  await map.removeSource('cities');
  expect(map.hasSource('cities')).toBe(false);
  expect(map.getLayers()).toEqual([]);
  await map.addSource('cities', { type: 'vector', data: point(99, 2) });
  expect(map.sources.isCurrent(token)).toBe(false);
  expect(map.getSource('cities')?.getLayers()[0].featureCount).toBe(1);
  expect(() => source.getLayers()).toThrow();
  expect(map.getLayer('dots')).toBeUndefined();
});

it('commits a batch in one publication and rejects incomplete input without leaving reserved source IDs', async () => {
  const map = await mount();
  const change = vi.fn();
  map.on('sources', change);
  await expect(
    map.addSources([
      { id: 'valid', type: 'vector', data: point(1, 2) },
      { id: 'invalid', type: 'vector', data: { type: 'Bogus' } },
    ]),
  ).rejects.toThrow();
  expect(map.getSources()).toEqual([]);
  expect(change).not.toHaveBeenCalled();
  await map.addSources([
    { id: 'valid', type: 'vector', data: point(1, 2) },
    { id: 'invalid', type: 'vector', data: point(3, 4) },
  ]);
  expect(map.getSources().map((s) => s.id)).toEqual(['valid', 'invalid']);
  expect(change).toHaveBeenCalledOnce();
});

it('keeps only one native source when two simultaneous additions compete for the same ID', async () => {
  const map = await mount();
  const attempts = await Promise.allSettled([
    map.addSource('A', { type: 'vector', data: point(1, 2) }),
    map.addSource('A', { type: 'vector', data: point(2, 1) }),
  ]);
  expect(attempts.map((t) => t.status).sort()).toEqual(['fulfilled', 'rejected']);
  expect(map.getSources()).toHaveLength(1);
  expect(map.getSource('A')?.getLayers()).toHaveLength(1);
});

it('reports immutable presentation snapshots before later API changes can alter layer identity', async () => {
  const map = await mount();
  const { target } = await locations(map);
  const notify = vi.fn();
  map.on('style', notify);
  const style = layer();
  map.addLayer(style);
  const first = map.getLayers();
  const native = map.getLayer('dots')!;
  style.source = 'missing';
  if (style.type === 'circle') style.paint!['circle-radius'] = 50;
  first[0].source = 'another';
  if (native.type === 'circle') native.paint!['circle-radius'] = 90;
  const snapshot = notify.mock.calls[0][0];
  expect(snapshot).toMatchObject({
    layerId: 'dots',
    layer: { source: 'cities', 'source-layer': target.dataLayerId, paint: { 'circle-radius': 6 } },
  });
  snapshot.layer.source = 'x';
  expect(map.getLayer('dots')).toMatchObject({
    id: 'dots',
    source: 'cities',
    paint: { 'circle-radius': 6 },
  });
  expect(notify).toHaveBeenCalledOnce();
});

it.each([
  ['unregistered source', { ...layer(), source: 'unknown' }],
  ['missing native layer', { ...layer(), 'source-layer': 'unknown' }],
  ['incompatible geometry', { id: 'area', source: 'cities', type: 'fill' }],
  ['invalid LOD cell', { ...layer(), pointLod: { cellSize: -1 } }],
  ['malformed visibility', { ...layer(), layout: { visibility: 'hidden' } }],
  ['invalid layer ID', { ...layer(), id: '' }],
  ['bad expression', { ...layer(), filter: ['=='] }],
  ['dataset alias', { ...layer(), dataset: 'private' }],
] as const)('rejects %s before any display publication', async (_name, spec) => {
  const map = await mount();
  await locations(map);
  const notify = vi.fn();
  map.on('style', notify);
  expect(() => map.addLayer(spec as LayerSpecification)).toThrow();
  expect(map.getLayers()).toEqual([]);
  expect(notify).not.toHaveBeenCalled();
});

it.each(['add', 'move', 'move-before', 'remove', 'update', 'style', 'show'] as const)(
  'preserves the original layer stack after a rejected %s',
  async (choice) => {
    const map = await mount();
    await locations(map);
    map.addLayer(layer('mine')).addLayer(layer('sibling'));
    const original = map.getLayers();
    const notify = vi.fn();
    map.on('style', notify);
    const invalid = {
      add: () => map.addLayer(layer('mine')),
      move: () => map.moveLayer('absent', 'mine'),
      'move-before': () => map.moveLayer('mine', 'missing'),
      remove: () => map.removeLayer('absent'),
      update: () => map.setPaintProperty('absent', 'circle-color', '#aaa'),
      style: () => map.applyStyle('mine', { type: 'line', id: 'mine', source: 'cities' }),
      show: () => map.setLayerVisibility('missing', true),
    }[choice];
    expect(invalid).toThrow();
    expect(map.getLayers()).toEqual(original);
    expect(notify).not.toHaveBeenCalled();
  },
);

it('inserts, raises and reorders styles while retaining source and native-layer addresses', async () => {
  const map = await mount();
  await locations(map);
  map.addLayer(layer('one')).addLayer(layer('two')).addLayer(layer('three'), 'two');
  expect(layerIds(map)).toEqual(['one', 'three', 'two']);
  expect(map.moveLayer('two', 'one')).toBe(map);
  expect(layerIds(map)).toEqual(['two', 'one', 'three']);
  map.moveLayer('one');
  expect(layerIds(map)).toEqual(['two', 'three', 'one']);
  const changed = vi.fn();
  map.on('style', changed);
  map.moveLayer('one', 'one');
  expect(changed).not.toHaveBeenCalled();
  expect(map.removeLayer('one')).toBe(map);
  expect(layerIds(map)).toEqual(['two', 'three']);
  expect(changed).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ layerId: 'one', layer: undefined, token: undefined }),
  );
  expect(map.getSource('cities')?.getLayers()).toHaveLength(1);
});

it('copies a style without inheriting the foreign source and preserves the synchronization token', async () => {
  const map = await mount();
  const { target } = await locations(map);
  map.addLayer(layer());
  const event = vi.fn();
  map.on('style', event);
  const style = {
    id: 'target',
    source: 'elsewhere',
    'source-layer': 'other',
    type: 'circle' as const,
    filter: ['==', ['get', 'name'], 'left'],
    paint: { 'circle-radius': 8 },
  };
  map.applyStyle('dots', style, 'map:B:4');
  style.paint['circle-radius'] = 100;
  style.filter.length = 0;
  expect(map.getLayer('dots')).toMatchObject({
    id: 'dots',
    source: 'cities',
    'source-layer': target.dataLayerId,
    paint: { 'circle-radius': 8 },
  });
  expect(map.getFilter('dots')).toEqual(['==', ['get', 'name'], 'left']);
  expect(event).toHaveBeenCalledWith(
    expect.objectContaining({ token: 'map:B:4', layerId: 'dots' }),
  );
});

it('publishes a cloned filter and keeps selection queries independent of display membership', async () => {
  const map = await mount({}, true);
  const { ref, target } = await locations(map);
  map.jumpTo({ center: [0, 0], scale: 10 }).addLayer(layer());
  const filter = ['==', ['get', 'name'], 'right'];
  const observed = vi.fn();
  map.on('style', observed);
  map.selection.set([ref('a')]);
  const before = map.features.snapshot(target);
  const canUndo = map.canUndo();
  map.setFilter('dots', filter);
  filter.length = 0;
  expect(map.getFilter('dots')).toEqual(['==', ['get', 'name'], 'right']);
  expect(map.features.ids(target).items).toEqual(['a', 'b', 'c']);
  expect(map.selection.getAll()).toEqual([ref('a')]);
  await nextFrame(map);
  expect(hits(map, -12, 0)).toEqual([]);
  expect(hits(map, 12, 0)).toMatchObject([{ id: 'dots', ref: ref('b') }]);
  expect(map.getProperties(ref('a'))).toEqual({ name: 'left', population: 8 });
  map.setFilter('dots');
  await nextFrame(map);
  expect(hits(map, -12, 0)).toMatchObject([{ id: 'dots', ref: ref('a') }]);
  expect(map.getFilter('dots')).toBeUndefined();
  expect(observed).toHaveBeenCalledTimes(2);
  expect(map.features.snapshot(target)).toEqual(before);
  expect(map.canUndo()).toBe(canUndo);
});

it('ranks visible display layers across sources without confusing native feature IDs', async () => {
  const map = await mount();
  const left = await locations(map, 's:west'),
    right = await locations(map, 's');
  map.jumpTo({ center: [0, 0], scale: 10 });
  map.addLayer(layer('a', 's:west')).addLayer(layer('west:a', 's'));
  await nextFrame(map);
  expect(hits(map)).toEqual([
    { id: 'west:a', ref: right.ref('c') },
    { id: 'a', ref: left.ref('c') },
  ]);
  map.moveLayer('a');
  expect(hits(map)).toEqual([]);
  await nextFrame(map);
  expect(hits(map).map((hit) => hit.id)).toEqual(['a', 'west:a']);
  map.setLayoutProperty('a', 'visibility', 'none');
  await nextFrame(map);
  expect(hits(map)).toEqual([{ id: 'west:a', ref: right.ref('c') }]);
  map.setLayerVisibility('a', true).setFilter('a', ['==', ['get', 'name'], 'left']);
  await nextFrame(map);
  expect(hits(map)).toEqual([{ id: 'west:a', ref: right.ref('c') }]);
  expect(hits(map, -12, 0).map((hit) => hit.id)).toEqual(['a', 'west:a']);
});

it('shows the visible runner-up when the closest record is excluded from an overlapping marker', async () => {
  const map = await mount();
  const { ref } = await locations(map);
  map.jumpTo({ center: [0, 0], scale: 0.2 });
  map.addLayer(layer());
  map.setFilter('dots', ['==', ['get', 'name'], 'right']);
  await nextFrame(map);
  expect(hits(map)[0]?.ref).toEqual(ref('b'));
  map.setLayerVisibility('dots', false);
  expect(map.getLayer('dots')?.layout?.visibility).toBe('none');
  await nextFrame(map);
  expect(hits(map)).toEqual([]);
  map.setLayerVisibility('dots', true).setFilter('dots');
  await nextFrame(map);
  expect(hits(map)).toHaveLength(3);
});

it('keeps point LOD and hit pruning display-local, retaining every native identifier', async () => {
  const map = await mount();
  const { target } = await locations(map);
  map.jumpTo({ center: [0, 0], scale: 0.005 });
  map.addLayer({ ...layer(), type: 'circle', pointLod: { cellSize: 8 } });
  await nextFrame(map);
  const coarse = hits(map);
  expect(coarse.length).toBeGreaterThan(0);
  expect(coarse.length).toBeLessThan(3);
  expect(map.features.ids(target).items).toEqual(['a', 'b', 'c']);
  map.applyStyle('dots', { ...layer(), type: 'circle', pointLod: false });
  await nextFrame(map);
  expect(hits(map)).toHaveLength(3);
});

it('uses the default-style plugin only while a display owns the generated layers', async () => {
  const map = await mount({ plugins: [autoStylePlugin] });
  await locations(map);
  expect(map.getLayers()).toHaveLength(1);
  const first = map.getLayers()[0].id;
  map.setFilter(first, ['==', ['get', 'name'], 'right']);
  map.setLayerVisibility(first, false);
  await locations(map, 'other');
  expect(map.getLayers()).toHaveLength(2);
  expect(map.getLayer(first)).toMatchObject({
    layout: { visibility: 'none' },
    filter: ['==', ['get', 'name'], 'right'],
  });
  map.removeLayer(first);
  await locations(map, 'third');
  expect(layerIds(map)).not.toContain(first);
  expect(map.getLayers().every((l) => l.source !== 'cities')).toBe(true);
});

it('collects every readable display reference before a shared source can be detached', async () => {
  const workspace = await createWorkspace();
  const first = await mount({ workspace, readOnly: false });
  const next = await mount({ workspace, readOnly: false });
  try {
    await locations(workspace);
    first.addLayer(layer('outer'));
    next.addLayer(layer('inner'));
    const plan = await workspace.sources.preflightRemoveSource('cities');
    expect(plan.visibleReferences).toEqual(
      expect.arrayContaining([
        { instanceId: first.instanceId, layerId: 'outer' },
        { instanceId: next.instanceId, layerId: 'inner' },
      ]),
    );
    await expect(
      workspace.sources.confirmRemoveSource(plan, { detachLayers: false }),
    ).rejects.toThrow();
    expect(first.hasSource('cities')).toBe(true);
    const confirmed = await workspace.sources.preflightRemoveSource('cities');
    await workspace.sources.confirmRemoveSource(confirmed, { detachLayers: true });
    expect(first.getLayers()).toEqual([]);
    expect(next.getLayers()).toEqual([]);
    expect(workspace.hasSource('cities')).toBe(false);
  } finally {
    await Promise.all([first.dispose(), next.dispose()]);
    await workspace.dispose();
  }
});
