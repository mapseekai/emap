import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createWorkspace } from '@mapseekai/emap/presets/headless';
import { editorPreset } from '@mapseekai/emap/presets/editor';

const handles = [];
const hosts = [];
const rows = 50000;
const data = new TextEncoder().encode(
  JSON.stringify({
    type: 'FeatureCollection',
    features: Array.from({ length: rows }, (_, id) => ({
      type: 'Feature',
      id,
      properties: { n: id },
      geometry: { type: 'Point', coordinates: [id % 256, Math.floor(id / 256)] },
    })),
  }),
);

async function exercise(mode, retain) {
  const policy = { allowed: true };
  const workspace = await createWorkspace({
    preset: editorPreset,
    authorize: () => policy.allowed,
  });
  try {
    await workspace.addSource('stations', { type: 'vector', format: 'geojson', data });
    const target = {
      sourceId: 'stations',
      dataLayerId: workspace.getSource('stations').getLayers()[0].id,
      featureId: 40,
    };
    const update = async (tx) => {
      if (retain) {
        hosts.push(new WeakRef(workspace), new WeakRef(policy));
        handles.push(tx);
      }
      await tx.stage({ type: 'attribute.update', target, set: { n: -1 } });
      assert.equal(tx.getProperties(target).n, -1);
      assert.equal(workspace.getProperties(target).n, 40);
    };
    if (mode === 'callback') {
      await workspace.mutation.transaction(update);
    } else {
      const tx = workspace.mutation.begin();
      await update(tx);
      if (mode === 'rollback') tx.rollback();
      if (mode === 'commit') await tx.commit();
    }
    assert.equal(
      workspace.getProperties(target).n,
      mode === 'commit' || mode === 'callback' ? -1 : 40,
    );
  } finally {
    await workspace.dispose();
  }
}

// Weak references stay live until the end of the current turn.
async function collect() {
  for (let round = 0; round < 6; round++) {
    await setImmediate();
    global.gc();
  }
  return process.memoryUsage().arrayBuffers;
}

for (const mode of ['rollback', 'commit', 'dispose', 'callback']) await exercise(mode, false);
const baseline = await collect();
for (const mode of ['rollback', 'commit', 'dispose', 'callback']) {
  for (let i = 0; i < 3; i++) await exercise(mode, true);
}
const retained = (await collect()) - baseline;
assert.equal(handles.length, 12);
assert.equal(
  hosts.filter((ref) => ref.deref() !== undefined).length,
  0,
  'Closed transaction retained its host',
);
assert.ok(
  retained < rows * Float64Array.BYTES_PER_ELEMENT,
  'Closed transaction retained a coordinate column',
);
for (const handle of handles) await assert.rejects(handle.commit());
console.log(
  'Retained closed transactions',
  JSON.stringify({ handles: handles.length, rows, retainedArrayBytes: retained }),
);
