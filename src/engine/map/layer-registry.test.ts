import { TopologySource as ConcreteTopologySource } from './topology-source';
import { describe, expect, it } from 'vitest';
import { LayerRegistry } from './layer-registry';
import type { MapshaperLayer } from '../../shared/types/mapshaper-types';
import { asMutableTopologySource, type MutableTopologySource } from '../../domain/source/source';

function makeLayer(props: Partial<MapshaperLayer>): MapshaperLayer {
  return {
    geometry_type: 'polygon',
    shapes: null,
    ...props,
  } as MapshaperLayer;
}

function makeSource(layers: MapshaperLayer[]): MutableTopologySource {
  const source = new ConcreteTopologySource('registry-test');
  source.setDataset({ layers }, false);
  return asMutableTopologySource(source);
}

describe('LayerRegistry.resolve', () => {
  it('resolves through the source registry', () => {
    const a = makeLayer({ name: 'parks' });
    const sources = new globalThis.Map([['src1', makeSource([a])]]);
    const reg = new LayerRegistry(sources);
    expect(reg.resolve('src1', 'parks')).toBe(a);
  });

  it('returns null when sourceId resolves but layerId does not', () => {
    const sources = new globalThis.Map([['src1', makeSource([makeLayer({ name: 'parks' })])]]);
    const reg = new LayerRegistry(sources);
    expect(reg.resolve('src1', 'roads')).toBeNull();
  });

  it('can explicitly resolve a UUID-shaped name without falling back from a stale UUID', () => {
    const uuid = 'a8dc204f-c984-4a5c-86b2-c6b8a6722e07';
    const byId = makeLayer({ id: uuid, name: 'roads' });
    const byName = makeLayer({ name: uuid });
    const source = makeSource([byId, byName]);
    const sources = new globalThis.Map([['src1', source]]);
    const reg = new LayerRegistry(sources);

    expect(reg.resolve('src1', uuid)).toBe(byId);
    expect(reg.resolve('src1', { name: uuid })).toBe(byName);

    sources.set('src1', makeSource([byName]));
    expect(reg.resolve('src1', uuid)).toBeNull();
    expect(reg.resolve('src1', { name: uuid })).toBe(byName);

    sources.set('src1', makeSource([byName, makeLayer({ name: uuid })]));
    expect(() => reg.resolve('src1', { name: uuid })).toThrow(/ambiguous/i);
  });

  it('reads sources lazily — additions show up without rebuilding the registry', () => {
    const sources = new globalThis.Map<string, MutableTopologySource>();
    const reg = new LayerRegistry(sources);
    expect(reg.resolve('src1', 'parks')).toBeNull();
    sources.set('src1', makeSource([makeLayer({ name: 'parks' })]));
    expect(reg.resolve('src1', 'parks')).not.toBeNull();
  });
});
