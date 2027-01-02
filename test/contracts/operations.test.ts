import { expect, it, onTestFinished, vi } from 'vitest';
import {
  createWorkspace,
  CRSDefinitions,
  type OperationPlan,
  type SourceLayerRef,
  type Workspace,
} from '@mapseekai/emap';
import { analysisPreset } from '@mapseekai/emap/analysis';
import { historyPlugin } from '@mapseekai/emap/presets/editor';
import { invokeAgentTool, parseAgentRequest, describeAgentTools } from '@mapseekai/emap/ai';
import { AREAS, areas, CRS } from '../fixtures/workspace/shared-project';
import { serviceContract } from './service';
import { ResourceScheduler } from '../../src/engine/workspace/resource-scheduler';

it('queues shared dataset aliases behind a confirmed import, cancels a queued writer and rejects a stale reader', async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let hold = false;
  const workspace = await createWorkspace({
    preset: analysisPreset,
    crs: CRS,
    authorize({ operation }) {
      if (hold && operation === 'sources.add') {
        hold = false;
        started.resolve();
        return release.promise.then(() => true);
      }
      return true;
    },
  });
  onTestFinished(() => workspace.dispose());
  const ref = (sourceId: string) => ({
    sourceId,
    dataLayerId: workspace.getSource(sourceId)!.getLayers()[0].id,
  });
  await workspace.addSources([
    areas(),
    { ...areas(), id: 'sibling' },
    { ...areas(), id: 'isolated', target: 'new' },
  ]);
  const request = await workspace.sources.preflightSource({
    entry: { ...areas(), id: 'incoming', target: { source: AREAS } },
  });
  if (request.status !== 'ready') throw new Error(request.status);
  hold = true;
  const confirming = workspace.sources.confirmSource(request.plan);
  await started.promise;
  try {
    const writer = workspace.operations.submit({
      id: 'layers.rename',
      input: { layer: ref('sibling'), name: 'queued' },
    });
    const reader = workspace.operations.submit({
      id: 'geometry.reproject',
      input: { input: { type: 'layer', ref: ref('sibling') }, crs: 'EPSG:3857' },
    });
    await workspace.operations.run('layers.rename', {
      layer: ref('isolated'),
      name: 'independent',
    });
    expect(writer.state).toBe('queued');
    expect(reader.state).toBe('queued');
    writer.cancel();
    await expect(writer.result).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(writer.state).toBe('cancelled');
    release.resolve();
    await confirming;
    await expect(reader.result).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(reader.state).toBe('conflict');
    expect(workspace.hasSource('incoming')).toBe(true);
    await workspace.operations.run('layers.rename', { layer: ref('sibling'), name: 'permitted' });
    expect(workspace.features.describe(ref('sibling')).name).toBe('permitted');
  } finally {
    release.resolve();
    await confirming;
  }
});

it('holds the destination CRS key before a declaration and drops a cancelled import without invoking its builder', async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<boolean>();
  let checks = 0;
  const workspace = await createWorkspace({
    preset: analysisPreset,
    crs: CRS,
    authorize({ operation, action }) {
      if (operation === 'sources.declareCRS' && action === 'edit' && ++checks === 2) {
        entered.resolve();
        return finish.promise;
      }
      return true;
    },
  });
  onTestFinished(() => workspace.dispose());
  await workspace.addSources([areas()]);
  const ready = await workspace.sources.preflightSource({
    entry: {
      ...areas(),
      id: 'projected',
      sourceCrs: CRSDefinitions.WebMercator,
      preserveCrs: true,
    },
  });
  if (ready.status !== 'ready') throw Error(ready.status);
  const declaration = workspace.operations.submit({
    id: 'sources.declareCRS',
    input: { sourceId: AREAS, crs: 'EPSG:3857' },
  });
  try {
    await Promise.race([
      entered.promise,
      declaration.result.then(() => {
        throw new Error('Missed commit authorization');
      }),
    ]);
    const confirming = workspace.sources.confirmSource(ready.plan);
    await workspace.addSource('independent', areas(), { target: 'new' });
    expect(workspace.hasSource('projected')).toBe(false);
    workspace.sources.cancelPlan(ready.plan.planId);
    await expect(confirming).rejects.toMatchObject({ code: 'CANCELLED' });
    finish.resolve(true);
    await declaration.result;
    expect(workspace.getSource(AREAS)?.getCRS()).toMatchObject({ coordinateSystem: 'EPSG:3857' });
    expect(workspace.hasSource('projected')).toBe(false);
  } finally {
    finish.resolve(true);
    await declaration.result;
  }
});

it('admits a host-authorized agent field batch once, writes once and records one undo', async () => {
  const writes = vi.fn();
  let permitted = true;
  const host = await createWorkspace({
    preset: analysisPreset,
    plugins: [historyPlugin],
    crs: CRS,
    authorize({ action, operation }) {
      if (action === 'edit' && operation === 'mutation.apply') writes();
      if (action === 'edit' && !permitted) return false;
      return true;
    },
  });
  onTestFinished(() => host.dispose());
  await host.addSources([areas()]);
  const layer = { sourceId: AREAS, dataLayerId: host.getSource(AREAS)!.getLayers()[0].id };
  await host.history.clear();
  const commits = vi.fn();
  host.on('commit', commits);
  const scheduling = vi.spyOn(ResourceScheduler.prototype, 'run');
  onTestFinished(() => scheduling.mockRestore());
  const allow = vi.fn(() => true);
  const options = { authorize: allow };
  const request = {
    id: 'fields.rename',
    version: 1,
    input: { layer, fields: { name: 'display_name' } },
  };
  const properties = () =>
    ['A', 'B'].map((featureId) => host.getProperties({ ...layer, featureId }));
  const before = properties();
  permitted = false;
  await expect(invokeAgentTool(host.operations, request, options)).rejects.toMatchObject({
    code: 'ACCESS_DENIED',
  });
  expect(allow).not.toHaveBeenCalled();
  permitted = true;
  await expect(invokeAgentTool(host.operations, request)).rejects.toMatchObject({
    code: 'ACCESS_DENIED',
  });
  expect(scheduling).not.toHaveBeenCalled();
  expect(commits).not.toHaveBeenCalled();
  const agent = await invokeAgentTool(host.operations, request, options);
  expect(allow).toHaveBeenCalledOnce();
  expect(scheduling).toHaveBeenCalledOnce();
  expect(writes).toHaveBeenCalledOnce();
  expect(commits).toHaveBeenCalledOnce();
  expect(commits.mock.calls[0][0]).toMatchObject({ runId: agent.runId });
  expect(properties().map((row) => row.display_name)).toEqual(['West', 'East']);
  expect(await host.history.undoAsync()).toBe(true);
  expect(properties()).toEqual(before);
  expect(host.history.canUndo()).toBe(false);
});

async function operationHost() {
  const workspace = await createWorkspace({
    preset: analysisPreset,
    plugins: [historyPlugin],
    crs: CRS,
  });
  await workspace.addSources([areas()]);
  const layer = { sourceId: AREAS, dataLayerId: workspace.getSource(AREAS)!.getLayers()[0].id };
  await workspace.history.clear();
  return { api: { workspace, layer }, dispose: () => workspace.dispose() };
}

type OperationFixture = { workspace: Workspace; layer: SourceLayerRef };

serviceContract<OperationFixture>('Workspace operations', operationHost, [
  {
    support: 'required',
    name: 'publishes each approved UI, typed SDK, CLI and agent invocation exactly once',
    async run({ workspace, layer }) {
      const operations = workspace.operations;
      const id = 'geometry.reproject';
      const input = { input: { type: 'layer' as const, ref: layer }, crs: 'EPSG:3857' };
      const request = { id, version: 1, input };
      const command = parseAgentRequest(JSON.parse(JSON.stringify(request)));
      const commits = vi.fn();
      workspace.on('commit', commits);
      expect(command).toEqual(request);
      expect(describeAgentTools(operations).find((tool) => tool.name === id)).toBeDefined();
      const ui = operations.submit(request);
      const first = await ui.result;
      expect(first).toMatchObject({ receipt: { runId: ui.id } });
      expect(commits).toHaveBeenCalledOnce();
      await operations.run(id, input);
      expect(commits).toHaveBeenCalledTimes(2);
      await operations.execute(command);
      expect(commits).toHaveBeenCalledTimes(3);
      await expect(invokeAgentTool(operations, request)).rejects.toMatchObject({
        code: 'ACCESS_DENIED',
      });
      const allow = vi.fn((plan: OperationPlan) => plan.id === id && plan.version === 1);
      const agent = await invokeAgentTool(operations, request, { authorize: allow });
      expect(allow).toHaveBeenCalledOnce();
      expect(agent.value).toMatchObject({ receipt: { runId: agent.runId } });
      expect(commits).toHaveBeenCalledTimes(4);
      expect(new Set(commits.mock.calls.map(([event]) => event.runId)).size).toBe(4);
      expect(workspace.getSources()).toHaveLength(5);
      expect(await workspace.history.undoAsync()).toBe(true);
      expect(workspace.getSources()).toHaveLength(4);
    },
  },
]);

it.each(['input', 'mask'] as const)(
  'rejects a changed %s after computation while a two-source result awaits publication',
  async (changed) => {
    const waiting = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<boolean>();
    let armed = false;
    const workspace = await createWorkspace({
      preset: analysisPreset,
      plugins: [historyPlugin],
      crs: CRS,
      authorize({ action, sourceIds }) {
        if (
          armed &&
          action === 'read' &&
          sourceIds?.some((id) => !['input', 'mask'].includes(id))
        ) {
          armed = false;
          waiting.resolve();
          return resume.promise;
        }
        return true;
      },
    });
    onTestFinished(() => workspace.dispose());
    const ref = (sourceId: string) => ({
      sourceId,
      dataLayerId: workspace.getSource(sourceId)!.getLayers()[0].id,
    });
    for (const id of ['input', 'mask']) {
      await workspace.addSources([{ ...areas(), id, target: 'new' }]);
    }
    const request = {
      id: 'geometry.clip',
      version: 1,
      input: { input: { type: 'layer', ref: ref('input') }, options: { mask: ref('mask') } },
      output: { mode: 'create' as const, name: 'crop' },
    };
    const before = workspace.features.snapshot(ref(changed));
    const plan = await workspace.operations.plan(request);
    expect(plan.snapshots).toHaveLength(2);
    expect(plan.sourceIds).toEqual(['input', 'mask']);
    expect(plan.bytes).toBeGreaterThan(0);
    expect(plan.precision).toBe('float64');
    await workspace.history.clear();
    const commits = vi.fn();
    workspace.on('commit', commits);
    armed = true;
    const task = workspace.operations.submit(request);
    try {
      await Promise.race([
        waiting.promise,
        task.result.then(() => {
          throw new Error('Missed publication gate');
        }),
      ]);
      expect(task.state).toBe('running');
      const feature = { ...ref(changed), featureId: 'A' };
      await workspace.attributes.update(feature, { name: 'Newer' });
      expect(workspace.features.snapshot(ref(changed)).revision).toBeGreaterThan(before.revision);
      resume.resolve(true);
      await expect(task.result).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
      expect(task.state).toBe('conflict');
      expect(task.receipt).toBeUndefined();
      expect(commits).toHaveBeenCalledOnce();
      expect(workspace.getSources().map(({ id }) => id)).toEqual(['input', 'mask']);
      expect(workspace.getProperties(feature).name).toBe('Newer');
      expect(await workspace.history.undoAsync()).toBe(true);
      expect(workspace.history.canUndo()).toBe(false);
      expect(workspace.getProperties(feature).name).toBe('West');
    } finally {
      resume.resolve(false);
    }
  },
);
