import { defaultDataAdapters as adapters } from '../../../src/runtime/plugins/data/adapters';
import { describe, expect, it } from 'vitest';
import type {
  CollaborationEnvelope,
  DeliveryResult,
} from '../../../src/domain/collaboration/protocol';
import type { Change } from '../../../src/domain/edit/changes';
import { stageGeoJSON, buildVectorDataset } from '../../../src/engine/data/vector';
import { Catalog } from '../../../src/engine/workspace/catalog';
import { MutationCoordinator } from '../../../src/engine/editing/mutation';
import { Caller } from '../../../src/engine/workspace/access';
import { createCollaborationReplica } from '../../../src/engine/collaboration/replica';

const target = { sourceId: 's', dataLayerId: 'p', featureId: 'first' };
function patch(set: Record<string, unknown>): Change {
  return { type: 'attribute.update', target, set };
}

async function setup(author: string, baselineId = 'initial') {
  const catalog = new Catalog();
  const coordinator = new MutationCoordinator(catalog);
  const caller = new Caller({ editing: true, readOnly: false }, undefined, () => {});
  const staged = stageGeoJSON(
    {
      type: 'Feature',
      id: 'first',
      geometry: { type: 'Point', coordinates: [0, 0] },
      properties: { name: 'old', rank: 0 },
    },
    { sourceId: 's', layerId: 'p', name: 'points' },
  );
  const dataset = await buildVectorDataset({
    adapters,
    name: 'test',
    id: 'd',
    info: {},
    staged: [staged],
  });
  catalog.publish({
    base: catalog.state,
    origin: 'system',
    sourceIds: ['s'],
    sources: new Map([
      ['s', { snapshot: { id: 's', name: 's', type: 'vector', config: {} }, generation: 'boot' }],
    ]),
    datasets: new Map([['d', { dataset, changed: ['geometry'] }]]),
  });
  const outbox: CollaborationEnvelope[] = [];
  const events: DeliveryResult[] = [];
  const authors: string[] = [];
  let authorized = true;
  let online = true;
  let deliver: ((frame: CollaborationEnvelope) => Promise<DeliveryResult>) | undefined;
  const service = createCollaborationReplica({
    author,
    baselineId,
    catalog,
    onDelivery: (result) => {
      events.push(result);
    },
    transport: {
      subscribe(listener) {
        deliver = listener;
        return () => {
          deliver = undefined;
        };
      },
      async send(frame) {
        if (!online) throw new Error('Disconnected');
        outbox.push(frame);
      },
    },
    async apply(request, context) {
      if (!authorized) throw new Error('Remote permission revoked');
      expect(context.captureHistory).toBe(false);
      authors.push(context.author);
      const state = catalog.state;
      const original = state.datasets.get('d');
      if (!original) throw new Error('Missing dataset');
      expect(request.base).toEqual([
        { datasetId: 'd', revision: original.revision, generation: original.generation },
      ]);
      return coordinator.apply(caller, request, context);
    },
  });
  return {
    service,
    outbox,
    catalog,
    events,
    authors,
    authorize(allow: boolean) {
      authorized = allow;
    },
    connect(enabled: boolean) {
      online = enabled;
    },
    read() {
      return catalog.state.datasets.get('d')?.dataset.layers[0].data?.getRecordAt(0);
    },
    deliver(frame: CollaborationEnvelope) {
      if (!deliver) throw new Error('No listener');
      return deliver(frame);
    },
  };
}
describe('two isolated replicas sharing a declared storage baseline', () => {
  it('reorders dependencies once, deduplicates repeated commits, echoes and reconnect replay', async () => {
    const a = await setup('a');
    const b = await setup('b');
    a.connect(false);
    await a.service.apply([patch({ name: 'new' })]);
    await a.service.apply([patch({ rank: 1 })]);
    expect(a.outbox).toHaveLength(0);
    a.connect(true);
    await a.service.reconnect();
    const [first, second] = a.outbox;
    expect((await b.deliver(second)).status).toBe('waiting');
    expect(b.read()).toEqual({ name: 'old', rank: 0 });
    const applied = await b.deliver(first);
    expect(applied.status).toBe('applied');
    expect(b.events).toHaveLength(1);
    expect(b.read()).toEqual({ name: 'new', rank: 1 });
    expect(await b.deliver(first)).toEqual(applied);
    expect((await a.deliver(first)).status).toBe('applied');
    expect(b.authors).toEqual(['a', 'a']);
    expect(b.outbox).toHaveLength(0);
    expect((await b.deliver({ ...first, changes: [patch({ rank: 0 })] })).status).toBe('conflict');
    await a.service.reconnect();
    for (const entry of a.outbox) await b.deliver(entry);
    expect(b.authors).toHaveLength(2);
    b.service.dispose();
    expect(() => b.deliver(first)).toThrow('No listener');
    await expect(b.service.apply([patch({ rank: 1 })])).rejects.toThrow();
  });
  it('merges independent fields and publishes just the author compensation', async () => {
    const a = await setup('a');
    const b = await setup('b');
    await Promise.all([
      a.service.apply([patch({ name: 'A' })]),
      b.service.apply([patch({ rank: 2 })]),
    ]);
    expect((await a.deliver(b.outbox[0])).status).toBe('applied');
    expect((await b.deliver(a.outbox[0])).status).toBe('applied');
    expect(a.read()).toEqual({ name: 'A', rank: 2 });
    expect(await a.service.undo()).toBe(true);
    expect(a.read()).toEqual({ name: 'old', rank: 2 });
    expect(a.outbox[1].undoOf).toBe(a.outbox[0].changeId);
    expect((await b.deliver(a.outbox[1])).status).toBe('applied');
    expect(b.read()).toEqual(a.read());
    expect(await a.service.undo()).toBe(false);
    expect(await b.service.undo()).toBe(true);
    expect(b.read()).toEqual({ name: 'old', rank: 0 });
  });
  it('prevents same-field overwrite, stale topology and stale-generation edits', async () => {
    const a = await setup('a');
    const b = await setup('b');
    await Promise.all([
      a.service.apply([patch({ name: 'A' })]),
      b.service.apply([patch({ name: 'B' })]),
    ]);
    expect((await a.deliver(b.outbox[0])).status).toBe('conflict');
    expect((await b.deliver(a.outbox[0])).status).toBe('conflict');
    expect(a.read()?.name).toBe('A');
    expect(b.read()?.name).toBe('B');
    const c = await setup('c');
    const snapshot = c.catalog.state;
    const slot = snapshot.datasets.get('d');
    if (!slot) throw new Error('Missing dataset');
    c.catalog.publish({
      base: snapshot,
      origin: 'local',
      sourceIds: ['s'],
      datasets: new Map([['d', { dataset: slot.dataset, changed: ['topology'] }]]),
    });
    expect((await c.deliver(a.outbox[0])).status).toBe('conflict');
    const d = await setup('d', 'other');
    expect((await d.deliver(a.outbox[0])).status).toBe('conflict');
    const replacement = await setup('replacement');
    const base = replacement.catalog.state;
    replacement.catalog.publish({
      base,
      origin: 'restore',
      sourceIds: ['s'],
      datasets: new Map([['d', { dataset: slot.dataset, replace: true, changed: ['geometry'] }]]),
    });
    expect((await replacement.deliver(a.outbox[0])).status).toBe('conflict');
  });
  it('rechecks authorization and disallows compensation over later peer writes', async () => {
    const a = await setup('a');
    const b = await setup('b');
    await a.service.apply([patch({ name: 'A' })]);
    await b.deliver(a.outbox[0]);
    await b.service.apply([patch({ name: 'B' })]);
    await a.deliver(b.outbox[0]);
    await expect(a.service.undo()).rejects.toThrow();
    expect(a.read()?.name).toBe('B');
    const c = await setup('c');
    c.authorize(false);
    const denied = await c.deliver(a.outbox[0]);
    expect(denied.status).toBe('conflict');
    c.authorize(true);
    expect(await c.deliver(a.outbox[0])).toEqual(denied);
    expect(c.read()?.name).toBe('old');
  });
});
