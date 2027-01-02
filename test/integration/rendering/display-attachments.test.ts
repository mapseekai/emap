// @vitest-environment jsdom
import { it, expect, vi, afterEach } from 'vitest';
import { createViewer } from '../../../src/runtime/presets/viewer';
import { frameProbe } from './frame-probe';
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});
it('keeps the current projection usable when a concurrent CRS switch conflicts with navigation', async () => {
  const ui = frameProbe();
  const map = await createViewer({
    container: ui.container,
    renderer: 'canvas2d',
    autoResize: false,
    crs: 'EPSG:4326',
    extent: [-4, -3, 4, 3],
  });
  try {
    await map.addSource('stations', {
      type: 'vector',
      data: { type: 'Point', coordinates: [1, 1] },
    });
    await map.setDisplayCRS('EPSG:3857');
    map.addLayer({ id: 'stations', source: 'stations', type: 'circle' });
    ui.flush();
    const switching = map.setDisplayCRS('EPSG:4326');
    map.jumpTo({ center: [0, 0], scale: 0.0004 });
    await expect(switching).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    await vi.waitFor(() => {
      ui.flush();
      expect(map.queryRenderedFeatures(map.project(111319.49, 111325.14))).toHaveLength(1);
    });
  } finally {
    await map.dispose();
  }
});

it.each([
  {
    id: 'pin',
    type: 'circle' as const,
    icon: {
      url: '/pin.png',
      size: [24, 40] as [number, number],
      anchor: [0.5, 1] as [number, number],
      rect: [4, 5, 20, 30] as [number, number, number, number],
    },
  },
  {
    id: 'line',
    type: 'line' as const,
    label: {
      text: ['match', ['get', 'kind'], 1, '干道', '支路'],
      offset: [3, -5] as [number, number],
    },
  },
])(
  'isolates native $type attachment state at both API boundaries without inserting another display layer',
  async (spec) => {
    const { container } = frameProbe();
    const map = await createViewer({ container, autoResize: false });
    try {
      await map.addSource('v', {
        type: 'vector',
        data:
          spec.type === 'circle'
            ? { type: 'Point', coordinates: [1, 2] }
            : {
                type: 'LineString',
                coordinates: [
                  [1, 2],
                  [3, 4],
                ],
              },
      });
      const original = structuredClone(spec);
      map.addLayer({ ...spec, source: 'v' });
      const obtained = map.getLayer(spec.id);
      if (spec.type === 'line' && obtained?.type === 'line') {
        Reflect.set(spec.label.text[1] as string[], 1, 'changed');
        Reflect.set(obtained.label!.offset!, 0, 999);
      } else if (spec.type === 'circle' && obtained?.type === 'circle') {
        spec.icon.anchor[0] = 0;
        Reflect.set(obtained.icon!.rect!, 2, 999);
      } else throw new Error('Missing display');
      expect(map.getLayers()).toHaveLength(1);
      expect(map.getLayer(spec.id)).toMatchObject(original);
    } finally {
      await map.dispose();
    }
  },
);
