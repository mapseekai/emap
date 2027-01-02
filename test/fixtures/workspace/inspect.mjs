// Optional diagnostics for the 100k grid. This module never handles or synthesizes user input.
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
const now = () => performance.now();
const rows = [49799, 49800, 50199, 50200];

function processCounters() {
  const manager = globalThis.emapBenchStats;
  if (!manager) return null;
  const result = {};
  for (const name of ['GPU Resource Counts', 'GPU Time and Memory']) {
    const group = manager.getStats(name);
    for (const [key, stat] of Object.entries(group.stats)) {
      if (key.endsWith(' Active') || key.endsWith(' Memory')) result[key] = stat.count;
    }
  }
  return result;
}

async function legacyCompletion(gpu) {
  const probe = gpu?.probeCompletion();
  if (!probe) return;
  const start = now();
  try {
    while (now() - start < 5000) {
      const status = probe.poll();
      if (status === 'complete') return now() - start;
      if (status === 'unavailable') return;
      await frame();
    }
  } finally {
    probe.dispose();
  }
}

export function watchEditor({ map, host, old, renderer, inspectPixels, observeGpu, errors }) {
  const sourceId = 'parcels';
  const source = map.getSource(sourceId);
  const dataLayerId = source.getLayers()[0].id;
  const painter = old ? map.ctx.render._painter : undefined;
  const gpu = painter?.gpu;
  const rendering = old ? undefined : map.rendering;
  const events = [];
  const moves = [];
  const inputs = new AbortController();
  let hover,
    down,
    up,
    presented,
    downTime,
    downSyncMs,
    downFrameMs,
    releaseTime,
    releaseSyncMs,
    firstCommit,
    active = false;
  const revision = () => (old ? undefined : map.sources.getVersion(sourceId).contentRevision);
  const preview = () => (old ? map.vertexEdit._dragging : map.editing.previewing);
  if (old) map.vertexEdit.setOptions({ snapToVertex: false, snapToEdge: false });
  else {
    map.editing.setSnapping(undefined);
    map.on('commit', (event) => {
      firstCommit ??= now();
      events.push({
        origin: event.origin,
        revision: revision(),
        owners: event.impact.features.length,
      });
    });
  }
  const record = (type, fn) =>
    document.addEventListener(type, fn, { capture: true, signal: inputs.signal });
  const within = (e) => host.contains(e.target);
  record('pointerdown', (e) => {
    if (!within(e)) return;
    downTime = now();
    active = true;
    down = [e.clientX, e.clientY];
    requestAnimationFrame(() => {
      downFrameMs = now() - downTime;
    });
  });
  window.addEventListener(
    'mousedown',
    () => {
      if (active) downSyncMs = now() - downTime;
    },
    { signal: inputs.signal },
  );
  window.addEventListener(
    'mouseup',
    () => {
      if (releaseTime !== undefined) releaseSyncMs = now() - releaseTime;
    },
    { signal: inputs.signal },
  );
  window.addEventListener(
    'mousemove',
    () => {
      const move = active ? moves.at(-1) : hover;
      if (move && move.syncMs === undefined) move.syncMs = now() - move.start;
    },
    { signal: inputs.signal },
  );
  record('pointermove', (e) => {
    const start = now();
    if (!active) {
      if (!hover && !down && within(e)) {
        hover = { x: e.clientX, y: e.clientY, start };
        requestAnimationFrame(() => {
          hover.frameMs = now() - start;
        });
      }
      return;
    }
    const move = { x: e.clientX, y: e.clientY, start, time: start - downTime };
    moves.push(move);
    // A second rAF also accounts for paints scheduled by the map's own input handler.
    requestAnimationFrame(() => {
      move.frameMs = now() - start;
      move.preview = preview();
      move.version = revision();
      requestAnimationFrame(() => {
        move.nextMs = now() - start;
      });
    });
  });
  record('pointerup', (e) => {
    if (!active) return;
    releaseTime = now();
    up = [e.clientX, e.clientY];
    active = false;
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        presented = now();
      }),
    );
  });
  function coordinates() {
    return rows.map((featureId) => {
      let points;
      if (old) {
        const shape = map.features.get({
          source: sourceId,
          layer: dataLayerId,
          id: featureId,
        }).geometry;
        const iterator = source.getDataset().arcs.getShapeIter(shape[0]);
        points = [];
        while (iterator.hasNext()) points.push([iterator.x, iterator.y]);
      } else {
        const geometry = map.features.get(
          { sourceId, dataLayerId, featureId },
          { geometry: true, fields: [] },
        ).geometry;
        points =
          geometry.type === 'MultiPolygon' ? geometry.coordinates[0][0] : geometry.coordinates[0];
      }
      return points.reduce((a, b) => (Math.hypot(...a) < Math.hypot(...b) ? a : b));
    });
  }
  function stats() {
    const s = old ? painter?.stats : rendering.stats();
    if (!s) return {};
    const summary = {};
    for (const [key, value] of Object.entries(s)) {
      if (typeof value === 'number' || typeof value === 'boolean' || key === 'memory')
        summary[key] = value;
    }
    const timed = old ? gpu : s;
    return {
      ...summary,
      timestamps: timed?.timestampSupported,
      gpuMs: timed?.gpuTimings?.slice(),
      gpuErrors: timed?.gpuTimingFailures?.slice(),
      counters: processCounters(),
    };
  }
  function state() {
    return {
      coords: coordinates(),
      revision: revision(),
      preview: preview(),
      events: [...events],
      hover,
      down,
      up,
      downSyncMs,
      downFrameMs,
      releaseSyncMs,
      moveCount: moves.length,
      upToCommitMs: firstCommit - releaseTime,
      upToSecondFrameMs: presented - releaseTime,
      stats: stats(),
      errors: [...errors],
    };
  }
  function render() {
    return new Promise((resolve, reject) => {
      if (old) {
        requestAnimationFrame(() => {
          const start = now();
          try {
            if (gpu) {
              const before = painter.stats.frames;
              // Legacy full redraws skip identical presentations. Invalidate only this presentation,
              // preserving resident geometry and the viewport. Navigation rejects viewport-clipped polygons.
              painter.lastPresentation = null;
              map.render();
              if (painter.stats.frames !== before + 1)
                throw Error('Expected one resident GPU frame');
            } else map.render();
            resolve(now() - start);
          } catch (error) {
            reject(error);
          }
        });
      } else {
        map.once('render', () => resolve(rendering.stats().cpuSubmitMs));
        rendering.requestRender();
      }
    });
  }
  async function timed(frames = 18) {
    const target = old ? gpu : rendering;
    const cpuMs = [],
      completionMs = [],
      intervals = [];
    await frame();
    let last = now();
    target?.enableTiming(true);
    try {
      for (let i = 0; i < frames; i++) {
        const duration = await render();
        cpuMs.push(duration);
        const t = now();
        intervals.push(t - last);
        last = t;
        const latency = await (old ? legacyCompletion(gpu) : rendering.probeCompletion());
        completionMs.push(latency ?? null);
      }
      await frame();
      await frame();
      return { cpuMs, completionMs, intervals, stats: stats() };
    } finally {
      target?.enableTiming(false);
    }
  }
  async function pixels(recover = false) {
    const sample = {};
    const prior = host.querySelector('canvas');
    const stop = observeGpu(sample, now());
    try {
      if (recover) await rendering.recoverDevice();
      await render();
      sample.colored ||= inspectPixels();
      const hits = map.queryFeatures(map.project(0.08, 0.08));
      return {
        colored: sample.colored,
        changedDevice: prior !== host.querySelector('canvas'),
        picks: hits.map((hit) => (old ? hit.properties.seq : map.getProperties(hit.feature).seq)),
        stats: stats(),
      };
    } finally {
      stop();
    }
  }
  async function dispose() {
    inputs.abort();
    await map.dispose();
    await frame();
    await frame();
    return {
      canvases: host.querySelectorAll('canvas').length,
      counters: processCounters(),
      errors: [...errors],
    };
  }
  return { state, stats, timed, pixels, moves, dispose, settled: () => presented !== undefined };
}
