import type { EmapHostInternal } from '../emap-host';
import type { OpResult } from '../../../shared/op-result';
import type { ParsedCommand } from '../../../integrations/mapshaper/adapter';
import type { MapshaperDataset } from '../../../shared/types/mapshaper-types';
import type { FeatureRef } from '../types';
import type { EditCommand } from '../../../domain/edit/edit-command';
import type { MutableTopologySource } from '../../../domain/source/source';

export type RunDatasetCommandParsed = (
  sourceId: string,
  commands: ParsedCommand[],
  label: string,
  inputFiles?: Record<string, Uint8Array | string>,
  targetLayers?: readonly string[],
) => Promise<OpResult>;

export type PrepareDatasetCommand = (
  working: MapshaperDataset,
  original: MapshaperDataset,
) => OpResult | { preserveLayerId: string } | void;

export type DatasetEditScope = 'dataset' | 'layer-table';

export type RunPreparedDatasetCommandParsed = (
  sourceId: string,
  commands: ParsedCommand[],
  label: string,
  prepare: PrepareDatasetCommand,
  inputFiles?: Record<string, Uint8Array | string>,
  scope?: DatasetEditScope,
) => Promise<OpResult>;

export interface PreparedDatasetMutationResult<T> {
  value: T;
  selection: FeatureRef[];
}

export type RunPreparedDatasetMutation = <T>(
  sourceId: string,
  label: string | ((value: T) => string),
  mutate: (
    working: MapshaperDataset,
    original: MapshaperDataset,
  ) =>
    | PreparedDatasetMutationResult<T>
    | OpResult<T>
    | Promise<PreparedDatasetMutationResult<T> | OpResult<T>>,
) => Promise<OpResult<T>>;

export interface PreparedDirectEdit<T> {
  value: T;
  command: EditCommand;
  affectedSourceIds: readonly string[];
}

export type RunPreparedEditCommand = <T>(
  sourceId: string,
  label: string,
  plan: (
    dataset: MapshaperDataset,
    source: MutableTopologySource,
  ) => PreparedDirectEdit<T> | OpResult<T>,
) => Promise<OpResult<T>>;

export type PlanDirectEdit<T> = (
  sourceId: string,
  dataset: MapshaperDataset,
  source: MutableTopologySource,
) => PreparedDirectEdit<T> | OpResult<T> | null;

export interface PreparedEditSearch {
  firstMatch?: boolean;
  noMatch(): OpResult<never>;
}

export type RunPreparedEditCommandMany = <T>(
  sourceIds: readonly string[],
  label: string | ((values: readonly T[]) => string),
  plan: PlanDirectEdit<T>,
  search?: PreparedEditSearch,
) => Promise<OpResult<T[]>>;

export interface OpContext {
  host: EmapHostInternal;
  runDatasetCommandParsed: RunDatasetCommandParsed;
  runPreparedDatasetCommandParsed: RunPreparedDatasetCommandParsed;
  runPreparedDatasetMutation: RunPreparedDatasetMutation;
  runPreparedEditCommand: RunPreparedEditCommand;
  runPreparedEditCommandMany: RunPreparedEditCommandMany;
}
