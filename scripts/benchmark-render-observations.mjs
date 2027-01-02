// Runs in the example page. All observations come from map events and the rendering service.
export function installRenderObservations(map) {
  const rendering = map.rendering;
  const errors = [];
  let interacting = false;
  map.on('error', (event) => errors.push(String(event.error)));
  map.on('interactionstart', () => {
    interacting = true;
  });
  map.on('interactionend', () => {
    interacting = false;
  });
  const frame = () =>
    new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('No render event in 30s')), 30000);
      map.once('render', () => {
        clearTimeout(timeout);
        resolve(rendering.stats());
      });
      rendering.requestRender();
    });
  const snapshot = () => ({
    stats: rendering.stats(),
    camera: map.getCamera(),
    interacting,
    errors: [...errors],
  });
  async function settle() {
    const start = performance.now();
    const before = rendering.stats().frames;
    rendering.requestRender();
    let quiet = 0,
      previous = before;
    while (quiet < 3) {
      await new Promise(requestAnimationFrame);
      if (errors.length) throw new Error(errors.join('\n'));
      const { frames, pending } = rendering.stats();
      quiet =
        frames > before && frames === previous && pending === 0 && !interacting ? quiet + 1 : 0;
      previous = frames;
      if (performance.now() - start > 120000) throw new Error('Render did not settle within 120s');
    }
    const completionProbeMs = await rendering.probeCompletion();
    return {
      ...snapshot(),
      settledMs: performance.now() - start,
      completionProbeMs: completionProbeMs ?? null,
      completionUnavailable:
        completionProbeMs === undefined ? 'CPU renderer or unavailable completion probe' : null,
    };
  }
  async function sample(frames, gpuFrames = 0) {
    const before = rendering.stats(),
      cpuSubmitMs = [];
    for (let i = 0; i < frames; i++) {
      const stats = await frame();
      if (stats.pending || !Number.isFinite(stats.cpuSubmitMs))
        throw new Error('Incomplete CPU submission');
      cpuSubmitMs.push(stats.cpuSubmitMs);
    }
    const after = rendering.stats();
    const gpu = {
      requested: gpuFrames,
      timestampSupported: after.timestampSupported === true,
      completionProbeMs: [],
      samplesMs: [],
      unavailable:
        after.renderer === 'canvas2d'
          ? 'CPU renderer'
          : after.timestampSupported
            ? null
            : 'GPU timestamps unavailable',
      failures: [],
    };
    if (gpuFrames && after.renderer !== 'canvas2d') {
      if (gpu.timestampSupported) rendering.enableTiming(true);
      try {
        for (let i = 0; i < gpuFrames; i++) {
          await frame();
          gpu.completionProbeMs.push((await rendering.probeCompletion()) ?? null);
        }
        const stats = rendering.stats();
        gpu.samplesMs = gpu.timestampSupported ? (stats.gpuTimings ?? []) : [];
        gpu.failures = gpu.timestampSupported ? (stats.gpuTimingFailures ?? []) : [];
        if (gpu.timestampSupported && !gpu.samplesMs.length)
          gpu.unavailable = 'No timestamps resolved during the sample';
      } finally {
        if (gpu.timestampSupported) rendering.enableTiming(false);
      }
    }
    if (errors.length) throw new Error(errors.join('\n'));
    return { before, after, cpuSubmitMs, gpu };
  }
  async function dispose() {
    const lastFrame = snapshot();
    const surfaces = [...map.getContainer().querySelectorAll('canvas[data-renderer]')];
    if (!surfaces.length) throw new Error('Missing renderer surface before disposal');
    await map.dispose();
    return {
      lastFrame,
      attachedSurfaces: surfaces.filter((s) => s.isConnected).length,
      postDisposeStats: null,
      reason: 'Rendering service revoked on disposal',
    };
  }
  window.renderProbe = { map, snapshot, settle, sample, dispose };
}

export async function measureInteraction(input, settle) {
  const start = performance.now();
  await input();
  const dispatched = performance.now();
  const observation = await settle();
  const end = performance.now();
  return { ms: end - start, inputMs: dispatched - start, settleMs: end - dispatched, observation };
}

// Serialized for the example page. Score the first complete frame, then verify it stays current.
export async function measureCanvasRaster() {
  const s = window.geotiffDemo,
    records = [];
  if (s.map.getRenderer() !== 'canvas2d') throw Error('Expected Canvas2D');
  const tick = () => new Promise((r) => requestAnimationFrame(r));
  const diff = (a, b) =>
    Object.fromEntries(
      Object.keys(a ?? {})
        .filter((k) => typeof a[k] === 'number')
        .map((k) => [k, a[k] - (b?.[k] ?? 0)]),
    );
  async function measure(name, action) {
    const before = s.stats(),
      procBefore = s.processing(),
      start = performance.now();
    let done = false,
      failure = null,
      firstTileMs = null,
      metadataMs = null,
      firstCommittedMs = null,
      completeMs = null,
      committedFrames = before.committedFrames,
      stable = 0,
      previous = start;
    const gaps = [];
    Promise.resolve()
      .then(action)
      .then(
        () => (done = true),
        (e) => {
          failure = String(e);
          done = true;
        },
      );
    while (performance.now() - start < 120000) {
      await tick();
      const at = performance.now(),
        t = s.stats();
      gaps.push(at - previous);
      previous = at;
      if (name === 'source-cold-full' && metadataMs === null && s.metadata) metadataMs = at - start;
      if (firstTileMs === null && t.presentedTiles > before.presentedTiles)
        firstTileMs = at - start;
      if (t.committedFrames > before.committedFrames) firstCommittedMs ??= at - start;
      if (t.committedFrames !== committedFrames) {
        committedFrames = t.committedFrames;
        stable = 0;
        completeMs = null;
      }
      if (
        firstCommittedMs !== null &&
        done &&
        !s.loading &&
        !t.interacting &&
        !t.activeReads &&
        !t.queuedReads &&
        !t.pendingFrames
      ) {
        completeMs ??= at - start;
        stable++;
      } else {
        stable = 0;
        completeMs = null;
      }
      if (failure || s.error) throw Error(failure ?? s.error);
      if (stable >= 3) {
        const proc = s.processing(),
          sorted = [...gaps].sort((a, b) => a - b);
        const row = {
          name,
          camera: s.map.getCamera(),
          totalMs: completeMs,
          firstCommittedMs,
          verifiedMs: at - start,
          firstTileMs,
          metadataMs,
          stats: diff(t, before),
          performance: diff(t.performance, before.performance),
          processing: diff(proc, procBefore),
          planning: t.planning,
          levels: proc?.levelActivity,
          finalProcessing: proc,
          frameP95Ms: sorted[Math.floor(sorted.length * 0.95)],
          frameMaxMs: sorted.at(-1),
          finalStats: t,
        };
        records.push(row);
        console.log('RASTER_PHASE', name, Math.round(row.totalMs));
        return;
      }
    }
    throw Error('Raster did not settle: ' + name + ' ' + JSON.stringify(s.stats()));
  }
  await measure('source-cold-full', () => s.load(document.querySelector('#file-input').files[0]));
  const { map } = s,
    { scale, center } = map.getCamera();
  const metadata = s.metadata;
  await measure('zoom-4x', () => map.jumpTo({ center, scale: scale * 4 }));
  await measure('zoom-16x', () => map.jumpTo({ center, scale: scale * 16 }));
  await measure('zoom-128x', () => map.jumpTo({ center, scale: scale * 128 }));
  const beforePan = map.getCenter();
  await measure('pan-native', () => map.easeTo({ offset: [200, -100], duration: 0 }));
  if (map.getCenter().every((value, i) => value === beforePan[i]))
    throw Error('Raster pan did not move the camera');
  await measure('return-full-warm', () => map.jumpTo({ center, scale }));
  await measure('zoom-4x-warm', () => map.jumpTo({ center, scale: scale * 4 }));
  await measure('style-minmax', () => map.raster.setStyle(s.currentId, { stretch: 'minmax' }));
  await measure('resample-bilinear', () =>
    map.raster.setStyle(s.currentId, { resampling: 'bilinear' }),
  );
  await measure('return-full-bilinear', () => map.jumpTo({ center, scale }));
  return {
    metadata: {
      filename: metadata.filename,
      bounds: metadata.bounds,
      levels: metadata.levels.map(({ width, height }) => ({ width, height })),
    },
    scale,
    center,
    records,
    environment: {
      userAgent: navigator.userAgent,
      cores: navigator.hardwareConcurrency,
      dpr: devicePixelRatio,
      viewport: [innerWidth, innerHeight],
    },
  };
}
