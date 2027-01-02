import { expect, it } from 'vitest';
import {
  isolateLayer,
  writeLayerResult,
} from '../../../src/engine/operations/geoprocessing/layers';
import { stageGeoJSON, featureGeometry } from '../../../src/engine/data/vector';
import { defaultDataAdapters as adapters } from '../../../src/runtime/plugins/data/adapters';
import { CRSDefinitions } from '../../../src/domain/geo/crs/crs';
import type { VectorDataset } from '../../../src/domain/data/dataset';
import { validateVectorDataset } from '../../../src/domain/data/validate';

const signal = new AbortController().signal;
function dataset(): VectorDataset {
  const { layers, arcs } = stageGeoJSON(
    {
      type: 'FeatureCollection',
      features: [1, '1', 3].map((id, i) => ({
        type: 'Feature',
        id,
        geometry: {
          type: 'LineString',
          coordinates: [
            [i * 2, 0],
            [i * 2 + 1, 0],
          ],
        },
        properties: { name: 'road ' + i },
      })),
    },
    { sourceId: 'city', layerId: 'roads', name: 'Roads' },
  );
  const roads = layers[0]!;
  if (roads.geometry_type !== 'polyline') throw Error('Expected paths');
  roads.shapes.arcIds[1] = ~1;
  const neighbor = stageGeoJSON(
    { type: 'Point', coordinates: [123, 3] },
    { sourceId: 'sibling', layerId: 'sites', name: 'Sites' },
  ).layers[0]!;
  return {
    kind: 'vector',
    id: 'public',
    name: 'City',
    info: { crs: CRSDefinitions.WebMercator },
    layers: [roads, neighbor],
    arcs,
  };
}

it('isolates signed paths, typed IDs, records and private arcs for a frozen selection', async () => {
  const source = dataset();
  const view = await isolateLayer(source, 'roads', ['1'], signal, adapters);
  const chosen = view.layers[0]!;
  expect(view.layers).toHaveLength(1);
  expect(chosen.featureIds).toEqual(['1']);
  expect(chosen.data!.getRecordAt(0)).toEqual({ name: 'road 1' });
  expect(view.arcs!.nn).toHaveLength(1);
  expect(view.arcs!.xx).toEqual(Float64Array.of(2, 3));
  if (chosen.geometry_type !== 'polyline') throw Error('Expected paths');
  expect(chosen.shapes.arcIds[0]).toBe(~0);
  expect(featureGeometry(chosen, 0, view.arcs)).toEqual({
    type: 'LineString',
    coordinates: [
      [3, 0],
      [2, 0],
    ],
  });
  chosen.data!.getRecordAt(0).name = 'changed';
  view.arcs!.xx.fill(-1);
  expect(source.layers[0]!.data!.getRecordAt(1).name).toBe('road 1');
  expect(source.arcs!.xx[2]).toBe(2);
  await expect(isolateLayer(source, 'roads', [44], signal, adapters)).rejects.toMatchObject({
    code: 'STALE_REFERENCE',
  });
  await expect(
    isolateLayer(source, 'roads', [], AbortSignal.abort(), adapters),
  ).rejects.toMatchObject({ name: 'AbortError' });
});

it('rebuilds private paths and preserves sibling geometry, identity and records', async () => {
  const source = dataset();
  const selected = await isolateLayer(source, 'roads', ['1'], signal, adapters);
  const result = await writeLayerResult(source, 'roads', selected, 'replace', signal, adapters);
  validateVectorDataset(result);
  expect(result.layers[0]).toMatchObject({
    name: 'Roads',
    id: 'roads',
    sourceId: 'city',
    featureIds: ['1'],
  });
  expect(result.layers[1]).toEqual(source.layers[1]);
  expect(featureGeometry(result.layers[0]!, 0, result.arcs)).toEqual({
    type: 'LineString',
    coordinates: [
      [3, 0],
      [2, 0],
    ],
  });
  expect(source.layers[0]!.featureIds).toEqual([1, '1', 3]);
  selected.layers[0]!.featureIds = ['product'];
  const appended = await writeLayerResult(source, 'roads', selected, 'append', signal, adapters);
  expect(appended.layers[0]!.featureIds).toEqual([1, '1', 3, 'product']);
  expect(appended.layers[0]!.data!.getRecordAt(3)).toEqual({ name: 'road 1' });
  validateVectorDataset(appended);
});

it('rejects ambiguous appends, unsupported update and cross-CRS replacement before publication', async () => {
  const source = dataset();
  const result = await isolateLayer(source, 'roads', [1], signal, adapters);
  await expect(
    writeLayerResult(source, 'roads', result, 'append', signal, adapters),
  ).rejects.toMatchObject({ code: 'WRITE_CONFLICT' });
  await expect(
    writeLayerResult(source, 'roads', result, 'update', signal, adapters),
  ).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  result.info.crs = CRSDefinitions.WGS84;
  await expect(
    writeLayerResult(source, 'roads', result, 'replace', signal, adapters),
  ).rejects.toMatchObject({ code: 'CRS_CONFLICT' });
});

it('keeps the target identity watermark and exact int64 defaults across detached append', async () => {
  const source = dataset();
  const existing = source.layers[0]!;
  existing.metadata = { featureIdHighWater: 900 };
  existing.fields!.push({
    name: 'batch',
    type: 'int64',
    nullable: true,
    defaultValue: 9007199254740993n,
  });
  const incoming = await isolateLayer(source, 'roads', [1], signal, adapters);
  incoming.layers[0]!.featureIds = ['private:19'];
  incoming.layers[0]!.metadata = { featureIdHighWater: 2 };
  const appended = await writeLayerResult(source, 'roads', incoming, 'append', signal, adapters);
  expect(appended.layers[0]!.metadata?.featureIdHighWater).toBe(900);
  expect(appended.layers[0]!.fields?.at(-1)?.defaultValue).toBe(9007199254740993n);
});
