import { rasterPlugin, connectionPlugin } from '@mapseekai/emap/presets/headless';
import { expect, it, vi } from 'vitest';
import { createCRSService, createWorkspace, editorPreset, type Workspace } from '@mapseekai/emap';
import type { Dataset, VectorDataset } from '@mapseekai/emap/contracts';
import { readVector, writeVector } from '@mapseekai/emap/data';
import { persistencePlugin } from '@mapseekai/emap/persistence';
import { areas, elevationGrid } from '../fixtures/workspace/shared-project';
import { serviceContract } from './service';

async function memoryRaster() {
  const workspace = await createWorkspace({
    preset: editorPreset,
    plugins: [rasterPlugin, connectionPlugin, persistencePlugin],
    crs: 'EPSG:4490',
  });
  const { register, pixels } = elevationGrid(null);
  register(workspace);
  await workspace.addSource('grid', {
    type: 'raster',
    resources: [{ connectionId: 'imagery', resourceId: 'dem', mode: 'linked' }],
  });
  return { api: { workspace, pixels }, dispose: () => workspace.dispose() };
}

type ImageFixture = { workspace: Workspace; pixels: Uint8Array };
async function checkWindows(
  { workspace, pixels }: ImageFixture,
  read = workspace.rasters.readWindow,
) {
  const descriptor: Dataset = workspace.rasters.describe('grid');
  expect(descriptor).toMatchObject({ kind: 'raster', readOnly: true });
  const query = { level: 0, window: [0, 0, 2, 1] as const, samples: [0] };
  const samples = (await read('grid', query)).data[0];
  samples[1] = 9;
  expect(pixels).toEqual(Uint8Array.of(0, 7));
  expect((await read('grid', query)).data[0]).toEqual(pixels);
}

serviceContract<ImageFixture>('Memory-hosted raster', memoryRaster, [
  {
    support: 'required',
    name: 'detached samples and immutable descriptor',
    run: checkWindows,
  },
  {
    support: 'unsupported',
    name: 'persistence and mutation reject writes without commits or history',
    async run({ workspace }) {
      const descriptor = workspace.rasters.describe('grid');
      const commits = vi.fn();
      workspace.on('commit', commits);
      await workspace.history.clear();
      await expect(workspace.persistence.save('grid')).rejects.toMatchObject({
        code: 'READ_ONLY_DATASET',
      });
      await expect(
        workspace.mutation.apply({
          base: [],
          changes: [
            { type: 'layer.delete', target: { sourceId: 'grid', dataLayerId: descriptor.id } },
          ],
        }),
      ).rejects.toMatchObject({ code: 'READ_ONLY_DATASET' });
      expect(commits).not.toHaveBeenCalled();
      expect(workspace.history.canUndo()).toBe(false);
      expect(workspace.rasters.describe('grid')).toEqual(descriptor);
    },
  },
]);

async function exchangeFixture(read: typeof readVector) {
  const district = areas();
  if (!('data' in district)) throw new Error('Expected inline vector data');
  const shared: Dataset = await read(district.data, { id: 'districts', crs: 'EPSG:4490' });
  const empty = await read(
    { type: 'FeatureCollection', features: [] },
    { id: 'empty', crs: 'EPSG:4490' },
  );
  return { api: { shared, empty }, dispose: async () => {} };
}

serviceContract<{ shared: VectorDataset; empty: VectorDataset }>(
  'GeoJSON exchange',
  () => exchangeFixture(readVector),
  [
    {
      support: 'required',
      name: 'preserves oriented common arcs, row order, empty geometry and CRS',
      run({ shared, empty }) {
        expect(shared.kind).toBe('vector');
        const layer = shared.layers[0];
        if (layer.geometry_type !== 'polygon') throw new Error('Expected polygons');
        const selected = layer.shapes.arcIds;
        expect(selected.some((id) => selected.includes(~id))).toBe(true);
        expect(layer.data?.getRecords().map((row) => row.name)).toEqual(['West', 'East']);
        expect(layer.featureIds).toEqual(['A', 'B']);
        expect(empty.layers[0].featureIds).toHaveLength(0);
        const crs = createCRSService();
        const definition = shared.info.crs!;
        expect(crs.equals(crs.parse(JSON.parse(JSON.stringify(definition))), definition)).toBe(
          true,
        );
      },
    },
    {
      support: 'optional',
      name: 'preserves field type and row alignment through lossless native exchange',
      async run({ shared }) {
        const [file] = await writeVector(shared, { format: 'msx' });
        const native = await readVector(new File([new Uint8Array(file.content)], file.name), {
          id: 'copy',
        });
        expect(native.layers[0].fields).toEqual(shared.layers[0].fields);
        expect(native.layers[0].data?.getRecords()).toEqual(shared.layers[0].data?.getRecords());
        expect(native.layers[0].featureIds).toEqual(shared.layers[0].featureIds);
      },
    },
  ],
);

it('rejects a decoder fixture that mutates a read-only backing buffer', async () => {
  const broken = await memoryRaster();
  try {
    const alias = async () => ({ data: [broken.api.pixels], width: 2, height: 1 });
    await expect(checkWindows(broken.api, alias)).rejects.toThrow(/expected/);
  } finally {
    await broken.dispose();
  }
});
