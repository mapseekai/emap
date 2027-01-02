import { buildSpatial } from './rebuild';
import { nodeLinksOf, retainTopology } from './incidence';
import { usageBytes } from '../../../domain/data/arc-usage';
import Flatbush from 'flatbush';
import { ComputeMemory } from '../../compute/memory';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { DataLayer, VectorDataset } from '../../../domain/data/dataset';
import { createArcCollection } from '../../../domain/data/arcs';
import { DatasetSpatialIndex } from './dataset-index';
import * as columns from './columns';

function fixture() {
  const count = 2061;
  const offsets = Uint32Array.from({ length: count + 1 }, (_, i) => i);
  const layer: DataLayer = {
    id: 'p',
    sourceId: 's',
    name: 'p',
    geometry_type: 'polygon',
    layout: 'XY',
    featureIds: offsets.slice(0, count),
    shapes: {
      featureOffsets: offsets,
      partOffsets: offsets,
      arcIds: Int32Array.from({ length: count }, (_, i) => i),
    },
  };
  const arcs = createArcCollection(
    new Uint32Array(count).fill(4),
    Float64Array.from({ length: count * 4 }, (_, i) => Math.floor(i / 4) + (i % 4 === 2 ? 1 : 0)),
    Float64Array.from({ length: count * 4 }, (_, i) => (i % 4 === 1 ? 1 : 0)),
  );
  const dataset: VectorDataset = {
    kind: 'vector',
    id: 's',
    name: 's',
    info: {},
    layers: [layer],
    arcs,
  };
  const current = new DatasetSpatialIndex(dataset);
  const layout = current.partition(layer, true);
  const move = (x: number, rows = [10]) => {
    const xx = arcs.xx.slice();
    for (const row of rows) xx[4 * row + 2] = x;
    return { ...dataset, arcs: createArcCollection(arcs.nn, xx, arcs.yy) };
  };
  const changes = { arcs: [10], rows: new Map([['p', [10]]]), completeOwners: true };
  const query: columns.Box = [-100, 0, -100, 1];
  return { layer, dataset, current, layout, move, changes, query };
}

it('derives only a sparse private update and makes no feature reads when adopting it', () => {
  const { layer, dataset, current, layout, move, changes, query } = fixture();
  const write = move(-100);
  const notifications = vi.fn();
  current.subscribe(notifications);
  const before = current.stats();
  const read = vi.spyOn(columns, 'featureBox');
  onTestFinished(() => read.mockRestore());
  const prepared = current.prepareMove(write, changes);
  expect(prepared).toBeDefined();
  expect(read.mock.calls.length).toBeLessThanOrEqual(16);
  expect(layout.visible(query)).toEqual([]);
  expect(layout.versions[0]).toBe(0);
  expect(current.dataset).toBe(dataset);
  expect(current.stats()).toEqual(before);
  expect(notifications).not.toHaveBeenCalled();
  read.mockClear();
  current.update(write, changes, prepared);
  expect(read).not.toHaveBeenCalled();
  expect(notifications).toHaveBeenCalledOnce();
  expect(layout.versions[0]).toBe(1);
  expect(layout.search(write, layer, query)).toEqual([10]);
  current.update(dataset, changes);
  expect(layout.search(dataset, layer, query)).toEqual([]);
  current.update(write, changes, prepared);
  expect(read).toHaveBeenCalled();
  expect(layout.search(write, layer, query)).toEqual([10]);
  expect(layout.versions[0]).toBe(3);
  changes.rows.get('p')?.push(1050);
  changes.rows.clear();
  expect(notifications.mock.calls[0][0]).toStrictEqual({
    arcs: [10],
    rows: new Map([['p', [10]]]),
  });
});

it('preserves the order of four distinct owners and publishes a detached snapshot', () => {
  const { current, layer, layout, move, query } = fixture();
  const owners = [1050, 10, 2050, 65];
  const changes = {
    arcs: owners.slice(),
    rows: new Map([[layer.id, owners]]),
    completeOwners: true,
  };
  const write = move(-100, owners);
  const notify = vi.fn();
  current.subscribe(notify);
  const prepared = current.prepareMove(write, changes);
  expect(prepared).toBeDefined();
  current.update(write, changes, prepared);
  owners.reverse();
  expect(notify).toHaveBeenCalledWith({
    arcs: [1050, 10, 2050, 65],
    rows: new Map([['p', [1050, 10, 2050, 65]]]),
  });
  expect(layout.search(write, layer, query)).toEqual([10, 65, 1050, 2050]);
});

it('normalizes duplicates and supplies empty rows for untouched paths across layers', () => {
  const { current, layer, move, changes, layout, query } = fixture();
  const sibling = { ...layer, id: 'other' };
  const notify = vi.fn();
  current.subscribe(notify);
  changes.rows.set('p', [10, 10]);
  const write = move(-100);
  current.update(write, changes);
  expect(notify).toHaveBeenCalledWith({ arcs: [10], rows: new Map([['p', [10]]]) });
  expect(changes.rows.get('p')).toEqual([10, 10]);
  expect(layout.search(write, layer, query)).toEqual([10]);
  const next = { ...write, layers: [sibling, layer] };
  const second = current.partition(sibling);
  current.update(next, { arcs: [10], completeOwners: true });
  expect(notify).toHaveBeenLastCalledWith({
    arcs: [10],
    rows: new Map([
      ['other', []],
      ['p', []],
    ]),
  });
  expect(current.ownsPartition(layer.id, layout)).toBe(true);
  expect(current.ownsPartition(sibling.id, second)).toBe(true);
  current.update(write, changes);
  expect(current.ownsPartition(sibling.id, second)).toBe(false);
});

it('falls back when another preview reuses the candidate columns or changes its owners', () => {
  const { current, layer, move, changes, layout, query } = fixture();
  const write = move(20);
  const abandoned = current.prepareMove(write, changes);
  const next = move(-100);
  write.arcs.xx.set(next.arcs.xx);
  write.arcs.bb.set(next.arcs.bb);
  current.update(write, changes, abandoned);
  expect(layout.search(write, layer, query)).toEqual([10]);

  const later = move(-100, [1050]);
  const prepared = current.prepareMove(later, changes);
  changes.rows.set('p', [10, 1050]);
  changes.arcs.push(1050);
  current.update(later, changes, prepared);
  expect(layout.search(later, layer, query)).toEqual([1050]);
  expect([...layout.versions]).toEqual([2, 1, 0]);
});

it('refreshes a new sibling partition normally and rejects replaced layouts and other indices', () => {
  const { current, dataset, layer, move, changes, layout, query } = fixture();
  const write = move(-100);
  const prepared = current.prepareMove(write, changes);
  const sibling = current.partition(layer, false);
  current.update(write, changes, prepared);
  expect(sibling.search(write, layer, query)).toEqual([10]);
  expect(layout.versions[0]).toBe(1);
  current.update(dataset, changes);
  const fresh = current.prepareMove(write, changes);
  current.clear();
  expect(current.prepareMove(write, changes)).toBeUndefined();
  const replacement = current.partition(layer);
  current.update(write, changes, fresh);
  expect(layout.versions[0]).toBe(2);
  expect(replacement.search(write, layer, query)).toEqual([10]);
  const other = new DatasetSpatialIndex(dataset);
  const second = other.partition(layer);
  other.update(write, changes, prepared);
  expect(second.search(write, layer, query)).toEqual([10]);
  expect(replacement.versions[0]).toBe(1);
});

it('keeps old queries live during an asynchronous rebuild, discards an outdated candidate and preserves layouts', async () => {
  vi.useFakeTimers();
  const { dataset, layer, move, query } = fixture();
  const memory = new ComputeMemory(2_000_000);
  const index = new DatasetSpatialIndex(dataset, { memory });
  try {
    index.prebuild(layer, true);
    const layout = index.partition(layer);
    const rows = Array.from({ length: 250 }, (_, i) => i);
    const changes = { arcs: rows, rows: new Map([[layer.id, rows]]), completeOwners: true };
    const moved = move(-100, rows);
    const before = index.stats();
    expect(memory.stats.owners.index).toEqual(before.bytes);
    index.update(moved, changes);
    expect(index.search(layer, query)).toEqual(rows);
    expect(index.stats().changedArcs).toEqual(rows.length);
    await vi.advanceTimersToNextTimerAsync();
    expect(memory.stats.owners.index).toBeGreaterThan(before.bytes);
    const later = move(-200, rows);
    index.update(later, changes);
    const far: columns.Box = [-200, 0, -200, 1];
    expect(index.search(layer, query)).toEqual(rows);
    expect(index.searchArcs(far).sort((a, b) => a - b)).toEqual(rows);
    await vi.runAllTimersAsync();
    expect(index.stats()).toMatchObject({
      changedRows: 0,
      changedArcs: 0,
      builds: before.builds + 2,
    });
    expect(index.search(layer, far)).toEqual(rows);
    expect(index.searchArcs(far).sort((a, b) => a - b)).toEqual(rows);
    expect(index.partition(layer)).toBe(layout);
    expect(layout.versions[1]).toBe(0);
    expect(memory.stats.owners.index).toEqual(index.stats().bytes);
    const pending = index.prepareRebuild();
    index.clear();
    expect(pending.publish()).toBe(false);
    expect(memory.stats.owners.index).toBe(0);
  } finally {
    index.dispose();
    vi.useRealTimers();
  }
});

it('preserves live results if there is no room for both generations, and falls back to a scan under a hard limit', () => {
  const { dataset, layer, query, move } = fixture();
  const memory = new ComputeMemory(130000);
  const index = new DatasetSpatialIndex(dataset, { memory });
  index.prebuild(layer);
  const before = memory.stats.used;
  expect(index.prepareRebuild().publish()).toBe(false);
  expect(memory.stats.used).toBe(before);
  const next = move(-100);
  index.update(next, { arcs: [10], completeOwners: true, rows: new Map([[layer.id, [10]]]) });
  expect(index.search(layer, query)).toEqual([10]);
  index.dispose();
  expect(memory.stats.used).toBe(0);
  const cold = new DatasetSpatialIndex(next, { memory: new ComputeMemory(8) });
  expect(cold.search(layer, query)).toEqual([10]);
  expect(cold.searchArcs(query)).toEqual([10]);
  expect(cold.stats().scans).toBe(2);
});

it('uses the grid when leaf addresses fail validation, then finds a moved row in its new bounds', () => {
  const { dataset, layer, query, changes, move } = fixture();
  const index = new DatasetSpatialIndex(dataset);
  const add = vi.spyOn(Flatbush.prototype, 'add').mockReturnValueOnce(99);
  try {
    expect(index.search(layer, query)).toEqual([]);
    expect(index.stats()).toMatchObject({ builds: 0, scans: 0 });
    expect(index.stats().chunks).toBeGreaterThan(1);
    index.update(move(-100), changes);
    expect(index.search(layer, query)).toEqual([10]);
    expect(index.search(layer, [10, 0, 10, 1])).toEqual([9, 10]);
    expect(index.stats().scans).toBe(0);
  } finally {
    add.mockRestore();
    index.dispose();
  }
});

it('retains one copy of warm topology during coordinate updates and releases it on eviction', () => {
  const { dataset, changes, move, layer } = fixture();
  const memory = new ComputeMemory(1_000_000);
  const index = new DatasetSpatialIndex(dataset, { memory });
  expect(memory.stats.used).toBe(0);
  const previous = nodeLinksOf(dataset);
  const retained = usageBytes(dataset) + previous.byteLength;
  expect(memory.stats.owners.index).toBe(retained);
  const next = move(-100);
  retainTopology(dataset, next);
  index.update(next, changes);
  expect(nodeLinksOf(next)).toBe(previous);
  expect(memory.stats.owners.index).toBe(retained);
  index.clear();
  expect(memory.stats.owners.index).toBe(0);
  expect(nodeLinksOf(next)).not.toBe(previous);
  index.dispose();
  expect(memory.stats.used).toBe(0);
  const noSpace = new DatasetSpatialIndex(dataset, { memory: new ComputeMemory(128) });
  expect(() => nodeLinksOf(dataset)).toThrow(RangeError);
  expect(usageBytes(dataset)).toBe(0);
  expect(noSpace.search(layer, [10, 0, 10, 1])).toEqual([9, 10]);
  noSpace.dispose();
});

it('aborts superseded worker revisions and drops ignored late results after disposal', async () => {
  const { dataset, layer, move, changes, query } = fixture();
  const memory = new ComputeMemory(2_000_000);
  const index = new DatasetSpatialIndex(dataset, { memory });
  index.prebuild(layer, true);
  const retained = memory.stats.used;
  const start = () => {
    const gate = Promise.withResolvers<void>();
    let cancelled = false;
    const job = index.prepareRebuild(async (input, _working, signal) => {
      signal.addEventListener('abort', () => {
        cancelled = true;
      });
      await gate.promise;
      return buildSpatial(input);
    });
    return { job, gate, aborted: () => cancelled };
  };
  const old = start();
  await Promise.resolve();
  index.update(move(-100), changes);
  expect(old.aborted()).toBe(true);
  old.gate.resolve();
  await old.job.ready;
  expect(old.job.publish()).toBe(false);
  expect(memory.stats.used).toBe(retained);
  expect(index.search(layer, query)).toEqual([10]);
  const late = start();
  await Promise.resolve();
  index.dispose();
  expect(late.aborted()).toBe(true);
  late.gate.resolve();
  await late.job.ready;
  expect(late.job.publish()).toBe(false);
  expect(memory.stats.used).toBe(0);
});
