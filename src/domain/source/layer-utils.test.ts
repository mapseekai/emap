import { describe, expect, it } from 'vitest';
import type { MapshaperLayer } from '../../shared/types/mapshaper-types';
import { resolveLayerInList } from './layer-utils';

function makeLayer(props: Partial<MapshaperLayer>): MapshaperLayer {
  return {
    geometry_type: 'polygon',
    shapes: null,
    ...props,
  } as MapshaperLayer;
}

describe('resolveLayerInList', () => {
  it('matches by layer.name', () => {
    const a = makeLayer({ name: 'parks' });
    const b = makeLayer({ name: 'roads' });
    expect(resolveLayerInList([a, b], 'parks')).toBe(a);
    expect(resolveLayerInList([a, b], 'roads')).toBe(b);
  });

  it('matches by layer.id', () => {
    const a = makeLayer({ name: 'first', id: 'A' });
    const b = makeLayer({ name: 'second', id: 'B' });
    expect(resolveLayerInList([a, b], 'A')).toBe(a);
    expect(resolveLayerInList([a, b], 'B')).toBe(b);
  });

  it('matches by positional getLayerId fallback for unnamed layers', () => {
    const a = makeLayer({});
    const b = makeLayer({});
    expect(resolveLayerInList([a, b], 'layer-0')).toBe(a);
    expect(resolveLayerInList([a, b], 'layer-1')).toBe(b);
  });

  it('prefers an explicit name over a positional fallback', () => {
    const a = makeLayer({ name: 'layer-1' });
    const b = makeLayer({});
    expect(resolveLayerInList([a, b], 'layer-1')).toBe(a);
  });

  it('checks every canonical id before falling back to an earlier layer id alias', () => {
    const alias = makeLayer({ name: 'first', id: 'target' });
    const canonical = makeLayer({ name: 'target', id: 'second' });

    expect(resolveLayerInList([alias, canonical], 'target')).toBe(canonical);
  });

  it('returns null for unknown layerId', () => {
    const a = makeLayer({ name: 'parks' });
    expect(resolveLayerInList([a], 'nonexistent')).toBeNull();
  });

  it('returns null for an empty layer list', () => {
    expect(resolveLayerInList([], 'anything')).toBeNull();
  });

  it('skips null entries safely', () => {
    const a = makeLayer({ name: 'parks' });
    const layers = [null as unknown as MapshaperLayer, a];
    expect(resolveLayerInList(layers, 'parks')).toBe(a);
  });
});

it('resolves explicit ordinals for mixed-geometry layers sharing a filename', () => {
  const a = makeLayer({ name: 'shared', geometry_type: 'point' });
  const b = makeLayer({ name: 'shared', geometry_type: 'polyline' });
  expect(resolveLayerInList([a, b], 0)).toBe(a);
  expect(resolveLayerInList([a, b], 1)).toBe(b);
  expect(() => resolveLayerInList([a, b], 'shared')).toThrow(/ambiguous/i);
  for (const id of [-1, 0.5, NaN, 2]) expect(resolveLayerInList([a, b], id)).toBeNull();
});
