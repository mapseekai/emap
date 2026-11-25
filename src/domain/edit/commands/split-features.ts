import type { MapshaperLayer, PathShape } from '../../../shared/types/mapshaper-types';
import { ArcTopologyPatchCommand, type ArcTopologyPatchOptions } from './arc-topology-patch';
import { WithSelectionCommand, type SelectionEditOptions } from './_shared';

export interface SplitFeaturesCommandOptions extends ArcTopologyPatchOptions, SelectionEditOptions {
  layer: MapshaperLayer;
  appendedShapes: PathShape[];
  appendedRecords: (Record<string, unknown> | null)[];
  originalFeatureCount: number;
  label: string;
}

export class SplitFeaturesCommand extends WithSelectionCommand {
  constructor(opts: SplitFeaturesCommandOptions) {
    super(
      new ArcTopologyPatchCommand(opts, 'SplitFeaturesCommand', opts.label, opts),
      opts.label,
      opts,
      () => opts.source.fire?.('data', { reason: 'edit' }),
    );
  }
}
