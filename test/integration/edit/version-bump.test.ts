import { it, expect, onTestFinished } from 'vitest';
import { createWorkspace, editorPreset } from '../../../src';

it.each(['feature.delete', 'bulk', 'field.add', 'attribute.update'] as const)(
  'advances only the affected revisions on %s, undo and redo',
  async (type) => {
    const w = await createWorkspace({ preset: editorPreset });
    onTestFinished(() => w.dispose());
    await w.addSource('points', {
      type: 'vector',
      data: {
        type: 'FeatureCollection',
        features: [0, 1, 2].map((id) => ({
          type: 'Feature',
          id,
          properties: { n: id },
          geometry: { type: 'Point', coordinates: [id, 1] },
        })),
      },
    });
    const target = { sourceId: 'points', dataLayerId: w.getSource('points')!.getLayers()[0].id };
    const row = (featureId: number) => ({ ...target, featureId });
    const changed = type === 'feature.delete' || type === 'bulk';
    let before = w.features.describe(target);
    const outcome = await w.mutation.apply({
      base: [before.snapshot],
      changes: changed
        ? (type === 'bulk' ? [0, 2] : [0]).map((id) => ({
            type: 'feature.delete',
            target: row(id),
          }))
        : type === 'field.add'
          ? [{ type, target, field: { name: 'active', type: 'boolean', defaultValue: false } }]
          : [{ type: 'attribute.update', target: row(2), set: { n: 42 } }],
    });
    expect(outcome.changed).toBe(true);
    for (const phase of ['apply', 'undo', 'redo']) {
      if (phase === 'undo') expect(await w.history.undoAsync()).toBe(true);
      if (phase === 'redo') expect(await w.history.redoAsync()).toBe(true);
      const after = w.features.describe(target);
      expect(after.snapshot.revision).toBeGreaterThan(before.snapshot.revision);
      expect(after.rowRevision - before.rowRevision).toBe(changed ? 1 : 0);
      expect(after.attributeRevision - before.attributeRevision).toBe(1);
      expect(after.schemaRevision - before.schemaRevision).toBe(type === 'field.add' ? 1 : 0);
      expect(after.snapshot.geometryRevision - before.snapshot.geometryRevision).toBe(
        changed ? 1 : 0,
      );
      expect(after.count).toBe(phase === 'undo' || !changed ? 3 : type === 'bulk' ? 1 : 2);
      before = after;
    }
  },
);
