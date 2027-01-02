/** Browser probe shared by the release suite and the workspace memory benchmark. */
export async function observeDeviceLoss(renderer) {
  const stats = () => {
    const result = {};
    for (const group of ['GPU Resource Counts', 'GPU Time and Memory']) {
      const counters = globalThis.emapBenchStats?.getStats(group).stats;
      for (const [key, stat] of Object.entries(counters ?? {})) {
        if (key.endsWith(' Active') || key.endsWith(' Memory')) result[key] = stat.count;
      }
    }
    return result;
  };
  const { createWorkspace, createViewer, createEditor, editorPreset } = window.emap;
  const workspace = await createWorkspace({ preset: editorPreset });
  const root = document.createElement('main');
  document.body.append(root);
  const owned = [];
  const errors = [];
  const stages = [];
  const devices = new WeakMap();
  const proto = renderer === 'webgpu' ? GPUCanvasContext.prototype : undefined;
  const configure = proto?.configure;
  if (proto) {
    proto.configure = function (options) {
      const result = configure.call(this, options);
      devices.set(this.canvas, options.device);
      return result;
    };
  }
  const open = async (create, budget) => {
    const host = document.createElement('div');
    host.style.cssText = 'position:relative;width:400px;height:240px';
    root.append(host);
    const map = await create({
      workspace,
      renderer,
      container: host,
      pixelRatio: 1,
      autoResize: false,
      extent: [-2.5, -1.5, 2.5, 1.5],
      gpuMeshBudgetBytes: budget,
    });
    owned.push(map);
    map.on('error', ({ error }) => errors.push(error.message));
    map.addLayer({
      id: 'blocks',
      source: 'districts',
      type: 'fill',
      paint: { 'fill-color': '#bd4321', 'line-color': '#102040', 'line-width': 3 },
    });
    map.addLayer({
      id: 'axis',
      source: 'edge',
      type: 'line',
      paint: { 'line-color': '#0e92a0', 'line-width': 4 },
    });
    const canvas = host.querySelector('canvas[data-renderer]');
    const hit = (x) => map.queryFeatures(map.project(x, 0), 0).map((p) => p.feature.featureId);
    const capture = async () => {
      const next = new Promise((resolve) => map.once('render', resolve));
      map.rendering.requestRender();
      await next;
      await map.rendering.probeCompletion();
      return readCanvasPixels(canvas);
    };
    return { map, host, canvas, capture, hit };
  };
  const point = [0, 0];
  const feature = (id, type, coordinates) => ({
    type: 'Feature',
    id,
    properties: {},
    geometry: { type, coordinates },
  });
  const same = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);
  const record = (name, ...panes) => {
    stages.push({
      name,
      counters: stats(),
      maps: panes.map(({ map }) => {
        const {
          frames,
          pending,
          residentBytes,
          peakResidentBytes,
          initialBytes,
          rangeBytes,
          evictions,
          liveBufferBytes,
          memory,
        } = map.rendering.stats();
        return {
          frames,
          pending,
          residentBytes,
          peakResidentBytes,
          initialBytes,
          rangeBytes,
          evictions,
          liveBufferBytes,
          nominal: memory?.nominalKnownGpuBytes,
        };
      }),
    });
  };
  const result = { renderer, errors, stages };
  try {
    await workspace.addSources([
      {
        id: 'districts',
        type: 'vector',
        data: {
          type: 'FeatureCollection',
          features: [
            feature('A', 'Polygon', [[[-2, -1], [-2, 1], [0, 1], point, [0, -1], [-2, -1]]]),
            feature('B', 'Polygon', [[[0, -1], point, [0, 1], [2, 1], [2, -1], [0, -1]]]),
          ],
        },
      },
      { id: 'edge', type: 'vector', data: feature('C', 'LineString', [[0, -1], point, [0, 1]]) },
    ]);
    await workspace.history.clear();
    const peer = await open(createEditor);
    const subject = await open(createViewer, 1);
    // Only the pre-loss reference waits for the peer's temporary Canvas fallback to retire.
    const deadline = performance.now() + 15000;
    await peer.capture();
    while (peer.map.rendering.stats().geometryPending) {
      if (performance.now() >= deadline) throw new Error('Peer geometry did not settle before loss');
      await peer.capture();
    }
    const [original, reference] = await Promise.all([subject.capture(), peer.capture()]);
    result.initial = [same(original, reference), original.length, subject.hit(0), peer.hit(0)];
    result.painted = original.reduce((n, value, i) => n + Number(i % 4 === 3 && value > 0), 0);
    record('both', subject, peer);
    const before = subject.map.rendering.stats().frames;
    let announced = 0;
    const detach = subject.map.on('render', () => announced++);
    const { canvas } = subject;
    let restored;
    let extension;
    if (renderer === 'webgl2') {
      extension = canvas.getContext('webgl2').getExtension('WEBGL_lose_context');
      if (!extension) throw new Error('WEBGL_lose_context is unavailable');
      const lost = new Promise((resolve) =>
        canvas.addEventListener('webglcontextlost', resolve, { once: true }),
      );
      restored = new Promise((resolve) =>
        canvas.addEventListener('webglcontextrestored', resolve, { once: true }),
      );
      extension.loseContext();
      await lost;
    } else {
      const device = devices.get(canvas);
      if (!device || device === devices.get(peer.canvas))
        throw new Error('Expected independent devices');
      const losing = Promise.withResolvers();
      restored = new Promise((resolve, reject) => {
        const observer = new MutationObserver(() => {
          const { gpuStage } = canvas.dataset;
          if (gpuStage !== 'ready') losing.resolve();
          if (gpuStage === 'ready' || gpuStage === 'recovery-failed') {
            observer.disconnect();
            if (gpuStage === 'ready') resolve();
            else reject(new Error('WebGPU recovery failed'));
          }
        });
        observer.observe(canvas, { attributes: true, attributeFilter: ['data-gpu-stage'] });
      });
      device.destroy();
      await losing.promise;
    }
    result.lost = { hits: subject.hit(0), peer: peer.hit(0) };
    record('lost', subject, peer);
    subject.map.rendering.requestRender();
    if (extension) {
      await new Promise(requestAnimationFrame);
      result.lost.submits = subject.map.rendering.stats().frames - before;
      result.lost.announced = announced;
      result.lost.peerPixels = same(reference, await peer.capture());
      extension.restoreContext();
    }
    await restored;
    detach();
    const [recovered, survivor] = await Promise.all([subject.capture(), peer.capture()]);
    result.recovered = [
      same(recovered, original),
      same(survivor, reference),
      subject.hit(0),
      peer.hit(0),
    ];
    record('recovered', subject, peer);
    const pick = peer.map.editing.nearestVertex(peer.map.project(0, 0));
    if (!pick) throw new Error('No shared midpoint');
    await peer.map.editing.beginVertex(pick);
    peer.map.editing.preview([0.4, 0]);
    await peer.map.editing.finish();
    const [moved, mirrored] = await Promise.all([subject.capture(), peer.capture()]);
    result.edited = [
      same(moved, mirrored),
      !same(moved, original),
      subject.hit(0.4),
      peer.hit(0.4),
      subject.hit(0),
    ];
    record('moved', subject, peer);
    await subject.map.dispose();
    result.retired = [subject.host.querySelectorAll('canvas').length, canvas.width, canvas.height];
    record('one', peer);
    result.undo =
      (await peer.map.undoAsync()) &&
      same(await peer.capture(), reference) &&
      peer.hit(0).includes('C');
    result.redo =
      (await peer.map.redoAsync()) &&
      same(await peer.capture(), mirrored) &&
      peer.hit(0.4).includes('C');
    record('replayed', peer);
  } finally {
    if (proto) proto.configure = configure;
    for (const map of owned.reverse()) await map.dispose();
    await workspace.dispose();
    result.closed = root.querySelectorAll('canvas').length;
    root.remove();
    record('none');
  }
  return result;
}
