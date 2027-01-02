import { onTestFinished, vi } from 'vitest';
import type { EmapOptions, MapInstance } from '../../../src';
import type { CircleLayerSpecification } from '../../../src/runtime/contracts';
import { createViewer } from '../../../src/runtime/presets/viewer';
import { createEditor } from '../../../src/runtime/presets/editor';

export const point = (x = 0, y = 0) => ({ type: 'Point', coordinates: [x, y] });

export function host(width = 400, height = 200) {
  const container = document.body.appendChild(document.createElement('div'));
  let widthNow = width,
    heightNow = height;
  Object.defineProperties(container, {
    clientWidth: { get: () => widthNow },
    clientHeight: { get: () => heightNow },
  });
  onTestFinished(() => container.remove());
  return {
    container,
    measure(x: number, y: number) {
      widthNow = x;
      heightNow = y;
    },
  };
}

export function installCanvas() {
  const canvasAPI: { getContext(type: string): unknown } = HTMLCanvasElement.prototype;
  if (!vi.isMockFunction(canvasAPI.getContext)) {
    const ctx = {
      resetTransform: vi.fn(),
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      setTransform: vi.fn(),
      drawImage: vi.fn(),
      beginPath: vi.fn(),
      rect: vi.fn(),
      clip: vi.fn(),
      closePath: vi.fn(),
      arc: vi.fn(),
      lineTo: vi.fn(),
      moveTo: vi.fn(),
      stroke: vi.fn(),
      fill: vi.fn(),
      setLineDash: vi.fn(),
      fillText: vi.fn(),
      measureText: () => ({ width: 12 }),
    };
    const stub = vi.spyOn(canvasAPI, 'getContext').mockReturnValue(ctx);
    onTestFinished(() => {
      stub.mockRestore();
    });
  }
}

export async function mount(options: Partial<EmapOptions> = {}, editor = false) {
  const container = options.container ?? host().container;
  installCanvas();
  const open = editor ? createEditor : createViewer;
  const instance = await open({ container, renderer: 'canvas2d', autoResize: false, ...options });
  onTestFinished(async () => {
    await instance.dispose();
  });
  return instance;
}

export async function locations(map: Pick<MapInstance, 'addSource' | 'getSource'>, id = 'cities') {
  await map.addSource(id, {
    type: 'vector',
    data: {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          id: 'a',
          geometry: point(-12, 0),
          properties: { name: 'left', population: 8 },
        },
        {
          type: 'Feature',
          id: 'b',
          geometry: point(12, 0),
          properties: { name: 'right', population: 15 },
        },
        {
          type: 'Feature',
          id: 'c',
          geometry: point(0, 0),
          properties: { name: 'middle', population: 0 },
        },
      ],
    },
  });
  const source = map.getSource(id)!;
  const target = { sourceId: id, dataLayerId: source.getLayers()[0].id };
  const ref = (featureId: string) => ({ ...target, featureId });
  return { source, target, ref };
}

export function layer(id = 'dots', source = 'cities'): CircleLayerSpecification {
  return { type: 'circle', source, id, paint: { 'circle-radius': 6, 'circle-color': '#123456' } };
}

export function nextFrame(map: MapInstance) {
  return new Promise<number>((resolve, reject) => {
    const stopError = map.once('error', ({ error }) => {
      stopRender();
      reject(error);
    });
    const stopRender = map.once('render', (event) => {
      stopError();
      resolve(event.frame);
    });
    map.rendering.requestRender();
  });
}
export function layerIds(map: MapInstance) {
  return map.getLayers().map((item) => item.id);
}
export function hits(map: MapInstance, x = 0, y = 0) {
  return map
    .queryRenderedFeatures(map.project(x, y))
    .flatMap((hit) => (hit.kind === 'vector' ? [{ id: hit.layer.layerId, ref: hit.feature }] : []));
}
