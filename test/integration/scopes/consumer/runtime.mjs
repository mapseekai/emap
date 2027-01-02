import assert from 'node:assert/strict';
import { lengthPlugin } from '@fixture/geo-tools';
import { createWorkspace } from '@mapseekai/emap/presets/headless';
import { analysisPreset } from '@mapseekai/emap/analysis';

const workspace = await createWorkspace({ preset: analysisPreset });
try {
  await workspace.addSource('roads', {
    type: 'vector',
    data: {
      type: 'Feature',
      id: 'road',
      geometry: { type: 'Point', coordinates: [0, 0] },
      properties: { meters: 15 },
    },
  });
  const operations = workspace.operations;
  const name = 'geo.length';
  assert.equal(operations.get(name), undefined);
  const plugin = lengthPlugin((sourceId, signal) => {
    signal.throwIfAborted();
    const layer = workspace.getSource(sourceId).getLayers()[0];
    return workspace.getProperties({ sourceId, dataLayerId: layer.id, featureId: 'road' }).meters;
  });
  for (let i = 0; i < 2; i++) {
    const registration = workspace.use(plugin);
    await registration.ready;
    try {
      const input = { source: 'roads' };
      const task = operations.submit({ id: name, input });
      assert.deepEqual(await task.result, { meters: 15 });
      assert.equal(task.state, 'completed');
      await assert.rejects(operations.runDynamic(name, { source: 1 }));
    } finally {
      await registration.dispose();
    }
    assert.equal(operations.get(name), undefined);
    await assert.rejects(operations.run(name, { source: 'roads' }));
  }
  console.log(
    'A separately compiled operation plugin registered, executed, unloaded and reinstalled through the published SDK.',
  );
} finally {
  await workspace.dispose();
}
