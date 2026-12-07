import { test, expect } from '@playwright/test';
import { basename, resolve } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { installCanvasReadback } from './fixtures/canvas-readback.mjs';

test('adaptive reader admission grows, reclaims optional replicas and reopens them without changing samples', async ({ page }) => {
  await page.route(/\/(?:emap[^/]*|mapshaper-vendor)\.mjs$/, route => route.fulfill({
    path: resolve('dist', basename(new URL(route.request().url()).pathname)), contentType: 'text/javascript',
  }));
  await page.goto('/mapseekai/emap/examples/luma-benchmark/?parameters=open');
  await page.waitForFunction(() => window.lumaBenchmark?.state === 'idle');
  const result = await page.evaluate(async () => {
    const { openGeoTIFF } = await import('../emap-geotiff.mjs');
    const runtime = emap.createEmapWorkerRuntime({ urls: {
      geotiff: new URL('../emap-geotiff-worker.js', location.href).href,
    }, sizes: { geotiff: 2 }, adaptive: { geotiff: { minWorkers: 1, sampleMs: 20, idleMs: 1000 } } });
    let source;
    const counts = [];
    const wait = async count => {
      const start = performance.now();
      while (runtime.stats.workers !== count || (count === 2 &&
        runtime.diagnostics().pools.find(p => p.name === 'geotiff').resources.length !== 2)) {
        if (performance.now() - start > 10_000) throw Error(`Did not reach ${count} readers`);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      counts.push(runtime.stats.workers);
    };
    try {
      const blob = await (await fetch('../fixtures/example-geotiff.tif')).blob();
      source = await openGeoTIFF(new File([blob], 'fixture.tif'), {
        workerRuntime: runtime, workerCount: 2, workerScheduling: 'cache-aware',
      });
      const request = { level: 0, window: [0, 0, 32, 32], samples: [0] };
      const before = await source.readWindow(request);
      for (let i = 0; i < 3; i++) {
        await wait(2); await wait(1);
        const after = await source.readWindow(request);
        if (!after.data[0].every((v, index) => v === before.data[0][index])) throw Error('Samples changed');
      }
    } finally { source?.dispose(); await source?.settled; await runtime.dispose(); }
    return { counts, workers: runtime.stats.workers, resources: runtime.stats.resourceLeases, resident: runtime.stats.reserved.residentBytes };
  });
  expect(result).toEqual({ counts: [2, 1, 2, 1, 2, 1], workers: 0, resources: 0, resident: 0 });
});

test('trimmed reader caches recover on demand within runtime targets across borrowed sources', async ({ page }) => {
  test.setTimeout(120_000);
  await page.route(/\/(?:emap[^/]*|mapshaper-vendor)\.mjs$/, route => route.fulfill({
    path: resolve('dist', basename(new URL(route.request().url()).pathname)), contentType: 'text/javascript',
  }));
  await page.goto('/mapseekai/emap/examples/luma-benchmark/?parameters=open');
  await page.waitForFunction(() => window.lumaBenchmark?.state === 'idle');
  const realFile = process.env.EMAP_SCHEDULING_FILE;
  if (realFile) await page.locator('#file-input').setInputFiles(realFile);
  const result = await page.evaluate(async hasFile => {
    const { openGeoTIFF } = await import('../emap-geotiff.mjs');
    const MIB = 1024 ** 2;
    const runtime = emap.createEmapWorkerRuntime({ urls: { geotiff: new URL('../emap-geotiff-worker.js', location.href).href }, sizes: { geotiff: 2 } });
    const sources = [], phases = [];
    const file = hasFile ? document.querySelector('#file-input').files[0]
      : new File([await (await fetch('../fixtures/example-geotiff.tif')).blob()], 'fixture.tif');
    const request = { level: 0, window: [0, 0, 32, 32], samples: [0] };
    let expected, initial;
    const read = async () => {
      const results = await Promise.all(sources.map(source => source.readWindow(request)));
      const arrays = results.map(r => Array.from(r.data[0]));
      expected ??= arrays[0];
      if (arrays.some(a => a.some((v, i) => v !== expected[i]))) throw Error('Samples changed after cache maintenance');
      return results.map(r => ({ limit: r.diagnostics.blockCacheLimitBytes / MIB, hits: r.diagnostics.blockCacheHits, misses: r.diagnostics.blockCacheMisses, fileReadBytes:r.diagnostics.fileReadBytes, workerMs:r.diagnostics.workerMs }));
    };
    try {
      for (let i = 0; i < 2; i++) sources.push(await openGeoTIFF(file, { workerRuntime: runtime, workerCount: 1, blockCacheBytes: 32 * MIB }));
      initial = await read();
      for (let cycle = 0; cycle < 2; cycle++) {
        const shrunk = await runtime.setMemoryPressure('moderate');
        if (shrunk.failures.length) throw Error(JSON.stringify(shrunk.failures));
        phases.push({ phase: 'pressure', reads: await read() });
        await runtime.setMemoryPressure('normal');
        phases.push({ phase: 'restored', reads: await read() });
        phases.push({ phase: 'warm', reads: await read() });
      }
      await runtime.resizePool('geotiff', { cacheBytes: 130 * MIB });
      phases.push({ phase: 'partial', reads: await read() });
      await runtime.resizePool('geotiff', { cacheBytes: 256 * MIB });
      phases.push({ phase: 'restored', reads: await read() });
      const critical = await runtime.setMemoryPressure('critical');
      if (!critical.failures.length) throw Error('Expected pinned reader floor');
      phases.push({ phase: 'pressure', reads: await read() });
      await runtime.setMemoryPressure('normal');
      phases.push({ phase: 'restored', reads: await read() });
    } finally {
      for (const source of sources) source.dispose();
      await Promise.all(sources.map(source => source.settled));
      await runtime.dispose();
    }
    return { initial, phases, workers: runtime.stats.workers, resident: runtime.stats.reserved.residentBytes, leases: runtime.stats.resourceLeases };
  }, !!realFile);
  console.log('CACHE_RECOVERY', JSON.stringify(result));
  for (const initial of result.initial) { expect(initial.limit).toBeGreaterThan(2); expect(initial.limit).toBeLessThanOrEqual(32); }
  for (const { phase, reads } of result.phases) for (const [index, read] of reads.entries()) {
    expect(read.limit, phase).toBe(phase === 'pressure' ? 0 : phase === 'partial' ? 2 : result.initial[index].limit);
    if (phase === 'warm') { expect(read.hits).toBeGreaterThan(0); expect(read.misses).toBe(0); }
  }
  expect(result).toMatchObject({ workers: 0, resident: 0, leases: 0 });
});

test('compare spatial and cache-aware scheduling on the same raster windows', async ({ page }) => {
  test.setTimeout(240_000);
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.route(/\/(?:emap[^/]*|mapshaper-vendor)\.mjs$/, route => route.fulfill({
    path: resolve('dist', basename(new URL(route.request().url()).pathname)), contentType: 'text/javascript',
  }));
  await page.goto('/mapseekai/emap/examples/luma-benchmark/?parameters=open');
  await page.waitForFunction(() => window.lumaBenchmark?.state === 'idle');
  const file = process.env.EMAP_SCHEDULING_FILE;
  if (file) await page.locator('#file-input').setInputFiles(file);
  const results = await page.evaluate(async hasFile => {
    const { openGeoTIFF } = await import('../emap-geotiff.mjs');
    const file = hasFile ? document.querySelector('#file-input').files[0]
      : new File([await (await fetch('../fixtures/example-geotiff.tif')).blob()], 'fixture.tif');
    const rows = [];
    for (let round = 0; round < 3; round++) for (const scheduling of round % 2
      ? ['cache-aware', 'spatial'] : ['spatial', 'cache-aware']) {
      const runtime = emap.createEmapWorkerRuntime({ urls: {
        geotiff: new URL('../emap-geotiff-worker.js', location.href).href,
      }, sizes: { geotiff: 2 } });
      let source;
      try {
        source = await openGeoTIFF(file, { workerRuntime: runtime, workerCount: 2, workerScheduling: scheduling });
        const level = source.metadata.levels.find(l => l.tileWidth < l.width && l.tileHeight <= 512) ?? source.metadata.levels[0];
        const requests = Array.from({ length: 12 }, (_, i) => {
          const x = i < 6 ? 0 : Math.min(level.width - 1, (i % 3) * level.tileWidth);
          const y = Math.min(level.height - 1, (i % 6) * level.tileHeight);
          return { level: level.id, window: [x, y, Math.min(level.width, x + 128), Math.min(level.height, y + 128)], samples: [0] };
        });
        const deadline = performance.now() + 30_000;
        while (runtime.diagnostics().pools.find(p => p.name === 'geotiff').resources.length < 2) {
          if (performance.now() > deadline) throw Error('Replica did not open');
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        for (const phase of ['cold', 'warm']) {
          const pool = () => runtime.diagnostics().pools.find(p => p.name === 'geotiff');
          const before = pool().resourceCacheStats, start = performance.now();
          let firstMs;
          const results = await Promise.all(requests.map(async request => {
            const result = await source.readWindow(request); firstMs ??= performance.now() - start;
            return result;
          }));
          const ms = performance.now() - start, after = pool();
          const hashes = await Promise.all(results.map(async result => {
            const band = result.data[0];
            const digest = await crypto.subtle.digest('SHA-256', band);
            return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
          }));
          rows.push({ round, scheduling, phase, ms, firstMs, hashes,
            hits: after.resourceCacheStats.hits - before.hits,
            misses: after.resourceCacheStats.misses - before.misses,
            fileReadBytes: results.reduce((n, r) => n + (r.diagnostics?.fileReadBytes ?? 0), 0),
            keys: after.resources.map(r => r.keys.length), stats: source.getProcessingStats(),
          });
        }
      } finally { source?.dispose(); await source?.settled; await runtime.dispose(); }
      if (runtime.stats.workers || runtime.stats.resourceLeases || runtime.stats.reserved.residentBytes)
        throw Error('Reader resources not released');
    }
    return rows;
  }, Boolean(file));
  expect(results).toHaveLength(12);
  for (const row of results) {
    expect(row.hashes).toEqual(results[0].hashes);
    expect(row.keys.every(count => count <= 128)).toBe(true);
    expect(row.keys.some(count => count > 0)).toBe(true);
    expect(row.stats.reservedBytes).toBe(0);
    expect(row.stats.busyWorkers).toBe(0);
  }
  expect(errors).toEqual([]);
  console.log('RASTER_SCHEDULING', JSON.stringify(results.map(({ hashes, stats, ...row }) => row)));
  if (process.env.EMAP_SCHEDULING_OUT) await writeFile(process.env.EMAP_SCHEDULING_OUT, JSON.stringify({ file, results, errors }, null, 2));
});

for (const renderer of ['canvas2d', 'webgl2', 'webgpu']) test(`${renderer}: cache-aware navigation retains imagery and returns identical pixels`, async ({ page, browserName }) => {
  test.skip(renderer === 'webgpu' && browserName !== 'chromium', 'WebGPU coverage runs in Chrome.');
  test.setTimeout(180_000);
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  await installCanvasReadback(page);
  await page.goto(`/mapseekai/emap/examples/geotiff-viewer/?parameters=open&renderer=${renderer}`);
  await page.waitForFunction(() => window.geotiffDemo?.metadata && !window.geotiffDemo.loading);
  const file = process.env.EMAP_SCHEDULING_FILE;
  if (file) await page.locator('#file-input').setInputFiles(file);
  const committedBeforeInitial = await page.evaluate(async () => {
    const demo = geotiffDemo;
    const loader = demo.map.ctx.geoTIFF, add = loader.addFile;
    loader.addFile = (id, file, options) => add(id, file, { ...options, workerScheduling: 'cache-aware' });
    await demo.load(document.querySelector('#file-input').files[0] ?? demo.file);
    // The final fit in load() schedules a viewport batch for the replacement raster.
    return demo.stats().committedFrames;
  });
  const diagnose = browserName === 'firefox' && renderer === 'webgl2';
  const result = await page.evaluate(async ({ committedBeforeInitial, diagnose }) => {
    const demo = geotiffDemo;
    const { render, raster, view } = demo.map.ctx;
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const idle = async committedBefore => {
      let stable = 0;
      const start = performance.now();
      while (stable < 4) {
        await frame();
        if (demo.error) throw Error(demo.error);
        const s = demo.stats(), p = demo.processing();
        stable = s.committedFrames > committedBefore && !demo.loading && !s.activeReads &&
          !s.queuedReads && !s.pendingFrames && !s.interacting && !p?.busyWorkers &&
          !p?.queuedTasks && !p?.reservedBytes ? stable + 1 : 0;
        if (performance.now() - start > 60_000) {
          throw Error(`Raster did not settle after commit ${committedBefore} (current ${s.committedFrames}, pending ${s.pendingFrames}, active ${s.activeReads}, queued ${s.queuedReads})`);
        }
      }
    };
    const digest = async data => new Uint8Array(await crypto.subtle.digest('SHA-256', data));
    const shortHash = async data => [...(await digest(data)).subarray(0, 8)]
      .map(byte => byte.toString(16).padStart(2, '0')).join('');
    const readDefaultFramebuffer = gl => {
      const width = gl.drawingBufferWidth, height = gl.drawingBufferHeight;
      const bottomUp = new Uint8Array(width * height * 4);
      const framebuffer = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
      const packBuffer = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING);
      const packing = [gl.PACK_ALIGNMENT, gl.PACK_ROW_LENGTH, gl.PACK_SKIP_ROWS, gl.PACK_SKIP_PIXELS]
        .map(parameter => [parameter, gl.getParameter(parameter)]);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      const readBuffer = gl.getParameter(gl.READ_BUFFER);
      try {
        gl.readBuffer(gl.BACK);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
        for (const [parameter] of packing.slice(1)) gl.pixelStorei(parameter, 0);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, bottomUp);
      } finally {
        for (const [parameter, value] of packing) gl.pixelStorei(parameter, value);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, packBuffer);
        gl.readBuffer(readBuffer);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, framebuffer);
      }
      const data = new Uint8Array(bottomUp.length);
      const stride = width * 4;
      for (let y = 0; y < height; y++) {
        data.set(bottomUp.subarray(y * stride, (y + 1) * stride), (height - 1 - y) * stride);
      }
      return { width, height, data };
    };
    const summarizeImage = async image => {
      if (!image) return null;
      const { width, height, data } = image;
      let alpha = 0, opaque = 0, left = width, top = height, right = -1, bottom = -1;
      for (let i = 3; i < data.length; i += 4) {
        if (!data[i]) continue;
        alpha++;
        if (data[i] === 255) opaque++;
        const x = (i >> 2) % width, y = Math.floor((i >> 2) / width);
        left = Math.min(left, x); right = Math.max(right, x);
        top = Math.min(top, y); bottom = Math.max(bottom, y);
      }
      return { size: [width, height], bytes: data.length, hash: await shortHash(data),
        alpha, opaque, alphaBounds: alpha ? [left, top, right + 1, bottom + 1] : null };
    };
    const pixelDelta = (a, b) => {
      if (!a || !b || a.width !== b.width || a.height !== b.height || a.data.length !== b.data.length) return null;
      let pixels = 0, alpha = 0, opaqueRgb = 0;
      let left = a.width, top = a.height, right = -1, bottom = -1;
      const maxRgb = [0, 0, 0], samples = [];
      for (let i = 0; i < a.data.length; i += 4) {
        const rgbChanged = a.data[i] !== b.data[i] || a.data[i + 1] !== b.data[i + 1] || a.data[i + 2] !== b.data[i + 2];
        const alphaChanged = a.data[i + 3] !== b.data[i + 3];
        if (!rgbChanged && !alphaChanged) continue;
        pixels++;
        if (alphaChanged) alpha++;
        if (rgbChanged && a.data[i + 3] === 255 && b.data[i + 3] === 255) opaqueRgb++;
        const x = (i >> 2) % a.width, y = Math.floor((i >> 2) / a.width);
        left = Math.min(left, x); right = Math.max(right, x);
        top = Math.min(top, y); bottom = Math.max(bottom, y);
        for (let channel = 0; channel < 3; channel++) {
          maxRgb[channel] = Math.max(maxRgb[channel], Math.abs(a.data[i + channel] - b.data[i + channel]));
        }
        if (samples.length < 6 && rgbChanged && a.data[i + 3] === 255 && b.data[i + 3] === 255) {
          samples.push([x, y, [...a.data.subarray(i, i + 3)], [...b.data.subarray(i, i + 3)]]);
        }
      }
      return { pixels, alpha, opaqueRgb, maxRgb, bounds: pixels ? [left, top, right + 1, bottom + 1] : null, samples };
    };
    const frameState = () => {
      const stats = demo.stats();
      const transform = view.getTransform();
      const plan = stats.planning;
      const presentation = raster.displayed.get(demo.currentId);
      const patches = presentation?.patches.map(({ key, bounds }) => {
        const tile = raster.cache.get(key);
        return [key, bounds, tile?.bounds ?? null, tile?.image ? [tile.image.width, tile.image.height] : null];
      }) ?? [];
      return {
        transform: [transform.mx, transform.my, transform.bx, transform.by],
        paintedTransform: render._paintedTransform,
        gpuFrames: render._painter.stats.frames,
        renderPending: render._pendingRender,
        frameComplete: render._painter.frameComplete,
        raster: {
          id: demo.currentId, commits: stats.committedFrames, presented: stats.presentedTiles,
          reads: stats.readRequests, active: stats.activeReads, queued: stats.queuedReads,
          pending: stats.pendingFrames, plans: stats.performance.planningPasses,
          viewport: plan?.viewportDevice, dpr: plan?.pixelRatio, bounds: presentation?.bounds,
          layers: plan?.layers.map(({ id, grid, tiles, pixelSize, selectedLevels }) => ({
            id, grid, tiles, pixelSize, levels: selectedLevels.map(({ level, tiles }) => [level, tiles]),
          })),
        },
        patches,
      };
    };
    const summarizeProbe = async probe => {
      const { state, source, gl, bitmap, raw, repeat, repeatAt } = probe;
      const { patches, ...frame } = state;
      const encoder = new TextEncoder();
      const rows = patches.map(patch => JSON.stringify(patch));
      return {
        frame, source, gl, repeatAt, tileHashes: await probe.tileHashes,
        patches: {
          count: rows.length,
          orderedHash: await shortHash(encoder.encode(rows.join('\n'))),
          geometryHash: await shortHash(encoder.encode(rows.toSorted().join('\n'))),
          sample: patches.slice(0, 12),
        },
        bitmap: await summarizeImage(bitmap), raw: await summarizeImage(raw), repeat: await summarizeImage(repeat),
        bitmapVsRaw: pixelDelta(bitmap, raw), bitmapVsRepeat: pixelDelta(bitmap, repeat),
      };
    };
    const probes = [];
    const capture = async (probe = false) => {
      demo.map.render();
      const canvases = [...document.querySelectorAll('#map canvas')];
      const bitmapReads = canvases.map(readCanvasPixels);
      let snapshot;
      if (probe) {
        const canvas = render._canvas;
        const gl = render._painter.gpu?.device.gl;
        snapshot = {
          state: frameState(),
          source: { index: canvases.indexOf(canvas), size: [canvas.width, canvas.height] },
          gl: gl ? { ...gl.getContextAttributes(), dither: gl.isEnabled(gl.DITHER),
            samples: gl.getParameter(gl.SAMPLES), defaultDrawBuffer: gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) === null } : null,
          raw: gl && !gl.isContextLost() ? readDefaultFramebuffer(gl) : null,
        };
        const keys = [...new Set(snapshot.state.patches.map(([key]) => key))].sort();
        snapshot.tileHashes = Promise.all(keys.map(async key => {
          const image = raster.cache.get(key)?.image;
          return [key, image && 'data' in image ? await shortHash(image.data) : null];
        }));
      }
      const pixels = await Promise.all(bitmapReads);
      let painted = 0;
      for (const data of pixels) for (let i = 3; i < data.length; i += 4) if (data[i]) painted++;
      const hashes = await Promise.all(pixels.map(async data => [...await digest(data)].join(',')));
      if (snapshot && snapshot.source.index >= 0) {
        const [width, height] = snapshot.source.size;
        snapshot.bitmap = { width, height, data: pixels[snapshot.source.index] };
        const canvas = canvases[snapshot.source.index];
        snapshot.repeatAt = { gpuFrames: render._painter.stats.frames, commits: demo.stats().committedFrames };
        snapshot.repeat = { width: canvas.width, height: canvas.height, data: await readCanvasPixels(canvas) };
      }
      if (snapshot) probes.push(snapshot);
      return { painted, hashes };
    };
    const testPatchOrders = (reference = null) => {
      const painter = render._painter;
      const gpu = painter.gpu, gl = gpu?.device.gl;
      const presentation = raster.displayed.get(demo.currentId);
      if (!gl || gl.isContextLost() || !presentation) return {};
      const patches = presentation.patches;
      const dither = gl.isEnabled(gl.DITHER);
      const patchId = (key, bounds) => JSON.stringify([key, bounds]);
      const byId = new Map(patches.map(patch => [patchId(patch.key, patch.bounds), patch]));
      const initialIds = reference?.map(([key, bounds]) => patchId(key, bounds));
      const reordered = initialIds?.map(id => byId.get(id));
      const samePatches = reordered?.length === patches.length && byId.size === patches.length &&
        new Set(initialIds).size === patches.length && reordered.every(Boolean);
      const canonical = [...byId.keys()].sort().map(id => byId.get(id));
      const originalDraw = gpu.drawImage;
      const ownDraw = Object.getOwnPropertyDescriptor(gpu, 'drawImage');
      let imageDraws = 0;
      gpu.drawImage = function (...args) {
        const before = gpu.stats.drawCalls;
        const result = originalDraw.apply(this, args);
        imageDraws += gpu.stats.drawCalls - before;
        return result;
      };
      const redraw = (order, force = true) => {
        presentation.patches = order;
        if (force) painter.lastPresentation = null;
        const before = painter.stats, imagesBefore = imageDraws;
        demo.map.render();
        const after = painter.stats;
        return {
          pixels: readDefaultFramebuffer(gl), dither: gl.isEnabled(gl.DITHER),
          frames: after.frames - before.frames, images: imageDraws - imagesBefore,
          uploads: after.textureUploads - before.textureUploads,
          presented: after.presentation.presented - before.presentation.presented,
          replays: after.presentation.replays - before.presentation.replays,
        };
      };
      try {
        const samples = { ordinary: redraw(patches, false) };
        if (samePatches) samples.initialOrder = redraw(reordered);
        samples.sameOrder = redraw(patches);
        if (byId.size === patches.length) samples.canonical = redraw(canonical);
        if (samePatches && dither) {
          gl.disable(gl.DITHER);
          samples.initialOrderDitherOff = redraw(reordered);
          gl.disable(gl.DITHER);
          samples.finalOrderDitherOff = redraw(patches);
        }
        return samples;
      } finally {
        if (ownDraw) Object.defineProperty(gpu, 'drawImage', ownDraw);
        else delete gpu.drawImage;
        if (dither) gl.enable(gl.DITHER);
        else gl.disable(gl.DITHER);
        presentation.patches = patches;
        painter.lastPresentation = null;
        demo.map.render();
      }
    };
    const summarizeOrders = async orders => Object.fromEntries(await Promise.all(
      Object.entries(orders).map(async ([key, { pixels, ...stats }]) => [
        key, { ...stats, hash: await shortHash(pixels.data) },
      ]),
    ));
    await idle(committedBeforeInitial);
    const initial = await capture(diagnose);
    const initialOrders = diagnose ? testPatchOrders() : null;
    const center = view.getCenter(), scale = Math.abs(view.getTransform().mx);
    const samples = [];
    for (const zoom of [2, 4, 8, 16, 8, 4, 2, 1]) {
      const committedBeforeZoom = demo.stats().committedFrames;
      view.jumpTo({ center, scale: scale * zoom });
      await frame(); const during = await capture();
      await idle(committedBeforeZoom); const after = await capture();
      samples.push({ zoom, during: during.painted, after: after.painted });
    }
    const final = await capture(diagnose);
    let diagnostics;
    if (diagnose) {
      const [first, last] = probes;
      const finalOrders = testPatchOrders(first.state.patches);
      diagnostics = {
        initial: await summarizeProbe(first),
        final: await summarizeProbe(last),
        deltas: { bitmap: pixelDelta(first.bitmap, last.bitmap), raw: pixelDelta(first.raw, last.raw),
          repeat: pixelDelta(first.repeat, last.repeat) },
        orderControls: {
          initial: await summarizeOrders(initialOrders),
          final: await summarizeOrders(finalOrders),
          deltas: {
            initialOrdinary: pixelDelta(first.raw, initialOrders.ordinary?.pixels),
            initialForced: pixelDelta(first.raw, initialOrders.sameOrder?.pixels),
            finalOrdinary: pixelDelta(last.raw, finalOrders.ordinary?.pixels),
            finalForced: pixelDelta(last.raw, finalOrders.sameOrder?.pixels),
            finalOrder: pixelDelta(finalOrders.initialOrder?.pixels, finalOrders.sameOrder?.pixels),
            canonical: pixelDelta(initialOrders.canonical?.pixels, finalOrders.canonical?.pixels),
            finalOrderDitherOff: pixelDelta(finalOrders.initialOrderDitherOff?.pixels, finalOrders.finalOrderDitherOff?.pixels),
            ditherEffect: pixelDelta(finalOrders.sameOrder?.pixels, finalOrders.finalOrderDitherOff?.pixels),
          },
        },
      };
    }
    const selectedRenderer = demo.map.getRenderer();
    await demo.map.dispose();
    return { initial, final, samples, diagnostics, renderer: selectedRenderer, error: demo.error };
  }, { committedBeforeInitial, diagnose });
  if (result.diagnostics) console.log('RASTER_PIXEL_DIAGNOSTICS', JSON.stringify(result.diagnostics));
  expect(result.renderer).toBe(renderer);
  expect(result.initial.painted).toBeGreaterThan(1000);
  expect(result.final.hashes).toEqual(result.initial.hashes);
  for (const sample of result.samples) {
    expect(sample.during).toBeGreaterThan(1000);
    expect(sample.after).toBeGreaterThan(1000);
  }
  expect(result.error).toBeNull(); expect(errors).toEqual([]);
  await expect.poll(() => page.workers().length).toBe(0);
});
