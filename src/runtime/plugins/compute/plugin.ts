import { normalizePointShape } from '../../../domain/source/layer-utils';
import type { Component } from 'cordis';
import type { ComputeService, ComputeBackend } from '../../../domain/compute/contract';
import { rangeQuery, queryBounds } from '../../../domain/compute/contract';
import { ComputeRegistry } from '../../../engine/compute/registry';

declare module 'cordis' {
  interface Context {
    compute: ComputeService;
  }
}

export const mapshaperRangeBackend: ComputeBackend = {
  id: 'mapshaper',
  capabilities: [{ ...rangeQuery, location: 'main', conversion: 'mapshaper' }],
  async execute(request, layer) {
    const [xmin, ymin, xmax, ymax] = queryBounds(request);
    const [{ toMapshaperDataset }, { getDefaultMapshaperAdapter }] = await Promise.all([
      import('../../../integrations/mapshaper/topology/native'),
      import('../../../integrations/mapshaper/adapter'),
    ]);
    request.signal?.throwIfAborted();
    const dataset = toMapshaperDataset({ ...request.input, layers: [layer] });
    const adapter = getDefaultMapshaperAdapter();
    const ids = [];
    for (const [row, shape] of (dataset.layers[0]!.shapes ?? []).entries()) {
      if (!shape) continue;
      for (const point of normalizePointShape(shape)) {
        const b = adapter.getLayerBounds({ geometry_type: 'point', shapes: [[point]] });
        if (b.xmin >= xmin && b.xmax <= xmax && b.ymin >= ymin && b.ymax <= ymax) {
          ids.push(layer.featureIds[row]!);
          break;
        }
      }
    }
    return { kind: 'ids', ids };
  },
};

export const computePlugin: Component.Object = {
  name: 'service.compute',
  apply(ctx) {
    ctx.effect(function* () {
      const registry = new ComputeRegistry(ctx.get('workspaceData')?.catalog.memory);
      yield ctx.effect(() => registry.register(mapshaperRangeBackend));
      yield ctx.provide('compute', registry);
    });
  },
};
