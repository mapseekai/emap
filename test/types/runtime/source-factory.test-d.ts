import type {
  Emap,
  MapshaperDataset,
  ReplaceableTopologySource,
  TopologySource,
} from '../../../src/index';
import type {
  EditableTopologySource,
  FactoryTopologySource,
  SourceFactoryContract,
} from '../../../src/runtime/services';

declare const custom: EditableTopologySource;
declare const replaceable: ReplaceableTopologySource;
declare const create: SourceFactoryContract['create'];
declare const concreteFactory: SourceFactoryContract;
declare const dataset: MapshaperDataset;

export const factory: Emap['ctx']['sourceFactory'] = {
  create,
  fromInput: async () => custom,
  fromDataset: () => custom,
};

export const unsupported: Emap['ctx']['sourceFactory'] = {
  ...factory,
  // @ts-expect-error detached sources need the workspace's editing hooks
  fromDataset: () => replaceable,
};

export const created: Promise<TopologySource> = factory.create('created', {
  name: 'created',
  crs: 'EPSG:4326',
  geometryType: 'point',
});
export const restored: FactoryTopologySource = factory.fromDataset('restored', dataset);
void restored.replaceDataset(dataset);
// @ts-expect-error factories still expose a read-only dataset view
restored.getDataset()?.layers.push({ shapes: null });

export const legacy: TopologySource = concreteFactory.fromDataset('legacy', dataset);
void legacy.setData('/data.geojson');
