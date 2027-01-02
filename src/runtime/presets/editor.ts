import { highlightPlugin } from '../plugins/view/highlight';
import { composePresets } from '../composition/presets';
import { historyPlugin, mutationPlugin } from '../plugins/editing/mutation';
import { editingPlugin } from '../plugins/editing/session';
import { selectionPlugin } from '../plugins/view/selection';
import { type EmapOptions, MapInstance } from '../sdk/emap';
import { viewerPreset } from './viewer';

export { mutationPlugin, historyPlugin, createHistoryPlugin } from '../plugins/editing/mutation';
export { selectionPlugin, highlightPlugin, editingPlugin };
export type { EmapOptions, MapControl } from '../sdk/emap';

/** Includes only GIS editing and undo. Analysis engines are installed separately. */
export const editorPreset = composePresets(viewerPreset, {
  workspace: [mutationPlugin, historyPlugin],
  emap: [selectionPlugin, highlightPlugin, editingPlugin],
});

export type { HistoryOptions } from '../../engine/editing/history';

/** A topology editor. Use createViewer for a display without editor dependencies. */
export class Emap extends MapInstance {
  constructor(options: EmapOptions) {
    super(options, options.preset ?? editorPreset, true);
  }
  static async create(options: EmapOptions) {
    const client = new Emap(options);
    await client.ready;
    return client;
  }
}
export function createEditor(options: EmapOptions) {
  return Emap.create(options);
}
