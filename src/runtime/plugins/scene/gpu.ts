import type { SceneGpuFactory } from '../../../engine/rendering/scene/backend';
import type { VectorTileDecoder } from '../../../engine/rendering/scene/backend';

export const decodeVectorTile: VectorTileDecoder = async (...args) => {
  const provider = await import('../../../integrations/maplibre/vector-tile');
  return provider.decodeVectorTile(...args);
};
import type { GeoTIFFOpenOptions } from '../../../integrations/geotiff/reader';
import type { OpenGeoTIFFOptions } from '../../../integrations/geotiff/source';

export const gpuFactory: SceneGpuFactory = async (...args) => {
  const { LumaDatasetPainter } = await import('./luma-painter');
  return LumaDatasetPainter.create(...args);
};

export async function openRasterInput(input: unknown, signal?: AbortSignal) {
  const adapter = await import('../../../integrations/geotiff/raster-input');
  return adapter.openRasterInput(input, signal);
}

export async function openGeoTIFFUrl(
  url: string | URL,
  options?: Omit<GeoTIFFOpenOptions, 'overviewFile'>,
) {
  const adapter = await import('../../../integrations/geotiff/raster-input');
  return adapter.openGeoTIFFUrl(url, options);
}

export async function openGeoTIFF(file: File, options?: OpenGeoTIFFOptions) {
  const adapter = await import('../../../integrations/geotiff/source');
  return adapter.openGeoTIFF(file, options);
}

export async function openGeoTIFFHandle(
  ...args: Parameters<typeof import('../../../integrations/geotiff/source').openGeoTIFFHandle>
) {
  const adapter = await import('../../../integrations/geotiff/source');
  return adapter.openGeoTIFFHandle(...args);
}
