import { expect, it, onTestFinished, vi } from 'vitest';
import { createWorkspace } from '../../../src';
import { analysisPreset } from '../../../src/runtime/plugins/analysis';
import { historyPlugin } from '../../../src/runtime/plugins/editing/mutation';

const rows = [
  { class: 'Low', score: 10, pop: null },
  { class: 'High', score: 20, pop: 20 },
  { class: 'Rare', score: 0, pop: 3 },
  { class: 'Low', score: 15 },
];
async function setup() {
  const w = await createWorkspace({ preset: analysisPreset, plugins: [historyPlugin] });
  onTestFinished(() => w.dispose());
  await w.addSource('a', {
    type: 'vector',
    data: {
      type: 'FeatureCollection',
      features: rows.map((properties, i) => ({
        type: 'Feature',
        id: i * 100 + 1,
        geometry: i === 3 ? null : { type: 'Point', coordinates: [i, 2 * i] },
        properties,
      })),
    },
  });
  const layer = { sourceId: 'a', dataLayerId: w.getSource('a')!.getLayers()[0].id };
  const page = () => w.features.page(layer, { geometry: true }).items;
  const commit = vi.fn();
  w.on('commit', commit);
  await w.history.clear();
  return { w, layer, page, commit, ops: w.operations };
}

it('computes one guarded typed column from the original values and restores it as one history entry', async () => {
  const { w, layer, page, commit, ops } = await setup();
  const before = page().map((item) => item.properties);
  const original = w.features.describe(layer);
  const result = await ops.run('fields.calculate', {
    layer,
    field: 'grade',
    type: 'string',
    where: ['>=', ['get', 'score'], 10],
    expression: [
      'concat',
      ['lower', ['get', 'class']],
      ['case', ['is-null', ['get', 'pop']], '?', '!'],
    ],
  });
  expect(result.changed).toBe(true);
  expect(commit).toHaveBeenCalledOnce();
  expect(w.features.describe(layer).fields.at(-1)).toMatchObject({
    name: 'grade',
    type: 'string',
    nullable: true,
  });
  expect(page().map((item) => item.properties)).toStrictEqual([
    { ...rows[0], grade: 'low?' },
    { ...rows[1], grade: 'high!' },
    rows[2],
    { ...rows[3], grade: 'low?' },
  ]);
  expect(w.features.describe(layer).rowRevision).toBe(original.rowRevision);
  expect(w.features.describe(layer).snapshot.geometryRevision).toBe(
    original.snapshot.geometryRevision,
  );
  await w.history.undoAsync();
  expect(page().map((item) => item.properties)).toStrictEqual(before);
  expect(w.features.describe(layer).fields).toStrictEqual(original.fields);
  expect(w.history.canUndo()).toBe(false);
  await w.history.redoAsync();
  expect(page()[0].properties?.grade).toBe('low?');
});

it.each([
  [
    ['+', ['get', 'score'], ['coalesce', ['get', 'pop'], 2]],
    [12, 40, 3, 17],
  ],
  [
    ['case', ['==', ['get', 'score'], 0], 0, ['/', 100, ['get', 'score']]],
    [10, 5, 0, 100 / 15],
  ],
  [
    ['concat', ['upper', ['get', 'class']], ['get', 'score']],
    ['LOW10', 'HIGH20', 'RARE0', 'LOW15'],
  ],
  [
    ['has', 'pop'],
    [true, true, true, false],
  ],
  [['row'], [0, 1, 2, 3]],
  [['id'], [1, 101, 201, 301]],
  [['empty'], [false, false, false, true]],
  [
    ['not', ['and', ['>', ['get', 'score'], 14], ['has', 'pop']]],
    [true, false, true, true],
  ],
  ['score = Math.random()', Array(4).fill('score = Math.random()')],
] as const)('evaluates a closed value expression %#', async (expression, expected) => {
  const { ops, layer, page } = await setup();
  await ops.run('fields.calculate', { layer, field: 'answer', expression });
  expect(page().map((entry) => entry.properties?.answer)).toStrictEqual(expected);
});

it.each([false, true])(
  'filters stable keys and removes empty geometries atomically, including inversion %s',
  async (invert) => {
    const { w, layer, page, commit, ops } = await setup();
    const state = page().map(({ geometry, properties, feature }) => ({
      geometry,
      properties,
      feature,
    }));
    const expected = invert ? [state[2]] : [state[0], state[1]];
    await ops.run('features.filter', {
      layer,
      where: ['>=', ['get', 'score'], 10],
      invert,
      removeEmpty: true,
    });
    expect(
      page().map(({ geometry, properties, feature }) => ({ geometry, properties, feature })),
    ).toEqual(expected);
    expect(commit).toHaveBeenCalledOnce();
    expect(await w.history.undoAsync()).toBe(true);
    expect(
      page().map(({ geometry, properties, feature }) => ({ geometry, properties, feature })),
    ).toEqual(state);
    await w.history.redoAsync();
    expect(w.features.ids(layer).items).toEqual(expected.map((entry) => entry.feature.featureId));
  },
);

it.each([false, true])(
  'prunes literal fields per declared order with invert %s, including late and null values',
  async (invert) => {
    const { w, ops, layer, page, commit } = await setup();
    await ops.run('fields.keep', { layer, fields: ['pop', 'class'], invert });
    expect(w.attributes.fields(layer).map((field) => field.name)).toEqual(
      invert ? ['score'] : ['class', 'pop'],
    );
    expect(page().map((row) => row.properties)).toStrictEqual(
      rows.map(({ score, ...rest }) => (invert ? { score } : rest)),
    );
    expect(commit).toHaveBeenCalledOnce();
    await w.history.undoAsync();
    expect(page().map((row) => row.properties)).toStrictEqual(rows);
    await w.history.redoAsync();
    expect(w.attributes.fields(layer).map((field) => field.name)).toEqual(
      invert ? ['score'] : ['class', 'pop'],
    );
  },
);

it('rejects malformed results or invalid ASTs with no partial publication or newly added field', async () => {
  const { w, layer, ops, commit } = await setup();
  const unchanged = w.features.describe(layer);
  const cycle: unknown[] = ['not'];
  cycle.push(cycle);
  const deep: unknown[] = Array.from({ length: 22 }).reduce<unknown[]>(
    (prior) => ['not', prior],
    ['empty'],
  );
  const sparse = ['+', 1, 5];
  Reflect.deleteProperty(sparse, 1);
  const invalid = [
    cycle,
    deep,
    sparse,
    ['get', 'missing'],
    ['get', 'toString'],
    ['+', 2],
    ['/', 4, 0],
    ['+', 1, '2'],
    ['*', Number.MAX_VALUE, 3],
    ['case', 1, true, false],
    ['eval', 'alert(1)'],
    ['get', 'score', 'bad'],
    ['lower', false],
    ['get', { path: 'class' }],
    ['+', 1, 2, ...Array(256).fill(0)],
    ['coalesce', false, ['no-op']],
    Number.NaN,
    undefined,
    { name: 'x' },
  ];
  for (const expression of invalid) {
    await expect(
      ops.runDynamic('fields.calculate', { layer, field: 'output', expression }),
    ).rejects.toThrow();
    expect(w.features.describe(layer)).toStrictEqual(unchanged);
    expect(w.history.canUndo()).toBe(false);
    expect(commit).not.toHaveBeenCalled();
  }
  await expect(
    ops.run('fields.calculate', {
      layer,
      field: 'score',
      expression: ['case', ['==', ['row'], 3], 'bad', 1],
    }),
  ).rejects.toThrow();
  expect(w.features.describe(layer)).toStrictEqual(unchanged);
  expect(commit).not.toHaveBeenCalled();
});

it('infers mixed scalar output across all rows and respects an explicit type atomically', async () => {
  const { w, layer, ops, page, commit } = await setup();
  const input = {
    layer,
    field: 'mixed',
    expression: ['case', ['==', ['row'], 3], 'unranked', ['get', 'score']],
  } as const;
  await expect(ops.run('fields.calculate', { ...input, type: 'float64' })).rejects.toThrow();
  expect(commit).not.toHaveBeenCalled();
  await ops.run('fields.calculate', input);
  expect(w.features.describe(layer).fields.at(-1)).toMatchObject({ name: 'mixed', type: 'json' });
  expect(page().map((row) => row.properties?.mixed)).toEqual([10, 20, 0, 'unranked']);
  expect(commit).toHaveBeenCalledOnce();
  await w.history.undoAsync();
  expect(page().map((row) => row.properties)).toStrictEqual(rows);
});

it('keeps a no-op predicate inert and can remove every feature without dropping the declared schema', async () => {
  const { w, ops, layer, page, commit } = await setup();
  const original = w.features.describe(layer);
  expect(await ops.run('features.filter', { layer, where: true })).toEqual({ changed: false });
  expect(w.features.describe(layer)).toEqual(original);
  expect(
    await ops.run('fields.calculate', { layer, field: 'score', expression: ['get', 'score'] }),
  ).toEqual({ changed: false });
  expect(commit).not.toHaveBeenCalled();
  await ops.run('features.filter', { layer, where: false });
  expect(page()).toEqual([]);
  expect(w.attributes.fields(layer)).toEqual(original.fields);
  expect(w.getSource('a')?.getBounds()).toBeUndefined();
  expect(commit).toHaveBeenCalledOnce();
  await w.history.undoAsync();
  expect(page().map((row) => row.properties)).toStrictEqual(rows);
});
it.each([
  {},
  { where: 'score>1' },
  { where: 1 },
  { where: null },
  { where: ['get', 'class'] },
  { where: true, invert: 'yes' },
])('validates predicate shape before touching any feature %#', async (options) => {
  const { w, ops, layer, commit } = await setup();
  await expect(ops.runDynamic('features.filter', { layer, ...options })).rejects.toThrow();
  expect(w.history.canUndo()).toBe(false);
  expect(commit).not.toHaveBeenCalled();
});

it('keeps literal reserved names independent from the record prototype and the next declaration', async () => {
  const { w, ops, layer, page } = await setup();
  const literals = ['__proto__', 'constructor', 'toString', 'label.#1', 'group,main', '*'];
  for (const field of literals) {
    await ops.run('fields.calculate', { layer, field, expression: ['get', 'class'] });
    expect(page().map((item) => Object.hasOwn(item.properties!, field))).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(page().map((item) => item.properties![field])).toEqual(rows.map((item) => item.class));
  }
  expect(Object.prototype).not.toHaveProperty('polluted');
  await ops.run('fields.keep', { layer, fields: ['*', '__proto__', 'constructor'] });
  expect(w.attributes.fields(layer).map((field) => field.name)).toEqual([
    '__proto__',
    'constructor',
    '*',
  ]);
  expect(page()[1].properties).toEqual({ ['__proto__']: 'High', constructor: 'High', '*': 'High' });
  await w.history.undoAsync();
  for (const field of literals.toReversed()) {
    await w.history.undoAsync();
    expect(Object.hasOwn(page()[0].properties!, field)).toBe(false);
  }
  expect(page().map((item) => item.properties)).toStrictEqual(rows);
});

it('computes hole-aware planar area and total boundary length for filter expressions without editing the original shared boundary', async () => {
  const { w, ops } = await setup();
  const shell = (x: number) => [
    [x, 0],
    [x + 4, 0],
    [x + 4, 4],
    [x, 4],
    [x, 0],
  ];
  const hole = [
    [1, 1],
    [1, 2],
    [2, 2],
    [2, 1],
    [1, 1],
  ];
  await w.addSource('plots', {
    type: 'vector',
    data: {
      type: 'FeatureCollection',
      features: [[shell(0), hole], [shell(4)]].map((coordinates, index) => ({
        type: 'Feature',
        id: index + 1,
        geometry: { type: 'Polygon', coordinates },
        properties: {},
      })),
    },
  });
  const layer = { sourceId: 'plots', dataLayerId: w.getSource('plots')!.getLayers()[0].id };
  await w.history.clear();
  const a = { ...layer, featureId: 1 };
  const b = { ...layer, featureId: 2 };
  const shared = w.topology
    .parts(a)
    .flat()
    .find((ref) => w.topology.owners(ref).length === 2)!;
  await ops.run('fields.calculate', { layer, field: 'perimeter', expression: ['length'] });
  await ops.run('fields.calculate', { layer, field: 'area', expression: ['area'] });
  expect(w.getProperties(a)).toEqual({ area: 15, perimeter: 20 });
  expect(w.getProperties(b)).toEqual({ area: 16, perimeter: 16 });
  expect(w.topology.owners(shared)).toHaveLength(2);
  const base = w.features.page(layer, { geometry: true }).items;
  await ops.run('features.filter', { layer, where: ['>', ['area'], 15] });
  expect(w.features.ids(layer).items).toEqual([2]);
  expect(w.getProperties(b)).toEqual({ area: 16, perimeter: 16 });
  expect(w.features.bounds(b)).toEqual([4, 0, 8, 4]);
  expect(() => w.topology.owners(shared)).toThrow();
  await w.history.undoAsync();
  expect(
    w.topology.owners(
      w.topology
        .parts(a)
        .flat()
        .find((ref) => w.topology.owners(ref).length === 2)!,
    ),
  ).toHaveLength(2);
  expect(w.features.page(layer, { geometry: true }).items.map((item) => item.geometry)).toEqual(
    base.map((item) => item.geometry),
  );
});

it.each([
  null,
  {},
  42,
  '*',
  [],
  ['district'],
  ['score', 'score'],
  ['score', 1],
  ['toString'],
  ['pop', null],
])('rejects malformed or undeclared column selections %#', async (fields) => {
  const { w, layer, ops, commit, page } = await setup();
  await expect(ops.runDynamic('fields.keep', { layer, fields })).rejects.toThrow();
  expect(page().map((row) => row.properties)).toStrictEqual(rows);
  expect(w.history.canUndo()).toBe(false);
  expect(commit).not.toHaveBeenCalled();
});
