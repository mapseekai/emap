import type { FeatureRef } from '../../domain/data/references';
import type { FeatureChangeLease } from '../../domain/edit/changes';
import { EmapError } from '../../shared/emap-error';
import { featureGeometry } from '../data/geojson';
import { type Caller, copyFeatureRef } from './access';
import type { Catalog, CatalogState } from './catalog';
import type { LocatedLayer } from './layers';

interface Version extends LocatedLayer {
  readonly row: number;
}

function locate(state: CatalogState, ref: FeatureRef): Version | undefined {
  if (!state.layers.owns(ref.sourceId, ref.dataLayerId)) return;
  try {
    return state.layers.row(ref);
  } catch (error) {
    if (!(error instanceof EmapError && error.code === 'NOT_FOUND')) throw error;
  }
}

function read(version: Version | undefined, geometry: boolean) {
  if (!version) return;
  const { layer, dataset, row } = version;
  return {
    properties: structuredClone(layer.data?.getRecordAt(row)),
    ...(geometry && { geometry: featureGeometry(layer, row, dataset.arcs) }),
  };
}

export function leaseChange(
  catalog: Catalog,
  caller: Caller,
  id: string,
  input: FeatureRef,
): FeatureChangeLease {
  const ref = copyFeatureRef(input);
  caller.assertRead(ref.sourceId);
  const event = catalog.notifying(id);
  const { sourceIds, dataLayerIds, features } = event.receipt.impact;
  if (
    !sourceIds.includes(ref.sourceId) ||
    !dataLayerIds.includes(ref.dataLayerId) ||
    (typeof features !== 'string' &&
      !features.some(
        (item) =>
          item.sourceId === ref.sourceId &&
          item.dataLayerId === ref.dataLayerId &&
          item.featureId === ref.featureId,
      ))
  )
    throw new EmapError('TARGET_OUT_OF_SCOPE', 'The feature is outside this change');
  let before = locate(event.before, ref);
  let after = locate(event.after, ref);
  if (!before && !after) throw new EmapError('NOT_FOUND', 'Feature is absent from both revisions');
  const unpin = catalog.memory.pinDatasets(
    'source',
    [before, after].flatMap((item) => (item ? [item.dataset] : [])),
  );
  const drop = catalog.retain([ref.sourceId], id, 'read');
  const signal = caller.signal;
  function release() {
    signal.removeEventListener('abort', release);
    before = after = undefined;
    unpin();
    drop();
  }
  signal.addEventListener('abort', release, { once: true });
  return {
    read(options) {
      if (!before && !after) throw new EmapError('STALE_REFERENCE', 'Change lease released');
      caller.checkpoint(signal);
      caller.assertRead(ref.sourceId);
      const geometry = options?.geometry === true;
      return { before: read(before, geometry), after: read(after, geometry) };
    },
    release,
  };
}
