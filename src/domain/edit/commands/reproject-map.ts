import { attemptEdit, type EditCommand } from '../edit-command';
import type { Bounds } from '../../geo/bounds';
import type { AffineTransform } from '../../geo/transform';
import type { MutableTopologySource } from '../../source/source';
import type { MapshaperDataset } from '../../../shared/types/mapshaper-types';

export interface ReprojectedDataset {
  source: MutableTopologySource;
  before: MapshaperDataset;
  after: MapshaperDataset;
}

export type ReprojectedView = {
  readonly crs: string;
} & ({ readonly extent: Bounds } | { readonly transform: AffineTransform });

export interface ReprojectMapCommandOptions {
  replacements: ReadonlyArray<ReprojectedDataset>;
  before: ReprojectedView;
  after: ReprojectedView;
  assertViewReady?(): void;
  applyViewState(state: ReprojectedView): void;
}

export class ReprojectMapCommand implements EditCommand {
  readonly label: string;
  readonly invalidatesPriorCommands = true;

  constructor(private readonly opts: ReprojectMapCommandOptions) {
    this.label = `Reproject to ${opts.after.crs}`;
  }

  do(): void {
    this.apply('after', this.opts.after);
  }

  undo(): void {
    this.apply('before', this.opts.before);
  }

  publish(): void {
    for (const replacement of this.opts.replacements) {
      replacement.source.fire('data', { reason: 'reproject' });
    }
  }

  private apply(datasetKey: 'before' | 'after', state: ReprojectedView): void {
    this.opts.assertViewReady?.();
    const prior = datasetKey === 'before' ? 'after' : 'before';
    const previousView = this.opts[prior];
    attemptEdit((onFailure) => {
      for (const { source, ...datasets } of this.opts.replacements) {
        const previous = source.getDataset() ?? datasets[prior];
        onFailure(() => source.setDataset(previous, false));
        source.setDataset(datasets[datasetKey], false);
      }
      onFailure(() => this.opts.applyViewState(previousView));
      this.opts.applyViewState(state);
    });
  }
}
