import { TopologySource as ConcreteTopologySource } from './topology-source';
import { describe, expect, it } from 'vitest';
import { LayerRegistry } from './layer-registry';
import type { MapshaperLayer } from '../../shared/types/mapshaper-types';
import type { TopologySource } from '../../domain/source/source';

function makeLayer(props: Partial<MapshaperLayer>): MapshaperLayer {
  return {
    geometry_type: 'polygon',
    shapes: null,
    ...props,
  } as MapshaperLayer;
}

function makeSource(layers: MapshaperLayer[]): TopologySource {
  const source = new ConcreteTopologySource('registry-test');
  source.setDataset({ layers }, false);
  return source;
}

describe('LayerRegistry.resolve', () => {
  it('resolves through the source registry', () => {
    const a = makeLayer({ name: 'parks' });
    const sources = new globalThis.Map<string, TopologySource>([['src1', makeSource([a])]]);
    const reg = new LayerRegistry(sources);
    expect(reg.resolve('src1', 'parks')).toBe(a);
  });

  it('returns null when sourceId resolves but layerId does not', () => {
    const sources = new globalThis.Map<string, TopologySource>([
      ['src1', makeSource([makeLayer({ name: 'parks' })])],
    ]);
    const reg = new LayerRegistry(sources);
    expect(reg.resolve('src1', 'roads')).toBeNull();
  });

  it('reads sources lazily — additions show up without rebuilding the registry', () => {
    const sources = new globalThis.Map<string, TopologySource>();
    const reg = new LayerRegistry(sources);
    expect(reg.resolve('src1', 'parks')).toBeNull();
    sources.set('src1', makeSource([makeLayer({ name: 'parks' })]));
    expect(reg.resolve('src1', 'parks')).not.toBeNull();
  });
});
