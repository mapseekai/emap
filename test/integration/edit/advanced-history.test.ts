import { expect, it, onTestFinished, vi } from 'vitest';
import { createWorkspace, editorPreset, type ArcRef } from '../../../src';
import type { XY } from '../../../src/domain/data/dataset';
import type { AdvancedEdit } from '../../../src/domain/edit/advanced';
const path = (coordinates: unknown) => ({ type: 'LineString', coordinates });
const area = (x: number, y: number, size: number): XY[] => [
  [x, y],
  [x, y + size],
  [x + size, y + size],
  [x + size, y],
  [x, y],
];
const poly = (...rings: XY[][]) => ({ type: 'Polygon', coordinates: rings });
async function draw(...geometries: object[]) {
  const w = await createWorkspace({ preset: editorPreset });
  onTestFinished(() => w.dispose());
  await w.addSource('sketch', {
    type: 'vector',
    data: {
      type: 'FeatureCollection',
      features: geometries.map((geometry, i) => ({
        type: 'Feature',
        id: i + 10,
        properties: { name: 'lot ' + i, value: i },
        geometry,
      })),
    },
  });
  await w.history.clear();
  const target = { sourceId: 'sketch', dataLayerId: w.getSource('sketch')!.getLayers()[0].id };
  const row = (featureId: number) => ({ ...target, featureId });
  const data = () =>
    w.features.page(target, { geometry: true }).items.map(({ feature, properties, geometry }) => ({
      id: feature.featureId,
      properties,
      geometry,
    }));
  const before = data();
  const commit = vi.fn();
  w.on('commit', commit);
  return { w, target, row, commit, data, before };
}
async function replay({ w, data, before, commit }: Awaited<ReturnType<typeof draw>>) {
  const after = data();
  expect(after).not.toEqual(before);
  expect(commit).toHaveBeenCalledOnce();
  expect(await w.history.undoAsync()).toBe(true);
  expect(data()).toStrictEqual(before);
  expect(w.history.canUndo()).toBe(false);
  expect(await w.history.redoAsync()).toBe(true);
  expect(data()).toStrictEqual(after);
  expect(commit).toHaveBeenCalledTimes(3);
}
it.each([false, true])(
  'keeps the largest directed piece and all donor values at the original ID (reversed %s)',
  async (reverse) => {
    const line = [
      [0, 0],
      [4, 0],
      [8, 0],
    ];
    const f = await draw(
      path(reverse ? line.toReversed() : line),
      path([
        [8, 0],
        [0, 0],
      ]),
      path([
        [100, 0],
        [101, 0],
      ]),
    );
    const { w, target, data, row, before } = f;
    await w.mutation.advanced({
      target,
      type: 'splitSelected',
      featureIds: [10],
      cutter: { type: 'point', coordinates: [2, 0] },
    });
    const rows = data();
    expect(rows).toHaveLength(4);
    expect(rows.slice(1, 3)).toStrictEqual(before.slice(1, 3));
    expect(rows[0].properties).toEqual(before[0].properties);
    expect(rows[3].properties).toEqual(before[0].properties);
    expect(rows[0].id).toBe(10);
    expect(rows[3].id).not.toBe(10);
    expect(w.features.bounds(row(10))).toEqual([2, 0, 8, 0]);
    expect(rows[0].geometry).toMatchObject({
      type: 'LineString',
      coordinates: reverse
        ? [
            [8, 0],
            [4, 0],
            [2, 0],
          ]
        : [
            [2, 0],
            [4, 0],
            [8, 0],
          ],
    });
    expect(rows[3].geometry).toMatchObject({
      type: 'LineString',
      coordinates: reverse
        ? [
            [2, 0],
            [0, 0],
          ]
        : [
            [0, 0],
            [2, 0],
          ],
    });
    await replay(f);
  },
);
it.each([0, 1, 8])(
  'edits the exact shared node and tracks stable vertex addresses through undo and redo (%s)',
  async (x) => {
    const f = await draw(
      path([
        [0, 0],
        [1, 0],
        [8, 0],
      ]),
      path([
        [8, 0],
        [1, 0],
        [0, 0],
      ]),
    );
    const { w, row, data, before } = f;
    const directed = w.topology.parts(row(10))[0][0];
    const node = w.topology.vertex(directed, x === 8 ? 2 : x);
    expect(w.topology.inspect(node).owners.map((ref) => ref.featureId)).toEqual([10, 11]);
    await w.mutation.apply({
      base: [w.mutation.snapshot(row(10))],
      changes: [{ type: 'vertex.move', target: node, coordinate: [x, 2] }],
    });
    expect(w.topology.inspect(node).coordinate).toEqual([x, 2]);
    const positions = [
      [0, 0],
      [1, 0],
      [8, 0],
    ];
    positions[x === 8 ? 2 : x][1] = 2;
    expect(data().map((item) => item.geometry)).toEqual([
      path(positions),
      path(positions.toReversed()),
    ]);
    expect(before[0].geometry).toEqual(
      path([
        [0, 0],
        [1, 0],
        [8, 0],
      ]),
    );
    await replay(f);
    expect(w.topology.inspect(node).coordinate).toEqual([x, 2]);
  },
);
it.each([false, true])(
  'deletes the intended interior shared vertex and restores both directed views (reverse %s)',
  async (reverse) => {
    const f = await draw(
      path([
        [0, 0],
        [2, 1],
        [4, 0],
      ]),
      path([
        [4, 0],
        [2, 1],
        [0, 0],
      ]),
    );
    const { w, row, data } = f;
    const arc = w.topology.parts(row(reverse ? 11 : 10))[0][0];
    const address = w.topology.vertex(arc, 1);
    expect(w.topology.inspect(address).coordinate).toEqual([2, 1]);
    await w.mutation.apply({
      base: [w.mutation.snapshot(row(10))],
      changes: [{ type: 'vertex.delete', target: address }],
    });
    expect(data().map((item) => item.geometry)).toEqual([
      path([
        [0, 0],
        [4, 0],
      ]),
      path([
        [4, 0],
        [0, 0],
      ]),
    ]);
    await replay(f);
  },
);
it.each(['deleteRing', 'fillRing'] as const)(
  'performs a complete add, %s, split and history traversal in strict LIFO order',
  async (type) => {
    const { w, target, data, commit, before } = await draw(
      poly(area(0, 0, 10)),
      poly(area(12, 0, 10)),
    );
    const versions = [before];
    const hole = area(1, 1, 2).reverse();
    await w.mutation.advanced({ type: 'addRing', target, ring: hole });
    versions.push(data());
    expect(versions[1][0].geometry).toMatchObject({
      type: 'Polygon',
      coordinates: [area(0, 0, 10).reverse(), hole.toReversed()],
    });
    expect(versions[1][1]).toStrictEqual(before[1]);
    await w.mutation.advanced({ type, target, point: [2, 2] });
    versions.push(data());
    if (type === 'deleteRing') expect(data()).toStrictEqual(before);
    else {
      expect(data()).toHaveLength(3);
      expect(data()[0]).toStrictEqual(versions[1][0]);
      expect(data()[2].geometry).toEqual(poly(hole));
      expect(data()[2].properties).toEqual(before[0].properties);
      expect(data()[2].id).not.toBe(before[0].id);
    }
    await w.mutation.advanced({
      type: 'splitSelected',
      target,
      featureIds: [11],
      cutter: {
        type: 'polyline',
        coordinates: [
          [15, -1],
          [15, 11],
        ],
      },
    });
    versions.push(data());
    expect(data()).toHaveLength(type === 'deleteRing' ? 3 : 4);
    expect(data().at(-1)?.properties).toEqual(before[1].properties);
    expect(commit).toHaveBeenCalledTimes(3);
    for (const state of versions.slice(0, -1).reverse()) {
      expect(await w.history.undoAsync()).toBe(true);
      expect(data()).toStrictEqual(state);
    }
    expect(w.history.canUndo()).toBe(false);
    for (const state of versions.slice(1)) {
      expect(await w.history.redoAsync()).toBe(true);
      expect(data()).toStrictEqual(state);
    }
    expect(w.history.canRedo()).toBe(false);
  },
);
it.each([0, 1, 2, 3] as const)(
  'edits the selected component of a multipolygon and leaves its sibling intact after ring rotation %i',
  async (shift) => {
    const ring = area(20, 0, 10);
    const points = ring.slice(0, -1);
    const shell = [...points.slice(shift), ...points.slice(0, shift), points[shift]];
    const f = await draw({ type: 'MultiPolygon', coordinates: [[area(0, 0, 10)], [shell]] });
    const { w, target, data } = f;
    await w.mutation.advanced({ type: 'addRing', target, ring: area(21, 1, 2) });
    expect(data()[0].geometry).toMatchObject({
      type: 'MultiPolygon',
      coordinates: [[area(0, 0, 10).reverse()], [shell.toReversed(), area(21, 1, 2)]],
    });
    await replay(f);
  },
);
it.each(['isolated', 'adjacent', 'overlap'] as const)(
  'merges %s polygons with the explicit attribute donor and keeps untouched features',
  async (kind) => {
    const offset = { isolated: 6, adjacent: 4, overlap: 2 }[kind];
    const f = await draw(poly(area(0, 0, 4)), poly(area(offset, 0, 4)), poly(area(20, 0, 4)));
    const { w, target, data, row, before } = f;
    await w.mutation.advanced({
      type: 'mergeSelected',
      target,
      featureIds: [10, 11],
      attributeSource: 11,
    });
    expect(w.features.ids(target).items).toEqual([11, 12]);
    expect(data()[1]).toStrictEqual(before[2]);
    expect(w.getProperties(row(11))).toEqual(before[1].properties);
    expect(w.features.bounds(row(11))).toEqual([0, 0, offset + 4, 4]);
    expect(data()[0].geometry?.type).toBe(kind === 'isolated' ? 'MultiPolygon' : 'Polygon');
    await replay(f);
  },
);

it('keeps an unselected adjacent face linked after a split and restores its topology on undo', async () => {
  const { w, target, row, before, data } = await draw(poly(area(0, 0, 4)), poly(area(4, 0, 4)));
  const geometry = w.features.get(row(11), { geometry: true }).geometry;
  await w.mutation.advanced({
    type: 'splitSelected',
    target,
    featureIds: [10],
    cutter: {
      type: 'polyline',
      coordinates: [
        [1, -1],
        [1, 5],
      ],
    },
  });
  expect(data()).toHaveLength(3);
  expect(w.features.bounds(row(10))).toEqual([1, 0, 4, 4]);
  const owners = w.topology
    .parts(row(11))
    .flat()
    .map((arc) => w.topology.inspect(w.topology.vertex(arc, 0)).owners.map((ref) => ref.featureId));
  expect(owners.some((ids) => ids.includes(10) && ids.includes(11))).toBe(true);
  expect(w.features.get(row(11), { geometry: true }).geometry).toMatchObject({
    type: geometry!.type,
  });
  expect(w.features.bounds(row(11))).toEqual([4, 0, 8, 4]);
  await w.history.undoAsync();
  expect(data()).toStrictEqual(before);
});

it('rejects malformed ownership, sparse sketches and unsupported polygon gestures atomically', async () => {
  const { w, target, commit, data, before } = await draw(
    poly(area(0, 0, 8), area(1, 1, 1).reverse()),
    poly(area(10, 0, 8)),
  );
  const current = w.features.describe(target);
  const cutter = { type: 'point' as const, coordinates: [3, 3] as XY };
  const missing = area(4, 4, 2);
  Reflect.deleteProperty(missing, 1);
  const invalid: AdvancedEdit[] = [
    { target, type: 'splitSelected', cutter, featureIds: [10] },
    {
      target,
      type: 'splitSelected',
      cutter: {
        type: 'polyline',
        coordinates: [
          [0, 3],
          [Number.NaN, 1],
        ],
      },
      featureIds: [10],
    },
    {
      target,
      type: 'reshapeSelected',
      featureIds: [10],
      line: [
        [0, 1],
        [Infinity, 0],
      ],
    },
    { target, type: 'mergeSelected', featureIds: [10] },
    { target, type: 'mergeSelected', featureIds: [10, 11], attributeSource: 500 },
    { target, type: 'deleteRing', point: [999, 999] },
    { target, type: 'addRing', ring: area(0, 0, 1) },
    { target, type: 'addRing', ring: area(1.1, 1.1, 0.3) },
    { target, type: 'addRing', ring: area(0.5, 0.5, 1) },
    { target, type: 'addRing', ring: area(8, 8, 1) },
    { target, type: 'addRing', ring: missing },
    { target, type: 'addPart', featureId: 10, coordinates: area(0, 0, 1) },
    { target, type: 'deletePart', point: [2, 2], tolerance: -1 },
    ...[[], [10, 10], [500], [11, 11, 10]].map((featureIds) => ({
      target,
      type: 'moveSelected' as const,
      featureIds,
      delta: [3, 4] as XY,
    })),
  ];
  for (const operation of invalid) {
    await expect(w.mutation.advanced(operation), JSON.stringify(operation)).rejects.toThrow();
    expect(w.features.describe(target)).toEqual(current);
    expect(data()).toStrictEqual(before);
    expect(w.history.canUndo()).toBe(false);
    expect(commit).not.toHaveBeenCalled();
  }
});

it.each([false, true])(
  'detaches only moved owners when translating a shared directed path and preserves neighbor bounds (reverse %s)',
  async (reverse) => {
    const cart = [
      [0, 0],
      [1, 2],
      [4, 0],
    ];
    const f = await draw(
      path(cart),
      path(reverse ? cart.toReversed() : cart),
      path([
        [4, 0],
        [6, 0],
      ]),
    );
    const { w, row, target, before, data } = f;
    const old = w.topology.parts(row(10))[0][0];
    expect(w.topology.owners(old).map((owner) => owner.featureId)).toEqual([10, 11]);
    await w.mutation.advanced({
      target,
      type: 'moveSelected',
      featureIds: [10],
      delta: [0.125, -0.3],
    });
    expect(w.features.bounds(row(10))).toEqual([0.125, -0.3, 4.125, 1.7]);
    expect(w.features.bounds(row(11))).toEqual([0, 0, 4, 2]);
    expect(w.features.bounds(row(12))).toEqual([4, 0, 6, 0]);
    expect(data().slice(1)).toStrictEqual(before.slice(1));
    expect(() => w.topology.owners(old)).toThrow();
    for (const id of [10, 11, 12]) {
      const owner = w.topology.parts(row(id))[0][0];
      expect(w.topology.owners(owner).map((item) => item.featureId)).toEqual([id]);
    }
    await replay(f);
  },
);

it.each([0, 1, 2, 3] as const)(
  'retains non-target shapes and other records after moving one vertex of a multipoint %#',
  async (position) => {
    const points = [
      [0, 1],
      [0, 1],
      [3, 3],
      [4, 4],
    ];
    const geometry = { type: 'MultiPoint', coordinates: points };
    const f = await draw(geometry, geometry);
    const { w, row, data, before } = f;
    const vertex = w.topology.point(row(10), position);
    await w.mutation.apply({
      base: [w.mutation.snapshot(row(10))],
      changes: [{ type: 'vertex.move', target: vertex, coordinate: [7, 8] }],
    });
    const after = data();
    expect(after[1]).toStrictEqual(before[1]);
    expect(after[0].geometry).toEqual({
      type: 'MultiPoint',
      coordinates: points.map((point, i) => (i === position ? [7, 8] : point)),
    });
    expect(after[0].properties).toEqual(before[0].properties);
    expect(w.features.bounds(row(10))).toEqual([0, 1, 7, 8]);
    await replay(f);
  },
);

it.each([1, 2, 3])(
  'applies %i successive sketches without stale ID capture and reverses each private shape replacement',
  async (count) => {
    const { w, target, row, data, before } = await draw(
      path([
        [0, 0],
        [16, 0],
      ]),
      path([
        [0, 4],
        [16, 4],
      ]),
    );
    const versions = [before];
    for (let n = 0; n < count; n++) {
      const x = 2 * (n + 1);
      await w.mutation.advanced({
        target,
        type: 'splitSelected',
        featureIds: [10],
        cutter: { type: 'point', coordinates: [x, 0] },
      });
      const now = data();
      expect(now).toHaveLength(n + 3);
      expect(now[1]).toStrictEqual(before[1]);
      expect(now.at(-1)?.properties).toEqual(before[0].properties);
      expect(w.features.bounds(row(10))).toEqual([x, 0, 16, 0]);
      expect(new Set(now.map((row) => row.id)).size).toBe(now.length);
      versions.push(now);
    }
    for (const expected of versions.slice(0, -1).reverse()) {
      await w.history.undoAsync();
      expect(data()).toStrictEqual(expected);
    }
    for (const expected of versions.slice(1)) {
      await w.history.redoAsync();
      expect(data()).toStrictEqual(expected);
    }
  },
);
it.each([0.01, 0.1, 1] as const)(
  'adds and removes a narrow separated polyline part using XY hit tolerance %f',
  async (tolerance) => {
    const f = await draw(
      path([
        [0, 1],
        [4, 1],
      ]),
      path([
        [0, 8],
        [4, 8],
      ]),
    );
    const { w, target, data, before } = f;
    await w.mutation.advanced({
      type: 'addPart',
      target,
      featureId: 10,
      coordinates: [
        [8, 1],
        [12, 1],
      ],
    });
    const modified = data();
    expect(data()[0].geometry).toEqual({
      type: 'MultiLineString',
      coordinates: [
        [
          [0, 1],
          [4, 1],
        ],
        [
          [8, 1],
          [12, 1],
        ],
      ],
    });
    expect(data()[1]).toStrictEqual(before[1]);
    await expect(
      w.mutation.advanced({
        type: 'deletePart',
        target,
        point: [9, 1 + tolerance * 1.01],
        tolerance,
      }),
    ).rejects.toThrow();
    expect(data()).toEqual(modified);
    await w.mutation.advanced({
      type: 'deletePart',
      target,
      point: [9, 1 + tolerance * 0.9],
      tolerance,
    });
    expect(data()).toStrictEqual(before);
    await w.history.undoAsync();
    expect(data()).toStrictEqual(modified);
    await w.history.undoAsync();
    expect(data()).toStrictEqual(before);
  },
);

it.each([false, true])(
  'selects the longest member of an unequal path split and allocates independent records for every crossing (reversed %s)',
  async (reversed) => {
    const line = [
      [0, 0],
      [12, 0],
    ];
    const f = await draw(
      path(reversed ? line.toReversed() : line),
      path([
        [0, 12],
        [12, 12],
      ]),
    );
    const { w, target, row, data, before } = f;
    await w.mutation.advanced({
      target,
      type: 'splitSelected',
      featureIds: [10],
      cutter: {
        type: 'polyline',
        coordinates: [
          [1, -1],
          [1, 2],
          [3, 2],
          [3, -2],
          [10, -2],
          [10, 1],
        ],
      },
    });
    expect(w.features.bounds(row(10))).toEqual([3, 0, 10, 0]);
    expect(data().map((feature) => feature.properties)).toEqual([
      before[0].properties,
      before[1].properties,
      ...Array(3).fill(before[0].properties),
    ]);
    expect(data()[1]).toStrictEqual(before[1]);
    await replay(f);
  },
);

it('keeps holes, detached component, label, multipart geometry and split history through a reshape and three commits', async () => {
  const geometry = {
    type: 'MultiPolygon',
    coordinates: [[area(0, 0, 10), area(1, 1, 1).reverse()], [area(20, 0, 2)]],
  };
  const { w, target, data, before, commit } = await draw(geometry, poly(area(0, 16, 10)));
  const read = () => data()[0].geometry;
  const sketches: XY[][] = [
    [
      [3, -1],
      [3, 2],
      [5, 2],
      [5, -1],
    ],
    [
      [6, -1],
      [6, 1],
      [7, 1],
      [7, -1],
    ],
    [
      [8, -1],
      [8, 1],
      [9, 1],
      [9, -1],
    ],
  ];
  const versions = [before];
  for (const line of sketches) {
    await w.mutation.advanced({ target, type: 'reshapeSelected', featureIds: [10], line });
    expect(read()).toMatchObject({
      type: 'MultiPolygon',
      coordinates: [
        [expect.arrayContaining(line.slice(1, -1)), area(1, 1, 1)],
        [area(20, 0, 2).reverse()],
      ],
    });
    expect(data()[1]).toStrictEqual(before[1]);
    expect(data()[0].properties).toEqual(before[0].properties);
    versions.push(data());
  }
  expect(commit).toHaveBeenCalledTimes(3);
  for (const expected of versions.slice(0, -1).reverse()) {
    await w.history.undoAsync();
    expect(data()).toStrictEqual(expected);
  }
  for (const expected of versions.slice(1)) {
    await w.history.redoAsync();
    expect(data()).toStrictEqual(expected);
  }
});

it('validates missing fields on an inserted path and restores schema and bounds after removing the last row', async () => {
  const { w, target, row, data, before } = await draw(
    path([
      [0, 0],
      [10, 0],
    ]),
  );
  const schema = w.features.describe(target).fields;
  await w.mutation.apply({
    base: [w.mutation.snapshot(target)],
    changes: [{ type: 'feature.delete', target: row(10) }],
  });
  expect(w.features.ids(target).items).toEqual([]);
  expect(w.features.describe(target).fields).toEqual(schema);
  expect(w.getSource('sketch')!.getBounds()).toBeUndefined();
  expect(data()).toEqual([]);
  await expect(
    w.mutation.apply({
      base: [w.mutation.snapshot(target)],
      changes: [
        {
          type: 'feature.insert',
          target,
          geometry: path([
            [1, 2],
            [3, 4],
          ]),
        },
      ],
    }),
  ).rejects.toThrow();
  expect(data()).toEqual([]);
  await w.history.undoAsync();
  expect(data()).toStrictEqual(before);
  await w.history.redoAsync();
  expect(data()).toEqual([]);
  await w.mutation.apply({
    base: [w.mutation.snapshot(target)],
    changes: [
      {
        type: 'feature.insert',
        target,
        geometry: path([
          [1, 2],
          [3, 4],
        ]),
        properties: { name: 'inserted', value: 0 },
      },
    ],
  });
  expect(data()[0].id).not.toBe(10);
  expect(data()[0].properties).toEqual({ name: 'inserted', value: 0 });
  expect(w.getSource('sketch')?.getBounds()).toEqual([1, 2, 3, 4]);
});

it.each([2, 4, 7])(
  'keeps the largest face on the initial key and leaves the neighbor properties private at cutter x=%i',
  async (x) => {
    const f = await draw(poly(area(0, 0, 10)), poly(area(20, 0, 3)));
    const { w, target, row, data, before } = f;
    await w.mutation.advanced({
      type: 'splitSelected',
      target,
      featureIds: [10],
      cutter: {
        type: 'polyline',
        coordinates: [
          [x, -1],
          [x, 11],
        ],
      },
    });
    expect(data()).toHaveLength(3);
    expect(data()[1]).toEqual(before[1]);
    expect(w.features.bounds(row(10))).toEqual(x < 5 ? [x, 0, 10, 10] : [0, 0, x, 10]);
    expect(data()[2].properties).toEqual(before[0].properties);
    await replay(f);
  },
);

it('restores repeated stable-ID deletions around property edits and generated IDs without reusing a cancelled branch', async () => {
  const { w, target, row, data, before } = await draw(
    path([
      [2, 0],
      [8, 0],
    ]),
    path([
      [0, 4],
      [2, 4],
    ]),
  );
  const add = () =>
    w.mutation.apply({
      base: [w.mutation.snapshot(target)],
      changes: [
        {
          type: 'feature.insert',
          target,
          geometry: path([
            [5, 6],
            [6, 8],
          ]),
          properties: { name: 'fresh', value: 3 },
        },
      ],
    });
  await add();
  const added = data().at(-1)!;
  await w.attributes.update(row(10), { name: 'new' });
  await w.mutation.apply({
    base: [w.mutation.snapshot(target)],
    changes: [{ type: 'feature.delete', target: row(10) }],
  });
  await w.history.undoAsync();
  expect(w.getProperties(row(10)).name).toBe('new');
  await w.history.undoAsync();
  expect(data()[0]).toStrictEqual(before[0]);
  await w.history.undoAsync();
  expect(data()).toStrictEqual(before);
  await add();
  expect(data().at(-1)?.id).not.toBe(added.id);
  expect(w.history.canRedo()).toBe(false);
  expect(data().slice(0, 2)).toStrictEqual(before);
});

it.each(['moveSelected', 'mergeSelected', 'reshapeSelected', 'splitSelected'] as const)(
  'refuses an unloaded owner and a stale stable target on %s without issuing a history entry',
  async (type) => {
    const { w, target, data, before, commit } = await draw(
      path([
        [0, 0],
        [3, 0],
      ]),
      path([
        [3, 0],
        [8, 0],
      ]),
    );
    const sketch: XY[] = [
      [1, -1],
      [1, 2],
      [2, 2],
      [2, -1],
    ];
    const selection = [10, 11];
    const op: AdvancedEdit =
      type === 'mergeSelected'
        ? { type, target, featureIds: selection }
        : type === 'moveSelected'
          ? { type, target, featureIds: selection, delta: [1, 1] }
          : type === 'splitSelected'
            ? {
                type,
                target,
                featureIds: selection,
                cutter: { type: 'polyline', coordinates: sketch },
              }
            : { type, target, featureIds: selection, line: sketch };
    for (const bad of [
      { ...target, sourceId: 'other' },
      { ...target, dataLayerId: 'missing' },
      { ...target, dataLayerId: 'sketch' },
    ]) {
      await expect(w.mutation.advanced({ ...op, target: bad })).rejects.toThrow();
      expect(data()).toStrictEqual(before);
      expect(commit).not.toHaveBeenCalled();
      expect(w.history.canUndo()).toBe(false);
    }
  },
);

it.each(['point', 'polyline', 'polygon'] as const)(
  'moves one selected %s to detached coordinates and makes a zero delta a history no-op',
  async (kind) => {
    const geometry =
      kind === 'point'
        ? { type: 'Point', coordinates: [1, 1] }
        : kind === 'polyline'
          ? path([
              [0, 0],
              [0, 2],
            ])
          : poly(area(0, 0, 3), area(1, 1, 0.5).reverse());
    const f = await draw(geometry, geometry);
    const { w, target, commit, data, before, row } = f;
    const snapshot = w.features.snapshot(row(10));
    const move = (delta: XY) =>
      w.mutation.advanced({ type: 'moveSelected', target, featureIds: [10], delta });
    expect(await move([0, 0])).toEqual({ changed: false });
    expect(w.features.snapshot(row(10))).toEqual(snapshot);
    expect(commit).not.toHaveBeenCalled();
    expect(w.history.canUndo()).toBe(false);
    await move([5, 3]);
    expect(w.features.bounds(row(10))).toEqual(
      kind === 'point' ? [6, 4, 6, 4] : kind === 'polyline' ? [5, 3, 5, 5] : [5, 3, 8, 6],
    );
    expect(data()[1]).toStrictEqual(before[1]);
    expect(data()[0].properties).toEqual(before[0].properties);
    await replay(f);
  },
);

it.each(['rotateSelected', 'scaleSelected'] as const)(
  'preserves multipoint rows and exact history when applying %s about a native anchor',
  async (type) => {
    const fixture = await draw(
      {
        type: 'MultiPoint',
        coordinates: [
          [1, 2],
          [3, 4],
        ],
      },
      { type: 'Point', coordinates: [4, 3] },
    );
    const { w, target, row, before, data } = fixture;
    const common = { target, anchor: [1, 2] as XY, featureIds: [10] };
    const action =
      type === 'rotateSelected' ? { ...common, type, degrees: 90 } : { ...common, type, factor: 2 };
    await w.mutation.advanced(action);
    expect(data()[0]?.geometry).toMatchObject({
      type: 'MultiPoint',
      coordinates: [[1, 2], type === 'rotateSelected' ? [3, 0] : [5, 6]],
    });
    expect(data()[1]).toEqual(before[1]);
    expect(w.getProperties(row(10))).toEqual(before[0]!.properties);
    await replay(fixture);
  },
);

it('transforms a shared arc once and preserves opposite signed traversal through replays', async () => {
  const line = [
    [1, 2],
    [3, 4],
    [4, 0],
  ];
  const fixture = await draw(path(line), path(line.toReversed()), path(line));
  const { w, target, row, before, data } = fixture;
  const selected = [10, 11];
  await w.mutation.advanced({
    type: 'rotateSelected',
    anchor: [0, 0],
    degrees: 90,
    featureIds: selected,
    target,
  });
  const expected = [
    [2, -1],
    [4, -3],
    [0, -4],
  ];
  expect(data()[0]?.geometry).toMatchObject({ coordinates: expected });
  expect(data()[1]?.geometry).toMatchObject({ coordinates: expected.toReversed() });
  expect(data()[2]).toEqual(before[2]);
  const arc = w.topology.parts(row(10))[0]![0]!;
  expect(w.topology.owners(arc).map((ref) => ref.featureId)).toEqual(selected);
  expect(w.topology.owners(w.topology.parts(row(12))[0]![0]!).map((ref) => ref.featureId)).toEqual([
    12,
  ]);
  await replay(fixture);
});

it('rejects stale references, invalid transforms and zero-area results without changing topology or history', async () => {
  const { w, target, data, before, row, commit } = await draw(
    poly(area(1, 2, 3)),
    poly(area(1, 2, 3)),
  );
  const snapshot = w.features.snapshot(target);
  const pivot: XY = [3, 4];
  const scale = {
    type: 'scaleSelected' as const,
    anchor: pivot,
    featureIds: [10],
    target,
    factor: 2,
  };
  const rotate = {
    type: 'rotateSelected' as const,
    anchor: pivot,
    featureIds: [10],
    target,
    degrees: -90,
  };
  for (const bad of [
    { ...scale, factor: NaN },
    { ...scale, factor: 0 },
    { ...scale, factor: -1 },
    { ...scale, factor: Number.MIN_VALUE },
    { ...scale, anchor: [NaN, 0] as XY },
    { ...rotate, degrees: Infinity },
    { ...scale, featureIds: [10, 10] },
    { ...scale, featureIds: [999] },
    { ...rotate, featureIds: [] },
  ]) {
    await expect(w.mutation.advanced(bad)).rejects.toThrow();
  }
  for (const noop of [
    { ...scale, factor: 1 },
    { ...rotate, degrees: 720 },
  ]) {
    expect(await w.mutation.advanced(noop)).toEqual({ changed: false });
  }
  expect(w.features.snapshot(target)).toEqual(snapshot);
  expect(data()).toEqual(before);
  expect(w.history.canUndo()).toBe(false);
  expect(commit).not.toHaveBeenCalled();
  const base = [w.mutation.snapshot(target)];
  await w.mutation.advanced(scale);
  await expect(
    w.mutation.apply({
      base,
      changes: [{ type: 'feature.rotate', ids: [10], target, anchor: pivot, degrees: 90 }],
    }),
  ).rejects.toThrow();
  expect(commit).toHaveBeenCalledOnce();
  expect(w.features.bounds(row(10))).toEqual([-1, 0, 5, 6]);
  expect(data()[1]).toEqual(before[1]);
});

it.each(['feature.rotate', 'feature.scale', 'feature.translate'] as const)(
  'keeps both directed polygon owners together during %s across a read-only source',
  async (type) => {
    const w = await createWorkspace({ preset: editorPreset });
    onTestFinished(() => w.dispose());
    const parcel = (id: string, x: number) => ({
      id,
      type: 'vector' as const,
      data: { type: 'Feature', id: 7, properties: { name: id }, geometry: poly(area(x, 0, 1)) },
    });
    await w.addSources([
      parcel('west', 0),
      parcel('east', 1),
      {
        id: 'boundary',
        type: 'vector',
        readOnly: true,
        data: {
          type: 'Feature',
          id: 'axis',
          properties: {},
          geometry: path([
            [1, 0],
            [1, 1],
          ]),
        },
      },
    ]);
    await w.history.clear();
    const layer = (sourceId: string) => ({
      sourceId,
      dataLayerId: w.getSource(sourceId)!.getLayers()[0]!.id,
    });
    const parcelRef = (id: string) => ({ ...layer(id), featureId: 7 });
    const boundary = { ...layer('boundary'), featureId: 'axis' };
    const original = w.topology.parts(boundary)[0]![0]!;
    const owners = (arc: ArcRef) =>
      w.topology
        .owners(arc)
        .map((f) => f.sourceId)
        .sort();
    expect(owners(original)).toEqual(['boundary', 'east', 'west']);
    const anchor: XY = [1, 0];
    const operation =
      type === 'feature.rotate'
        ? { type, degrees: 90, anchor: [10, 10] as XY }
        : type === 'feature.scale'
          ? { type, factor: 2, anchor }
          : { type, delta: [3, 4] as XY };
    const result = await w.mutation.apply({
      base: [w.mutation.snapshot(layer('west'))],
      changes: ['west', 'east'].map((id) => ({ ...operation, target: layer(id), ids: [7] })),
    });
    if (!result.changed) throw new Error('Expected a selected edit');
    expect([...result.result.impact.sourceIds].sort()).toEqual(['east', 'west']);
    const inspect = () => {
      expect(w.features.bounds(boundary)).toEqual([1, 0, 1, 1]);
      expect(owners(w.topology.parts(boundary)[0]![0]!)).toEqual(['boundary']);
      const shared = w.topology
        .parts(parcelRef('west'))[0]!
        .filter((arc) => owners(arc).length === 2);
      expect(shared).toHaveLength(1);
      expect(owners(shared[0]!)).toEqual(['east', 'west']);
      expect(w.topology.parts(parcelRef('east'))[0]!.map((ref) => ref.arcId)).toContain(
        ~shared[0]!.arcId,
      );
      expect(w.features.bounds(parcelRef('west'))).toEqual(
        type === 'feature.rotate'
          ? [0, 19, 1, 20]
          : type === 'feature.scale'
            ? [-1, 0, 1, 2]
            : [3, 4, 4, 5],
      );
    };
    inspect();
    expect(await w.history.undoAsync()).toBe(true);
    expect(owners(w.topology.parts(boundary)[0]![0]!)).toEqual(['boundary', 'east', 'west']);
    expect(await w.history.redoAsync()).toBe(true);
    inspect();
    await expect(
      w.mutation.advanced({
        type: 'rotateSelected',
        target: layer('boundary'),
        featureIds: ['axis'],
        degrees: 90,
        anchor,
      }),
    ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    inspect();
  },
);

it('leaves points at the pivot fixed and rejects writes without edit access', async () => {
  const w = await createWorkspace({
    preset: editorPreset,
    authorize: ({ action }) => action !== 'edit',
  });
  onTestFinished(() => w.dispose());
  await w.addSource('protected', {
    type: 'vector',
    data: {
      type: 'Feature',
      id: 1,
      properties: {},
      geometry: { type: 'Point', coordinates: [2, 3] },
    },
  });
  const target = {
    sourceId: 'protected',
    dataLayerId: w.getSource('protected')!.getLayers()[0]!.id,
  };
  await w.history.clear();
  await expect(
    w.mutation.advanced({
      type: 'scaleSelected',
      target,
      featureIds: [1],
      anchor: [0, 0],
      factor: 2,
    }),
  ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(w.history.canUndo()).toBe(false);
  const fixture = await draw({ type: 'Point', coordinates: [0.1, 0.2] });
  expect(
    await fixture.w.mutation.advanced({
      type: 'rotateSelected',
      target: fixture.target,
      featureIds: [10],
      anchor: [0.1, 0.2],
      degrees: 25,
    }),
  ).toEqual({ changed: false });
  expect(
    await fixture.w.mutation.advanced({
      type: 'scaleSelected',
      target: fixture.target,
      featureIds: [10],
      anchor: [0.1, 0.2],
      factor: 3,
    }),
  ).toEqual({ changed: false });
  expect(fixture.commit).not.toHaveBeenCalled();
});

it('handles the shell and hole of a selection and rejects a collapsed line atomically', async () => {
  const geom = poly(area(0, 0, 8), area(2, 2, 2).reverse());
  const f = await draw(geom, geom);
  await f.w.mutation.advanced({
    type: 'rotateSelected',
    target: f.target,
    featureIds: [10],
    anchor: [3, 4],
    degrees: -90,
  });
  expect(f.data()[0].geometry).toMatchObject({
    coordinates: [
      expect.any(Array),
      expect.arrayContaining([
        [3, 3],
        [3, 5],
        [5, 5],
        [5, 3],
      ]),
    ],
  });
  expect(f.w.features.bounds(f.row(10))).toEqual([-1, 1, 7, 9]);
  expect(f.data()[1]).toStrictEqual(f.before[1]);
  await replay(f);
  const line = await draw(
    path([
      [1, 2],
      [2, 3],
    ]),
  );
  await expect(
    line.w.mutation.advanced({
      type: 'scaleSelected',
      target: line.target,
      featureIds: [10],
      anchor: [1, 2],
      factor: Number.MIN_VALUE,
    }),
  ).rejects.toThrow(/collapsed/);
  expect(line.w.history.canUndo()).toBe(false);
  expect(line.data()).toStrictEqual(line.before);
});

it('rotates the same selected path twice in sequence and keeps the other owner in place', async () => {
  const shape = path([
    [1, 2],
    [3, 4],
  ]);
  const f = await draw(shape, shape);
  const rotation = {
    type: 'feature.rotate' as const,
    target: f.target,
    anchor: [0, 0] as XY,
    ids: [10],
    degrees: 90,
  };
  await f.w.mutation.apply({
    base: [f.w.mutation.snapshot(f.target)],
    changes: [rotation, rotation],
  });
  expect(f.data()[0].geometry).toStrictEqual(
    path([
      [-1, -2],
      [-3, -4],
    ]),
  );
  expect(f.data()[1]).toStrictEqual(f.before[1]);
  await replay(f);
});

it('rejects incompatible placements of a shared path atomically', async () => {
  const shape = path([
    [1, 2],
    [3, 4],
  ]);
  const f = await draw(shape, shape);
  const { w, target, before, data, commit } = f;
  const anchor: XY = [0, 0];
  const base = [w.mutation.snapshot(target)];
  const rotate = { type: 'feature.rotate' as const, target, anchor, ids: [10], degrees: 90 };
  for (const other of [
    { type: 'feature.scale' as const, target, anchor, ids: [11], factor: 2 },
    { ...rotate, ids: [10, 10] },
    { ...rotate, ids: [999], degrees: 0 },
  ]) {
    await expect(w.mutation.apply({ base, changes: [rotate, other] })).rejects.toThrow();
    expect(data()).toStrictEqual(before);
  }
  expect(commit).not.toHaveBeenCalled();
  expect(w.history.canUndo()).toBe(false);
  await w.mutation.apply({ base, changes: [rotate, { ...rotate, ids: [11], degrees: -270 }] });
  expect(w.topology.owners(w.topology.parts(f.row(10))[0]![0]!)).toHaveLength(2);
  await replay(f);
});
