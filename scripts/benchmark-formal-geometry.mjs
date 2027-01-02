#!/usr/bin/env node
import { chromium } from '@playwright/test';
import { resolve, join } from 'node:path';
import { writeFile, mkdir } from 'node:fs/promises';
import { installRenderObservations } from './benchmark-render-observations.mjs';
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? fallback : process.argv[i + 1];
};
const directory = arg('--data-dir', process.env.EMAP_BENCHMARK_DATA_DIR);
if (!directory)
  throw new Error(
    'Usage: --data-dir <authorized folder> [--files points.geojson,building.geojson,lucc.geojson] [--backends webgl2,webgpu]',
  );
const backends = arg('--backends', 'webgl2,webgpu').split(','),
  files = arg('--files', 'points.geojson,building.geojson,lucc.geojson').split(',');
if (backends.some((value) => !['webgl2', 'webgpu'].includes(value)))
  throw new Error('Only webgl2/webgpu are accepted by this GPU preparation benchmark');
if (files.some((name) => !['points.geojson', 'building.geojson', 'lucc.geojson'].includes(name)))
  throw new Error('Use the named authorized regression fixtures');
const base = new URL(arg('--base-url', 'http://127.0.0.1:4187/mapseekai/emap/examples/'));
if (
  !['http:', 'https:'].includes(base.protocol) ||
  !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname) ||
  !base.pathname.endsWith('/')
)
  throw new Error('The file benchmark requires a loopback example preview URL ending in /');
const out = resolve(arg('--output', 'test-results/formal-geometry-chunks'));
await mkdir(out, { recursive: true });
await writeFile(
  join(out, 'measurement.json'),
  JSON.stringify(
    {
      measuredAt: new Date().toISOString(),
      base: base.href,
      width: 960,
      height: 640,
      dpr: 1,
      scope:
        'Same fully imported fixture; geometry preparation excludes file import. CPU samples are not GPU timings/FPS. Settle ends before warm CPU submission samples and pixel validation. Presentation timings refer to render events. Private replay counts and post-disposal GPU counters are unavailable.',
      backends,
      files,
    },
    null,
    2,
  ),
);
const results = [];
for (const renderer of backends)
  for (const filename of files) {
    const r = { renderer, filename, errors: [], samples: [] };
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const page = await browser.newPage({
        viewport: { width: 1280, height: 900 },
        deviceScaleFactor: 1,
      });
      page.setDefaultTimeout(180000);
      page.on('pageerror', (e) => r.errors.push(e.message));
      await page.route('**/*', (route) => {
        const url = new URL(route.request().url());
        return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
          ['data:', 'blob:'].includes(url.protocol)
          ? route.continue()
          : route.abort();
      });
      await page.goto(new URL('luma-benchmark/?renderer=' + renderer, base).href);
      await page.waitForFunction(() => window.lumaBenchmark?.state === 'idle');
      await page.locator('#file-input').setInputFiles(join(resolve(directory), filename));
      const mapHandle = await page.evaluateHandle(async (renderer) => {
        const file = document.querySelector('#file-input').files[0];
        const dataset = await emap.readVector(file, { id: 'real', name: file.name });
        await lumaBenchmark.dispose();
        const container = document.createElement('div');
        container.style.cssText = 'position:fixed;left:0;top:0;width:960px;height:640px';
        document.body.replaceChildren(container);
        const map = await emap.createViewer({ container, renderer, pixelRatio: 1 });
        if (map.getRenderer() !== renderer) throw Error('Renderer mismatch');
        const crs = dataset.info.crs;
        if (crs && crs.type !== 'unknown' && !emap.equalsCRS(crs, map.getDisplayCRS()))
          await map.setDisplayCRS(crs);
        await map.addSource('real', { type: 'vector', data: dataset, format: 'native' });
        return map;
      }, renderer);
      await page.evaluate(installRenderObservations, mapHandle);
      await mapHandle.dispose();
      await page.evaluate(() => {
        const map = renderProbe.map,
          source = map.getSource('real');
        const started = performance.now();
        const timing = (window.firstFrameTiming = {
          firstRenderMs: null,
          completeMs: null,
          partialFrames: 0,
        });
        map.on('render', () => {
          if (timing.completeMs !== null) return;
          const elapsed = performance.now() - started;
          timing.firstRenderMs ??= elapsed;
          if (map.rendering.stats().pending) timing.partialFrames++;
          else timing.completeMs = elapsed;
        });
        for (const [index, layer] of source.getLayers().entries()) {
          const type = { point: 'circle', polygon: 'fill', polyline: 'line' }[layer.geometry_type];
          if (!type) throw Error('Unsupported geometry: ' + layer.geometry_type);
          const paint =
            type === 'circle'
              ? { 'circle-radius': 3, 'circle-color': '#2563eb' }
              : type === 'fill'
                ? { 'fill-color': '#d97706', 'fill-opacity': 0.55, 'line-color': '#0f766e' }
                : { 'line-color': '#0f766e', 'line-width': 1.2 };
          map.addLayer({ id: 'l' + index, source: 'real', 'source-layer': layer.id, type, paint });
        }
        const bounds = source.getBounds();
        if (!bounds) throw new Error('Empty dataset');
        map.fitBounds(bounds);
        window.fit = map.getCamera();
        if (
          map.getContainer().clientWidth !== 960 ||
          map.getContainer().clientHeight !== 640 ||
          devicePixelRatio !== 1
        )
          throw new Error('Map dimensions differ from the measurement contract');
      });
      for (const zoom of [1, 16]) {
        const observation = await page.evaluate(async (zoom) => {
          const { map, settle, sample } = renderProbe;
          map.jumpTo({ ...fit, scale: fit.scale * zoom });
          const settled = await settle();
          if (zoom === 1 && firstFrameTiming.completeMs === null)
            throw new Error('No completed initial frame');
          const measurements = await sample(10);
          const pixels = await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('Pixel capture timed out')), 30000);
            map.once('render', () => {
              clearTimeout(timeout);
              const canvas = map.getContainer().querySelector('canvas[data-renderer]');
              resolve(createImageBitmap(canvas));
            });
            map.rendering.requestRender();
          });
          const canvas = new OffscreenCanvas(pixels.width, pixels.height);
          const ctx = canvas.getContext('2d');
          ctx.drawImage(pixels, 0, 0);
          pixels.close();
          const rgba = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
          let painted = 0;
          for (let i = 3; i < rgba.length; i += 4) if (rgba[i]) painted++;
          return {
            settled,
            ...measurements,
            painted,
            view: map.getCamera(),
            fitScale: fit.scale,
            geometry: map.geometryStats('real'),
          };
        }, zoom);
        if (!observation.painted) throw new Error('No pixels in completed frame');
        if (Math.abs(observation.view.scale / observation.fitScale / zoom - 1) > 1e-6)
          throw new Error('Wrong camera scale');
        r.samples.push({ zoom, ...observation });
        console.log(
          'SAMPLE',
          renderer,
          filename,
          zoom,
          JSON.stringify({
            settledMs: observation.settled.settledMs,
            cpuSubmitMs: observation.cpuSubmitMs,
            residentBytes: observation.after.residentBytes,
            painted: observation.painted,
            uploadedBytes: observation.after.uploadedBytes - observation.before.uploadedBytes,
          }),
        );
      }
      const before = await page.evaluate(() => renderProbe.snapshot());
      await page.mouse.move(600, 400);
      await page.mouse.down();
      for (let i = 0; i < 20; i++) {
        await page.mouse.move(600 + i * 4, 400);
        await page.waitForTimeout(16);
      }
      const during = await page.evaluate(() => renderProbe.snapshot());
      await page.mouse.up();
      const after = await page.evaluate(() => renderProbe.settle());
      r.gesture = { before, during, after };
      if (
        !during.interacting ||
        during.stats.frames <= before.stats.frames ||
        during.camera.center.every((v, i) => v === before.camera.center[i])
      )
        throw new Error('Drag did not move and render the map');
      await page.screenshot({ path: out + '/' + renderer + '-' + filename + '.png' });
      r.initialRender = await page.evaluate(() => firstFrameTiming);
      r.disposal = await page.evaluate(() => renderProbe.dispose());
      const deadline = Date.now() + 5000;
      while (page.workers().length && Date.now() < deadline) await page.waitForTimeout(50);
      r.workersAfterDispose = page.workers().length;
      if (
        r.errors.length ||
        r.disposal.lastFrame.errors.length ||
        r.disposal.attachedSurfaces ||
        r.workersAfterDispose
      )
        throw new Error('Render error or retained surface/worker');
      r.status = 'passed';
    } catch (e) {
      r.status = 'failed';
      r.failure = String(e);
      console.log('FAILED', renderer, filename, String(e));
    } finally {
      await browser.close();
      results.push(r);
      await writeFile(out + '/results.json', JSON.stringify(results, null, 2));
    }
  }
if (results.some((r) => r.status !== 'passed')) process.exitCode = 1;
