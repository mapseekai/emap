import type { CancellationSignal } from '../../shared/cancellation-signal';
import type { BinaryFile } from '../../domain/source/config';
import type { RasterOpenOptions } from '../../domain/raster/view';
import { DEFAULT_IMPORT_RESOURCE_LIMITS } from '../../shared/import-resource-limits';
import { RasterError } from '../../domain/raster/policy';
const requests = new WeakMap<
  File,
  Omit<RasterOpenOptions, 'overviewFile'> & { overviewFile?: File }
>();

export function displaySettings(file: File) {
  return requests.get(file) ?? {};
}

function length(file: BinaryFile) {
  if (!Number.isSafeInteger(file?.size) || file.size <= 0 || typeof file.arrayBuffer !== 'function')
    throw new RasterError('INVALID_RASTER', 'Expected a nonempty binary file');
  return file.size;
}

async function native(input: BinaryFile, name: string, signal?: CancellationSignal) {
  signal?.throwIfAborted();
  if (input instanceof File) return input;
  const metadata = {
    type: 'type' in input && typeof input.type === 'string' ? input.type : 'image/tiff',
    lastModified:
      'lastModified' in input && typeof input.lastModified === 'number' ? input.lastModified : 0,
  };
  const filename = input.name ?? name;
  if (input instanceof Blob) return new File([input], filename, metadata);
  const data = await input.arrayBuffer();
  signal?.throwIfAborted();
  if (!(data instanceof ArrayBuffer) || data.byteLength !== input.size)
    throw new RasterError('INVALID_RASTER', 'File size and supplied bytes disagree');
  return new File([data], input.name ?? name, metadata);
}

export async function prepareDisplayFile(
  input: BinaryFile,
  options: RasterOpenOptions,
  maxInputBytes = DEFAULT_IMPORT_RESOURCE_LIMITS.maxInputBytes,
): Promise<File> {
  options.signal?.throwIfAborted();
  const extra = options.overviewFile;
  const inputSize = length(input);
  const extraSize = extra ? length(extra) : 0;
  if (inputSize > maxInputBytes - extraSize)
    throw new RasterError('RASTER_FILE_TOO_LARGE', 'Raster and overview exceed the import budget');
  // Only native files support windowed reads without first materializing the whole input.
  const copied = (input instanceof Blob ? 0 : inputSize) + (extra instanceof Blob ? 0 : extraSize);
  if (copied > DEFAULT_IMPORT_RESOURCE_LIMITS.maxInputBytes)
    throw new RasterError(
      'RASTER_FILE_TOO_LARGE',
      'Raster and overview exceed the in-memory import budget',
    );
  const base = await native(input, 'raster.tif', options.signal);
  const overviewFile = extra ? await native(extra, base.name + '.ovr', options.signal) : undefined;
  const copy = new File([base], base.name, { type: base.type, lastModified: base.lastModified });
  requests.set(copy, { ...options, overviewFile });
  return copy;
}
