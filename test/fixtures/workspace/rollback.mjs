import { elevationGrid } from './elevation-grid.mjs';

const sourceId = 'survey';
const points = {
  type: 'FeatureCollection',
  features: ['南区', '北区'].map((name, index) => ({
    type: 'Feature',
    properties: { code: 'S' + index, name, height: 240 + index },
    geometry: { type: 'Point', coordinates: [110 + index, 30 + index] },
  })),
};
const host = document.querySelector('#map');
function same(actual, expected, description) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(description + ' ' + JSON.stringify({ actual, expected }));
  }
}

async function legacy(original) {
  const { Emap, TopologySource } = await import('/before/emap.mjs');
  const map = await Emap.create({ preset: 'headless' });
  try {
    if (original) {
      const restored = await map.loadSnapshot(new Blob([new Uint8Array(original)]));
      same(restored, [sourceId], 'Restored sources');
    } else {
      const bytes = new TextEncoder().encode(JSON.stringify(points));
      await map.addSource(
        sourceId,
        await TopologySource.fromBytes(sourceId, bytes, { filename: 'survey.geojson' }),
      );
    }
    const source = map.getSource(sourceId);
    const [layer] = source.getLayers();
    const rows = points.features.map(
      (_, id) => map.features.get({ source: sourceId, layer: layer.id, id }).properties,
    );
    same(
      rows,
      points.features.map((f) => f.properties),
      'Original attributes',
    );
    const { xmin, ymin, xmax, ymax } = source.getExtent();
    const proof = {
      name: layer.name,
      id: layer.id,
      rows,
      bounds: [xmin, ymin, xmax, ymax],
      coordinates: rows.map(
        (_, id) => map.features.get({ source: sourceId, layer: layer.id, id }).geometry[0],
      ),
    };
    same(
      proof.coordinates,
      points.features.map((f) => f.geometry.coordinates),
      'Original positions',
    );
    same(proof.bounds, [110, 30, 111, 31], 'Original extent');
    const backup = original
      ? undefined
      : Array.from(new Uint8Array(await (await map.exportSnapshot()).arrayBuffer()));
    return { proof, backup };
  } finally {
    await map.dispose();
  }
}

async function candidate(original) {
  const { createWorkspace, editorPreset, createEditor } = await import('/after/emap.mjs');
  const { archivePlugin, snapshotPlugin, mapSnapshotPlugin, MemoryAssetStore } = await import(
    '/after/emap-persistence.mjs'
  );
  const assets = new MemoryAssetStore();
  const open = () =>
    createWorkspace({ preset: editorPreset, assets, plugins: [archivePlugin, snapshotPlugin] });
  const mount = (workspace) =>
    createEditor({
      workspace,
      container: host,
      renderer: 'canvas2d',
      plugins: [mapSnapshotPlugin],
    });
  const workspace = await open();
  let data, view, ref;
  try {
    await workspace.addSource(sourceId, {
      type: 'vector',
      format: 'msx',
      data: new Uint8Array(original),
      options: { idField: 'code' },
    });
    const layer = { sourceId, dataLayerId: workspace.getSource(sourceId).getLayers()[0].id };
    const rows = workspace.features.page(layer).items;
    same(
      rows.map((row) => row.properties),
      points.features.map((f) => f.properties),
      'Imported attributes',
    );
    ref = rows[0].feature;
    same(ref.featureId, 'S0', 'Stable feature ID');
    same(
      workspace.features.get(ref, { geometry: true }).geometry,
      points.features[0].geometry,
      'Imported location',
    );
    await workspace.history.clear();
    await workspace.attributes.update(ref, { height: 321 });
    const revision = workspace.mutation.snapshot(layer);
    const tx = workspace.mutation.begin();
    await tx.stage({ type: 'attribute.update', target: ref, set: { height: 999 } });
    same(tx.getProperties(ref).height, 999, 'Staged attribute');
    tx.rollback();
    same(workspace.mutation.snapshot(layer), revision, 'Cancelled version');
    same(workspace.getProperties(ref).height, 321, 'Cancelled attribute');
    same(await workspace.history.undoAsync(), true, 'Undo');
    same(workspace.getProperties(ref).height, 240, 'Original attribute after undo');
    same(await workspace.history.redoAsync(), true, 'Redo');
    same(workspace.getProperties(ref).height, 321, 'Edited attribute after redo');
    const map = await mount(workspace);
    try {
      map.addLayer({
        id: 'places',
        type: 'circle',
        source: sourceId,
        'source-layer': layer.dataLayerId,
        paint: { 'circle-color': '#2563eb', 'circle-radius': 10 },
      });
      map.setExtent([109, 29, 112, 32]);
      data = JSON.parse(JSON.stringify(await workspace.snapshot.capture()));
      view = JSON.parse(JSON.stringify(await map.snapshot.capture()));
    } finally {
      await map.dispose();
    }
  } finally {
    await workspace.dispose();
  }
  const restored = await open();
  try {
    await restored.snapshot.restore(data);
    const map = await mount(restored);
    try {
      await map.snapshot.restore(view);
      same(restored.getProperties(ref).height, 321, 'Edited attribute on reopen');
      await new Promise(requestAnimationFrame);
      same(
        map.queryFeatures(map.project(110, 30)).map((hit) => hit.feature.featureId),
        ['S0'],
        'Restored pick',
      );
      same(map.getLayer('places').paint['circle-color'], '#2563eb', 'Restored paint');
      return {
        open: true,
        cancelled: true,
        undo: true,
        redo: true,
        editedHeight: 321,
        layer: map.getLayer('places').id,
        featureId: ref.featureId,
        workspaceSchema: data.version,
        viewSchema: view.version,
      };
    } finally {
      await map.dispose();
    }
  } finally {
    await restored.dispose();
  }
}

async function raster() {
  const { createWorkspace, editorPreset, CRSDefinitions, rasterPlugin, connectionPlugin } = await import('/after/emap.mjs');
  const { persistencePlugin } = await import('/after/emap-persistence.mjs');
  const workspace = await createWorkspace({
    preset: editorPreset,
    crs: CRSDefinitions.CGCS2000,
    plugins: [connectionPlugin, rasterPlugin, persistencePlugin],
  });
  try {
    elevationGrid().register(workspace);
    await workspace.addSource('grid', {
      type: 'raster',
      resources: [{ connectionId: 'imagery', resourceId: 'dem', mode: 'linked' }],
    });
    const info = workspace.rasters.describe('grid');
    same(info.readOnly, true, 'Read-only raster');
    await workspace.history.clear();
    const version = workspace.sources.getVersion('grid');
    const read = async () =>
      Array.from(
        (
          await workspace.rasters.readWindow('grid', {
            level: 0,
            window: [0, 0, 2, 1],
            samples: [0],
          })
        ).data[0],
      );
    const samples = await read();
    same(samples, [0, 7], 'Read-only samples');
    const rejected = async (action) => {
      try {
        await action();
      } catch (error) {
        same(error.code, 'READ_ONLY_DATASET', 'Read-only rejection');
        return error.code;
      }
      throw new Error('A raster write unexpectedly succeeded');
    };
    const edit = await rejected(() =>
      workspace.mutation.apply({
        base: [],
        changes: [{ type: 'layer.delete', target: { sourceId: 'grid', dataLayerId: info.id } }],
      }),
    );
    const save = await rejected(() => workspace.persistence.save('grid'));
    same(await read(), samples, 'Unmodified samples');
    same(workspace.sources.isCurrent(version), true, 'Unmodified raster version');
    same(workspace.history.canUndo(), false, 'No effects on history');
    return { edit, save, samples };
  } finally {
    await workspace.dispose();
  }
}

async function stage(name, backup) {
  const frame = document.createElement('iframe');
  frame.width = '960';
  frame.height = '640';
  try {
    await new Promise((resolve, reject) => {
      frame.onload = resolve;
      frame.onerror = reject;
      frame.src = '/rollback?stage=' + name;
      host.append(frame);
    });
    const result = await frame.contentWindow.exercise(backup);
    same(frame.contentDocument.querySelectorAll('canvas').length, 0, 'Remaining canvases');
    return structuredClone(result);
  } finally {
    frame.remove();
  }
}

async function digest(bytes) {
  const hash = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, '0')).join('');
}

async function rehearse() {
  const { proof, backup } = await stage('baseline');
  const original = await digest(backup);
  const edited = await stage('candidate', backup);
  const readOnly = await stage('raster');
  const rollback = await stage('rollback', backup);
  same(rollback.proof, proof, 'Recovered project');
  same(await digest(backup), original, 'Backup checksum');
  return {
    ok: true,
    bytes: backup.length,
    sha256: original,
    proof,
    edited,
    readOnly,
    restored: rollback.proof,
  };
}

const phase = new URLSearchParams(location.search).get('stage');
if (phase) {
  window.exercise = phase === 'candidate' ? candidate : phase === 'raster' ? raster : legacy;
} else {
  const output = document.querySelector('#result');
  try {
    window.rollback = await rehearse();
  } catch (error) {
    window.rollback = { ok: false, error: error.stack || String(error) };
  }
  host.remove();
  output.textContent = JSON.stringify(window.rollback, null, 2);
}
