import type { MapSnapshot, MapSnapshotService } from '../../domain/snapshots/map';
import { parseCRS } from '../../domain/geo/crs/crs';
import { type LayerSpecification, validateLayer } from '../../domain/style/specification';
import { EmapError } from '../../shared/emap-error';
import { invalid, portable } from './validation';

type MapState = Omit<MapSnapshot, 'version'>;

export interface MapPersistence {
  read(): MapState;
  validate(layer: LayerSpecification): void;
  restore(state: MapState, check: () => void): Promise<void>;
}

export function validateMapSnapshot(snapshot: MapSnapshot) {
  if (snapshot.version !== 1)
    throw new EmapError('UNSUPPORTED_VERSION', 'Unsupported map snapshot');
  portable(snapshot);
  for (const key of Object.keys(snapshot)) {
    if (!['version', 'crs', 'layers', 'camera', 'extensions'].includes(key))
      invalid(`Unexpected map field ${key}`);
  }
  parseCRS(snapshot.crs);
  const seen = new Set<string>();
  for (const layer of snapshot.layers) {
    validateLayer(layer);
    if (seen.has(layer.id)) invalid(`Duplicate map layer ${layer.id}`);
    seen.add(layer.id);
  }
  const { camera } = snapshot;
  if (
    camera &&
    (!Array.isArray(camera.center) ||
      camera.center.length !== 2 ||
      !camera.center.every(Number.isFinite) ||
      !Number.isFinite(camera.scale) ||
      camera.scale <= 0)
  ) {
    invalid('Invalid map camera');
  }
}

export function createMapSnapshotService(
  host: MapPersistence,
  active: () => boolean = () => true,
): MapSnapshotService {
  let extensions: MapSnapshot['extensions'];
  function checkpoint(signal?: import('../../domain/data/references').ReadOptions['signal']) {
    if (!active()) throw new EmapError('SERVICE_DISPOSED', 'Map snapshot plugin disposed');
    if (signal?.aborted) throw new EmapError('CANCELLED', 'Map snapshot cancelled');
  }
  function prepare(input: MapSnapshot) {
    const state = structuredClone(input);
    validateMapSnapshot(state);
    for (const layer of state.layers) host.validate(layer);
    return state;
  }

  return {
    async capture(options) {
      checkpoint(options?.signal);
      const { crs, layers, camera } = host.read();
      return prepare({
        version: 1,
        crs,
        layers,
        ...(camera && { camera }),
        ...(extensions && { extensions }),
      });
    },
    async restore(input, options) {
      const state = prepare(input);
      const { crs, layers, camera } = state;
      const check = () => checkpoint(options?.signal);
      check();
      await host.restore({ crs, layers, ...(camera && { camera }) }, check);
      extensions = state.extensions;
    },
  };
}
