import { Bounds, BulkFeatureDeleteCommand, FeatureDeleteCommand } from '@mapseekai/emap';
import { unzipSync, zipSync } from 'fflate';
import { expect, it, vi } from 'vitest';
import { asMutableTopologySource } from '../../../src/domain/source/source';
import { Emap } from '../../../src/engine/map/map';
import { TopologySource } from '../../../src/engine/map/topology-source';
import { getDefaultMapshaperAdapter } from '../../../src/integrations/mapshaper/adapter';
import {
  type DataTableRow,
  isShapefileTable,
  type MapshaperDataset,
  type MapshaperLayer,
} from '../../../src/shared/types/mapshaper-types';
import { datasetFromGeoJSON } from '../../utils/arrow';

async function createMap(dataset: MapshaperDataset<DataTableRow>) {
  const source = new TopologySource('table');
  await source.replaceDataset({ ...dataset, info: { ...dataset.info, crs_string: 'EPSG:4326' } });
  const map = await Emap.create({ preset: 'headless' });
  await map.addSource(source.id, source);
  return { map, source, liveDataset: asMutableTopologySource(source).getDataset()! };
}

function points(name: string, data?: MapshaperLayer['data']): MapshaperLayer {
  return { name, geometry_type: 'point', shapes: [[[0, 0]], [[1, 1]]], data };
}

function ref(layer: string, id = 0) {
  return { source: 'table', layer, id };
}

it('keeps indexed attributes with their shapes through mixed-layer delete, undo, and redo', async () => {
  const rows = [{ name: 'A' }, { name: 'B' }];
  const data = {
    size: () => rows.length,
    getRecordAt: (id: number) => rows[id]!,
    getFields: () => ['virtual', 'name'],
  };
  const indexed = points('indexed', data);
  const bulkRows = [{ name: 'C' }, { name: 'D' }];
  const bulk = points('bulk', { getRecords: () => bulkRows });
  const geometry = points('geometry');
  const { map } = await createMap({ layers: [bulk, indexed, geometry] });
  const checkFirst = (coordinate: [number, number], name: string) => {
    expect(map.features.get(ref('indexed'))).toMatchObject({
      geometry: [coordinate],
      properties: { name },
    });
  };

  try {
    map.select([ref('bulk'), ref('indexed'), ref('geometry')]);
    expect(map.deleteSelected()).toBe(true);
    for (let cycle = 0; cycle < 2; cycle++) {
      checkFirst([1, 1], 'B');
      expect(indexed.data?.getFields?.()).toEqual(['virtual', 'name']);
      expect(bulkRows).toEqual([{ name: 'D' }]);
      expect(geometry.shapes).toEqual([[[1, 1]]]);
      expect(geometry.data).toBeUndefined();
      expect(map.undo()).toBe(true);
      checkFirst([0, 0], 'A');
      expect(map.features.get(ref('indexed', 1))?.properties).toEqual({ name: 'B' });
      expect(indexed.data).toBe(data);
      expect(bulkRows).toEqual([{ name: 'C' }, { name: 'D' }]);
      expect(geometry.shapes).toEqual([[[0, 0]], [[1, 1]]]);
      expect(map.redo()).toBe(true);
    }
  } finally {
    await map.dispose();
  }
});

it.each([
  'copies on every bulk read',
  'only returns bulk copies',
  'keeps independent indexed rows',
  'shares row objects across independent arrays',
  'returns a frozen bulk view',
  'overrides a native indexed reader',
] as const)('keeps attributes aligned through mixed-layer deletion when a table %s', async (kind) => {
  const rows = ['A', 'B', 'C', 'D'].map((name) => ({ name }));
  const indexed = kind === 'keeps independent indexed rows' ? structuredClone(rows) : rows.slice();
  const data = {
    getFields: () => ['virtual', 'name'],
    getRecords: () => {
      if (
        kind === 'keeps independent indexed rows' ||
        kind === 'shares row objects across independent arrays'
      )
        return rows;
      const copy = rows.slice();
      if (kind === 'returns a frozen bulk view') Object.freeze(copy);
      return copy;
    },
    ...(kind !== 'only returns bulk copies' && {
      getRecordAt: (id: number) => indexed[id],
      size: () => indexed.length,
    }),
  };
  const table: MapshaperLayer<DataTableRow> = {
    name: 'table',
    geometry_type: 'point',
    shapes: rows.map((_, id) => [[id, id]]),
    data:
      kind === 'overrides a native indexed reader'
        ? Object.assign(getDefaultMapshaperAdapter().createDataTable(rows), {
            getRecordAt: data.getRecordAt,
            getFields: data.getFields,
          })
        : data,
  };
  const original = table.data;
  const native = getDefaultMapshaperAdapter().createDataTable([{ name: 'E' }, { name: 'F' }]);
  const sibling = points('native', native);
  const nativeRows = native.getRecords?.();
  const { map } = await createMap({ layers: [sibling, table] });
  const checkRows = (expected: Array<[number, string]>) => {
    expect(table.shapes).toEqual(expected.map(([coordinate]) => [[coordinate, coordinate]]));
    expect(
      expected.map(([coordinate], id) => {
        const feature = map.features.get(ref('table', id));
        const queried = map
          .queryFeatures(map.project(coordinate, coordinate))
          .find((result) => result.id === id && result.layer === (table.id ?? table.name));
        return [feature?.properties.name, queried?.properties.name];
      }),
    ).toEqual(expected.map(([, name]) => [name, name]));
    expect(table.data?.getFields?.()).toEqual(['virtual', 'name']);
  };

  try {
    map.addLayer({ id: 'dots', source: 'table', type: 'circle', 'source-layer': 'table' });
    map.ctx.view._viewport.updateSize(300, 300);
    map.setExtent(new Bounds(-1, -1, 4, 4));
    const before: Array<[number, string]> = [
      [0, 'A'],
      [1, 'B'],
      [2, 'C'],
      [3, 'D'],
    ];
    const after: Array<[number, string]> = [
      [1, 'B'],
      [3, 'D'],
    ];
    checkRows(before);
    map.select([ref('native'), ref('table'), ref('table', 2)]);
    expect(map.deleteSelected()).toBe(true);
    for (let cycle = 0; cycle < 2; cycle++) {
      checkRows(after);
      expect(sibling.data).toBe(native);
      expect(native.getRecords?.()).toBe(nativeRows);
      expect(nativeRows).toEqual([{ name: 'F' }]);
      expect(rows).toEqual(before.map(([, name]) => ({ name })));
      expect(map.undo()).toBe(true);
      checkRows(before);
      expect(table.data).toBe(original);
      expect(nativeRows).toEqual([{ name: 'E' }, { name: 'F' }]);
      expect(map.redo()).toBe(true);
    }
    checkRows(after);
  } finally {
    await map.dispose();
  }
});

it('retains holes, undefined, and null when compacting a bulk copy', async () => {
  const rows: DataTableRow[] = [{ name: 'A' }, undefined, null, undefined, { name: 'E' }];
  Reflect.deleteProperty(rows, 1);
  const data = { getRecords: () => rows.slice() };
  const layer: MapshaperLayer<DataTableRow> = {
    name: 'sparse',
    geometry_type: 'point',
    shapes: Array.from({ length: rows.length }, (_, id) => [[id, id]]),
    data,
  };
  const { map } = await createMap({ layers: [layer] });
  try {
    map.select([ref('sparse')]);
    expect(map.deleteSelected()).toBe(true);
    const expected = rows.slice(1);
    expect(layer.data?.getRecords?.()).toStrictEqual(expected);
    expect(Object.hasOwn(layer.data!.getRecords!(), 0)).toBe(false);
    expect(Object.hasOwn(layer.data!.getRecords!(), 2)).toBe(true);
    expect(map.undo()).toBe(true);
    expect(layer.data).toBe(data);
    expect(map.redo()).toBe(true);
    expect(layer.data?.getRecords?.()).toStrictEqual(expected);
  } finally {
    await map.dispose();
  }
});

it.each([
  'single',
  'bulk',
] as const)('refuses ambiguous old direct %s deletion without changing either view', async (kind) => {
  const rows = [{ name: 'A' }, { name: 'B' }];
  const indexed = rows.slice();
  const data = {
    getRecords: () => rows,
    getRecordAt: (id: number) => indexed[id],
    size: () => indexed.length,
  };
  const layer = points('dual', data);
  const { map, source, liveDataset } = await createMap({ layers: [layer] });
  const { editVersion, attributeVersion } = liveDataset;
  const shape = layer.shapes![0];
  const record = rows[0];
  try {
    expect(() => {
      const command =
        kind === 'single'
          ? new FeatureDeleteCommand({ layer, featureId: 0, shape, record, source })
          : new BulkFeatureDeleteCommand({ layer, snapshots: [{ id: 0, shape, record }], source });
      command.do();
    }).toThrow();
    expect(layer.shapes).toEqual([[[0, 0]], [[1, 1]]]);
    expect(layer.data).toBe(data);
    expect(rows).toEqual([{ name: 'A' }, { name: 'B' }]);
    expect(indexed).toEqual(rows);
    expect(liveDataset.editVersion).toBe(editVersion);
    expect(liveDataset.attributeVersion).toBe(attributeVersion);
  } finally {
    await map.dispose();
  }
});

it('keeps nullable indexed rows in their original order when deleting a feature', async () => {
  const rows = [{ name: 'A' }, null, undefined, { name: 'D' }];
  const data = { getRecordAt: (id: number) => rows[id] };
  const layer: MapshaperLayer<DataTableRow> = {
    name: 'indexed',
    geometry_type: 'point',
    shapes: rows.map((_, id) => [[id, id]]),
    data,
  };
  const { map } = await createMap({ layers: [layer] });
  try {
    map.select([ref('indexed')]);
    expect(map.deleteSelected()).toBe(true);
    expect(layer.data?.getRecords?.()).toStrictEqual([null, undefined, { name: 'D' }]);
    expect(map.features.get(ref('indexed', 2))).toMatchObject({
      geometry: [[3, 3]],
      properties: { name: 'D' },
    });
    expect(map.undo()).toBe(true);
    expect(layer.data).toBe(data);
    expect(map.redo()).toBe(true);
    expect(layer.data?.getRecords?.()).toStrictEqual([null, undefined, { name: 'D' }]);
  } finally {
    await map.dispose();
  }
});

async function importDbf() {
  const native = new TopologySource('original');
  await native.replaceDataset({
    layers: [
      points('dbf', getDefaultMapshaperAdapter().createDataTable([{ name: 'A' }, { name: 'B' }])),
    ],
    info: { crs_string: 'EPSG:4326' },
  });
  const files = unzipSync(
    new Uint8Array(await (await native.export({ format: 'shapefile' })).arrayBuffer()),
  );
  const dbf = files['dbf.dbf'];
  dbf[1] ^= 1;

  const imported = new TopologySource('imported');
  await imported.setData({ filename: 'dbf.zip', content: zipSync(files) });
  return { source: imported, dataset: asMutableTopologySource(imported).getDataset()!, dbf };
}

it.each([
  'single',
  'bulk',
] as const)('supports public %s deletion commands on DBF tables without a factory', async (kind) => {
  const { dataset, source } = await importDbf();
  const layer = dataset.layers[0];
  const shape = layer?.shapes?.[0];
  const data = layer?.data;
  if (!layer || !shape || !data || !isShapefileTable(data)) {
    throw new Error('Expected an imported DBF point layer');
  }
  const state = () => ({
    shapes: layer.shapes,
    names: Array.from({ length: data.size() }, (_, id) => data.getReadOnlyRecordAt(id)?.name),
  });
  const before = { shapes: [[[0, 0]], [[1, 1]]], names: ['A', 'B'] };
  const after = { shapes: [[[1, 1]]], names: ['B'] };
  expect(state()).toEqual(before);

  const record = { name: 'A' };
  const command =
    kind === 'single'
      ? new FeatureDeleteCommand({ layer, featureId: 0, shape, record, source })
      : new BulkFeatureDeleteCommand({ layer, snapshots: [{ id: 0, shape, record }], source });
  command.do();
  expect(state()).toEqual(after);
  command.undo();
  expect(state()).toEqual(before);
  command.do();
  expect(state()).toEqual(after);
});

it.each([
  'rejection',
  'undo',
] as const)('preserves the imported DBF bytes after delete %s', async (outcome) => {
  const { dataset, dbf } = await importDbf();
  const layer = dataset.layers[0]!;
  const data = layer.data;
  const targets = [ref('dbf')];
  if (outcome === 'rejection') {
    dataset.layers.push(points('unreadable', { size: () => 2 }));
    targets.push(ref('unreadable'));
  }
  const { map, source } = await createMap(dataset);
  try {
    map.select(targets);
    if (outcome === 'rejection') {
      expect(map.deleteSelected()).toBe(false);
      expect(map.canUndo()).toBe(false);
    } else {
      expect(map.deleteSelected()).toBe(true);
      expect(map.features.get(ref('dbf'))).toMatchObject({
        geometry: [[1, 1]],
        properties: { name: 'B' },
      });
      expect(map.undo()).toBe(true);
    }
    expect(layer.data).toBe(data);
    expect(layer.shapes).toEqual([[[0, 0]], [[1, 1]]]);
    const exported = await source.export({ format: 'shapefile' });
    expect(unzipSync(new Uint8Array(await exported.arrayBuffer()))['dbf.dbf']).toEqual(dbf);
  } finally {
    await map.dispose();
  }
});

it.each([
  'addField',
  'removeField',
] as const)('%s preserves imported DBF bytes when a commit rejects the edit', async (operation) => {
  const { dataset, dbf } = await importDbf();
  const { map, source } = await createMap(dataset);
  try {
    const other = new TopologySource('other');
    await other.replaceDataset({
      layers: [points('points')],
      info: { crs_string: 'EPSG:4326' },
    });
    await map.addSource(other.id, other);
    const transaction = map.beginTransaction();
    const pending = map.ops.renameLayer({ source: other.id, target: 'points', name: 'renamed' });
    const committed = transaction.commit('Rename other layer');
    const result = map.attributes[operation]({
      source: source.id,
      target: 'dbf',
      field: operation === 'addField' ? 'flag' : 'name',
    });
    expect((await pending).ok).toBe(true);
    expect((await committed).ok).toBe(true);
    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'validation', field: 'transaction' },
    });
    const exported = await source.export({ format: 'shapefile' });
    expect(unzipSync(new Uint8Array(await exported.arrayBuffer()))['dbf.dbf']).toEqual(dbf);
  } finally {
    await map.dispose();
  }
});

it.each([
  {
    operation: 'removeField',
    options: { field: 'name' },
    ids: [0],
    updatedFields: ['virtual', 'tail'],
    updatedRows: [{}],
  },
  {
    operation: 'addField',
    options: { field: 'flag' },
    ids: [0, 1],
    updatedFields: ['virtual', 'name', 'tail', 'flag'],
    updatedRows: [],
  },
  {
    operation: 'renameField',
    options: { from: 'name', to: 'title' },
    ids: [0],
    updatedFields: ['virtual', 'title', 'tail'],
    updatedRows: [{ title: 'B' }],
  },
] as const)('$operation updates a materialized indexed table in field order', async (scenario) => {
  const { ids, updatedFields, updatedRows } = scenario;
  const rows = [{ name: 'A' }, { name: 'B' }];
  const indexed = {
    size: () => rows.length,
    getRecordAt: (id: number) => rows[id]!,
    getFields: () => ['virtual', 'name', 'tail'],
  };
  const layer = points('indexed', indexed);
  const { map, source } = await createMap({ layers: [layer] });
  try {
    map.select(ids.map((id) => ref('indexed', id)));
    expect(map.deleteSelected()).toBe(true);
    const compacted = layer.data!;
    const compactedRows = rows.filter((_, id) => !ids.some((selected) => selected === id));
    const originalOrder = ['virtual', 'name', 'tail'];
    expect(compacted.getFields?.()).toEqual(originalOrder);

    const target = { source: source.id, target: 'indexed' };
    const result =
      scenario.operation === 'renameField'
        ? map.attributes.renameField({ ...target, ...scenario.options })
        : map.attributes[scenario.operation]({ ...target, ...scenario.options });
    expect(result.ok).toBe(true);
    expect(compacted.getFields?.()).toEqual(updatedFields);
    expect(compacted.getRecords?.()).toEqual(updatedRows);

    expect(map.undo()).toBe(true);
    expect(compacted.getFields?.()).toEqual(originalOrder);
    expect(compacted.getRecords?.()).toEqual(compactedRows);
    expect(map.undo()).toBe(true);
    expect(layer.data).toBe(indexed);
    expect(indexed.getFields()).toEqual(originalOrder);
    expect(rows).toEqual([{ name: 'A' }, { name: 'B' }]);

    expect(map.redo()).toBe(true);
    expect(layer.data?.getFields?.()).toEqual(originalOrder);
    expect(map.redo()).toBe(true);
    expect(layer.data?.getFields?.()).toEqual(updatedFields);
    expect(layer.data?.getRecords?.()).toEqual(updatedRows);
  } finally {
    await map.dispose();
  }
});

it.each([
  'indexed',
  'dual reader',
] as const)('preserves %s attributes when deleting the last part of a feature', async (kind) => {
  const dataset = await datasetFromGeoJSON({
    type: 'FeatureCollection',
    features: [0, 2].map((y) => ({
      type: 'Feature',
      properties: { y },
      geometry: {
        type: 'LineString',
        coordinates: [
          [0, y],
          [10, y],
        ],
      },
    })),
  });
  const layer = dataset.layers[0]!;
  layer.name = 'lines';
  const rows = layer.data!.getRecords!();
  const indexed = rows.slice();
  const data = {
    size: () => indexed.length,
    getRecordAt: (id: number) => indexed[id]!,
    ...(kind === 'dual reader' && { getRecords: () => rows }),
  };
  layer.data = data;
  const { map } = await createMap(dataset);
  const queryY = (y: number) =>
    map.queryFeatures(map.project(5, y)).map(({ properties }) => properties.y);
  try {
    map.addLayer({ id: 'paths', source: 'table', type: 'line', 'source-layer': 'lines' });
    map.ctx.view._viewport.updateSize(300, 300);
    map.setExtent(new Bounds(-1, -1, 11, 3));
    const survivor = map.features.get(ref('lines', 1));
    expect(queryY(0)).toEqual([0]);
    expect(queryY(2)).toEqual([2]);
    await expect(map.ops.deletePart({ point: [5, 0] })).resolves.toMatchObject({ ok: true });
    expect(map.features.get(ref('lines'))).toMatchObject({
      geometry: survivor?.geometry,
      properties: { y: 2 },
    });
    expect(queryY(0)).toEqual([]);
    expect(queryY(2)).toEqual([2]);
    expect(map.undo()).toBe(true);
    expect(layer.data).toBe(data);
    expect(map.features.get(ref('lines'))?.properties).toEqual({ y: 0 });
    expect(queryY(0)).toEqual([0]);
    expect(queryY(2)).toEqual([2]);
    expect(map.redo()).toBe(true);
    expect(map.features.get(ref('lines'))?.properties).toEqual({ y: 2 });
    expect(queryY(0)).toEqual([]);
    expect(queryY(2)).toEqual([2]);
  } finally {
    await map.dispose();
  }
});

it.each([
  'no row reader',
  'reader throws',
  'row count mismatch',
  'conflicting dual readers',
] as const)('rejects a whole delete batch if its rows cannot be compacted safely (%s)', async (failure) => {
  const rows = [{ name: 'A' }, { name: 'B' }];
  const good = points('good', { getRecords: () => rows });
  const data = {
    size: () => (failure === 'row count mismatch' ? 3 : 2),
    ...(failure === 'row count mismatch' && { getRecordAt: (id: number) => rows[id]! }),
    ...(failure === 'conflicting dual readers' && {
      getRecords: () => rows,
      getRecordAt: (id: number) => (id === 1 ? { name: 'conflict' } : rows[id]!),
    }),
    ...(failure === 'reader throws' && {
      getRecordAt() {
        throw new Error('record unavailable');
      },
    }),
  };
  const unreadable = points('unreadable', data);
  const { map, liveDataset } = await createMap({ layers: [good, unreadable] });
  try {
    map.select([ref('good'), ref('unreadable')]);
    const selection = map.getSelection();
    const { editVersion, attributeVersion } = liveDataset;
    const shapes = structuredClone([good.shapes, unreadable.shapes]);
    const history = vi.fn();
    map.on('historychange', history);
    expect(map.deleteSelected()).toBe(false);
    expect([good.shapes, unreadable.shapes]).toEqual(shapes);
    expect(rows).toEqual([{ name: 'A' }, { name: 'B' }]);
    expect(unreadable.data).toBe(data);
    expect(map.getSelection()).toEqual(selection);
    expect(map.canUndo()).toBe(false);
    expect(map.canRedo()).toBe(false);
    expect(history).not.toHaveBeenCalled();
    expect(liveDataset.editVersion).toBe(editVersion);
    expect(liveDataset.attributeVersion).toBe(attributeVersion);
  } finally {
    await map.dispose();
  }
});

it.each([
  'read-only property',
  'getter-only property',
  'inherited getter',
  'throwing setter',
] as const)('rejects mixed-layer deletion when its table cannot be replaced (%s)', async (slot) => {
  const goodRows = [{ name: 'A' }, { name: 'B' }];
  const good = points('good', { getRecords: () => goodRows });
  const rows = [{ name: 'C' }, { name: 'D' }];
  const table = {
    getRecords: () => rows,
    getRecordAt: (id: number) => rows[id],
    size: () => rows.length,
  };
  const fixed = points('fixed', table);
  const get = () => table;
  const set = vi.fn(() => {
    throw new Error('Cannot replace the fixed table');
  });
  if (slot === 'read-only property') Object.defineProperty(fixed, 'data', { writable: false });
  else if (slot === 'inherited getter') {
    Reflect.deleteProperty(fixed, 'data');
    Object.setPrototypeOf(fixed, Object.defineProperty({}, 'data', { get }));
  } else {
    Object.defineProperty(fixed, 'data', {
      get,
      set: slot === 'throwing setter' ? set : undefined,
    });
  }

  const { map, liveDataset } = await createMap({ layers: [good, fixed] });
  try {
    map.select([ref('good'), ref('fixed')]);
    const selection = map.getSelection();
    const { editVersion, attributeVersion } = liveDataset;
    const history = vi.fn();
    map.on('historychange', history);

    expect(map.deleteSelected()).toBe(false);
    const shapes = [[[0, 0]], [[1, 1]]];
    expect(good.shapes).toEqual(shapes);
    expect(fixed.shapes).toEqual(shapes);
    expect(goodRows).toEqual([{ name: 'A' }, { name: 'B' }]);
    expect(rows).toEqual([{ name: 'C' }, { name: 'D' }]);
    expect(fixed.data).toBe(table);
    expect(set).not.toHaveBeenCalled();
    expect(map.getSelection()).toEqual(selection);
    expect(map.canUndo()).toBe(false);
    expect(map.canRedo()).toBe(false);
    expect(history).not.toHaveBeenCalled();
    expect(liveDataset.editVersion).toBe(editVersion);
    expect(liveDataset.attributeVersion).toBe(attributeVersion);
  } finally {
    await map.dispose();
  }
});

it('deletes and restores native rows in place when the data property is read-only', async () => {
  const rows = [{ name: 'A' }, { name: 'B' }];
  const table = getDefaultMapshaperAdapter().createDataTable(rows);
  const layer = points('native', table);
  Object.defineProperty(layer, 'data', { writable: false });
  const { map } = await createMap({ layers: [layer] });
  try {
    map.select([ref('native')]);
    expect(map.deleteSelected()).toBe(true);
    expect(layer.data).toBe(table);
    expect(table.getRecords?.()).toEqual([{ name: 'B' }]);
    expect(map.undo()).toBe(true);
    expect(layer.data).toBe(table);
    expect(table.getRecords?.()).toEqual([{ name: 'A' }, { name: 'B' }]);
  } finally {
    await map.dispose();
  }
});

it.each([
  'addField',
  'removeField',
] as const)('%s rejects an indexed table without changing its schema, rows, or history', async (operation) => {
  const rows = [{ name: 'A' }, { name: 'B' }];
  const layer = points('indexed', { size: () => rows.length, getRecordAt: (id) => rows[id]! });
  const fields = [{ name: 'name', type: 'string' }] as const;
  layer.fields = fields;
  const { map, source, liveDataset } = await createMap({ layers: [layer] });
  try {
    const { attributeVersion } = liveDataset;
    const history = vi.fn();
    map.on('historychange', history);
    expect(
      map.attributes[operation]({
        source: source.id,
        target: 'indexed',
        field: operation === 'addField' ? 'flag' : 'name',
      }),
    ).toMatchObject({ ok: false, error: { kind: 'validation', field: 'target' } });
    expect(map.undo()).toBe(false);
    expect(map.redo()).toBe(false);
    expect(source.getLayers()[0]?.fields).toBe(fields);
    expect(rows).toEqual([{ name: 'A' }, { name: 'B' }]);
    expect(liveDataset.attributeVersion).toBe(attributeVersion);
    expect(history).not.toHaveBeenCalled();
  } finally {
    await map.dispose();
  }
});

it.each([
  0, 2,
])('adds and removes fields reversibly on a bulk table with %i rows', async (count) => {
  const rows = Array.from({ length: count }, (_, index) => ({ name: `row ${index}` }));
  const layer = points('bulk', { getRecords: () => rows });
  layer.shapes = layer.shapes?.slice(0, count) ?? null;
  layer.fields = [{ name: 'name', type: 'string' }];
  const { map, source } = await createMap({ layers: [layer] });
  try {
    const target = { source: source.id, target: 'bulk' };
    const before = structuredClone(rows);
    expect(map.attributes.addField({ ...target, field: 'flag', defaultValue: false }).ok).toBe(
      true,
    );
    const enlarged = before.map((row) => ({ ...row, flag: false }));
    expect(rows).toEqual(enlarged);
    expect(layer.fields?.map(({ name }) => name)).toEqual(['name', 'flag']);
    expect(map.attributes.removeField({ ...target, field: 'name' }).ok).toBe(true);
    const reduced = before.map(() => ({ flag: false }));
    expect(rows).toEqual(reduced);
    expect(layer.fields?.map(({ name }) => name)).toEqual(['flag']);
    expect(map.undo()).toBe(true);
    expect(rows).toEqual(enlarged);
    expect(layer.fields?.map(({ name }) => name)).toEqual(['name', 'flag']);
    expect(map.undo()).toBe(true);
    expect(rows).toEqual(before);
    expect(layer.fields?.map(({ name }) => name)).toEqual(['name']);
    expect(map.redo()).toBe(true);
    expect(map.redo()).toBe(true);
    expect(rows).toEqual(reduced);
    expect(layer.fields?.map(({ name }) => name)).toEqual(['flag']);
  } finally {
    await map.dispose();
  }
});
