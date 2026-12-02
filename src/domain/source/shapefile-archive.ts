import { unzip, unzipSync, strFromU8, type Unzipped } from 'fflate';

/**
 * Resource ceilings applied by a topology source when extracting a ZIP
 * payload. Defaults are intentionally generous so legitimate shapefile zips
 * keep working unchanged. Apps that load adversarial / public-internet zips
 * should lower them.
 */
export interface ZipExtractionLimits {
  /** Max compressed ZIP input size, in bytes. Default 2 GiB. */
  maxCompressedBytes?: number;
  /** Max total uncompressed bytes, checked across all declared entries and again for decoded entries. Default 2 GiB. */
  maxBytes?: number;
  /** Max entry count fflate may yield. Default 5000. */
  maxEntries?: number;
  /** Max `uncompressedTotal / compressedInput` ratio. Default 100. Infinity disables this ratio limit. */
  maxRatio?: number;
}

const DEFAULT_ZIP_BYTE_LIMIT = 2 * 1024 * 1024 * 1024;

const DEFAULT_ZIP_LIMITS: Required<ZipExtractionLimits> = {
  maxCompressedBytes: DEFAULT_ZIP_BYTE_LIMIT,
  maxBytes: DEFAULT_ZIP_BYTE_LIMIT,
  maxEntries: 5000,
  maxRatio: 100,
};

export function resolveZipLimits(
  limits: ZipExtractionLimits | undefined,
): Required<ZipExtractionLimits> {
  const resolved = { ...DEFAULT_ZIP_LIMITS };
  for (const key of ['maxCompressedBytes', 'maxBytes', 'maxEntries'] as const) {
    const value = limits?.[key] ?? resolved[key];
    if (!Number.isSafeInteger(value) || value < 0)
      throw new RangeError(`Invalid ZIP limit: ${key}`);
    resolved[key] = value;
  }
  const ratio = limits?.maxRatio ?? resolved.maxRatio;
  if (!(ratio >= 0)) throw new RangeError('Invalid ZIP limit: maxRatio');
  resolved.maxRatio = ratio;
  return resolved;
}

export function assertCompressedZipSize(
  byteLength: number,
  limits: Required<ZipExtractionLimits>,
): void {
  if (byteLength > limits.maxCompressedBytes) {
    throw new Error(
      `ZIP extraction limit exceeded: compressed input ${byteLength} > maxCompressedBytes ${limits.maxCompressedBytes}`,
    );
  }
}

function assertZipOutputSize(
  total: number,
  inputSize: number,
  limits: Required<ZipExtractionLimits>,
): void {
  if (total > limits.maxBytes) {
    throw new Error(
      `ZIP extraction limit exceeded: uncompressed total ${total} > maxBytes ${limits.maxBytes}`,
    );
  }
  const ratio = total / inputSize;
  if (ratio > limits.maxRatio) {
    throw new Error(
      `ZIP extraction limit exceeded: ratio ${ratio.toFixed(1)} > maxRatio ${limits.maxRatio}`,
    );
  }
}

export async function extractShapefileArchive(
  data: Uint8Array,
  resolveShapefilePrj: (wkt: string) => { prj: string; signature: string },
  zipLimits?: ZipExtractionLimits,
): Promise<Record<string, Uint8Array | string>> {
  const limits = resolveZipLimits(zipLimits);
  assertCompressedZipSize(data.byteLength, limits);
  const sizes = new Map<string, number>();
  let declaredTotal = 0;
  let entryCount = 0;

  // Validate the entire directory before fflate starts any decoder or worker.
  unzipSync(data, {
    filter(file) {
      if (++entryCount > limits.maxEntries) {
        throw new Error(
          `ZIP extraction limit exceeded: ${entryCount} entries > maxEntries ${limits.maxEntries}`,
        );
      }
      declaredTotal += file.originalSize;
      assertZipOutputSize(declaredTotal, data.byteLength, limits);
      if (file.compression === 0 && file.size !== file.originalSize) {
        throw new Error(`ZIP stored entry has inconsistent sizes: ${file.name}`);
      }
      if (
        !/^__MACOSX/.test(file.name) &&
        !file.name.split('/').pop()?.startsWith('.') &&
        /\.(shp|shx|dbf|prj|cpg)$/i.test(file.name)
      ) {
        if (sizes.has(file.name))
          throw new Error(`ZIP archive contains duplicate entry "${file.name}"`);
        sizes.set(file.name, file.originalSize);
      }
      return false;
    },
  });
  const unzipped: Unzipped = await new Promise((resolve, reject) => {
    unzip(data, { filter: (file) => sizes.has(file.name) }, (error, result) => {
      if (error) reject(error);
      else resolve(result);
    });
  });

  const result: Record<string, Uint8Array | string> = {};
  const pathsByBasename = new Map<string, string>();

  let decodedTotal = 0;
  for (const [path, expectedSize] of sizes) {
    const content = unzipped[path];
    if (!content) throw new Error(`ZIP decoder returned no data for ${path}`);
    decodedTotal += content.byteLength;
    assertZipOutputSize(decodedTotal, data.byteLength, limits);
    if (content.byteLength !== expectedSize) throw new Error(`ZIP entry size mismatch: ${path}`);
    const filename = path.split('/').pop() || path;
    const basenameKey = filename.toLowerCase();
    const previousPath = pathsByBasename.get(basenameKey);
    if (previousPath !== undefined && previousPath !== path) {
      throw new Error(
        `ZIP archive contains duplicate basename "${filename}" in "${previousPath}" and "${path}"`,
      );
    }
    pathsByBasename.set(basenameKey, path);

    if (/\.(prj|cpg)$/i.test(filename)) {
      result[filename] = strFromU8(content);
    } else {
      result[filename] = content;
    }
  }

  const shapefiles = Object.keys(result).filter((filename) => /\.shp$/i.test(filename));
  let archiveCrs: { path: string; original: string; prj: string; signature: string } | undefined;
  for (const filename of shapefiles) {
    const path = pathsByBasename.get(filename.replace(/\.shp$/i, '.prj').toLowerCase());
    if (path === undefined) continue;
    const content = result[path.split('/').pop() || path];
    if (typeof content !== 'string') continue;
    const original = content.trim();
    if (!original || original === archiveCrs?.original) continue;

    let projection: ReturnType<typeof resolveShapefilePrj>;
    try {
      projection = resolveShapefilePrj(original);
    } catch (cause) {
      throw new Error(`Invalid or unsupported Shapefile CRS in "${path}"`, { cause });
    }
    if (archiveCrs && archiveCrs.signature !== projection.signature) {
      throw new Error(`Shapefile ZIP has conflicting CRS in "${archiveCrs.path}" and "${path}"`);
    }
    archiveCrs ??= { path, original, ...projection };
  }
  for (const filename of Object.keys(result)) {
    if (/\.prj$/i.test(filename)) delete result[filename];
  }
  if (archiveCrs) {
    // Use the agreed CRS for layers with a missing or blank sidecar.
    for (const filename of shapefiles) {
      result[filename.replace(/\.shp$/i, '.prj')] = archiveCrs.prj;
    }
  }
  return result;
}
