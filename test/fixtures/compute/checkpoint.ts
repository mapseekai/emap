import { DatasetCheckpoint, privateFiles } from '../../../src/engine/compute/checkpoint';
import { stageGeoJSON } from '../../../src/engine/data/geojson';
import type { VectorDataset } from '../../../src/domain/data/dataset';

/** Exercises the browser's own OPFS and removes only this run's private directory. */
export async function checkPrivateRecovery() {
  const root = await navigator.storage.getDirectory();
  const name = 'emap-checkpoint-test-' + crypto.randomUUID();
  const directory = await root.getDirectoryHandle(name, { create: true });
  try {
    const files = privateFiles(directory);
    const { layers, arcs } = stageGeoJSON(
      {
        type: 'FeatureCollection',
        features: Array.from({ length: 8193 }, (_, i) => ({
          type: 'Feature',
          id: 'site-' + i,
          properties: { score: i },
          geometry: { type: 'Point', coordinates: [i, -i] },
        })),
      },
      { sourceId: 'sites', layerId: 's', name: 'Sites' },
    );
    const source: VectorDataset = {
      kind: 'vector',
      name: 'Sites',
      id: 'sites',
      info: {},
      layers,
      arcs,
    };
    const store = new DatasetCheckpoint(files);
    await store.save(source, 1, 'sites-1');
    const faults = [];
    for (const fault of ['quota', 'truncate', 'disconnect']) {
      const faulty = new DatasetCheckpoint({
        ...files,
        async write(key, bytes) {
          if (fault === 'quota') throw new DOMException('Quota', 'QuotaExceededError');
          if (fault === 'disconnect' && key === 'current') throw new Error('Writer disconnected');
          await files.write(key, fault === 'truncate' ? bytes.slice(0, -1) : bytes);
        },
      });
      let failed = false;
      try {
        await faulty.save({ ...source, name: 'interrupted' }, 2, 'sites-2');
      } catch {
        failed = true;
      }
      if (!failed) throw new Error('Failed write was published');
      const recovered = await store.recover(1, async () => undefined);
      if (
        recovered.dataset.name !== source.name ||
        recovered.dataset.layers[0]!.featureIds[8192] !== 'site-8192'
      )
        throw new Error('Invalid restored data');
      faults.push(fault);
    }
    const recovered = await store.recover(2, async (dataset, revision) => ({
      ...dataset,
      name: 'confirmed-' + revision,
    }));
    return {
      features: recovered.dataset.layers[0]!.featureIds.length,
      checkpoint: recovered.checkpointRevision,
      recovered: recovered.revision,
      name: recovered.dataset.name,
      faults,
    };
  } finally {
    await root.removeEntry(name, { recursive: true });
  }
}
