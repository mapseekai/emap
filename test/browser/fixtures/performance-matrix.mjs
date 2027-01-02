const tick = () => new Promise(requestAnimationFrame);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const summary = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: values.length,
    mean: values.length ? values.reduce((a, b) => a + b, 0) / values.length : null,
    p50: sorted[Math.floor(sorted.length * 0.5)] ?? null,
    p95: sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? null,
    max: sorted.at(-1) ?? null,
  };
};

window.installMatrixProbe = async () => {
  const state = window.geopackageDemo;
  const map = state.map;
  const render = map.rendering;
  const gpu = map.getRenderer() !== 'canvas2d';
  const camera = () => map.getCamera();
  const draw = () =>
    new Promise((resolve) => {
      map.once('render', () => resolve(render.stats()));
      render.requestRender();
    });
  const probe = (window.matrixProbe = {
    map,
    phase: 'idle',
    phaseStats: {},
    longTasks: [],
    progress: '',
    ready: false,
    error: null,
    mapErrors: [],
    load: {},
  });
  const css = document.createElement('style');
  css.textContent = `html,body {margin:0!important;overflow:hidden!important} #map {position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important} body > :not(#map):not(script):not(style) {display:none!important} #map .emap-control-container {display:none!important}`;
  document.head.append(css);
  map.resize();
  await tick();
  await tick();

  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      probe.longTasks.push({
        start: entry.startTime,
        duration: entry.duration,
        phase: probe.phase,
      });
    }
  }).observe({ type: 'longtask', buffered: false });
  map.on('render', () => {
    const stats = render.stats();
    const phase = (probe.phaseStats[probe.phase] ??= {
      full: [],
      navigation: [],
      blankPartial: 0,
      partial: 0,
      complete: 0,
    });
    const timing = probe.phase.endsWith(':navigation') ? phase.navigation : phase.full;
    if (Number.isFinite(stats.cpuSubmitMs)) timing.push(stats.cpuSubmitMs);
    if (stats.pending) phase.partial++;
    else phase.complete++;
    if (probe.phase === 'load' && state.dataset && state.dataset !== probe.previous) {
      probe.load.firstFrameMs ??= performance.now() - probe.load.start;
      if (!stats.pending) probe.load.completeFrameMs ??= performance.now() - probe.load.start;
    }
  });
  map.on('error', (event) => {
    probe.error = String(event.error ?? event);
    probe.mapErrors.push({ phase: probe.phase, at: performance.now(), error: probe.error });
  });

  const settled = () => render.stats().pending === 0;
  probe.settle = async () => {
    const start = performance.now();
    let quiet = 0,
      last = -1;
    while (quiet < 3) {
      await tick();
      if (state.error || probe.error) throw Error(state.error ?? probe.error);
      const stats = render.stats();
      quiet = settled() && stats.frames === last ? quiet + 1 : 0;
      last = stats.frames;
      if (performance.now() - start > 120000)
        throw Error('Viewport failed to settle in two minutes');
    }
    await render.probeCompletion();
    return performance.now() - start;
  };
  probe.snapshot = () => ({
    backend: map.getRenderer(),
    dimensions: {
      width: map.getContainer().clientWidth,
      height: map.getContainer().clientHeight,
      dpr: devicePixelRatio,
    },
    transform: camera(),
    complete: settled(),
    features: state.source?.getLayers().reduce((n, layer) => n + layer.featureCount, 0),
    layers: state.source
      ?.getLayers()
      .map((layer) => ({ name: layer.name, kind: layer.geometry_type, count: layer.featureCount })),
    tables: state.dataset?.info?.metadata?.geopackage?.tables?.map((table) => ({
      table: table.table,
      rows: table.rows,
    })),
    arcs: state.dataset?.arcs?.nn.length,
    vertices: state.dataset?.arcs?.xx.length,
    stats: render.stats(),
    memory: render.stats().memory ?? null,
    heap: performance.memory
      ? {
          used: performance.memory.usedJSHeapSize,
          total: performance.memory.totalJSHeapSize,
          limit: performance.memory.jsHeapSizeLimit,
        }
      : null,
    mapErrors: probe.mapErrors,
  });
  probe.residency = () => {
    const { residentBytes, peakResidentBytes, chunks, builds, hits, evictions } = render.stats();
    return residentBytes === undefined
      ? null
      : { bytes: residentBytes, peak: peakResidentBytes, chunks, builds, hits, evictions };
  };
  probe.loadFile = async (file) => {
    probe.previous = state.dataset;
    probe.phase = 'load';
    probe.load = { start: performance.now(), bytes: file.size };
    try {
      if (file.name.toLowerCase().endsWith('.gpkg')) {
        const bytes = await file.arrayBuffer();
        probe.load.readMs = performance.now() - probe.load.start;
        await state.load(bytes, file.name);
        if (state.error) throw new Error(state.error);
        probe.dataset = state.dataset;
      } else {
        const dataset = await emap.readVector(file, {
          id: 'gpkg',
          sourceId: 'gpkg',
          layerId: 'main',
          name: file.name,
        });
        probe.load.parseMs = performance.now() - probe.load.start;
        if (map.hasSource('gpkg')) {
          for (const layer of map.getLayers())
            if (layer.source === 'gpkg') map.removeLayer(layer.id);
          await map.removeSource('gpkg');
        }
        await map.addSource('gpkg', { type: 'vector', data: dataset, format: 'native' });
        const source = map.getSource('gpkg');
        state.source = source;
        state.dataset = dataset;
        probe.dataset = dataset;
        for (const [index, layer] of source.getLayers().entries()) {
          const type =
            layer.geometry_type === 'point'
              ? 'circle'
              : layer.geometry_type === 'polygon'
                ? 'fill'
                : layer.geometry_type === 'polyline'
                  ? 'line'
                  : null;
          if (!type) continue;
          const paint =
            type === 'fill'
              ? { 'fill-color': '#77ad8b', 'fill-opacity': 0.45 }
              : type === 'line'
                ? { 'line-color': '#446bcb', 'line-width': 3 }
                : { 'circle-color': '#dc7a33', 'circle-radius': 6 };
          map.addLayer({
            id: `gpkg-${index}`,
            source: 'gpkg',
            'source-layer': layer.id,
            type,
            paint,
          });
        }
      }
      probe.load.importMs = performance.now() - probe.load.start;
      map.fitBounds(state.source.getBounds());
      await draw();
      await probe.settle();
      probe.load.readyMs = performance.now() - probe.load.start;
      probe.fit = camera();
      probe.ready = true;
      probe.phase = 'idle';
    } catch (error) {
      probe.error = String(error);
    }
  };
  probe.sample = async ({ frames, zoom, label, duration = 1200 }) => {
    const result = { label, zoom, fromZoom: Math.abs(camera().scale / probe.fit.scale) };
    probe.error = null;
    probe.phase = `${label}:navigation`;
    const start = performance.now();
    const currentScale = Math.abs(camera().scale);
    const targetScale = Math.abs(probe.fit.scale) * zoom;
    if (Math.abs(currentScale / targetScale - 1) > 1e-9) {
      const intervals = [];
      let previous = await tick();
      map.flyTo({ ...camera(), scale: targetScale }, duration);
      while (Math.abs(camera().scale / targetScale - 1) > 1e-9) {
        const now = await tick();
        intervals.push(now - previous);
        previous = now;
        if (performance.now() - start > 120000)
          throw Error('Camera did not reach the requested state');
      }
      const elapsedMs = performance.now() - start;
      result.navigation = {
        intervals,
        frameMs: summary(intervals),
        elapsedMs,
        // All callbacks in one rAF batch share a timestamp. A slow final camera
        // render must still count, even when it runs before our callback.
        fps: (intervals.length * 1000) / elapsedMs,
        rafFps: (intervals.length * 1000) / intervals.reduce((a, b) => a + b, 0),
      };
    }
    result.settleAfterAnimationMs = await probe.settle();
    result.transitionMs = performance.now() - start;
    result.transitionStats = probe.phaseStats[probe.phase] ?? null;
    result.zoomObserved = Math.abs(camera().scale / probe.fit.scale);
    if (Math.abs(result.zoomObserved / zoom - 1) > 1e-6)
      throw new Error(`Zoom mismatch: ${result.zoomObserved} vs ${zoom}`);

    probe.phase = `${label}:warmup`;
    for (let i = 0; i < 8; i++) {
      await draw();
    }
    await probe.settle();
    probe.phase = `${label}:redraw`;
    const times = [],
      intervals = [];
    const before = render.stats();
    let previous = await tick();
    const redrawStarted = performance.now();
    for (let i = 0; i < frames; i++) {
      const submitted = await draw();
      times.push(submitted.cpuSubmitMs);
      const now = performance.now();
      intervals.push(now - previous);
      previous = now;
    }
    const completionProbeMs = await render.probeCompletion();
    const after = render.stats();
    const completionMs = performance.now() - redrawStarted;
    result.redraw = {
      cpuMs: summary(times),
      frameMs: summary(intervals),
      times,
      intervals,
      fps: (frames * 1000) / intervals.reduce((a, b) => a + b, 0),
      completionMs,
      completionProbeMs,
      requestedRedraws: frames,
      gpuSubmissions: gpu ? after.frames - before.frames : null,
      gpuSubmissionsPerSecond: gpu ? ((after.frames - before.frames) * 1000) / completionMs : null,
      completionFps: (frames * 1000) / completionMs,
      drawCallsPerFrame:
        after.drawCalls === undefined ? null : (after.drawCalls - before.drawCalls) / frames,
      uploadedBytes:
        after.uploadedBytes === undefined ? null : after.uploadedBytes - before.uploadedBytes,
      incompleteFrames: probe.phaseStats[probe.phase]?.partial ?? 0,
      longTasks: probe.longTasks.filter((task) => task.phase === probe.phase),
    };
    result.state = probe.snapshot();
    probe.phase = `${label}:gpu-timing`;
    probe.gpuDevice = after.memory;
    result.gpu = { timestampSupported: !!after.timestampSupported, milliseconds: [], failures: [] };
    if (after.timestampSupported) {
      render.enableTiming(true);
      try {
        for (let i = 0; i < 8; i++) {
          await draw();
          await render.probeCompletion();
        }
        const stats = render.stats();
        result.gpu.milliseconds = stats.gpuTimings;
        result.gpu.failures = stats.gpuTimingFailures;
        result.gpu.summary = summary(result.gpu.milliseconds);
      } finally {
        render.enableTiming(false);
      }
    }
    probe.phase = 'idle';
    return result;
  };
  // Pixel validation is outside timed samples: readback can synchronize/stall the GPU.
  probe.pixels = async () => {
    await draw();
    const bitmap = await createImageBitmap(
      map.getContainer().querySelector('canvas[data-renderer]'),
    );
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let nonTransparent = 0;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) nonTransparent++;
    return { nonTransparent, totalPixels: pixels.length / 4 };
  };
};
