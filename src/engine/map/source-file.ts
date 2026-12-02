import { assertImportInputBytes } from '../../shared/import-resource-limits';
import {
  assertCompressedZipSize,
  resolveZipLimits,
  type ZipExtractionLimits,
} from '../../domain/source/shapefile-archive';

function filenameFromContentType(contentType: string, fallbackName: string): string {
  const ct = contentType.toLowerCase().split(';')[0].trim();
  const extMap: Record<string, string> = {
    'application/json': '.json',
    'application/geo+json': '.geojson',
    'application/vnd.geo+json': '.geojson',
    'application/topojson+json': '.topojson',
    'application/zip': '.zip',
    'application/x-zip-compressed': '.zip',
    'application/octet-stream': '.zip',
    'application/vnd.google-earth.kml+xml': '.kml',
    'application/vnd.apache.parquet': '.parquet',
    'application/vnd.apache.arrow.file': '.arrow',
    'application/vnd.apache.arrow.stream': '.arrows',
    'text/plain': '.json',
  };
  const ext = extMap[ct] || '.json';
  return (fallbackName || 'data') + ext;
}

function pathnameFromUrl(url: string): string {
  try {
    const base = globalThis.location?.href ?? 'http://emap.local/';
    return new URL(url, base).pathname;
  } catch {
    return url.split(/[?#]/, 1)[0];
  }
}

async function readResponseBytes(response: Response, maxInputBytes: number): Promise<Uint8Array> {
  const declared = response.headers.get('Content-Length');
  if (declared !== null) {
    const byteLength = Number(declared);
    if (Number.isFinite(byteLength) && byteLength >= 0) {
      assertImportInputBytes(byteLength, maxInputBytes);
    }
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    assertImportInputBytes(bytes.byteLength, maxInputBytes);
    return bytes;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      assertImportInputBytes(total + value.byteLength, maxInputBytes);
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 1) return chunks[0];
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function fetchSourceFile(
  url: string,
  signal: AbortSignal,
  maxBytes: number,
  zipOptions: ZipExtractionLimits | undefined,
  hasSupportedExtension: (filename: string) => boolean,
): Promise<{ filename: string; content: Uint8Array }> {
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(`Failed to fetch ${url}: HTTP ${response.status}`);
  }

  const urlPath = pathnameFromUrl(url);
  let filename = urlPath.split('/').pop() || '';

  if (!hasSupportedExtension(filename)) {
    const contentType = response.headers.get('Content-Type') || '';
    filename = filenameFromContentType(contentType, filename);
  }

  if (!filename) {
    filename = 'data.json';
  }

  const zipLimits = /\.zip$/i.test(filename) ? resolveZipLimits(zipOptions) : null;
  if (zipLimits) {
    const declared = response.headers.get('Content-Length');
    if (declared !== null) {
      const byteLength = Number(declared);
      if (Number.isFinite(byteLength) && byteLength >= 0) {
        assertCompressedZipSize(byteLength, zipLimits);
      }
    }
  }
  const maxInputBytes = zipLimits ? Math.min(maxBytes, zipLimits.maxCompressedBytes) : maxBytes;
  const content = await readResponseBytes(response, maxInputBytes);
  return { filename, content };
}
