// @vitest-environment jsdom
import { createWorkspace, editorPreset } from '@mapseekai/emap';
import { highlightPlugin } from '@mapseekai/emap/display';
import { expect, it, onTestFinished, vi } from 'vitest';
import { host, layer, locations, mount, nextFrame } from '../sdk/display-host';

it('keeps hover, selection and project state independent across a read-only map and an editor', async () => {
  let visible = true;
  const workspace = await createWorkspace({
    preset: editorPreset,
    authorize: ({ instanceId }) => visible || instanceId !== 'review',
  });
  onTestFinished(() => workspace.dispose());
  const { ref } = await locations(workspace);
  const editor = await mount({ workspace }, true);
  const review = await mount({ instanceId: 'review', workspace, readOnly: true });
  const plugin = review.use(highlightPlugin);
  await plugin.ready;
  editor.addLayer(layer());
  review.addLayer(layer());
  const token = workspace.sources.getVersion('cities');
  editor.selection.set([ref('a')]);
  editor.highlight.set([ref('b')]);
  const painted = vi.fn();
  review.on('highlight', painted);
  review.highlight.set([ref('a'), ref('a')]);
  review.highlight.set([ref('a')]);
  expect(painted).toHaveBeenCalledTimes(1);
  expect(painted).toHaveBeenCalledWith([ref('a')]);
  review.highlight.setStyle({ stroke: '#ffc200', fill: '#ffff80', radius: 8, width: 3 });
  await nextFrame(review);
  expect(review.highlight.getAll()).toEqual([ref('a')]);
  expect(editor.highlight.getAll()).toEqual([ref('b')]);
  expect(editor.selection.getAll()).toEqual([ref('a')]);
  expect(workspace.sources.isCurrent(token)).toBe(true);
  visible = false;
  const refresh = workspace.invalidateAccess();
  expect(review.highlight.getAll()).toEqual([]);
  await refresh;
  expect(review.highlight.getAll()).toEqual([]);
  expect(() => review.highlight.set([ref('a')])).toThrow();
  expect(editor.highlight.getAll()).toEqual([ref('b')]);
  expect(editor.selection.getAll()).toEqual([ref('a')]);
  visible = true;
  await workspace.invalidateAccess();
  expect(review.highlight.getAll()).toEqual([]);
  const handle = review.highlight;
  await plugin.dispose();
  expect(() => handle.getAll()).toThrow();
  expect(review.services.has('highlight')).toBe(false);
});

it('allocates overlays only when populated and removes stale highlights after deletion', async () => {
  const { container } = host();
  const map = await mount({ container }, true);
  const { ref } = await locations(map);
  map.addLayer(layer());
  const count = () => container.querySelectorAll('canvas').length;
  const initial = count();
  expect(() => map.highlight.setStyle({ width: -1 })).toThrow();
  expect(() => map.highlight.set([ref('a'), ref('unknown')])).toThrow();
  expect(count()).toBe(initial);
  map.highlight.set([ref('a')]);
  expect(count()).toBe(initial + 1);
  await map.mutation.apply({
    base: [map.features.snapshot(ref('a'))],
    changes: [{ type: 'feature.delete', target: ref('a') }],
  });
  expect(map.highlight.getAll()).toEqual([]);
  expect(count()).toBe(initial);
  map.selection.set([ref('b')]);
  expect(count()).toBe(initial + 1);
  map.selection.clear();
  expect(count()).toBe(initial);
});
