import { defaultDataAdapters } from '../../../src/runtime/plugins/data/adapters';
import { expect, it } from 'vitest';
import { createGeometryOperations } from '../../../src/engine/operations/geoprocessing/catalog';
import { stageGeoJSON } from '../../../src/engine/data/geojson';
import type { VectorDataset } from '../../../src/domain/data/dataset';
import { CRSDefinitions } from '../../../src/domain/geo/crs/crs';
import { validateVectorDataset } from '../../../src/domain/data/validate';

const catalog = createGeometryOperations(
  () => import('../../../src/integrations/mapshaper/geoprocessing/execute'),
  defaultDataAdapters,
);
const get = (name: string) => catalog.find((d) => d.id === 'geometry.' + name)!;
function fixture(geometry: unknown): VectorDataset {
  const { layers, arcs } = stageGeoJSON(
    { type: 'Feature', geometry, properties: { zone: 'west' } },
    { sourceId: 'city', layerId: 'roads', name: 'City roads' },
  );
  return {
    kind: 'vector',
    id: 'city',
    name: 'City',
    info: { crs: CRSDefinitions.WebMercator },
    layers,
    arcs,
  };
}

it('checks shared schemas and rejects ambiguous input before invoking the adapter', () => {
  const simplify = get('simplify');
  for (const value of [
    {},
    { percentage: 5, interval: 1 },
    { percentage: 101 },
    { percentage: -1 },
    { interval: 0 },
    { resolution: '0x200' },
    { resolution: '400x300', topology: false },
  ]) {
    expect(() => simplify.validate(value)).toThrow();
  }
  for (const value of [{ percentage: 0 }, { interval: 0.1 }, { resolution: '400x300' }])
    expect(simplify.validate(value)).toEqual(value);
  expect(() => get('clip').validate({ maskLayerId: 'x', bbox: [1, 2, 3, 4] })).toThrow();
  expect(() => get('clip').validate({ bbox: [0, 1, -1, 2] })).toThrow();
  expect(() => get('buffer').validate({ distance: NaN, units: 'meters' })).toThrow();
  expect(() => get('dissolve').validate({ calc: 'sum(amount)' })).toThrow();
});

it('runs a real layer-scoped buffer, preserves the source and supplies fresh topology', async () => {
  const source = fixture({ type: 'Point', coordinates: [0, 0] });
  const op = get('buffer');
  const result = await op.execute(source, 'roads', op.validate({ distance: 10, units: 'meters' }));
  expect(result.layers[0]?.geometry_type).toBe('polygon');
  expect(result.layers[0]?.data?.getRecordAt(0)).toEqual({ zone: 'west' });
  expect(result.arcs?.xx.length).toBeGreaterThan(4);
  expect(Math.min(...result.arcs!.xx)).toBeCloseTo(-10, 1);
  expect(Math.max(...result.arcs!.yy)).toBeCloseTo(10, 1);
  expect(source.layers[0]!.geometry_type).toBe('point');
  expect(source.arcs).toBeUndefined();
  validateVectorDataset(result);
  const before = structuredClone(result.arcs);
  const clipped = await get('clip').execute(result, result.layers[0]!.id, {
    bbox: [0, -12, 12, 12],
  });
  validateVectorDataset(clipped);
  expect(Math.min(...clipped.arcs!.xx)).toBeGreaterThanOrEqual(0);
  expect(result.arcs).toEqual(before);
});

it('applies simplification thresholds and checks projection, geometry and cancellation', async () => {
  const source = fixture({
    type: 'LineString',
    coordinates: [
      [0, 0],
      [1, 0.001],
      [2, -0.01],
      [3, 0],
      [4, 0],
    ],
  });
  const result = await get('simplify').execute(source, 'roads', { interval: 0.1, method: 'dp' });
  expect(result.arcs!.xx.length).toBeLessThan(source.arcs!.xx.length);
  expect(result.layers[0]!.featureIds).toEqual(source.layers[0]!.featureIds);
  const buffer = get('buffer');
  const args = { distance: 3, units: 'dataset' };
  await expect(buffer.execute({ ...source, info: {} }, 'roads', args)).rejects.toMatchObject({
    code: 'CRS_REQUIRED',
  });
  await expect(
    buffer.execute({ ...source, info: { crs: CRSDefinitions.WGS84 } }, 'roads', args),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_CRS' });
  await expect(buffer.execute(source, 'roads', args, AbortSignal.abort())).rejects.toMatchObject({
    name: 'AbortError',
  });
  await expect(
    get('clip').execute(source, 'roads', { maskLayerId: 'other-dataset' }),
  ).rejects.toThrow('same dataset');
});
