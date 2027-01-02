// @vitest-environment jsdom
import { validationPlugin } from '@mapseekai/emap/presets/headless';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createWorkspace, editorPreset } from '../../../src';
import type { ValidationBatch, ValidationReport } from '../../../src/runtime/contracts';
import { mount, locations } from './display-host';

async function open() {
  const w = await createWorkspace({ plugins: [validationPlugin], preset: editorPreset });
  onTestFinished(() => w.dispose());
  const { target, ref } = await locations(w);
  await w.history.clear();
  const commit = vi.fn();
  w.on('commit', commit);
  return { w, target, ref, commit };
}
const clear: ValidationReport = { ok: true, issues: [] };
const denied: ValidationReport = {
  ok: false,
  issues: [{ severity: 'error', message: 'Private host secret' }],
};
it('checks both rows under a single final proposal and blocks the whole write before history or publication', async () => {
  const { w, target, ref, commit } = await open();
  const version = w.features.snapshot(target);
  const calls: ValidationBatch[] = [];
  const release = w.validators.register({
    name: 'threshold',
    run(batch) {
      calls.push(batch);
      return batch.after.some((layer) =>
        layer.rows.some((row) => Number(row.properties?.population) > 20),
      )
        ? denied
        : clear;
    },
  });
  await expect(
    w.mutation.transaction(async (tx) => {
      await tx.stage({ type: 'attribute.update', target: ref('a'), set: { population: 11 } });
      await tx.stage({ type: 'attribute.update', target: ref('b'), set: { population: 90 } });
    }),
  ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  expect(calls).toHaveLength(1);
  expect(calls[0].origin).toBe('local');
  expect(calls[0].before[0].rows.map((row) => row.properties?.population)).toEqual([8, 15, 0]);
  expect(calls[0].after[0].rows.map((row) => row.properties?.population)).toEqual([11, 90, 0]);
  expect(w.features.snapshot(target)).toEqual(version);
  expect(w.getProperties(ref('a')).population).toBe(8);
  expect(w.getProperties(ref('b')).population).toBe(15);
  expect(w.history.canUndo()).toBe(false);
  expect(commit).not.toHaveBeenCalled();
  release();
  release();
  await w.attributes.update(ref('b'), { population: 90 });
  expect(commit).toHaveBeenCalledOnce();
});

it('validates one grouped proposal on each undo and redo, preserving the original history head when the host refuses a replay', async () => {
  const { w, ref, commit } = await open();
  const inspect = vi.fn((batch: ValidationBatch) => (batch.origin === 'undo' ? denied : clear));
  const stop = w.validators.register({ name: 'lock', run: inspect });
  await w.mutation.transaction(async (tx) => {
    await tx.stage({ type: 'attribute.update', target: ref('a'), set: { population: 1 } });
    await tx.stage({ type: 'attribute.update', target: ref('b'), set: { population: 2 } });
  });
  await expect(w.history.undoAsync()).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  expect(w.history.canUndo()).toBe(true);
  expect(w.history.canRedo()).toBe(false);
  expect(w.getProperties(ref('a')).population).toBe(1);
  expect(w.getProperties(ref('b')).population).toBe(2);
  expect(commit).toHaveBeenCalledOnce();
  expect(inspect.mock.calls.map(([batch]) => batch.origin)).toEqual(['local', 'undo']);
  stop();
  const observe = vi.fn(() => ({
    ok: true,
    issues: [{ severity: 'warning' as const, message: 'Review' }],
  }));
  w.validators.register({ name: 'observe', run: observe });
  expect(await w.history.undoAsync()).toBe(true);
  expect(await w.history.redoAsync()).toBe(true);
  expect(observe).toHaveBeenCalledTimes(2);
  expect(commit).toHaveBeenCalledTimes(3);
});

it('keeps inspection and detached stage records out of live storage and isolates validators from one another', async () => {
  const { w, target, ref } = await open();
  const first = w.validators.inspect(target);
  const record = first.rows[0];
  Reflect.set(record.properties!, 'name', 'leaked');
  if (record.geometry?.type === 'Point') record.geometry.coordinates[0] = 12;
  expect(w.features.bounds(ref('a'))).toEqual([-12, 0, -12, 0]);
  expect(w.getProperties(ref('a')).name).toBe('left');
  const seen: unknown[] = [];
  for (const name of ['write-attempt', 'check'])
    w.validators.register({
      name,
      run(batch) {
        const row = batch.after[0].rows[0];
        seen.push(row.properties?.name);
        Reflect.set(row.properties!, 'name', 'corrupt');
        Reflect.set(row.feature, 'featureId', 'other');
        if (row.geometry?.type === 'Point') row.geometry.coordinates[0] = 99;
        return clear;
      },
    });
  await w.attributes.update(ref('a'), { name: 'real' });
  expect(seen).toEqual(['real', 'real']);
  expect(w.getProperties(ref('a')).name).toBe('real');
  expect(w.features.bounds(ref('a'))).toEqual([-12, 0, -12, 0]);
  await w.history.undoAsync();
  expect(w.getProperties(ref('a')).name).toBe('left');
});

it.each(['throw', 'async', 'invalid', 'denied'] as const)(
  'rejects an untrusted %s validation outcome and hides diagnostic text from a borrowed editing view',
  async (mode) => {
    const { w, ref, commit } = await open();
    const m = await mount({ workspace: w }, true);
    const run = vi.fn(() => {
      if (mode === 'throw') throw new Error('private host diagnostic');
      if (mode === 'async') return Promise.resolve(clear);
      if (mode === 'invalid') return { ok: true, issues: denied.issues };
      return denied;
    });
    const stop: () => void = Reflect.apply(w.validators.register, w.validators, [
      { name: 'internal', run },
    ]);
    await expect(m.attributes.update(ref('a'), { population: 500 })).rejects.toEqual(
      expect.objectContaining({
        code: 'VALIDATION_FAILED',
        message: 'Workspace validation failed',
      }),
    );
    expect(run).toHaveBeenCalledOnce();
    expect(w.getProperties(ref('a')).population).toBe(8);
    expect(commit).not.toHaveBeenCalled();
    stop();
    await m.attributes.update(ref('a'), { population: 500 });
    expect(commit).toHaveBeenCalledOnce();
  },
);

async function paths(lines: readonly number[][][]) {
  const { w } = await open();
  const data = {
    type: 'FeatureCollection',
    features: lines.map((coordinates, i) => ({
      type: 'Feature',
      id: 'path' + i,
      properties: {},
      geometry: { type: 'LineString', coordinates },
    })),
  };
  await w.addSource('lines', { type: 'vector', data }, { target: 'new' });
  await w.history.clear();
  return { w, line: { sourceId: 'lines', dataLayerId: w.getSource('lines')!.getLayers()[0].id } };
}

it('diagnoses a native self-crossing with its stable address and keeps the query detached, repeatable and read-only', async () => {
  const { w, line } = await paths([
    [
      [0, 0],
      [4, 4],
      [0, 4],
      [4, 0],
    ],
  ]);
  const snapshot = w.features.snapshot(line);
  const commit = vi.fn();
  w.on('commit', commit);
  const result = w.validators.checkGeometry(line, { snapshot });
  expect(result).toMatchObject({
    ok: false,
    intersectionCount: 1,
    intersections: [[2, 2]],
    issues: [{ severity: 'error', feature: { ...line, featureId: 'path0' } }],
  });
  result.intersections[0][0] = 100;
  expect(w.validators.checkGeometry(line).intersections).toEqual([[2, 2]]);
  expect(w.features.snapshot(line)).toEqual(snapshot);
  expect(w.history.canUndo()).toBe(false);
  expect(commit).not.toHaveBeenCalled();
  const target = { ...line, featureId: 'path0' };
  await w.mutation.apply({
    base: [snapshot],
    changes: [
      {
        type: 'feature.replace',
        target,
        geometry: {
          type: 'LineString',
          coordinates: [
            [0, 0],
            [2, 3],
            [4, 0],
          ],
        },
      },
    ],
  });
  expect(() => w.validators.checkGeometry(line, { snapshot })).toThrow(
    expect.objectContaining({ code: 'STALE_REFERENCE' }),
  );
  expect(w.validators.checkGeometry(line)).toMatchObject({
    ok: true,
    intersectionCount: 0,
    intersections: [],
  });
  expect(await w.history.undoAsync()).toBe(true);
  expect(w.validators.checkGeometry(line).intersectionCount).toBe(1);
});

it('finds real crossings across rows without treating shared endpoints, neighboring bends or a closed path as crossings', async () => {
  const { w, line } = await paths([
    [
      [0, 0],
      [4, 0],
    ],
    [
      [2, -2],
      [2, 2],
    ],
    [
      [4, 0],
      [5, 3],
      [6, 0],
      [4, 0],
    ],
  ]);
  const result = w.validators.checkGeometry(line);
  expect(result.intersections).toEqual([[2, 0]]);
  expect(result.issues.map((i) => i.feature?.featureId).sort()).toEqual(['path0', 'path1']);
  expect(w.validators.checkGeometry(line, { tolerance: 2 }).intersectionCount).toBe(0);
});
it.each([-1, Number.NaN, Infinity])(
  'rejects invalid tolerance %s before iterating spatial candidates',
  async (tolerance) => {
    const { w, target } = await open();
    expect(() => w.validators.checkGeometry(target, { tolerance })).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
  },
);
it('reports points as intersection-free even if another native layer in their shared dataset contains crossings', async () => {
  const { w, target } = await open();
  await w.addSource(
    'crossing',
    {
      type: 'vector',
      data: {
        type: 'LineString',
        coordinates: [
          [0, 0],
          [4, 4],
          [0, 4],
          [4, 0],
        ],
      },
    },
    { target: { source: 'cities' } },
  );
  const other = { sourceId: 'crossing', dataLayerId: w.getSource('crossing')!.getLayers()[0].id };
  expect(w.features.snapshot(other)).toEqual(w.features.snapshot(target));
  expect(w.validators.checkGeometry(other).ok).toBe(false);
  expect(w.validators.checkGeometry(target)).toMatchObject({
    ok: true,
    issues: [],
    intersectionCount: 0,
  });
  expect(() => w.validators.inspect({ ...target, dataLayerId: other.dataLayerId })).toThrow();
});

it('limits inspection to current caller-visible layers, denies policy registration in both borrowed roles and closes retained handles', async () => {
  let visible = true;
  const workspace = await createWorkspace({
    plugins: [validationPlugin],
    preset: editorPreset,
    authorize: ({ instanceId }) => !instanceId || visible,
  });
  onTestFinished(() => workspace.dispose());
  const { target } = await locations(workspace);
  const editor = await mount({ workspace }, true);
  const view = await mount({ workspace, readOnly: true });
  const run = vi.fn(() => clear);
  for (const map of [editor, view]) {
    const service = map.workspace.services.require('validators');
    expect(() => service.register({ name: 'from-map', run })).toThrow(
      expect.objectContaining({ code: 'ACCESS_DENIED' }),
    );
    expect(service.inspect(target).rows).toHaveLength(3);
    expect(service.checkGeometry(target)).toMatchObject({ ok: true });
  }
  const cached = view.workspace.services.require('validators');
  visible = false;
  await workspace.invalidateAccess();
  expect(() => cached.inspect(target)).toThrow(expect.objectContaining({ code: 'ACCESS_DENIED' }));
  expect(() => cached.checkGeometry(target)).toThrow(
    expect.objectContaining({ code: 'ACCESS_DENIED' }),
  );
  expect(workspace.validators.inspect(target).rows).toHaveLength(3);
  await view.dispose();
  expect(() => cached.inspect(target)).toThrow(
    expect.objectContaining({ code: 'SERVICE_DISPOSED' }),
  );
  expect(run).not.toHaveBeenCalled();
});

it('combines two sources in one host proposal and prevents a rejected import before the first directory event', async () => {
  const { w, commit } = await open();
  const run = vi.fn((_proposal: ValidationBatch) => denied);
  w.validators.register({ name: 'import-policy', run });
  const map = await mount({ workspace: w }, true);
  const sources = vi.fn();
  map.on('sources', sources);
  const entry = (id: string) => ({
    type: 'vector' as const,
    id,
    data: { type: 'Point', coordinates: [2, 4] },
  });
  await expect(w.addSources([entry('A'), entry('B')])).rejects.toMatchObject({
    code: 'VALIDATION_FAILED',
  });
  expect(run).toHaveBeenCalledOnce();
  const proposal = run.mock.calls[0][0];
  expect(proposal.before).toHaveLength(0);
  expect(proposal.after.map((l) => l.sourceId)).toEqual(['A', 'B']);
  expect(w.hasSource('A')).toBe(false);
  expect(w.hasSource('B')).toBe(false);
  expect(w.history.canUndo()).toBe(false);
  expect(commit).not.toHaveBeenCalled();
  expect(sources).not.toHaveBeenCalled();
});

it('registers a unique policy with an identity-scoped release and ignores a rolled back draft', async () => {
  const { w, ref } = await open();
  const run = vi.fn(() => clear);
  const clean = w.validators.register({ name: 'first', run });
  expect(() => w.validators.register({ name: 'first', run })).toThrow();
  expect(() => w.validators.register({ name: '', run })).toThrow();
  const tx = w.mutation.begin();
  await tx.stage({ type: 'attribute.update', target: ref('a'), set: { name: 'draft' } });
  tx.rollback();
  expect(run).not.toHaveBeenCalled();
  clean();
  const stop = w.validators.register({ name: 'first', run });
  clean();
  await w.attributes.update(ref('a'), { name: 'pending' });
  expect(run).toHaveBeenCalledOnce();
  stop();
  await w.attributes.update(ref('a'), { name: 'next' });
  expect(run).toHaveBeenCalledOnce();
});

it('checks proposed geometry while ordinary inspections still see committed rows, expiring the proposal after refusal', async () => {
  const { w, line } = await paths([
    [
      [0, 0],
      [4, 0],
    ],
  ]);
  const old = w.features.snapshot(line);
  const probe = vi.fn((batch: ValidationBatch) => {
    expect(w.validators.checkGeometry(line)).toMatchObject({ ok: true });
    return batch.checkGeometry(line);
  });
  w.validators.register({ name: 'crossings', run: probe });
  const target = { ...line, featureId: 'path0' };
  const change = (coordinates: number[][]) =>
    w.mutation.apply({
      base: [old],
      changes: [{ type: 'feature.replace', target, geometry: { type: 'LineString', coordinates } }],
    });
  await expect(
    change([
      [0, 0],
      [4, 4],
      [0, 4],
      [4, 0],
    ]),
  ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  expect(probe.mock.results[0].value).toMatchObject({ ok: false, intersections: [[2, 2]] });
  expect(() => probe.mock.calls[0][0].checkGeometry(line)).toThrow(
    expect.objectContaining({ code: 'SERVICE_DISPOSED' }),
  );
  expect(w.features.snapshot(line)).toEqual(old);
  expect(w.features.bounds(target)).toEqual([0, 0, 4, 0]);
  expect(w.history.canUndo()).toBe(false);
  await change([
    [0, 0],
    [4, 0],
    [4, 4],
  ]);
  expect(probe).toHaveBeenCalledTimes(2);
  expect(w.features.bounds(target)).toEqual([0, 0, 4, 4]);
});

it('rejects an unbound layer inside a policy and publishes only the changed source even if it shares a native dataset', async () => {
  const { w, target, ref } = await open();
  await locations(w, 'other');
  const hidden = { sourceId: 'other', dataLayerId: w.getSource('other')!.getLayers()[0].id };
  expect(w.features.snapshot(hidden)).toEqual(w.features.snapshot(target));
  const run = vi.fn((proposal: ValidationBatch) => {
    Reflect.set(proposal.after[0], 'sourceId', hidden.sourceId);
    Reflect.set(proposal.after[0], 'dataLayerId', hidden.dataLayerId);
    expect(() => proposal.checkGeometry(hidden)).toThrow(
      expect.objectContaining({ code: 'TARGET_OUT_OF_SCOPE' }),
    );
    return clear;
  });
  w.validators.register({ name: 'changed', run });
  await w.attributes.update(ref('a'), { population: 400 });
  expect(run).toHaveBeenCalledOnce();
  expect(run).toHaveReturnedWith(clear);
  expect(run.mock.calls[0][0].before.map((item) => item.sourceId)).toEqual(['cities']);
});

it('checks all affected native layers of an atomic multi-source transaction exactly once per policy', async () => {
  const { w, ref, target } = await open();
  const other = await locations(w, 'directions');
  await w.history.clear();
  const run = vi.fn((proposal: ValidationBatch) => (proposal.after.length === 2 ? denied : clear));
  w.validators.register({ name: 'scoped', run });
  const commits = vi.fn();
  w.on('commit', commits);
  await expect(
    w.mutation.transaction(async (tx) => {
      await tx.stage({ type: 'attribute.update', target: ref('a'), set: { name: 'staged' } });
      await tx.stage({
        type: 'attribute.update',
        target: other.ref('c'),
        set: { name: 'changed' },
      });
    }),
  ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  expect(run).toHaveBeenCalledOnce();
  const { before, after } = run.mock.calls[0][0];
  expect(before.map((it) => it.dataLayerId).sort()).toEqual(
    [target.dataLayerId, other.target.dataLayerId].sort(),
  );
  expect(after.map((it) => it.dataLayerId).sort()).toEqual(
    [target.dataLayerId, other.target.dataLayerId].sort(),
  );
  expect(commits).not.toHaveBeenCalled();
  expect(w.getProperties(ref('a')).name).toBe('left');
  expect(w.getProperties(other.ref('c')).name).toBe('middle');
  expect(w.history.canUndo()).toBe(false);
});
it('keeps callbacks owned by their original registration even when a host reuses the same descriptor', async () => {
  const { w, ref } = await open();
  const policy = { name: 'shared', run: vi.fn(() => denied) };
  const first = w.validators.register(policy);
  first();
  const second = w.validators.register(policy);
  first();
  await expect(w.attributes.update(ref('a'), { name: 'no' })).rejects.toMatchObject({
    code: 'VALIDATION_FAILED',
  });
  second();
  await w.attributes.update(ref('a'), { name: 'yes' });
  expect(w.getProperties(ref('a')).name).toBe('yes');
  expect(policy.run).toHaveBeenCalledOnce();
});
it('detaches an entire policy lifetime during workspace disposal', async () => {
  const { w, target } = await open();
  const policy = w.validators;
  const stop = policy.register({ name: 'check', run: () => clear });
  await w.dispose();
  expect(() => policy.inspect(target)).toThrow(
    expect.objectContaining({ code: 'SERVICE_DISPOSED' }),
  );
  expect(() => policy.checkGeometry(target)).toThrow(
    expect.objectContaining({ code: 'SERVICE_DISPOSED' }),
  );
  expect(() => policy.register({ name: 'second', run: () => clear })).toThrow(
    expect.objectContaining({ code: 'SERVICE_DISPOSED' }),
  );
  expect(() => stop()).not.toThrow();
});

it('audits a real polygon without counting its shared closing vertex and flags a nonzero-area bowtie in native space', async () => {
  const { w } = await open();
  const data = {
    type: 'FeatureCollection',
    features: [
      [
        [0, 0],
        [0, 4],
        [4, 4],
        [4, 0],
        [0, 0],
      ],
      [
        [5, 0],
        [13, 4],
        [6, 4],
        [10, 0],
        [5, 0],
      ],
    ].map((ring, i) => ({
      id: i + 1,
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: [ring] },
      properties: {},
    })),
  };
  await w.addSource('parcels', { type: 'vector', data }, { target: 'new' });
  const target = { sourceId: 'parcels', dataLayerId: w.getSource('parcels')!.getLayers()[0].id };
  const report = w.validators.checkGeometry(target);
  expect(report.intersectionCount).toBe(1);
  expect(report.issues).toHaveLength(1);
  expect(report.issues[0].feature).toEqual({ ...target, featureId: 2 });
  expect(report.intersections[0][0]).toBeCloseTo(25 / 3);
  expect(report.intersections[0][1]).toBeCloseTo(5 / 3);
  expect(w.validators.inspect(target).rows[0].geometry).toMatchObject({ type: 'Polygon' });
});
it('captures caller-provided identifiers once before reading access and never follows a mutable selector into another source', async () => {
  const w = await createWorkspace({
    plugins: [validationPlugin],
    preset: editorPreset,
    authorize: ({ instanceId, sourceIds }) => !instanceId || !sourceIds?.includes('hidden'),
  });
  onTestFinished(() => w.dispose());
  const { target } = await locations(w);
  const { target: secret } = await locations(w, 'hidden');
  const map = await mount({ workspace: w });
  const client = map.workspace.services.require('validators');
  for (const method of ['inspect', 'checkGeometry'] as const) {
    let count = 0;
    const altered = {
      get sourceId() {
        return count++ ? 'hidden' : target.sourceId;
      },
      dataLayerId: secret.dataLayerId,
    };
    expect(() => client[method](altered)).toThrow(
      expect.objectContaining({ code: 'TARGET_OUT_OF_SCOPE' }),
    );
    expect(() => client[method](secret)).toThrow(
      expect.objectContaining({ code: 'ACCESS_DENIED' }),
    );
  }
});
it('invalidates a staged host decision if the permission epoch changes inside the callback', async () => {
  const { w, ref, target, commit } = await open();
  const snapshot = w.features.snapshot(target);
  let pending: Promise<void> | undefined;
  w.validators.register({
    name: 'refresh',
    run() {
      pending = w.invalidateAccess();
      return clear;
    },
  });
  await expect(w.attributes.update(ref('a'), { name: 'stale' })).rejects.toMatchObject({
    code: 'ACCESS_DENIED',
  });
  await pending;
  expect(w.features.snapshot(target)).toEqual(snapshot);
  expect(commit).not.toHaveBeenCalled();
  expect(w.history.canUndo()).toBe(false);
});

it('accepts warnings, rejects duplicate policies and allows one host choice to apply to all writes in a transaction', async () => {
  const { w, ref, commit } = await open();
  const check = {
    name: 'notice',
    run: vi.fn(() => ({ ok: true, issues: [{ severity: 'warning' as const, message: 'Review' }] })),
  };
  const stop = w.validators.register(check);
  expect(() => w.validators.register(check)).toThrow();
  await w.attributes.update(ref('a'), { name: 'warned' });
  expect(w.getProperties(ref('a')).name).toBe('warned');
  expect(check.run).toHaveBeenCalledOnce();
  expect(commit).toHaveBeenCalledOnce();
  stop();
});

it('fails closed when a visible editor changes a layer outside the policy owner’s own read scope', async () => {
  const w = await createWorkspace({
    plugins: [validationPlugin],
    preset: editorPreset,
    authorize: ({ action, instanceId, sourceIds }) =>
      action !== 'read' || !!instanceId || !sourceIds?.includes('restricted'),
  });
  onTestFinished(() => w.dispose());
  const editor = await mount({ workspace: w }, true);
  const { ref } = await locations(editor, 'restricted');
  const run = vi.fn(() => clear);
  w.validators.register({ name: 'global', run });
  await expect(editor.attributes.update(ref('a'), { population: 21 })).rejects.toMatchObject({
    code: 'ACCESS_DENIED',
  });
  expect(run).not.toHaveBeenCalled();
  expect(editor.getProperties(ref('a')).population).toBe(8);
});
it('refuses reversible overlap of adjacent line segments even when their feature starts and ends differ', async () => {
  const { w, line } = await paths([
    [
      [0, 0],
      [5, 0],
      [2, 0],
      [10, 0],
    ],
  ]);
  const audit = w.validators.checkGeometry(line);
  expect(audit.ok).toBe(false);
  expect(audit.issues).toContainEqual({
    severity: 'error',
    message: 'Overlapping segments',
    feature: { ...line, featureId: 'path0' },
  });
});
