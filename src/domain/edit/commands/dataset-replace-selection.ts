import { WithSelectionCommand, type SelectionEditOptions } from './_shared';
import { DatasetReplaceCommand, type DatasetReplaceCommandOptions } from './dataset-replace';

export interface DatasetReplaceSelectionCommandOptions
  extends DatasetReplaceCommandOptions,
    SelectionEditOptions {}

export class DatasetReplaceSelectionCommand extends WithSelectionCommand {
  constructor(opts: DatasetReplaceSelectionCommandOptions) {
    super(new DatasetReplaceCommand(opts), opts.label, opts);
  }
}
