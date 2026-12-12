import { assert, expect, it } from 'vitest';
import { getEditScope } from '../../../src/domain/edit/transaction';
import { getDefaultMapshaperAdapter } from '../../../src/integrations/mapshaper/adapter';
import { Emap } from '../../../src/engine/map/map';
import { TopologySource } from '../../../src/engine/map/topology-source';

async function addPoints(map: Emap, id: string) {
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      type: 'Feature',
      properties: { rank: 1 },
      geometry: { type: 'Point', coordinates: [1, 2] },
    }),
  );
  const source = await TopologySource.fromBytes(id, bytes, { filename: 'points.geojson' });
  await map.addSource(id, source);
}

it('admits edits until commit and drains only operations accepted before close', async () => {
  const map = await Emap.create({ preset: 'headless' });
  try {
    await addPoints(map, 'queued');
    await addPoints(map, 'edited');
    const layer = map.layers.resolve('edited', 'points')!;
    const ref = { source: 'edited', layer: layer.id!, id: 0 };
    const record = layer.data!.getRecords!()[0];
    map.select([ref]);
    const tx = map.beginTransaction();
    expect(map.attributes.setFeatureProperty(ref, 'rank', 2).ok).toBe(true);
    expect(map.editSession.translateSelected(2, 2).ok).toBe(true);
    const queued = map.ops.renameLayer({ source: 'queued', target: 'points', name: 'renamed' });
    const finished = tx.commit('Accepted edits');
    const blocked = { ok: false, error: { kind: 'validation', field: 'transaction' } };
    expect(map.attributes.setFeatureProperty(ref, 'rank', 3)).toMatchObject(blocked);
    expect(
      map.attributes.addField({ source: 'edited', target: 'points', field: 'late' }),
    ).toMatchObject(blocked);
    expect(map.editSession.translateSelected(10, 20)).toMatchObject(blocked);
    expect(map.editSession.rotateSelected(90, [0, 0])).toMatchObject(blocked);
    expect(map.editSession.scaleSelected(2, 2, [0, 0])).toMatchObject(blocked);
    expect(map.editSession.beginTranslateSession()).toBeNull();
    expect(map.editSession.beginAffineSession()).toBeNull();
    expect(map.deleteSelected()).toBe(false);
    expect(map.getSelection()).toEqual([ref]);
    expect(record).toEqual({ rank: 2 });
    expect(layer.shapes).toEqual([[[3, 4]]]);
    expect((await queued).ok).toBe(true);
    expect((await finished).ok).toBe(true);
    expect(map.layers.resolve('queued', 'renamed')).toBeTruthy();
    expect(map.undo()).toBe(true);
    expect(record).toEqual({ rank: 1 });
    expect(layer.shapes).toEqual([[[1, 2]]]);
    expect(map.canUndo()).toBe(false);
    expect(map.redo()).toBe(true);
    expect(record.rank).toBe(2);
    expect(layer.shapes).toEqual([[[3, 4]]]);
    expect(map.attributes.setFeatureProperty(ref, 'rank', 4).ok).toBe(true);
    map.select([ref]);
    expect(map.editSession.translateSelected(1, 0).ok).toBe(true);
    expect(map.deleteSelected()).toBe(true);
  } finally {
    await map.dispose();
  }
});

it('preserves the transaction admission error when reshaping during commit', async () => {
  const map = await Emap.create({ preset: 'headless' });
  try {
    const source = await TopologySource.fromBytes(
      'paths',
      new TextEncoder().encode(
        JSON.stringify({
          type: 'LineString',
          coordinates: [
            [0, 0],
            [10, 0],
          ],
        }),
      ),
      { filename: 'paths.geojson' },
    );
    await map.addSource('paths', source);
    const before = structuredClone(source.getLayers()[0]!.shapes);
    const tx = map.beginTransaction();
    const queued = map.ops.renameLayer({ source: 'paths', target: 'paths', name: 'renamed' });
    const committed = tx.commit('Rename');
    const reshape = map.ops.reshapeSelected({
      line: [
        [3, 0],
        [5, 2],
        [7, 0],
      ],
    });

    const [edit, commit, result] = await Promise.all([queued, committed, reshape]);
    expect(edit.ok).toBe(true);
    expect(commit.ok).toBe(true);
    expect(result).toEqual({
      ok: false,
      error: { kind: 'validation', field: 'transaction', reason: 'commit is in progress' },
    });
    expect(map.layers.resolve('paths', 'renamed')?.shapes).toEqual(before);
    expect(map.undo()).toBe(true);
    expect(map.layers.resolve('paths', 'paths')?.shapes).toEqual(before);
    expect(map.canUndo()).toBe(false);
  } finally {
    await map.dispose();
  }
});

it('reverts unpublished geometry and retires drag handles when the transaction changes', async () => {
  const map = await Emap.create({ preset: 'headless' });
  try {
    await addPoints(map, 's');
    map.select([{ source: 's', layer: 'points', id: 0 }]);
    const shapes = map.layers.resolve('s', 'points')!.shapes;
    const before = map.editSession.beginTranslateSession()!;
    before.move(5, 0);
    expect(shapes).toEqual([[[6, 2]]]);
    const tx = map.beginTransaction();
    expect(shapes).toEqual([[[1, 2]]]);
    before.move(10, 0);
    expect(before.commit()).toBe(false);
    const inside = map.editSession.beginAffineSession()!;
    inside.applyDelta({ a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 6 });
    expect(shapes).toEqual([[[1, 8]]]);
    await tx.commit('Empty');
    const next = map.beginTransaction();
    inside.applyDelta({ a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 8 });
    expect(inside.commit()).toBe(false);
    expect(shapes).toEqual([[[1, 2]]]);
    const rolledBack = map.editSession.beginTranslateSession()!;
    rolledBack.move(7, 0);
    next.rollback();
    rolledBack.move(2, 2);
    expect(rolledBack.commit()).toBe(false);
    expect(shapes).toEqual([[[1, 2]]]);
    expect(map.canUndo()).toBe(false);
  } finally {
    await map.dispose();
  }
});

it('guards node detachment and drag-time shared arc splitting before allocating arcs', async () => {
  const map = await Emap.create({ preset: 'headless' });
  try {
    await addPoints(map, 'queued');
    const paths = new TopologySource('paths');
    const arcs = getDefaultMapshaperAdapter().createArcCollection(
      [
        [
          [-1, 0],
          [0, 0],
        ],
        [
          [0, 0],
          [1, 0],
        ],
        [
          [1, 1],
          [0, 1],
        ],
        [
          [0, 0],
          [0, -1],
        ],
      ].map(([a, b]) => ({
        xx: new Float64Array([a[0], b[0]]),
        yy: new Float64Array([a[1], b[1]]),
      })),
    );
    paths.setDataset(
      {
        arcs,
        info: { crs_string: 'EPSG:4326' },
        layers: [
          { name: 'target', geometry_type: 'polyline', shapes: [[[0, 1, 2]]] },
          { name: 'neighbor', geometry_type: 'polyline', shapes: [[[~1, 3]]] },
        ],
      },
      false,
    );
    await map.addSource('paths', paths);
    const ref = { source: 'paths', layer: 'target', id: 0 };
    map.select([ref]);
    const tx = map.beginTransaction();
    const preview = map.editSession.beginTranslateSession()!;
    expect(arcs.size()).toBe(5);
    const queued = map.ops.renameLayer({ source: 'queued', target: 'points', name: 'renamed' });
    const committed = tx.commit('Rename');
    expect(arcs.size()).toBe(4);
    expect(map.editSession.splitSharedNode(ref, 1)).toBeNull();
    expect(map.editSession.beginTranslateSession()).toBeNull();
    expect(preview.commit()).toBe(false);
    expect(arcs.size()).toBe(4);
    expect((await queued).ok).toBe(true);
    expect((await committed).ok).toBe(true);
    expect(map.editSession.splitSharedNode(ref, 1)).toEqual([1, 8]);
    expect(arcs.size()).toBe(5);
    expect(map.undo()).toBe(true);
    expect(arcs.size()).toBe(4);
  } finally {
    await map.dispose();
  }
});

it('keeps the geometry reversible and releases history even if preview cleanup fails', async () => {
  const map = await Emap.create({ preset: 'headless' });
  try {
    await addPoints(map, 's');
    const ref = { source: 's', layer: map.layers.resolve('s', 'points')!.id!, id: 0 };
    map.select([ref]);
    const drag = map.editSession.beginAffineSession()!;
    expect(() => drag.applyDelta({ a: 0, b: 0, c: 0, d: 1, tx: 0, ty: 0 })).toThrow();
    expect(map.layers.resolve('s', 'points')!.shapes).toEqual([[[1, 2]]]);
    const tx = map.beginTransaction();
    expect(map.attributes.setFeatureProperty(ref, 'rank', 2).ok).toBe(true);
    const undoFailure = new Error('captured undo failed');
    map.pushCommand({
      label: 'Captured edit',
      do() {},
      undo() {
        throw undoFailure;
      },
    });
    const previewFailure = new Error('preview cleanup failed');
    getEditScope(map.ctx.host).onClose(() => {
      throw previewFailure;
    });
    const reports: Error[] = [];
    map.on('error', ({ error }) => {
      reports.push(error);
    });
    await expect(tx.commit('Should roll back')).rejects.toMatchObject({
      message: 'Failed to release edit previews',
      errors: [previewFailure],
    });
    expect(reports).toHaveLength(1);
    const [error] = reports;
    assert(error instanceof AggregateError);
    expect(error.errors[0]).toBe(undoFailure);
    expect(map.layers.resolve('s', 'points')!.data!.getRecords!()[0].rank).toBe(1);
    expect(map.canUndo()).toBe(false);
    expect(() => map.beginTransaction().rollback()).not.toThrow();
  } finally {
    await map.dispose();
  }
});

it('reports captured undo failures after rollback restores map state', async () => {
  const map = await Emap.create({ preset: 'headless' });
  try {
    await addPoints(map, 's');
    const ref = { source: 's', layer: map.layers.resolve('s', 'points')!.id!, id: 0 };
    const record = map.layers.resolve('s', 'points')!.data!.getRecords!()[0];
    map.select([ref]);
    map.pushCommand({ label: 'Earlier edit', do() {}, undo() {} });
    const tx = map.beginTransaction();
    expect(map.attributes.setFeatureProperty(ref, 'rank', 2).ok).toBe(true);
    expect(record.rank).toBe(2);
    const firstFailure = new Error('first undo failed');
    const secondFailure = new Error('second undo failed');
    for (const [label, error] of [
      ['First edit', firstFailure],
      ['Second edit', secondFailure],
    ] as const) {
      map.pushCommand({
        label,
        do() {},
        undo() {
          throw error;
        },
      });
    }
    map.clearSelection();

    const events: unknown[] = [];
    let reportedError: Error | undefined;
    map.on('selectionchange', () => {
      events.push('selectionchange');
    });
    map.on('historychange', () => {
      events.push('historychange');
    });
    map.on('error', ({ error }) => {
      reportedError = error;
      events.push({
        isOpen: tx.isOpen,
        canUndo: map.canUndo(),
        selection: map.getSelection(),
        rank: record.rank,
      });
    });

    expect(tx.rollback()).toBeUndefined();
    expect(events).toEqual([
      'selectionchange',
      'historychange',
      { isOpen: false, canUndo: true, selection: [ref], rank: 1 },
    ]);
    assert(reportedError instanceof AggregateError);
    expect(reportedError.message).toContain('"Second edit", "First edit"');
    expect(reportedError.errors).toHaveLength(2);
    expect(reportedError.errors[0]).toBe(secondFailure);
    expect(reportedError.errors[1]).toBe(firstFailure);
    expect(map.undo()).toBe(true);
    expect(map.canUndo()).toBe(false);
  } finally {
    await map.dispose();
  }
});

it('restores completed children when undoing a committed transaction fails', async () => {
  const map = await Emap.create({ preset: 'headless' });
  try {
    await addPoints(map, 's');
    map.select([{ source: 's', layer: 'points', id: 0 }]);
    const transaction = map.beginTransaction();
    let blockUndo = true;
    map.pushCommand({
      do() {},
      undo() {
        if (blockUndo) throw new Error('undo blocked');
      },
    });
    expect(map.editSession.translateSelected(3, 0).ok).toBe(true);
    await transaction.commit('Move points');

    expect(() => map.undo()).toThrow('undo blocked');
    expect(map.layers.resolve('s', 'points')?.shapes).toEqual([[[4, 2]]]);
    expect(map.canUndo()).toBe(true);
    expect(map.canRedo()).toBe(false);
    blockUndo = false;
    expect(map.undo()).toBe(true);
    expect(map.layers.resolve('s', 'points')?.shapes).toEqual([[[1, 2]]]);
  } finally {
    await map.dispose();
  }
});

it('publishes the net selection change after rolling back multiple edits', async () => {
  const map = await Emap.create({ preset: 'headless' });
  try {
    await addPoints(map, 's');
    const ref = { source: 's', layer: map.layers.resolve('s', 'points')!.id!, id: 0 };
    map.select([ref]);
    const transaction = map.beginTransaction();
    expect((await map.ops.renameLayer({ source: 's', target: 'points', name: 'renamed' })).ok).toBe(
      true,
    );
    expect((await map.ops.renameLayer({ source: 's', target: 'renamed', name: 'final' })).ok).toBe(
      true,
    );
    expect(map.deleteSelected()).toBe(true);
    const changes: Array<{ added: unknown; removed: unknown; selected: unknown }> = [];
    map.on('selectionchange', ({ added, removed }) => {
      changes.push({ added, removed, selected: map.getSelection() });
    });
    transaction.rollback();

    expect(changes).toEqual([{ added: [ref], removed: [], selected: [ref] }]);
    expect(map.layers.resolve('s', 'points')?.shapes).toEqual([[[1, 2]]]);
    expect(map.canUndo()).toBe(false);
  } finally {
    await map.dispose();
  }
});

it.each([
  false,
  true,
])('captures topology before a synchronous edit during snapshot export (compact=%s)', async (compact) => {
  const map = await Emap.create({ preset: 'headless' });
  const restored = await Emap.create({ preset: 'headless' });
  try {
    const geometry = {
      type: 'LineString',
      coordinates: [
        [0, 0],
        [10, 0],
      ],
    };
    const source = await TopologySource.fromBytes(
      's',
      new TextEncoder().encode(
        JSON.stringify({
          type: 'FeatureCollection',
          features: [0, 1].map((id) => ({ type: 'Feature', properties: { id }, geometry })),
        }),
      ),
      { filename: 'lines.geojson' },
    );
    await map.addSource('s', source);

    const shapes = structuredClone(source.getLayers()[0]?.shapes);
    expect(source.getArcs()?.size()).toBe(1);
    const saving = map.exportSnapshot({ compact });
    expect(
      map.editSession.splitSharedNode({ source: 's', layer: 'lines', id: 0 }, 0),
    ).not.toBeNull();
    expect(source.getArcs()?.size()).toBe(2);
    expect(source.getLayers()[0]?.shapes).not.toEqual(shapes);

    await restored.loadSnapshot(await saving);
    const roundTrip = restored.getSource('s');
    expect(roundTrip?.getArcs()?.size()).toBe(1);
    expect(roundTrip?.getLayers()[0]?.shapes).toEqual(shapes);
  } finally {
    await Promise.all([map.dispose(), restored.dispose()]);
  }
});
