import type { HostContext } from '@mapseekai/tasklane/host';
import { output } from '@mapseekai/tasklane/host';
import { packetByteLength } from '@mapseekai/tasklane';
import { projectFields } from '../compute/exchange';
import type { FeatureId, VectorDataset } from '../../domain/data/dataset';
import {
  datasetPages,
  readDatasetPages,
  encodePages,
  projectionLayout,
} from '../compute/worker-pages';
import { decodePage } from '../compute/page-codec';

type Command =
  | { kind: 'load'; snapshot: string; pages: Uint8Array[] }
  | { kind: 'read'; snapshot: string; generation: string }
  | {
      kind: 'project';
      snapshot: string;
      generation: string;
      layerId: string;
      columns: string[];
      ids: Uint8Array;
    };
interface Copy {
  generation: string;
  snapshot: string;
  dataset: VectorDataset;
}

export async function handleSnapshot(message: unknown, host: HostContext) {
  if (!host.sessionId || !message || typeof message !== 'object' || !('kind' in message))
    throw new Error('Expected a session-scoped snapshot command');
  const request = message as Command;
  const current = host.cache.get<Copy>('snapshot');
  if (request.kind === 'load') {
    if (current) throw new Error('The Session already owns a revision');
    const dataset = readDatasetPages(request.pages, request.snapshot);
    const generation = crypto.randomUUID();
    host.signal.throwIfAborted();
    host.cache.setResource<Copy>(
      'snapshot',
      { generation, snapshot: request.snapshot, dataset },
      packetByteLength(request.pages),
      () => {},
    );
    return output({ generation, snapshot: request.snapshot, pages: [] });
  }
  if (
    !current ||
    request.generation !== current.generation ||
    request.snapshot !== current.snapshot
  )
    throw new Error('Stale resident reference');
  let pages;
  if (request.kind === 'project') {
    const layer = new Map(current.dataset.layers.map((layer) => [layer.id, layer])).get(
      request.layerId,
    );
    if (!layer) throw new Error('Unknown projected layer');
    const ids = decodePage(request.ids);
    if (!Array.isArray(ids)) throw new TypeError('Expected projected feature IDs');
    pages = encodePages(
      projectFields(
        layer,
        request.columns,
        {
          snapshot: current.snapshot,
          limit: projectionLayout(request.columns).rows,
          signal: host.signal,
        },
        new Set<FeatureId>(ids),
      ),
      host.outputLimit,
    );
  } else if (request.kind === 'read') {
    pages = datasetPages(current.dataset, current.snapshot, host.outputLimit, host.signal);
  } else throw new Error('Unsupported resident operation');
  const answer = { generation: current.generation, snapshot: current.snapshot, pages };
  if (packetByteLength(answer) > host.outputLimit)
    throw new RangeError('Resident result exceeds available budget');
  return output(
    answer,
    pages.map((page) => page.buffer),
  );
}
