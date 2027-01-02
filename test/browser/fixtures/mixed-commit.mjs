export async function observeMixedCommit(renderer) {
  const { createWorkspace, createEditor, createViewer, editorPreset, CRSDefinitions } = window.emap;
  const workspace = await createWorkspace({ preset: editorPreset, crs: CRSDefinitions.CGCS2000 });
  const root = document.createElement('main');
  document.body.replaceChildren(root);
  const maps = [];
  const errors = [];
  const ids = ['degrees', 'meters'];
  const crs = [CRSDefinitions.CGCS2000, CRSDefinitions.WebMercator];
  // The four probes, in both coordinate systems, are independent of the render transform.
  const degrees = [
    [100, 30],
    [102, 30],
    [100, 32],
    [102, 32],
  ];
  const meters = [
    [11131949.079, 3503549.844],
    [11354588.061, 3503549.844],
    [11131949.079, 3763310.627],
    [11354588.061, 3763310.627],
  ];
  const probes = [degrees, meters];
  const commits = [];
  const frames = [];
  try {
    await workspace.addSources(
      ids.map((id, i) => ({
        id,
        type: 'vector',
        sourceCrs: crs[i],
        preserveCrs: true,
        data: {
          type: 'Feature',
          id,
          properties: {},
          geometry: { type: 'Point', coordinates: probes[i][i] },
        },
      })),
    );
    const refs = ids.map((id) => ({
      sourceId: id,
      dataLayerId: workspace.getSource(id).getLayers()[0].id,
      featureId: id,
    }));
    for (const create of [createEditor, createViewer]) {
      const container = document.createElement('div');
      container.style.cssText = 'position:relative;width:400px;height:300px';
      root.append(container);
      const map = await create({
        workspace,
        renderer,
        container,
        pixelRatio: 1,
        autoResize: false,
      });
      const probesHere = probes[maps.length];
      map.on('commit', () => {
        if (probesHere.some((p) => map.queryRenderedFeatures(map.project(...p), 0).length))
          errors.push('Picked an obsolete frame during commit');
      });
      maps.push(map);
      map.on('error', ({ error }) => errors.push(error.message));
      for (const id of ids)
        map.addLayer({
          id,
          type: 'circle',
          source: id,
          paint: { 'circle-radius': 7, 'circle-color': '#ff251c' },
        });
    }
    await maps[1].setDisplayCRS('EPSG:3857');
    maps[0].jumpTo({ center: [101, 31], scale: 80 });
    maps[1].jumpTo({ center: [11243268.57, 3632749.143], scale: 0.00065 });
    const capture = async () => {
      const pixels = await Promise.all(
        maps.map(async (map, i) => {
          const deadline = performance.now() + 6000;
          while (map.rendering.stats().pending) {
            if (performance.now() >= deadline) throw new Error('A display did not settle');
            await new Promise(requestAnimationFrame);
          }
          await map.rendering.probeCompletion();
          const canvas = map.getContainer().querySelector('canvas[data-renderer]');
          const buffer = await readCanvasPixels(canvas);
          return probes[i].map((point) => {
            const px = map.project(...point);
            const offset = (Math.round(px[1]) * canvas.width + Math.round(px[0])) * 4;
            const red = buffer[offset] > 220 && buffer[offset + 1] < 80 && buffer[offset + 3] > 200;
            const hits = map.queryRenderedFeatures(px, 0).map(({ feature }) => feature.featureId);
            return { red, hits };
          });
        }),
      );
      const scan = [0, 1, 2, 3].map((p) =>
        ids.filter((_, i) => {
          const { coordinates } = workspace.features.get(refs[i], { geometry: true }).geometry;
          return probes[i][p].every((value, k) => Math.abs(coordinates[k] - value) < 1e-6);
        }),
      );
      frames.push({ pixels, scan });
    };
    await workspace.history.clear();
    workspace.on('commit', ({ origin, impact }) => {
      commits.push({
        origin,
        extents: impact.datasets
          .map(({ before, after }) => [
            before.crs.coordinateSystem,
            before.bounds,
            after.crs.coordinateSystem,
            after.bounds,
          ])
          .sort(),
      });
    });
    await capture();
    await workspace.mutation.transaction(async (tx) => {
      for (const [i, ref] of refs.entries())
        await tx.stage({
          type: 'vertex.move',
          target: workspace.topology.point(ref, 0),
          coordinate: probes[i][i + 2],
        });
    });
    await capture();
    await workspace.history.undoAsync();
    await capture();
    await workspace.history.redoAsync();
    await capture();
  } finally {
    for (const map of maps) await map.dispose();
    await workspace.dispose();
  }
  return { renderer, frames, commits, errors, canvases: root.querySelectorAll('canvas').length };
}
