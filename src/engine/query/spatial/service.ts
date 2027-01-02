import { clearUsage, usageBytes } from '../../../domain/data/arc-usage';
import type { IndexService, IndexStats } from '../../../domain/data/queries';
import type { SourceLayerRef } from '../../../domain/data/references';
import type { Caller } from '../../workspace/access';
import { conflict, type Catalog } from '../../workspace/catalog';
import { requireSourceRead } from '../../workspace/import/availability';
import { clearNodeLinks, nodeBytes, nodeLinksOf } from './incidence';
import { EmapError } from '../../../shared/emap-error';

export function bindIndexes(catalog: Catalog, caller: Caller): IndexService {
  function resolve(target: SourceLayerRef) {
    requireSourceRead(catalog, caller, target.sourceId);
    const { dataset, layer } = catalog.state.layers.exact(target.sourceId, target.dataLayerId);
    if (!layer.shapes)
      throw new EmapError('INVALID_INPUT', 'A spatial index requires a geometry layer');
    const owners = [...new Set(dataset.layers.map((item) => item.sourceId))];
    for (const id of owners) requireSourceRead(catalog, caller, id);
    return { layer, dataset, index: catalog.index(dataset), owners };
  }
  function report({ dataset, index }: ReturnType<typeof resolve>): IndexStats {
    const { featureBytes, arcBytes, layoutBytes, builds, queries, scans } = index.stats();
    return {
      featureBytes,
      arcBytes,
      layoutBytes,
      builds,
      queries,
      scans,
      nodeBytes: nodeBytes(dataset),
      usageBytes: usageBytes(dataset),
    };
  }
  return {
    stats: (target) => report(resolve(target)),
    prebuild(target, options = {}) {
      const active = resolve(target);
      active.index.prebuild(active.layer, options.arcs);
      if (options.topology && active.dataset.arcs) nodeLinksOf(active.dataset);
      return report(active);
    },
    async clear(target) {
      const { dataset, index, owners } = resolve(target);
      await caller.require('manage', owners, 'indexes.clear');
      if (catalog.state.datasets.get(dataset.id)?.dataset !== dataset) conflict();
      clearNodeLinks(dataset);
      clearUsage(dataset);
      index.clear();
    },
  };
}
