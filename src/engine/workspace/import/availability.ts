import type { Caller } from '../access';
import type { Catalog, SourceRecord } from '../catalog';
import { EmapError } from '../../../shared/emap-error';

export function layerAvailable(record: SourceRecord, layerId?: string) {
  const { resources, snapshot } = record;
  if (!resources || resources.available) return true;
  const indices = snapshot.resourceByLayer;
  if (!indices || !layerId || !Object.hasOwn(indices, layerId) || !resources.complete) return false;
  return resources.availableAt?.(indices[layerId]) === true;
}

export function requireSourceRead(catalog: Catalog, caller: Caller, id: string, layerId?: string) {
  caller.assertRead(id);
  const record = catalog.state.sources.get(id);
  if (!record || !layerAvailable(record, layerId))
    throw new EmapError('RESOURCE_UNAVAILABLE', 'Source not available');
  return record;
}
