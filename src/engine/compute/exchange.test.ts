import { expect, it } from 'vitest';
import type { DataLayer, VectorDataset } from '../../domain/data/dataset';
import { createDataTable } from '../../domain/data/table';
import { createArcCollection } from '../../domain/data/arcs';
import { datasetFrames, decodeDataset, projectFields } from './exchange';
import { datasetColumns } from './memory';
import { DatasetCheckpoint, type CheckpointFiles } from './checkpoint';
import { datasetPages, readDatasetPages } from './worker-pages';

function native(): VectorDataset {
  const arcs = createArcCollection(
    Uint32Array.of(3, 2),
    Float64Array.of(0, 1, 2, 2, 3),
    Float64Array.of(0, 0, 1, 1, 1),
    Float64Array.of(Infinity, 1, Infinity, Infinity, Infinity),
  );
  const lines: DataLayer = {
    id: 'edges',
    sourceId: 'a',
    name: 'Edges',
    geometry_type: 'polyline',
    layout: 'XY',
    featureIds: [1, '1', 'empty'],
    data: createDataTable([
      { units: 9007199254740993n, value: '0.125', time: new Date(0), blob: new Uint8Array([1, 2]) },
      { units: 0n, value: null },
      { units: null },
    ]),
    fields: [
      { name: 'units', type: 'int64' },
      { name: 'value', type: 'decimal', precision: 8, scale: 3 },
    ],
    shapes: {
      featureOffsets: Uint32Array.of(0, 1, 2, 2),
      partOffsets: Uint32Array.of(0, 2, 4),
      arcIds: Int32Array.of(0, 1, ~1, ~0),
    },
  };
  return {
    kind: 'vector',
    id: 'a',
    name: 'Arcs',
    arcs,
    layers: [lines],
    info: {
      crs: { type: 'wkt2', coordinateSystem: 'PROJCRS["raw definition"]' },
      metadata: { axisOrder: ['x', 'y'], precision: 12 },
    },
  };
}

it('sends each arc once and keeps signed arc zero, empty rows, IDs, thresholds, precision and CRS', () => {
  const source = native();
  const frames = [...datasetFrames(source, { snapshot: 'a/1', limit: 1 })];
  const sent = frames.filter((frame) => frame.kind === 'arcs');
  expect(sent).toHaveLength(2);
  structuredClone(sent[0], { transfer: [sent[0].xx.buffer] });
  expect(source.arcs!.xx).toHaveLength(5);
  const valid = [...datasetFrames(source, { snapshot: 'a/1', limit: 1 })];
  const decoded = decodeDataset(valid, 'a/1');
  expect(decoded.arcs).toEqual(source.arcs);
  expect(decoded.info).toEqual(source.info);
  expect(decoded.layers[0]!.featureIds).toEqual([1, '1', 'empty']);
  expect(decoded.layers[0]!.shapes).toEqual(source.layers[0]!.shapes);
  expect(decoded.layers[0]!.data!.getRecords()).toEqual(source.layers[0]!.data!.getRecords());
  expect(() => decodeDataset(valid.slice(0, -1), 'a/1')).toThrow();
  expect(() => decodeDataset(valid, 'a/2')).toThrow();
  expect(() => decodeDataset(frames, 'a/1')).toThrow();
  const selected = [
    ...projectFields(source.layers[0]!, ['units'], { snapshot: 'a/1', limit: 1 }, new Set(['1'])),
  ];
  expect(selected).toEqual([
    {
      kind: 'attributes',
      layerId: 'edges',
      snapshot: 'a/1',
      columns: ['units'],
      ids: ['1'],
      rows: [{ units: 0n }],
    },
  ]);
});

it.each(['XYZ', 'XYM', 'XYZM'] as const)(
  'rejects unsupported %s before emitting any XY data',
  (layout) => {
    const source = native();
    source.layers[0]!.layout = layout;
    expect(() => datasetFrames(source, { snapshot: 'a/1', limit: 1 }).next()).toThrow('layout');
  },
);

it('rejects ordinate columns mislabeled as XY while retaining simplification thresholds', () => {
  const source = native();
  const frames = [...datasetFrames(source, { snapshot: 'a/1', limit: 1 })];
  const feature = frames.find((frame) => frame.kind === 'features')!;
  Object.assign(feature.shapes!, { mm: Float64Array.of(99) });
  expect(() => decodeDataset(frames, 'a/1')).toThrow('ordinate');
  Object.assign(source.layers[0]!.shapes!, { zz: Float64Array.of(12) });
  expect(() => datasetFrames(source, { snapshot: 'a/1', limit: 1 }).next()).toThrow('ordinate');
});

it('restores directed topology, wide fields, raw CRS and null shapes from detached subview-backed pages', () => {
  const source = native();
  const rows = source.layers[0]!.data!.getRecords();
  const pages = datasetPages(source, 'a/1', 1 << 20);
  const moved = structuredClone(pages, { transfer: pages.map((page) => page.buffer) });
  expect(pages[0].byteLength).toBe(0);
  const slices = moved.map((page) => {
    const storage = new Uint8Array(page.byteLength + 16);
    storage.set(page, 5);
    return storage.subarray(5, 5 + page.length);
  });
  const result = readDatasetPages(slices, 'a/1');
  expect(result.layers[0]!.fields).toEqual(source.layers[0]!.fields);
  expect(result.layers[0]!.shapes).toEqual(source.layers[0]!.shapes);
  expect(result.layers[0]!.featureIds).toEqual(source.layers[0]!.featureIds);
  expect(result.info).toEqual(source.info);
  expect(result.layers[0]!.data!.getRecords()).toEqual(rows);
  expect(result.arcs).toEqual(source.arcs);
  expect(result.arcs?.xx.buffer).not.toBe(source.arcs!.xx.buffer);
});
it('keeps native feature IDs and their memory ownership across batch boundaries', () => {
  for (const featureIds of [
    Uint32Array.of(0, 1, 4294967295),
    Float64Array.of(-1, 2, Number.MAX_SAFE_INTEGER),
  ]) {
    const input = native();
    input.layers[0]!.featureIds = featureIds;
    input.layers.push({
      id: 'empty',
      name: 'empty',
      sourceId: 'a',
      layout: 'XY',
      geometry_type: 'table',
      featureIds: featureIds.slice(0, 0),
      shapes: null,
    });
    const frames = [...datasetFrames(input, { snapshot: 'typed', limit: 2 })];
    const features = frames.filter((frame) => frame.kind === 'features');
    expect(features).toHaveLength(2);
    expect(features[0]!.ids).toBeInstanceOf(featureIds.constructor);
    const result = decodeDataset(frames, 'typed');
    expect(result.layers[0]!.featureIds).toStrictEqual(featureIds);
    expect(result.layers[0]!.featureIds).not.toBe(featureIds);
    expect(result.layers[1]!.featureIds).toStrictEqual(featureIds.slice(0, 0));
    expect(datasetColumns(result)).toContain(result.layers[0]!.featureIds);
    features[1]!.ids = ['9'];
    expect(() => decodeDataset(frames, 'typed')).toThrow();
  }
});

it('projects missing nullable fields without reading properties from Object.prototype', () => {
  const layer = native().layers[0]!;
  const columns = ['toString', '__proto__'];
  layer.fields = columns.map((name) => ({ name, type: 'string', nullable: true }));
  const [batch] = projectFields(layer, columns, { snapshot: 'a/1', limit: 3 });
  expect(batch!.rows[0]).toStrictEqual({ toString: undefined, ['__proto__']: undefined });
});

it('keeps the validated projection and independent row values when the caller edits a field list', () => {
  const layer = native().layers[0]!;
  const nested = { time: new Date(12), bytes: new Uint8Array([7, 4]) };
  layer.data = createDataTable([
    { ['__proto__']: nested, alias: nested, units: 9007199254740993n },
    { ['__proto__']: null, units: 0n, other: true },
    { units: null },
  ]);
  const fields = ['__proto__', 'alias', 'units'];
  layer.fields = fields.map((name) => ({ name, type: 'unknown' }));
  const controller = new AbortController();
  const batches = projectFields(layer, fields, {
    snapshot: 'a/1',
    limit: 1,
    signal: controller.signal,
  });
  const first = batches.next().value!;
  fields[0] = 'other';
  expect(first.columns).toEqual(['__proto__', 'alias', 'units']);
  const projected = first.rows[0]!;
  expect(projected).toStrictEqual({
    ['__proto__']: nested,
    alias: nested,
    units: 9007199254740993n,
  });
  expect(Object.getPrototypeOf(projected)).toBe(Object.prototype);
  expect(projected.alias).toBe(projected.__proto__);
  nested.time.setTime(99);
  nested.bytes[0] = 8;
  expect(projected.alias).toStrictEqual({ time: new Date(12), bytes: new Uint8Array([7, 4]) });
  const second = batches.next().value!;
  expect(second.columns).toEqual(first.columns);
  expect(second.rows).toStrictEqual([{ ['__proto__']: null, alias: undefined, units: 0n }]);
  controller.abort();
  expect(() => batches.next()).toThrow(expect.objectContaining({ name: 'AbortError' }));
});

it('rejects unsupported projected values even when the row has no nested objects', () => {
  const layer = native().layers[0]!;
  for (const value of [Symbol('value'), () => 1]) {
    layer.data = createDataTable([{ value }, {}, {}]);
    expect(() => projectFields(layer, ['value'], { snapshot: 'a/1', limit: 1 }).next()).toThrow(
      expect.objectContaining({ name: 'DataCloneError' }),
    );
  }
});

it('rejects incorrect byte order, incomplete coverage, bad relative offsets, layouts and duplicate IDs', () => {
  function frames() {
    return [...datasetFrames(native(), { snapshot: 'f', limit: 1 })];
  }
  const all = frames();
  const feature = all.find((frame) => frame.kind === 'features')!;
  feature.shapes!.featureOffsets[0] = 1;
  expect(() => decodeDataset(all, 'f')).toThrow();
  const dropped = frames();
  dropped.splice(1, 1);
  expect(() => decodeDataset(dropped, 'f')).toThrow();
  const reversed = frames();
  Object.assign(reversed[0]!, { byteOrder: 'BE' });
  expect(() => decodeDataset(reversed, 'f')).toThrow();
  const invalid = frames();
  if (invalid[0].kind === 'header') invalid[0].layers[0].layout = 'XYZ';
  expect(() => decodeDataset(invalid, 'f')).toThrow();
  const repeated = frames();
  repeated.filter((frame) => frame.kind === 'features')[1]!.ids[0] = 1;
  expect(() => decodeDataset(repeated, 'f')).toThrow();
});

it('keeps the last complete manifest on quota, interruption and crash, expires handles and requires every confirmed revision', async () => {
  const entries = new Map<string, Uint8Array>();
  let failure = '';
  const files: CheckpointFiles = {
    async write(name, bytes) {
      if (failure === 'quota') throw new DOMException('quota', 'QuotaExceededError');
      if (name === 'current' && failure === 'crash') throw new Error('crash');
      entries.set(name, failure === 'partial' ? bytes.slice(0, 5) : bytes.slice());
    },
    async read(name) {
      const file = entries.get(name);
      if (!file) throw new DOMException(name, 'NotFoundError');
      return file.slice();
    },
    async remove(name) {
      entries.delete(name);
    },
  };
  const store = new DatasetCheckpoint(files);
  const original = native();
  await store.save(original, 1, 'a/1');
  const restoring = store.recover(2, async (dataset) => {
    await store.recover(1, async () => undefined);
    return dataset;
  });
  await expect(restoring).rejects.toThrow('Stale');
  for (failure of ['quota', 'partial', 'crash']) {
    const previous = store.session;
    await expect(store.save({ ...original, name: 'changed' }, 2, 'a/2')).rejects.toThrow();
    const restored = await store.recover(1, async () => undefined);
    expect(restored.generation).not.toBe(previous);
    expect(restored.dataset.name).toBe(original.name);
    expect(restored.dataset.arcs).toEqual(original.arcs);
    expect(restored.dataset.layers[0]!.data!.getRecords()).toEqual(
      original.layers[0]!.data!.getRecords(),
    );
  }
  await expect(store.recover(2, async () => undefined)).rejects.toThrow('Missing');
  const recovered = await store.recover(2, async (d, revision) => ({
    ...d,
    name: 'confirmed-' + revision,
  }));
  expect(recovered.dataset.name).toEqual('confirmed-2');
  expect(recovered.checkpointRevision).toBe(1);
  const manifest = JSON.parse(new TextDecoder().decode(entries.get('current')));
  entries.get(manifest.token + '-0')![8] ^= 1;
  await expect(store.recover(1, async () => undefined)).rejects.toThrow('mismatch');
});
it('keeps the durable pages when the manifest close succeeds but its acknowledgement is interrupted', async () => {
  const files = new Map<string, Uint8Array>();
  const checkpoint = new DatasetCheckpoint({
    async read(key) {
      const page = files.get(key);
      if (!page) throw new DOMException(key, 'NotFoundError');
      return page.slice();
    },
    async write(key, page) {
      files.set(key, page.slice());
      if (key === 'current') throw new Error('Interrupted after close');
    },
    async remove(key) {
      files.delete(key);
    },
  });
  await checkpoint.save(native(), 1, 'a/1');
  expect((await checkpoint.recover(1, async () => undefined)).dataset.arcs).toEqual(native().arcs);
  await expect(checkpoint.save(native(), Number.MAX_SAFE_INTEGER + 1, 'a/lost')).rejects.toThrow();
});
