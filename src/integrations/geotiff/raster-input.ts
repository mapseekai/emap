import { RasterLeasePool } from '../../domain/raster/dataset';
import { createAbortScope } from '../../shared/abort-scope';
import { validateRasterStyle } from '../../domain/raster/paint';
import { displaySettings } from './display-file';
import { RasterError } from '../../domain/raster/policy';
import type { RasterSource } from '../../domain/raster/types';
import { RangeFile } from './range-file';
import type { GeoTIFFOpenOptions } from './reader';

/** Uses bounded HTTP byte ranges for a COG. Servers must expose Content-Range. */
export async function openGeoTIFFUrl(
  url: string | URL,
  options: Omit<GeoTIFFOpenOptions, 'overviewFile'> = {},
): Promise<RasterSource> {
  const file = await RangeFile.open(url, options.signal);
  try {
    const { GeoTIFFReader } = await import('./reader');
    return await GeoTIFFReader.open(file, options);
  } catch (error) {
    file.close();
    throw error;
  }
}

function isSource(data: unknown): data is RasterSource {
  return Boolean(
    data &&
      typeof data === 'object' &&
      'metadata' in data &&
      'readWindow' in data &&
      typeof data.readWindow === 'function' &&
      'dispose' in data &&
      typeof data.dispose === 'function',
  );
}

/** External readers are borrowed. File and range inputs transfer their new decoder to the pool. */
export async function openRasterInput(
  input: unknown,
  signal?: AbortSignal,
): Promise<RasterLeasePool> {
  signal?.throwIfAborted();
  if (isSource(input)) return new RasterLeasePool(input, false);
  if (typeof input === 'string' || input instanceof URL)
    return new RasterLeasePool(await openGeoTIFFUrl(input, { signal }));
  let file: File;
  if (input instanceof File) file = input;
  else if (input instanceof Uint8Array || input instanceof ArrayBuffer)
    file = new File([input instanceof Uint8Array ? input.slice() : input], 'image.tif');
  else if (input instanceof Blob) file = new File([input], 'image.tif');
  else
    throw new RasterError(
      'INVALID_RASTER',
      'Expected a TIFF file, byte array, remote raster URL or RasterSource',
    );
  const { openGeoTIFF } = await import('./source');
  const settings = displaySettings(file);
  const scope = createAbortScope([signal, settings.signal]);
  try {
    const { overviewFile, crs, noData, workerCount, workerUrl, workerScheduling, style } = settings;
    const source = await openGeoTIFF(file, {
      overviewFile,
      crs,
      noData,
      workerCount,
      workerUrl,
      workerScheduling,
      signal: scope.signal,
    });
    try {
      scope.signal.throwIfAborted();
      if (style) validateRasterStyle(source.metadata, style);
      return new RasterLeasePool(source);
    } catch (error) {
      source.dispose();
      await source.settled;
      throw error;
    }
  } finally {
    scope.dispose();
  }
}
