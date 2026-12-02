import type { CreateLayerOptions } from '../../domain/source/create-layer';
import type { EditableTopologySource } from '../../domain/source/source';
import type {
  TopologySource,
  TopologySourceInput,
  TopologySourceOptions,
} from '../../engine/map/topology-source';
import type { MapshaperDataset } from '../../shared/types/mapshaper-types';

/** Detached source supplied by the built-in factory or a custom provider. */
export type FactoryTopologySource = TopologySource | EditableTopologySource;

/** Creates concrete layers and supplies editable, detached sources for import and restore. */
export interface SourceFactoryContract<
  ParsedSource extends FactoryTopologySource = TopologySource,
> {
  create(id: string, options: CreateLayerOptions): Promise<TopologySource>;
  fromInput(
    id: string,
    input: TopologySourceInput,
    options?: Omit<TopologySourceOptions, 'data' | 'formats'>,
  ): Promise<ParsedSource>;
  fromDataset(id: string, dataset: MapshaperDataset): ParsedSource;
}
