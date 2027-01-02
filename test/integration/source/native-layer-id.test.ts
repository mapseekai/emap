import { it, expect, onTestFinished } from 'vitest';
import { createWorkspace, editorPreset } from '../../../src';
import { readVector } from '../../../src/runtime/plugins/data/io';

async function fixture() {
  const w = await createWorkspace({ preset: editorPreset });
  onTestFinished(() => w.dispose());
  const seed = await readVector(
    {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          id: 7,
          properties: { name: 'path' },
          geometry: {
            type: 'LineString',
            coordinates: [
              [0, 0],
              [3, 0],
            ],
          },
        },
        {
          type: 'Feature',
          id: 7,
          properties: { name: 'location' },
          geometry: { type: 'Point', coordinates: [1, 1] },
        },
      ],
    },
    { id: 'seed' },
  );
  for (const layer of seed.layers) layer.name = 'name,with commas';
  await w.addSource('places', { type: 'vector', format: 'native', data: seed });
  const source = w.getSource('places')!;
  const refs = source
    .getLayers()
    .map((layer) => ({ sourceId: source.id, dataLayerId: layer.id, featureId: 7 }));
  const line = refs.find((ref) => w.features.describe(ref).geometryType === 'polyline')!;
  const point = refs.find((ref) => w.features.describe(ref).geometryType === 'point')!;
  await w.history.clear();
  return { w, source, seed, line, point };
}

it('resolves duplicate display names by source and stable key, never by index or comma splitting', async () => {
  const { w, source, seed, line, point } = await fixture();
  const keys = source.getLayers().map((layer) => layer.id);
  expect(new Set(keys).size).toBe(2);
  for (const id of keys) expect(seed.layers.map((layer) => layer.id)).not.toContain(id);
  for (const dataLayerId of ['name,with commas', 'name', '0', seed.layers[0].id]) {
    expect(() => w.features.get({ ...line, dataLayerId })).toThrow();
  }
  await w.attributes.update(line, { name: 'edited' });
  expect(w.getProperties(line)).toEqual({ name: 'edited' });
  expect(w.getProperties(point)).toEqual({ name: 'location' });
  await w.mutation.apply({
    base: [w.mutation.snapshot(line)],
    changes: [{ type: 'layer.rename', target: line, name: 'New name' }],
  });
  expect(w.features.describe(line).name).toBe('New name');
  expect(source.getLayers().map((layer) => layer.id)).toEqual(keys);
  expect(w.features.describe(point).name).toBe('name,with commas');
  await w.history.undoAsync();
  expect(w.features.describe(line).name).toBe('name,with commas');
  await w.history.undoAsync();
  expect(w.getProperties(line)).toEqual({ name: 'path' });
  await w.history.redoAsync();
  expect(w.getProperties(line)).toEqual({ name: 'edited' });
});

it('deletes only the addressed identity and revives it on undo despite a same-name surviving layer', async () => {
  const { w, source, line, point } = await fixture();
  const layers = source.getLayers();
  const revision = w.features.snapshot(point);
  await w.mutation.apply({ base: [revision], changes: [{ type: 'layer.delete', target: point }] });
  expect(source.getLayers().map((item) => item.id)).toEqual([line.dataLayerId]);
  expect(() => w.features.get(point)).toThrow();
  expect(w.getProperties(line)).toEqual({ name: 'path' });
  expect(await w.history.undoAsync()).toBe(true);
  expect(source.getLayers()).toEqual(layers);
  expect(w.getProperties(point).name).toBe('location');
  expect(w.features.snapshot(point)).not.toEqual(revision);
  expect(await w.history.redoAsync()).toBe(true);
  expect(() => w.features.describe(point)).toThrow();
});

it('keeps output object names independent of internal IDs on TopoJSON export', async () => {
  const { w, line, point } = await fixture();
  const bytes = await w.sources.exportSource('places', { format: 'topojson' });
  const restored = await readVector(bytes, { id: 'fresh' });
  expect(restored.layers).toHaveLength(2);
  for (const layer of restored.layers) {
    expect(layer.name).not.toBe(line.dataLayerId);
    expect(layer.name).not.toBe(point.dataLayerId);
    expect(layer.name).toContain('name,with commas');
  }
});

it('avoids matching a retired key used as the replacement display name across transfer', async () => {
  const { w, seed, source, line } = await fixture();
  const old = source.getLayers().map((layer) => layer.id);
  const former = w.features.snapshot(line);
  await w.history.clear();
  await w.removeSource('places');
  seed.layers[0].name = line.dataLayerId;
  await w.addSource('places', { type: 'vector', format: 'native', data: seed });
  const copy = w.getSource('places')!.getLayers();
  expect(copy.some((layer) => layer.name === line.dataLayerId)).toBe(true);
  expect(copy.every((layer) => !old.includes(layer.id))).toBe(true);
  expect(() => w.features.get(line)).toThrow();
  expect(() => w.features.fromRow({ ...line, dataLayerId: copy[0].id }, 0, former)).toThrow();
  expect(() => source.getLayers()).toThrow();
});
