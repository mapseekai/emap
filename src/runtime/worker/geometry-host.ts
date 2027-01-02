import { output, type HostContext } from '@mapseekai/tasklane/host';
import { packetByteLength } from '@mapseekai/tasklane';
import { encodePages, FRAME_ROWS, readDatasetPages } from '../../engine/compute/worker-pages';
import { processGeometry } from '../../integrations/mapshaper/geoprocessing/execute';

interface GeometryRequest {
  revision: string;
  command: string;
  options: Readonly<Record<string, unknown>>;
  pages: Uint8Array[];
}

export async function handleGeometry(payload: unknown, host: HostContext) {
  host.signal.throwIfAborted();
  if (!payload || typeof payload !== 'object') throw new TypeError('Missing geometry input');
  const { pages, revision, command, options } = payload as GeometryRequest;
  if (
    !Array.isArray(pages) ||
    typeof revision !== 'string' ||
    typeof command !== 'string' ||
    !options ||
    typeof options !== 'object'
  )
    throw new TypeError('Malformed geometry request');
  const source = readDatasetPages(pages, revision);
  const result = await processGeometry(source, command, options, host.signal);
  host.signal.throwIfAborted();
  function* featureBatches() {
    for (let i = 0; i < result.features.length; i += FRAME_ROWS) {
      host.signal.throwIfAborted();
      yield result.features.slice(i, i + FRAME_ROWS);
    }
  }
  const batches = encodePages(featureBatches(), host.outputLimit);
  const reply = { geometryType: result.geometryType, pages: batches };
  if (packetByteLength(reply) > host.outputLimit)
    throw new RangeError('Geometry exceeds Worker output budget');
  return output(
    reply,
    batches.map((page) => page.buffer),
  );
}
