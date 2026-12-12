import { expect, it } from 'vitest';
import { asMutableTopologySource } from '../../../domain/source/source';
import { Viewport } from '../../../domain/geo/viewport';
import type { MapshaperLayer } from '../../../shared/types/mapshaper-types';
import { EventDispatcher } from '../../core/events';
import { TopologySource } from '../../map/topology-source';
import { WorkspaceCache } from './cache';

it('invalidates spatial indexes even when a source is temporarily absent', () => {
  const point = [1, 1];
  const layer: MapshaperLayer = { geometry_type: 'point', shapes: [[point]] };
  const source = new TopologySource('points');
  source.setDataset({ layers: [layer] }, false);
  const mutableSource = asMutableTopologySource(source);
  const sources = new Map([['points', mutableSource]]);
  const cache = new WorkspaceCache({
    document: { _sources: sources },
    events: new EventDispatcher(),
    view: { _viewport: new Viewport() },
  });
  expect(cache._featureQuery.getRenderCandidates('points', layer, [0, 0, 2, 2], 1)).toEqual(
    Uint32Array.of(0),
  );

  sources.delete('points');
  point[0] = 3;
  cache._invalidateAllShapeCaches();
  sources.set('points', mutableSource);

  expect(cache._featureQuery.getRenderCandidates('points', layer, [2, 0, 4, 2], 1)).toEqual(
    Uint32Array.of(0),
  );
});
