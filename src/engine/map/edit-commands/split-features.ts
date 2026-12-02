import type { MapshaperLayer, PathShape } from '../../../shared/types/mapshaper-types';
import {
  ArcTopologyPatchCommand,
  type ArcTopologyPatchOptions,
} from '../../../domain/edit/commands/arc-topology-patch';
import {
  WithSelectionCommand,
  type SelectionEditOptions,
} from '../../../domain/edit/commands/_shared';
import {
  getDefaultMapshaperAdapter,
  type MapshaperAdapter,
} from '../../../integrations/mapshaper/adapter';

export interface SplitFeaturesCommandOptions extends ArcTopologyPatchOptions, SelectionEditOptions {
  layer: MapshaperLayer;
  appendedShapes: PathShape[];
  appendedRecords: (Record<string, unknown> | null)[];
  originalFeatureCount: number;
  label: string;
  adapter?: MapshaperAdapter;
}

export class SplitFeaturesCommand extends WithSelectionCommand {
  constructor(opts: SplitFeaturesCommandOptions) {
    super(
      new ArcTopologyPatchCommand(
        opts,
        'SplitFeaturesCommand',
        opts.label,
        getDefaultMapshaperAdapter,
        opts,
      ),
      opts.label,
      opts,
      () => opts.source.fire?.('data', { reason: 'edit' }),
    );
  }
}
