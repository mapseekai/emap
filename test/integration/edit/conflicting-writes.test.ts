import { expect, it, vi, onTestFinished } from 'vitest';
import { createWorkspace, editorPreset } from '../../../src';
import {
  readVector,
  vectorFormatPlugin,
  type VectorDataset,
} from '../../../src/runtime/plugins/data/io';

const point = (x: number) => ({
  type: 'Feature',
  id: 8,
  properties: { name: 'initial' },
  geometry: { type: 'Point', coordinates: [x, x] },
});
async function setup() {
  const w = await createWorkspace({ preset: editorPreset });
  onTestFinished(() => w.dispose());
  await w.addSource('a', { type: 'vector', data: point(0) });
  const target = { sourceId: 'a', dataLayerId: w.getSource('a')!.getLayers()[0].id, featureId: 8 };
  const commit = vi.fn();
  w.on('commit', commit);
  await w.history.clear();
  return { w, target, commit };
}

it('retains preceding attribute and geometry changes and refuses a stale snapshot even after undo', async () => {
  const { w, target, commit } = await setup();
  const stale = w.mutation.snapshot(target);
  await w.attributes.update(target, { name: 'edited' });
  const coordinate = w.topology.point(target, 0);
  await w.mutation.apply({
    base: [w.mutation.snapshot(target)],
    changes: [{ type: 'vertex.move', target: coordinate, coordinate: [3, 4] }],
  });
  expect(w.getProperties(target)).toEqual({ name: 'edited' });
  expect(w.features.bounds(target)).toEqual([3, 4, 3, 4]);
  await w.history.undoAsync();
  await w.history.undoAsync();
  expect(w.features.bounds(target)).toEqual([0, 0, 0, 0]);
  expect(w.getProperties(target)).toEqual({ name: 'initial' });
  await expect(
    w.mutation.apply({
      base: [stale],
      changes: [{ type: 'attribute.update', target, set: { name: 'stale' } }],
    }),
  ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  expect(commit).toHaveBeenCalledTimes(4);
  expect(w.history.canRedo()).toBe(true);
  expect(await w.history.redoAsync()).toBe(true);
  expect(w.getProperties(target)).toEqual({ name: 'edited' });
});

it.each(['commit', 'cancel', 'reject'] as const)(
  'prevents stale asynchronous format results from overwriting another publication after %s',
  async (mode) => {
    const { w, target } = await setup();
    const entered = Promise.withResolvers<AbortSignal>();
    const late = Promise.withResolvers<VectorDataset>();
    const registration = w.use(
      vectorFormatPlugin({
        name: 'delayed',
        extensions: ['late'],
        validate() {},
        read(_files, signal) {
          entered.resolve(signal);
          return late.promise;
        },
      }),
    );
    await registration.ready;
    const pending = w.addSource('pending', {
      type: 'vector',
      data: new File(['input'], 'data.late'),
    });
    const failure = expect(pending).rejects.toThrow();
    const signal = await entered.promise;
    await w.attributes.update(target, { name: 'new' });
    if (mode === 'cancel') {
      await registration.dispose();
      expect(signal.aborted).toBe(true);
    } else if (mode === 'reject') {
      late.reject(new Error('broken import'));
    } else {
      await w.addSource('pending', { type: 'vector', data: point(10) });
    }
    if (mode !== 'reject') late.resolve(await readVector(point(99), { id: 'input' }));
    await failure;
    expect(w.getSource('pending')?.getBounds()).toEqual(
      mode === 'commit' ? [10, 10, 10, 10] : undefined,
    );
    expect(w.getProperties(target).name).toBe('new');
    expect(w.features.bounds(target)).toEqual([0, 0, 0, 0]);
  },
);

it('retires stale data and geometry references when the same name is reused after removal', async () => {
  const { w, target } = await setup();
  const before = w.getSource('a')!;
  const vertex = w.topology.point(target, 0);
  const storage = w.mutation.snapshot(target);
  await w.removeSource('a');
  await w.addSource('a', { type: 'vector', data: point(3) });
  expect(() => before.getLayers()).toThrow();
  expect(() => w.features.get(target)).toThrow();
  expect(() => w.topology.inspect(vertex)).toThrow();
  await expect(
    w.mutation.apply({
      base: [storage],
      changes: [{ type: 'vertex.move', target: vertex, coordinate: [1, 2] }],
    }),
  ).rejects.toThrow();
  expect(w.getSource('a')!.getBounds()).toEqual([3, 3, 3, 3]);
});
