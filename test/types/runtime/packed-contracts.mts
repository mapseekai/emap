import type {
  Cancellation,
  CancellationSignal,
  Dataset,
  FeatureService,
  MapAccess,
  QueryService,
  RasterDataset,
  Services,
  VectorDataset,
  WorkspaceServices,
} from '@mapseekai/emap/contracts';

declare module '@mapseekai/emap/contracts' {
  interface WorkspaceServices {
    'fixture.read': Pick<FeatureService, 'page'>;
  }
}

export function count(dataset: Dataset) {
  if (dataset.kind === 'vector') {
    const vector: VectorDataset = dataset;
    return vector.layers.length;
  }
  const raster: RasterDataset = dataset;
  // @ts-expect-error Raster descriptors cannot carry writeable feature layers.
  void raster.layers;
  return raster.bands.length;
}

export function inspect(map: MapAccess, signal: CancellationSignal, cancellation: Cancellation) {
  const services: Services<WorkspaceServices> = map.workspace.services;
  const descriptor=services.get('crsService');
  if(descriptor)services.get('projection')?.createXYTransform(descriptor.parse(4326),descriptor.parse(3857));
  const query: QueryService = services.require('query');
  const reader = services.get('fixture.read');
  const layer = { sourceId: 'roads', dataLayerId: 'streets' };
  signal.throwIfAborted();
  const unsubscribe = cancellation.onAbort(() => signal.throwIfAborted());
  unsubscribe();
  // @ts-expect-error A caller-bound workspace cannot unload the host.
  map.workspace.dispose();
  // @ts-expect-error Map-only services are unavailable at workspace scope.
  services.get('interactions');
  return reader?.page(layer, { signal }) ?? query.features(layer, { bounds: [0, 0, 1, 1] });
}
