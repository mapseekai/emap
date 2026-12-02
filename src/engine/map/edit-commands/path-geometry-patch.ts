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

export interface PathGeometryPatchCommandOptions
  extends ArcTopologyPatchOptions,
    SelectionEditOptions {
  label: string;
  adapter?: MapshaperAdapter;
}

export class PathGeometryPatchCommand extends WithSelectionCommand {
  constructor(opts: PathGeometryPatchCommandOptions) {
    super(
      new ArcTopologyPatchCommand(
        opts,
        'PathGeometryPatchCommand',
        opts.label,
        getDefaultMapshaperAdapter,
      ),
      opts.label,
      opts,
      () => opts.source.fire?.('data', { reason: 'edit' }),
    );
  }
}
