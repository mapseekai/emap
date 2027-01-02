// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { Emap } from '../../../src/runtime/presets/editor';

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

it('installs the editor before serving public selection reads and deletes the current selection', async () => {
  const canvasAPI: { getContext(type: string): unknown } = HTMLCanvasElement.prototype;
  vi.spyOn(canvasAPI, 'getContext').mockReturnValue({
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    resetTransform: vi.fn(),
  });
  const container = document.createElement('div');
  document.body.append(container);
  const map = new Emap({ container, renderer: 'canvas2d', autoResize: false });
  expect(map.services.has('selection')).toBe(false);
  try {
    await map.ready;
    expect(map.services.has('selection')).toBe(true);
    await map.addSource('p', {
      type: 'vector',
      data: {
        type: 'Feature',
        id: 9,
        geometry: { type: 'Point', coordinates: [1, 1] },
        properties: {},
      },
    });
    const ref = { sourceId: 'p', dataLayerId: map.getSource('p')!.getLayers()[0].id };
    map.selection.set([{ ...ref, featureId: 9 }]);
    expect((await map.editing.deleteSelected()).changed).toBe(true);
    expect(map.features.ids(ref).items).toHaveLength(0);
    expect(map.selection.getAll()).toEqual([]);
    await map.undoAsync();
    expect(map.features.ids(ref).items).toEqual([9]);
  } finally {
    await map.dispose();
  }
  expect(container.querySelector('canvas')).toBeNull();
});
