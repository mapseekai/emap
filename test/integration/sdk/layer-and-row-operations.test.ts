import { expect, it, onTestFinished, vi } from 'vitest';
import { createWorkspace } from '../../../src';
import { analysisPreset } from '../../../src/runtime/plugins/analysis';
import { historyPlugin } from '../../../src/runtime/plugins/editing/mutation';

async function setup() {
  const w = await createWorkspace({ preset: analysisPreset, plugins: [historyPlugin] });
  onTestFinished(() => w.dispose());
  async function load(sourceId: string, x = 0, lines = false) {
    const data = {
      type: 'FeatureCollection',
      features: [4, 9, 4, 2].map((n, i) => ({
        type: 'Feature',
        id: 'p' + i,
        properties: { sector: i % 2 ? 'odd' : 'even', rank: n, 'n,1': 'v' + i },
        geometry: lines
          ? {
              type: 'LineString',
              coordinates: [
                [x + i, 0],
                [x + i, 1],
              ],
            }
          : { type: 'Point', coordinates: [x + i, i] },
      })),
    };
    await w.addSource(sourceId, { type: 'vector', data }, { target: 'new' });
    return { sourceId, dataLayerId: w.getSource(sourceId)!.getLayers()[0].id };
  }
  const layer = await load('rows');
  const address = (i: number) => ({ ...layer, featureId: 'p' + i });
  const rows = (target = layer) =>
    w.features
      .page(target, { geometry: true })
      .items.map((r) => ({ id: r.feature.featureId, props: r.properties, shape: r.geometry }));
  const before = rows();
  const commit = vi.fn();
  w.on('commit', commit);
  await w.history.clear();
  async function replay() {
    const changed = rows();
    expect(changed).not.toEqual(before);
    expect(commit).toHaveBeenCalledOnce();
    expect(await w.history.undoAsync()).toBe(true);
    expect(rows()).toStrictEqual(before);
    expect(await w.history.redoAsync()).toBe(true);
    expect(rows()).toStrictEqual(changed);
    expect(commit).toHaveBeenCalledTimes(3);
  }
  return { w, layer, load, address, rows, before, commit, replay };
}

it.each([true, false])(
  'sorts numbers descending=%s, preserving ties and the ID-geometry-record correspondence across replay',
  async (descending) => {
    const { w, layer, before, rows, replay } = await setup();
    const result = await w.operations.run('features.sort', { layer, field: 'rank', descending });
    expect(result.changed).toBe(true);
    expect(rows()).toEqual((descending ? [1, 0, 2, 3] : [3, 0, 2, 1]).map((i) => before[i]));
    await replay();
  },
);

it.each(['sector', 'rank', 'n,1'])(
  'deduplicates by exact field %s and keeps the first stable feature in each group',
  async (field) => {
    const { w, layer, rows, before, replay, commit } = await setup();
    const result = await w.operations.run('features.unique', { layer, field });
    const expected = field === 'sector' ? [0, 1] : field === 'rank' ? [0, 1, 3] : [0, 1, 2, 3];
    expect(rows()).toEqual(expected.map((i) => before[i]));
    if (expected.length === 4) {
      expect(result.changed).toBe(false);
      expect(commit).not.toHaveBeenCalled();
      expect(w.history.canUndo()).toBe(false);
    } else await replay();
  },
);

it.each(['sector', 'rank', 'n,1'])(
  'publishes a single source with exact nonoverlapping partition membership for %s',
  async (field) => {
    const { w, layer, rows, before, commit } = await setup();
    const snap = w.features.snapshot(layer);
    const result = await w.operations.run('layers.split', { layer, field });
    const names = w
      .getSource(result.sourceId)!
      .getLayers()
      .map((x) => x.name);
    const groups = Map.groupBy(before, (item) => String(item.props?.[field]));
    expect(names).toEqual([...groups.keys()]);
    expect(result.layers).toHaveLength(groups.size);
    for (const [i, ref] of result.layers.entries()) {
      expect(ref.sourceId).toEqual(result.sourceId);
      expect(rows(ref)).toEqual(groups.get(names[i]));
    }
    expect(rows()).toEqual(before);
    expect(w.features.snapshot(layer)).toEqual(snap);
    expect(commit).toHaveBeenCalledOnce();
    expect(await w.history.undoAsync()).toBe(true);
    expect(w.getSource(result.sourceId)).toBeUndefined();
    expect(rows()).toEqual(before);
    expect(await w.history.redoAsync()).toBe(true);
    expect(result.layers.flatMap((r) => rows(r))).toHaveLength(4);
  },
);

it.each(['rename,field', 'mixed names', '名(指标)', 'district=zone'])(
  'preserves the exact structured field identifier %s through swaps, updates and undo',
  async (name) => {
    const { w, layer, address, rows, before, commit } = await setup();
    await w.operations.run('fields.rename', {
      layer,
      fields: { sector: 'n,1', 'n,1': 'sector', rank: name },
    });
    expect(w.getProperties(address(1))).toEqual({ 'n,1': 'odd', sector: 'v1', [name]: 9 });
    await w.attributes.update(address(2), { [name]: 13 });
    expect(rows()[2].props?.[name]).toBe(13);
    expect(rows()[2].id).toBe('p2');
    expect(commit).toHaveBeenCalledTimes(2);
    await w.history.undoAsync();
    expect(rows()[2].props?.[name]).toBe(4);
    await w.history.undoAsync();
    expect(rows()).toStrictEqual(before);
  },
);

it.each(['wards', 'north,west', '行政区'])(
  'retains every ID and source-layer address when renaming a layer to %s',
  async (name) => {
    const { w, layer, rows, before, commit } = await setup();
    const original = w.getSource('rows')!.getLayers()[0];
    await w.operations.run('layers.rename', { layer, name });
    const current = () => w.getSource('rows')!.getLayers()[0];
    expect(current()).toMatchObject({ id: original.id, name });
    expect(rows()).toEqual(before);
    expect(commit).toHaveBeenCalledOnce();
    await w.history.undoAsync();
    expect(current().name).toBe(original.name);
    await w.history.redoAsync();
    expect(current().name).toBe(name);
  },
);

it.each([
  ['fields.rename', { fields: { rank: 'sector' } }],
  ['fields.rename', { fields: { missing: 'x' } }],
  ['fields.rename', { fields: {} }],
  ['fields.rename', { fields: { rank: 'x', sector: 'x' } }],
  ['layers.rename', { name: ' ' }],
  ['features.sort', { field: 'missing' }],
  ['features.sort', { field: 'sector', descending: 1 }],
  ['features.unique', { field: ['rank'] }],
  ['layers.split', { field: 'sector,rank' }],
  ['features.sort', { field: 'rank', expression: 'other' }],
] as const)('rejects malformed or ambiguous %s input %j atomically', async (id, options) => {
  const { w, layer, rows, before, commit } = await setup();
  const prior = w.features.snapshot(layer);
  await expect(w.operations.runDynamic(id, { layer, ...options })).rejects.toThrow();
  expect(w.features.snapshot(layer)).toStrictEqual(prior);
  expect(rows()).toEqual(before);
  expect(commit).not.toHaveBeenCalled();
  expect(w.history.canUndo()).toBe(false);
});

it('writes a whole computed classification by stable IDs in reverse order and replies with a single undoable schema change', async () => {
  const { w, layer, before, address, replay } = await setup();
  const ids = before.toReversed().map((row) => row.id);
  const values = ids.map((id) =>
    Number(w.getProperties({ ...layer, featureId: id }).rank) >= 4 ? 'high' : 'low',
  );
  await w.mutation.apply({
    base: [w.features.snapshot(layer)],
    changes: [
      {
        type: 'field.add',
        target: layer,
        field: { name: 'class', type: 'string', defaultValue: 'unrated' },
      },
      { type: 'attribute.column', target: layer, field: 'class', ids, values },
    ],
  });
  expect(w.getProperties(address(0))).toMatchObject({ class: 'high', rank: 4 });
  expect(w.getProperties(address(3))).toMatchObject({ class: 'low', rank: 2 });
  await replay();
});

it.each(['missing', 'duplicate', 'short', 'wrong-type'] as const)(
  'rolls back a matching table write if joined IDs or values are %s',
  async (mode) => {
    const { w, layer, rows, before, commit } = await setup();
    const ids = ['p0', mode === 'missing' ? 'bad' : mode === 'duplicate' ? 'p0' : 'p1'];
    const values = mode === 'short' ? [3] : [3, mode === 'wrong-type' ? 'nine' : 9];
    await expect(
      w.mutation.apply({
        base: [w.features.snapshot(layer)],
        changes: [
          {
            type: 'field.add',
            target: layer,
            field: { name: 'sum', type: 'int32', defaultValue: 0 },
          },
          { type: 'attribute.column', target: layer, field: 'sum', ids, values },
        ],
      }),
    ).rejects.toThrow();
    expect(rows()).toEqual(before);
    expect(commit).not.toHaveBeenCalled();
    expect(w.attributes.fields(layer).map((field) => field.name)).not.toContain('sum');
    expect(w.history.canUndo()).toBe(false);
  },
);

it('joins values by keys after a reorder and materializes unmatched defaults, preserving every input ID', async () => {
  const { w, layer, rows, before, address } = await setup();
  const table = new Map([
    ['v3', 18],
    ['v0', 7],
    ['v2', 12],
  ]);
  await w.operations.run('features.sort', { layer, field: 'rank' });
  const changes = rows().flatMap(({ id, props }) => {
    const value = table.get(String(props?.['n,1']));
    return value === undefined
      ? []
      : [
          {
            type: 'attribute.update' as const,
            target: { ...layer, featureId: id },
            set: { lookup: value },
          },
        ];
  });
  await w.mutation.apply({
    base: [w.features.snapshot(layer)],
    changes: [
      {
        type: 'field.add',
        target: layer,
        field: { name: 'lookup', type: 'int32', defaultValue: 0 },
      },
      ...changes,
    ],
  });
  expect(before.map((_, i) => w.getProperties(address(i)).lookup)).toEqual([7, 0, 12, 18]);
  expect(rows().map((x) => x.id)).toEqual(['p3', 'p0', 'p2', 'p1']);
  await w.history.undoAsync();
  expect(w.getProperties(address(3))).not.toHaveProperty('lookup');
  await w.history.undoAsync();
  expect(rows()).toEqual(before);
});

it('merges two native layers with colliding feature IDs into a new source with eight unique stable addresses', async () => {
  const { w, layer, rows, load, before } = await setup();
  const right = await load('right', 20);
  const original = rows(right);
  const output = await w.operations.run('layers.merge', { layers: [layer, right], name: 'joint' });
  const records = rows(output.layer);
  expect(records).toHaveLength(8);
  expect(new Set(records.map((r) => r.id)).size).toBe(8);
  expect(records.map((r) => r.props)).toEqual([...before, ...original].map((r) => r.props));
  expect(w.getSource(output.layer.sourceId)?.getBounds()).toEqual([0, 0, 23, 3]);
  expect(rows()).toEqual(before);
  expect(rows(right)).toEqual(original);
  await w.history.undoAsync();
  expect(w.hasSource(output.layer.sourceId)).toBe(false);
  await w.history.redoAsync();
  expect(rows(output.layer)).toEqual(records);
});

it.each(['single', 'duplicate', 'missing', 'mixed', 'wrong-layer'] as const)(
  'validates %s layer merge before directory publication',
  async (mode) => {
    const { w, layer, load, before, rows, commit } = await setup();
    const other = await load('next', 20, mode === 'mixed');
    await w.history.clear();
    commit.mockClear();
    const bad = {
      ...other,
      ...(mode === 'missing'
        ? { sourceId: 'bad' }
        : mode === 'wrong-layer'
          ? { dataLayerId: 'missing' }
          : {}),
    };
    await expect(
      w.operations.run('layers.merge', {
        layers: mode === 'single' ? [layer] : [layer, mode === 'duplicate' ? layer : bad],
      }),
    ).rejects.toThrow();
    expect(rows()).toEqual(before);
    expect(commit).not.toHaveBeenCalled();
    expect(w.history.canUndo()).toBe(false);
  },
);

it.each(['new', 'existing'] as const)(
  'rebuilds joint topology in a %s dataset without changing logical source ownership',
  async (mode) => {
    const { w, load, rows, commit } = await setup();
    const a = await load('west', 0, true),
      b = await load('east', 3, true);
    const first = rows(a),
      second = rows(b);
    expect(w.features.snapshot(a).datasetId).not.toBe(w.features.snapshot(b).datasetId);
    await w.history.clear();
    commit.mockClear();
    await w.operations.run('sources.regroup', {
      sources: mode === 'new' ? ['west', 'east'] : ['west'],
      target: mode === 'new' ? 'new' : { source: 'east' },
    });
    expect(w.features.snapshot(a).datasetId).toBe(w.features.snapshot(b).datasetId);
    expect(rows(a)).toEqual(first);
    expect(rows(b)).toEqual(second);
    expect(commit).toHaveBeenCalledOnce();
    await w.history.undoAsync();
    expect(w.features.snapshot(a).datasetId).not.toBe(w.features.snapshot(b).datasetId);
    await w.history.redoAsync();
    expect(w.features.snapshot(a).datasetId).toBe(w.features.snapshot(b).datasetId);
  },
);

it.each([1, 2, 3, 4])(
  'iterates a real table in pages of %d with a pinned revision and no geometry expansion by default',
  async (limit) => {
    const { w, layer, before } = await setup();
    const seen = [];
    for await (const page of w.features.batches(layer, { limit, fields: ['rank'] })) {
      expect(page.items.length).toBeLessThanOrEqual(limit);
      expect(page.snapshot).toEqual(w.features.snapshot(layer));
      expect(page.count).toBe(4);
      for (const row of page.items) {
        expect(row.properties).toEqual({ rank: before[row.row].props?.rank });
        expect(row).not.toHaveProperty('geometry');
        expect(w.features.fromRow(layer, row.row, page.snapshot)).toEqual(row.feature);
        seen.push(row.feature.featureId);
      }
    }
    expect(seen).toEqual(before.map((r) => r.id));
  },
);
it.each(['sort', 'value', 'delete', 'undo', 'redo'] as const)(
  'invalidates a row cursor on %s and resolves the same stable key independently of row order',
  async (mode) => {
    const { w, layer, address } = await setup();
    if (mode === 'undo' || mode === 'redo') await w.attributes.update(address(1), { rank: 99 });
    if (mode === 'redo') await w.history.undoAsync();
    const pages = w.features.batches(layer, { limit: 1, geometry: true })[Symbol.asyncIterator]();
    const first = await pages.next();
    if (first.done) throw Error('No first page');
    const snapshot = first.value.snapshot;
    if (mode === 'sort') await w.operations.run('features.sort', { layer, field: 'rank' });
    if (mode === 'value') await w.attributes.update(address(2), { rank: -1 });
    if (mode === 'delete')
      await w.mutation.apply({
        base: [snapshot],
        changes: [{ type: 'feature.delete', target: address(2) }],
      });
    if (mode === 'undo') await w.history.undoAsync();
    if (mode === 'redo') await w.history.redoAsync();
    await expect(pages.next()).rejects.toThrow();
    expect(() => w.features.fromRow(layer, 0, snapshot)).toThrow();
    expect(() => w.features.page(layer, { snapshot, offset: 1 })).toThrow();
    expect(w.features.get(address(0), { geometry: true })).toMatchObject({
      geometry: { coordinates: [0, 0] },
      properties: { rank: 4 },
    });
    const head = w.features.snapshot(layer);
    expect(w.features.fromRow(layer, 0, head)).toEqual(address(mode === 'sort' ? 3 : 0));
  },
);

it.each([
  { limit: 0 },
  { limit: 65537 },
  { limit: 2.5 },
  { offset: -1 },
  { offset: 5 },
  { offset: 0.5 },
])('rejects invalid page request %j without evaluating partial records', async (invalid) => {
  const { w, layer, before, rows } = await setup();
  expect(() => w.features.page(layer, invalid)).toThrow();
  expect(() => w.features.ids(layer, invalid)).toThrow();
  expect(rows()).toEqual(before);
});

it('aborts a pinned traversal between batches and leaves its backing history untouched', async () => {
  const { w, layer, commit } = await setup();
  const ac = new AbortController();
  const signal = {
    get aborted() {
      return ac.signal.aborted;
    },
    onAbort(listener: () => void) {
      ac.signal.addEventListener('abort', listener);
      return () => ac.signal.removeEventListener('abort', listener);
    },
  };
  const pages = w.features.batches(layer, { limit: 1, signal })[Symbol.asyncIterator]();
  expect((await pages.next()).done).toBe(false);
  ac.abort();
  await expect(pages.next()).rejects.toThrow();
  expect((await pages.next()).done).toBe(true);
  expect(commit).not.toHaveBeenCalled();
  expect(w.history.canUndo()).toBe(false);
});

it('keeps detached geometry, attributes and row keys from becoming an implicit update channel', async () => {
  const { w, layer, before, address, rows, commit } = await setup();
  const page = w.features.page(layer, { geometry: true });
  const entry = page.items[0];
  expect(entry.geometry?.type).toBe('Point');
  if (entry.geometry?.type === 'Point') entry.geometry.coordinates[0] = 900;
  Reflect.set(entry.properties!, 'rank', -99);
  Reflect.set(entry.feature, 'featureId', 'bad');
  Reflect.set(w.getProperties(address(0)), 'sector', 'bad');
  expect(rows()).toEqual(before);
  expect(w.features.fromRow(layer, 0, page.snapshot)).toEqual(address(0));
  expect(w.features.bounds(address(0))).toEqual([0, 0, 0, 0]);
  expect(commit).not.toHaveBeenCalled();
  expect(w.history.canUndo()).toBe(false);
});

it.each([0, 90, 180, 270])(
  'publishes a %i degree rotation about a fixed center as one grouped native edit',
  async (angle) => {
    const { w, layer, address, rows, before, commit } = await setup();
    const rad = (angle * Math.PI) / 180;
    const staged = [0, 1, 2].map((i) => {
      const x = i - 1,
        y = i - 1;
      const round = (value: number) => Math.round(value * 1e9) / 1e9 || 0;
      return {
        type: 'feature.replace' as const,
        target: address(i),
        geometry: {
          type: 'Point',
          coordinates: [
            round(1 + x * Math.cos(rad) - y * Math.sin(rad)),
            round(1 + x * Math.sin(rad) + y * Math.cos(rad)),
          ],
        },
      };
    });
    await w.mutation.apply({ base: [w.features.snapshot(layer)], changes: staged });
    expect(w.features.bounds(address(0))).toEqual(
      [
        [0, 0, 0, 0],
        [2, 0, 2, 0],
        [2, 2, 2, 2],
        [0, 2, 0, 2],
      ][angle / 90],
    );
    expect(rows()[3]).toEqual(before[3]);
    if (angle !== 0) {
      expect(commit).toHaveBeenCalledOnce();
      await w.history.undoAsync();
      expect(rows()).toEqual(before);
    }
  },
);

it.each([0.5, 1.5, 3])(
  'scales a stable subset about a common origin by %f without changing non-selected records',
  async (scale) => {
    const { w, layer, address, rows, before, replay } = await setup();
    const targets = [1, 3];
    await w.mutation.apply({
      base: [w.features.snapshot(layer)],
      changes: targets.map((i) => ({
        type: 'feature.replace',
        target: address(i),
        geometry: { type: 'Point', coordinates: [scale * i, scale * i] },
      })),
    });
    for (const i of targets)
      expect(w.features.bounds(address(i))).toEqual([i * scale, i * scale, i * scale, i * scale]);
    expect(rows()[0]).toEqual(before[0]);
    expect(rows()[2]).toEqual(before[2]);
    await replay();
  },
);
