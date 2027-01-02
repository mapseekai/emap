import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import frozen from '../../fixtures/migration/v0.18.json';
import { createWorkspace } from '../../../src/runtime/presets/headless';
import { analysisPreset } from '../../../src/runtime/plugins/analysis';
import { capabilityRoutes, memberRoutes } from './baseline';

it('maps every original signature exactly once, including the separate factory', () => {
  // Normalized f47372d service signatures, effects and map members. Independent of the routes.
  expect(createHash('sha256').update(JSON.stringify(frozen)).digest('hex')).toBe(
    'f44e728e72bb255e11a54d7ae2dea5a25a75d92312417e982c24d939ab410e2c',
  );
  expect(Object.keys(capabilityRoutes)).toHaveLength(110);
  expect(Object.keys(memberRoutes)).toHaveLength(120);
  expect(Object.keys(capabilityRoutes).sort()).toEqual(Object.keys(frozen.methods).sort());
  expect(Object.keys(memberRoutes).sort()).toEqual(Object.keys(frozen.sdk).sort());
  const members = Object.values(frozen.sdk);
  expect(
    ['method', 'getter', 'property', 'static'].map(
      (kind) => members.filter((value) => value.kind === kind).length,
    ),
  ).toEqual([93, 24, 2, 1]);
});

it('resolves every analytical migration target through one live workspace registry', async () => {
  const workspace = await createWorkspace({ preset: analysisPreset });
  try {
    const operations = workspace.operations;
    const ids = new Set(['analysis.buffer-summary', 'sources.declareCRS', 'features.range']);
    for (const [route] of [...Object.values(capabilityRoutes), ...Object.values(memberRoutes)]) {
      if (route.startsWith('operation:')) ids.add(route.slice('operation:'.length));
    }
    expect(
      operations
        .list()
        .map((item) => item.id)
        .sort(),
    ).toEqual([...ids].sort());
    for (const id of ids) {
      const descriptor = operations.get(id);
      expect(descriptor).toMatchObject({ id, version: 1, schema: { type: 'object' } });
      if (id === 'sources.regroup') expect(descriptor?.effects).toEqual(['read', 'manage', 'edit']);
      else if (
        id.startsWith('geometry.') ||
        ['layers.merge', 'layers.split', 'analysis.buffer-summary'].includes(id)
      )
        expect(descriptor?.defaultOutput).toBe('create');
      else if (id !== 'features.range') expect(descriptor?.effects).toEqual(['read', 'edit']);
    }
    for (const id of Object.keys(frozen.methods)) expect(operations.get(id)).toBeUndefined();
  } finally {
    await workspace.dispose();
  }
});
