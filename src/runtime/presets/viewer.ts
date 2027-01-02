import { composePresets } from '../composition/presets';
import { navigationPlugin, renderPlugin, canvasPainterPlugin } from '../plugins/view/client';
import { dataPreset } from '../plugins/workspace/data';
import { MapInstance, type EmapOptions } from '../sdk/emap';

export { MapInstance };
export type { EmapOptions, MapControl } from '../sdk/emap';
export {
  renderPlugin,
  navigationPlugin,
  createPainterPlugin,
  canvasPainterPlugin,
  webglPainterPlugin,
  webgpuPainterPlugin,
} from '../plugins/view/client';

/** Browsing loads no edit, undo, analysis or database plugin. */
export const viewerPreset = composePresets(dataPreset, {
  runtime: [canvasPainterPlugin],
  emap: [renderPlugin, navigationPlugin],
});

export async function createViewer(options: EmapOptions): Promise<MapInstance> {
  const map = new MapInstance(options, options.preset ?? viewerPreset, false);
  await map.ready;
  return map;
}
