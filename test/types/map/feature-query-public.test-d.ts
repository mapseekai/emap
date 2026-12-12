import type {
  Emap,
  FeatureQuery,
  HighlightManager,
  ReadonlyFeatureShape,
  VisibleLayerLookup,
} from '../../../src/index';

declare const map: Emap;

const feature = map.features.get({ source: 'source', layer: 'layer', id: 0 });
if (feature) {
  const shape: ReadonlyFeatureShape | null = feature.geometry;
  void shape;
  const first = feature.geometry?.[0];
  if (first && typeof first !== 'number') {
    const coordinate: number = first[0];
    void coordinate;
    // @ts-expect-error the live coordinate is read-only
    first[0] = 12;
  }
  // @ts-expect-error callers cannot reassign the accessor's geometry
  feature.geometry = null;
}

for (const item of map.features.iter('source', 'layer')) {
  // @ts-expect-error feature iteration does not expose geometry mutation
  item.geometry?.pop();
}
for (const item of map.features.iterFiltered('render-layer')) {
  // @ts-expect-error filtered iteration does not expose geometry mutation
  item.geometry?.pop();
}

declare const query: FeatureQuery;
declare const visibleLayers: VisibleLayerLookup;

query.query(undefined, undefined, visibleLayers);

const highlightVisibleLayers: Parameters<HighlightManager['renderHighlights']>[4] = visibleLayers;
void highlightVisibleLayers;

const sourceLayers = visibleLayers.get('source');
const isVisible: boolean | undefined = sourceLayers?.has('layer');
void isVisible;

// @ts-expect-error the public lookup does not expose Map mutation
visibleLayers.set('source', new Set(['layer']));

if (sourceLayers) {
  // @ts-expect-error the public layer set does not expose Set mutation
  sourceLayers.add('layer');
}
