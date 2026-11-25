import {
  ArcTopologyPatchCommand,
  type ArcTopologyPatchOptions,
  type PathShapePatch,
} from './arc-topology-patch';
import { WithSelectionCommand, type SelectionEditOptions } from './_shared';

export type { PathShapePatch };

export interface PathGeometryPatchCommandOptions
  extends ArcTopologyPatchOptions,
    SelectionEditOptions {
  label: string;
}

export class PathGeometryPatchCommand extends WithSelectionCommand {
  constructor(opts: PathGeometryPatchCommandOptions) {
    super(
      new ArcTopologyPatchCommand(opts, 'PathGeometryPatchCommand', opts.label),
      opts.label,
      opts,
      () => opts.source.fire?.('data', { reason: 'edit' }),
    );
  }
}
