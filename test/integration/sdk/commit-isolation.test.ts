// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { createWorkspace, parseCRS } from '../../../src';
import type { FeatureChangeLease } from '../../../src/runtime/contracts';
import { editorPreset } from '../../../src/runtime/presets/editor';
import { hits, layer, locations, mount, nextFrame } from './display-host';

it('updates both display CRSs in one commit using each native extent and preserves unrelated projections', async () => {
  const w = await createWorkspace({ preset: editorPreset });
  const a = await mount({ workspace: w }, true);
  const b = await mount({ workspace: w });
  try {
    const load = async (id: string, sourceCrs: string, x: number) => {
      await w.addSource(
        id,
        {
          type: 'vector',
          data: {
            type: 'Feature',
            id: 'one',
            properties: { name: id },
            geometry: { type: 'Point', coordinates: [x, 0] },
          },
        },
        { sourceCrs: parseCRS(sourceCrs), preserveCrs: true, target: 'new' },
      );
      const ref = { sourceId: id, dataLayerId: w.getSource(id)!.getLayers()[0].id };
      a.addLayer(layer(id, id));
      b.addLayer(layer(id, id));
      return ref;
    };
    const east = await load('degrees', 'EPSG:4490', 0.02);
    const west = await load('metres', 'EPSG:3857', -2000);
    await a.setDisplayCRS('EPSG:4490');
    await b.setDisplayCRS('EPSG:3857');
    a.jumpTo({ center: [0, 0], scale: 2000 });
    b.jumpTo({ center: [0, 0], scale: 0.02 });
    await Promise.all([nextFrame(a), nextFrame(b)]);
    expect(hits(a, 0.02)).toHaveLength(1);
    expect(hits(b, -2000)).toHaveLength(1);
    const old = a.rendering.stats();
    await w.attributes.update({ ...west, featureId: 'one' }, { name: 'new' });
    await Promise.all([nextFrame(a), nextFrame(b)]);
    expect(a.rendering.stats().projectionBuilds).toBe(old.projectionBuilds);
    await w.history.clear();
    const commit = await w.mutation.apply({
      base: [w.mutation.snapshot(east), w.mutation.snapshot(west)],
      changes: [
        { type: 'feature.translate', target: east, ids: ['one'], delta: [0.02, 0] },
        { type: 'feature.translate', target: west, ids: ['one'], delta: [-2000, 0] },
      ],
    });
    if (!commit.changed) throw Error('Missing cross-dataset commit');
    expect(commit.result.impact.datasets.map((item) => item.before?.crs.coordinateSystem)).toEqual([
      'EPSG:4490',
      'EPSG:3857',
    ]);
    const rendered = () =>
      Promise.all([a, b].map((map) => new Promise((resolve) => map.once('render', resolve))));
    await rendered();
    for (const map of [a, b]) expect(map.rendering.stats().partialFrames).toBe(1);
    expect(hits(a, 0.02)).toHaveLength(0);
    expect(hits(b, -2000)).toHaveLength(0);
    expect(hits(a, 0.04)).toHaveLength(1);
    expect(hits(b, -4000)).toHaveLength(1);
    expect(hits(a, -0.03593)).toHaveLength(1);
    expect(hits(b, 4452.78)).toHaveLength(1);
    expect(await w.history.undoAsync()).toBe(true);
    await rendered();
    expect(hits(a, -0.01797)).toHaveLength(1);
    expect(hits(b, 2226.39)).toHaveLength(1);
    expect(await w.history.redoAsync()).toBe(true);
    await rendered();
    expect(hits(a, -0.03593)).toHaveLength(1);
    expect(hits(b, 4452.78)).toHaveLength(1);
    expect(a.rendering.stats().projectionBuilds).toBe(old.projectionBuilds);
  } finally {
    await Promise.all([a.dispose(), b.dispose()]);
    await w.dispose();
  }
});

it('leases one changed feature during notification and releases it on permission revocation', async () => {
  let writable = true;
  const w = await createWorkspace({
    preset: editorPreset,
    authorize: ({ action, instanceId }) => !instanceId || writable || action === 'read',
  });
  const map = await mount({ workspace: w }, true);
  try {
    const cities = await locations(map);
    map.addLayer(layer());
    await w.history.clear();
    let first!: FeatureChangeLease;
    let id = '';
    let denied: unknown;
    map.once('commit', (event) => {
      id = event.commitId;
      first = map.sources.leaseChange(id, cities.ref('a'));
      try {
        map.sources.leaseChange(id, cities.ref('b'));
      } catch (error) {
        denied = error;
      }
    });
    await w.attributes.update(cities.ref('a'), { name: 'first' });
    expect(denied).toMatchObject({ code: 'TARGET_OUT_OF_SCOPE' });
    expect(() => map.sources.leaseChange(id, cities.ref('a'))).toThrow(
      expect.objectContaining({ code: 'STALE_REFERENCE' }),
    );
    await expect(map.history.peek('undo')).resolves.toMatchObject({
      commitId: id,
      sourceIds: ['cities'],
      changed: ['attributes'],
    });
    await w.attributes.update(cities.ref('a'), { name: 'second' });
    expect(first.read()).toMatchObject({
      before: { properties: { name: 'left' } },
      after: { properties: { name: 'first' } },
    });
    expect(first.read({ geometry: true }).after?.geometry).toEqual({
      type: 'Point',
      coordinates: [-12, 0],
    });
    writable = false;
    await expect(map.history.peek('undo')).resolves.toBeUndefined();
    await w.invalidateAccess();
    expect(() => first.read()).toThrow();
    first.release();
    first.release();
    await w.history.clear();
    map.removeLayer('dots');
    await w.removeSource('cities');
  } finally {
    await map.dispose();
    await w.dispose();
  }
});

it('only invalidates maps that display the edited native layer in a shared workspace', async () => {
  const workspace = await createWorkspace({ preset: editorPreset });
  const a = await mount({ workspace }, true);
  const b = await mount({ workspace }, true);
  try {
    const cities = await locations(a);
    const parks = await locations(b, 'parks');
    a.addLayer(layer()).jumpTo({ center: [0, 0], scale: 10 });
    b.addLayer(layer('trees', 'parks'));
    await Promise.all([nextFrame(a), nextFrame(b)]);
    const rendered = vi.fn();
    const commit = vi.fn();
    const cancel = vi.fn();
    a.on('render', rendered);
    a.on('commit', commit);
    a.interactions.register({ id: 'independent', cancel });
    a.interactions.activate('independent');
    expect(hits(a)).toContainEqual({ id: 'dots', ref: cities.ref('c') });
    await b.attributes.update(parks.ref('a'), { name: 'park' });
    expect(hits(a)).toContainEqual({ id: 'dots', ref: cities.ref('c') });
    await nextFrame(b);
    expect(cancel).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(rendered).not.toHaveBeenCalled();
    await b.attributes.update(cities.ref('b'), { name: 'changed' });
    expect(commit).toHaveBeenCalledOnce();
    expect(a.getProperties(cities.ref('b'))?.name).toBe('changed');
    await nextFrame(a);
    expect(rendered).toHaveBeenCalledOnce();
  } finally {
    await Promise.all([a.dispose(), b.dispose()]);
    await workspace.dispose();
  }
});
