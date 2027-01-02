import { it, expect } from 'vitest';
import { readVector, writeVector, layerToGeoJSON } from '../../../src/runtime/plugins/data/io';
import { projectVectorDataset } from '../../../src/engine/data/project';
import { defaultDataAdapters } from '../../../src/runtime/plugins/data/adapters';
import { parseCRS } from '../../../src/domain/geo/crs/crs';

it.each(['EPSG:3857', '+proj=merc +datum=WGS84 +units=m +pm=2d20\'14.025"E +no_defs'])(
  'isolates simultaneous exports and transformations of %s coordinates',
  async (definition) => {
    const input = await readVector(
      {
        type: 'LineString',
        coordinates: [
          [12, 45],
          [12.1, 44.5],
        ],
      },
      { id: 'line' },
    );
    const original = layerToGeoJSON(input.layers[0], input.arcs);
    const target = parseCRS(definition);
    const dataset = await projectVectorDataset(input, target, undefined, defaultDataAdapters);
    const stored = layerToGeoJSON(dataset.layers[0], dataset.arcs);
    const before = structuredClone(dataset.arcs);
    expect(stored).not.toEqual(original);
    const [output, copy, other] = await Promise.all([
      writeVector(dataset, { format: 'geojson' }),
      projectVectorDataset(dataset, parseCRS(4326), undefined, defaultDataAdapters),
      writeVector(dataset, { format: 'geojson' }),
    ]);
    expect(output[0].content).toEqual(other[0].content);
    expect(output[0].content.buffer).not.toBe(other[0].content.buffer);
    const shape = layerToGeoJSON(copy.layers[0], copy.arcs).features[0].geometry;
    expect(shape).toMatchObject({
      coordinates: [
        [expect.closeTo(12, 7), expect.closeTo(45, 7)],
        [expect.closeTo(12.1, 7), expect.closeTo(44.5, 7)],
      ],
    });
    expect(dataset.arcs).toEqual(before);
    expect(dataset.info.crs).toEqual(target);
    expect(layerToGeoJSON(input.layers[0], input.arcs)).toEqual(original);
  },
);

it('does not reassign CRS or mutate the caller after a cancelled or invalid projection', async () => {
  const data = await readVector({ type: 'Point', coordinates: [139, 35] }, { id: 'office' });
  const initial = layerToGeoJSON(data.layers[0]);
  await expect(
    projectVectorDataset(data, parseCRS(3857), AbortSignal.abort(), defaultDataAdapters),
  ).rejects.toThrow();
  await expect(
    projectVectorDataset(
      data,
      parseCRS({ type: 'unknown', coordinateSystem: null }),
      undefined,
      defaultDataAdapters,
    ),
  ).rejects.toThrow();
  expect(layerToGeoJSON(data.layers[0])).toEqual(initial);
  expect(data.info.crs).toEqual(parseCRS(4326));
});

it('refuses an unrepresentable inset projection instead of labelling frame offsets with the main coordinate system', async () => {
  const frames = {
    type: 'mixed' as const,
    coordinateSystem: 'EPSG:4326',
    frames: [{ origin: [12, 45], placement: [20, 12] }],
  };
  await expect(
    readVector(
      { type: 'Point', coordinates: [3, 4] },
      { id: 'mixed', crs: JSON.stringify(frames) },
    ),
  ).rejects.toThrow();
});

it.each(['shapefile', 'msx', 'geojson'] as const)(
  'reopens the projected %s copy with its CRS and inverse transform intact',
  async (format) => {
    const source = await readVector(
      {
        type: 'Feature',
        id: 'one',
        properties: { name: 'pin' },
        geometry: { type: 'Point', coordinates: [2, 1] },
      },
      { id: 'source' },
    );
    const output = await projectVectorDataset(
      source,
      parseCRS(3857),
      undefined,
      defaultDataAdapters,
    );
    const [file] = await writeVector(output, { format });
    const dataset = await readVector(file.content, { id: 'copy', format });
    expect(dataset.info.crs).toEqual(parseCRS(3857));
    const restored = await projectVectorDataset(
      dataset,
      parseCRS(4326),
      undefined,
      defaultDataAdapters,
    );
    const feature = layerToGeoJSON(restored.layers[0], restored.arcs).features[0];
    expect(feature).toMatchObject({
      id: 'one',
      properties: { name: 'pin' },
      geometry: { type: 'Point', coordinates: [expect.closeTo(2, 7), expect.closeTo(1, 7)] },
    });
    expect(source.info.crs).toEqual(parseCRS(4326));
    expect(output.info.crs).toEqual(parseCRS(3857));
  },
);
