import { installCanvasReadback } from './canvas-readback.mjs';
import { glyphFixtureOptions, installGlyphFixtures } from './glyphs.mjs';
import { expect } from '@playwright/test';

export const allRenderers = ['canvas2d', 'webgl2', 'webgpu'];
export const devices = ['webgl2', 'webgpu'];

/** Run against the built browser distribution and capture each native submit in its own task. */
export async function startDisplay(page, renderer, options = {}) {
  await installCanvasReadback(page);
  const requests = await installGlyphFixtures(page, options.beforeGlyph);
  await page.goto('/mapseekai/emap/examples/luma-benchmark/?parameters=open');
  await page.waitForFunction(() => window.lumaBenchmark?.state === 'idle');
  await page.evaluate(
    async ({ renderer, glyphs, editor }) => {
      await lumaBenchmark.dispose();
      document.body.replaceChildren();
      const container = document.createElement('div');
      container.id = 'map';
      container.style.cssText = 'position:fixed;left:0;top:0;width:800px;height:600px';
      document.body.append(container);
      const create = editor ? emap.createEditor : emap.createViewer;
      const map = await create({
        preset: emap.composePresets(editor ? emap.editorPreset : emap.viewerPreset, {
          workspace: [emap.rasterPlugin],
        }),
        container,
        renderer,
        extent: [-4, -3, 4, 3],
        plugins: [
          emap.rasterDisplayPlugin,
          emap.createGlyphPlugin({ url: glyphs.glyphs, defaultFontStack: glyphs.defaultFontStack }),
        ],
      });
      const errors = [];
      map.on('error', (e) => errors.push(e.error.message));
      const scene = (window.nativeScene = {
        map,
        errors,
        container,
        async add(id, type, features, paint, options = {}) {
          const data = Array.isArray(features) ? { type: 'FeatureCollection', features } : features;
          await map.addSource(id, { type: 'vector', data }, { sourceCrs: map.getDisplayCRS() });
          const layer = map.getSource(id).getLayers()[0];
          map.addLayer({ id, source: id, 'source-layer': layer.id, type, paint, ...options });
          return { sourceId: id, dataLayerId: layer.id };
        },
        frame: async () => {
          const prior = map.rendering.stats().frames;
          const next = new Promise((resolve) => map.once('render', resolve));
          map.rendering.requestRender();
          await next;
          if (map.rendering.stats().frames <= prior)
            throw Error('Expected an accepted display frame');
          await map.rendering.probeCompletion();
          return map.rendering.stats();
        },
        async pixels(settleGeometry = false) {
          // Sample the requested GPU path once its temporary Canvas fallback has retired.
          const deadline = performance.now() + 15000;
          let stats = await scene.frame();
          while (settleGeometry && stats.geometryPending) {
            if (performance.now() >= deadline) throw new Error('Visible geometry did not settle');
            stats = await scene.frame();
          }
          return readCanvasPixels(container.querySelector('canvas[data-renderer]'));
        },
        sampleSettled(points) {
          return scene.sample(points, true);
        },
        async sample(points, settleGeometry = false) {
          const data = await scene.pixels(settleGeometry),
            canvas = container.querySelector('canvas[data-renderer]');
          const box = canvas.getBoundingClientRect();
          return points.map(([x, y]) => {
            const [px, py] = map.project(x, y);
            const offset =
              4 *
              (Math.floor((py * canvas.height) / box.height) * canvas.width +
                Math.floor((px * canvas.width) / box.width));
            return Array.from(data.slice(offset, offset + 4));
          });
        },
        async pan(dx, dy) {
          const {
            center: [x, y],
            scale,
          } = map.getCamera();
          map.jumpTo({ center: [x - dx / scale, y + dy / scale], scale });
          return scene.frame();
        },
        feature(type, coordinates, properties = {}) {
          return { type: 'Feature', geometry: { type, coordinates }, properties };
        },
        async close() {
          const rendering = map.rendering;
          const elements = [...container.querySelectorAll('canvas')];
          await map.dispose();
          let expired = false;
          try {
            rendering.stats();
          } catch (error) {
            if (error.code !== 'SERVICE_DISPOSED' && error.code !== 'SCOPE_DISPOSED') throw error;
            expired = true;
          }
          return {
            errors,
            canvases: container.querySelectorAll('canvas').length,
            retired: elements.every((c) => !c.width && !c.height),
            expired,
          };
        },
      });
      await scene.frame();
    },
    { renderer, editor: options.editor === true, glyphs: glyphFixtureOptions(page) },
  );
  return requests;
}

export async function closeDisplay(page) {
  const result = await page.evaluate(() => window.nativeScene.close());
  expect(result.errors).toEqual([]);
  expect(result.canvases).toBe(0);
  expect(result.retired).toBe(true);
  expect(result.expired).toBe(true);
}
