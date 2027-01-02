import type {
  Emap,
  FeatureRef,
  FeatureService,
  FeatureObservation,
  SourceLayerRef,
  SnapshotRef,
  PickResult,
} from '../../../src';
declare const host: Emap;
declare const ref: FeatureRef;
declare const layer: SourceLayerRef;
const api: FeatureService = host.features;
const snapshot: SnapshotRef = api.snapshot(layer);
const result: FeatureObservation = api.get(ref, { snapshot, fields: ['name'], geometry: true });
const row: number = result.row;
const extent = api.bounds(ref, snapshot);
const hit: readonly PickResult[] = host.queryRenderedFeatures([20, 12], 3);
void [row, extent, hit];
for (const item of api.page(layer, { limit: 20, snapshot }).items) {
  const id: string | number = item.feature.featureId;
  void id;
  // @ts-expect-error feature references cannot be rewritten
  item.feature.featureId = 'replacement';
  // @ts-expect-error reading feature rows never exposes a mutation surface
  item.properties!.name = 'replacement';
  // @ts-expect-error geometry replacement belongs to a transaction
  item.geometry = null;
}
// @ts-expect-error missing the native layer ID
api.get({ sourceId: 'roads', featureId: 1 });
// @ts-expect-error a row index requires a pinned snapshot
api.fromRow(layer, 0);
// @ts-expect-error native-layer queries require a scoped reference
api.page('roads');
// @ts-expect-error a point query needs a pair of pixel coordinates
host.queryFeatures([1]);
// @ts-expect-error a page cannot be mutated through a read handle
api.ids(layer).items.pop();
