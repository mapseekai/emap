import { expect, it } from 'vitest';
import type { DataLayer, VectorDataset } from '../../domain/data/dataset';
import { LayerRegistry } from './layers';
const table = (sourceId: string, id: string, name: string): DataLayer => ({
  sourceId,
  id,
  name,
  geometry_type: 'table',
  layout: 'XY',
  featureIds: [1, '1'],
  shapes: null,
});
const make = (id: string, layers: DataLayer[]): VectorDataset => ({
  kind: 'vector',
  id,
  name: id,
  layers,
  info: {},
});
it('derives ownership, resolves IDs before unique names, and preserves mixed key types', () => {
  const a = make('a', [
    table('A', 'r', 'same'),
    table('A', 's', 'same'),
    table('A', 'u', 'r'),
    table('B', 'z', 'other'),
  ]);
  const registry = new LayerRegistry([a]);
  expect(registry.resolve('A', 'r').layer.id).toBe('r');
  expect(registry.resolve('B').layer.id).toBe('z');
  expect(registry.row({ sourceId: 'A', dataLayerId: 'r', featureId: 1 }).row).toBe(0);
  expect(registry.row({ sourceId: 'A', dataLayerId: 'r', featureId: '1' }).row).toBe(1);
  expect(() => registry.resolve('A', 'z')).toThrowError(
    expect.objectContaining({ code: 'TARGET_OUT_OF_SCOPE' }),
  );
  for (const selector of [undefined, 'same'])
    expect(() => registry.resolve('A', selector)).toThrowError(
      expect.objectContaining({ code: 'AMBIGUOUS_LAYER' }),
    );
});
it('requires workspace-wide layer IDs and a unique dataset per source', () => {
  expect(
    () => new LayerRegistry([make('a', [table('A', 'x', '1')]), make('b', [table('A', 'y', '2')])]),
  ).toThrow();
  expect(
    () => new LayerRegistry([make('a', [table('A', 'x', '1'), table('B', 'x', '2')])]),
  ).toThrow();
});
