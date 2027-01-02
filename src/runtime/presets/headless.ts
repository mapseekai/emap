import { Workspace, type WorkspaceOptions } from '../sdk/workspace';

export { Workspace };
export type { SpatialOptions } from '../../engine/query/spatial/dataset-index';
export type { WorkspaceOptions };
export {
  dataPlugin,
  featuresPlugin,
  queryPlugin,
  topologyPlugin,
  crsPlugin,
  connectionPlugin,
  rasterPlugin,
  indexPlugin,
  validationPlugin,
  dataPreset as headlessPreset,
} from '../plugins/workspace/data';
export {
  CRSDefinitions,
  CRSType,
  createCRSService,
  parseCRS,
  equalsCRS,
} from '../../domain/geo/crs/crs';
export { EmapError } from '../../shared/emap-error';

/** Loads a directory in the current realm. No map or GPU is constructed. */
export async function createWorkspace(options?: WorkspaceOptions): Promise<Workspace> {
  const workspace = new Workspace(options);
  await workspace.ready;
  return workspace;
}
