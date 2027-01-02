import { describe, it, expect } from 'vitest';
import {
  readVector,
  writeVector,
  layerToGeoJSON,
  type VectorDataset,
} from '../../../src/runtime/plugins/data/io';
import { projectVectorDataset } from '../../../src/engine/data/project';
import { defaultDataAdapters } from '../../../src/runtime/plugins/data/adapters';
import { parseCRS } from '../../../src/domain/geo/crs/crs';
const ring = [
  [116.123456789012, 39.234567890123],
  [117.987654321098, 39.345678901234],
  [117.456789012345, 40.876543210987],
  [116.234567890123, 40.765432109876],
  [116.123456789012, 39.234567890123],
];
const coordinates = [ring];
const input = new TextEncoder().encode(
  JSON.stringify({
    type: 'Feature',
    properties: { name: 'precision' },
    geometry: { type: 'Polygon', coordinates },
  }),
);

async function cycle(source: VectorDataset, format: string) {
  const [file] = await writeVector(source, { format });
  return readVector(new File([new Uint8Array(file.content)], file.name), { id: 'restored' });
}
function check(original: VectorDataset) {
  const feature = layerToGeoJSON(original.layers[0], original.arcs).features[0];
  expect(feature.geometry).toEqual({ type: 'Polygon', coordinates });
  expect(feature.properties).toEqual({ name: 'precision' });
  expect(original.info.crs?.coordinateSystem).toBe('EPSG:4326');
}
describe('TopoJSON precision', () => {
  it('retains full precision and keeps the original isolated through four storage cycles', async () => {
    const source = await readVector(input, { id: 'original' });
    let current = source;
    for (let i = 0; i < 4; i++) {
      current = await cycle(current, 'topojson');
      check(current);
      check(source);
      expect(current.arcs?.xx.buffer).not.toBe(source.arcs?.xx.buffer);
    }
  });
  it.each(['geojson', 'shapefile', 'topojson'])(
    'projects and exports full precision via %s without modifying the stored dataset',
    async (format) => {
      const original = await cycle(await readVector(input, { id: 'original' }), 'topojson');
      const projected = await projectVectorDataset(
        original,
        parseCRS(4326),
        undefined,
        defaultDataAdapters,
      );
      const exported = await cycle(projected, format);
      check(exported);
      check(await cycle(exported, 'topojson'));
      check(original);
    },
  );
});
