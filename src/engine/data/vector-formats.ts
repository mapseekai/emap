import type { VectorDataset } from '../../domain/data/dataset';
import type { BinaryFile } from '../../domain/source/config';
import { createAbortScope } from '../../shared/abort-scope';
import { awaitWithSignal } from '../../shared/await-with-signal';
import { EmapError } from '../../shared/emap-error';
import type { VectorFile } from './formats';
import type { StagedVector } from './geojson';
import { captureVector } from './replacements';

/** One workspace codec. Validate the whole file group before decoding a detached dataset. */
export interface VectorFormat {
  readonly name: string;
  readonly extensions: readonly string[];
  validate(files: readonly BinaryFile[], signal: AbortSignal): void | Promise<void>;
  read(files: readonly BinaryFile[], signal: AbortSignal): Promise<VectorDataset>;
  /** Receives only the isolated layers and arcs requested for export. */
  write?(dataset: VectorDataset, signal: AbortSignal): Promise<readonly VectorFile[]>;
}

interface Registration {
  readonly format: VectorFormat;
  readonly signal: AbortSignal;
}

const reserved = new Set([
  'geojson',
  'json',
  'topojson',
  'native',
  'shapefile',
  'shp',
  'dbf',
  'prj',
  'shx',
  'cpg',
  'zip',
  'kml',
  'svg',
  'msx',
  'csv',
  'tsv',
  'txt',
  'dsv',
  'fgb',
  'flatgeobuf',
  'gpkg',
  'geopackage',
  'feather',
  'arrow',
  'arrows',
  'geoarrow',
  'parquet',
  'geoparquet',
]);

function invalid(message: string): never {
  throw new EmapError('INVALID_INPUT', message);
}

async function invoke<T>(
  registration: Registration,
  signal: AbortSignal | undefined,
  run: (active: AbortSignal) => Promise<T>,
) {
  const scope = createAbortScope([signal, registration.signal]);
  try {
    scope.signal.throwIfAborted();
    const result = await awaitWithSignal(run(scope.signal), scope.signal);
    scope.signal.throwIfAborted();
    return result;
  } finally {
    scope.dispose();
  }
}

export class VectorFormats {
  readonly #formats = new Map<string, Registration>();

  register(format: VectorFormat) {
    if (
      typeof format.validate !== 'function' ||
      typeof format.read !== 'function' ||
      !Array.isArray(format.extensions)
    )
      invalid('A vector format needs a validator, reader and extension list');
    const extensions: readonly string[] = format.extensions;
    const keys = new Set(
      [format.name, ...extensions].map((key) => {
        if (typeof key !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(key))
          invalid('Expected a dotless vector format or extension');
        return key.toLowerCase();
      }),
    );
    for (const key of keys)
      if (reserved.has(key) || this.#formats.has(key))
        invalid('The vector format is already registered: ' + key);
    const owner = new AbortController();
    const registration = { format, signal: owner.signal };
    for (const key of keys) this.#formats.set(key, registration);
    return () => {
      for (const key of keys)
        if (this.#formats.get(key) === registration) this.#formats.delete(key);
      owner.abort(new EmapError('CANCELLED', 'The vector format was uninstalled'));
    };
  }

  read(
    files: readonly BinaryFile[],
    options: { sourceId: string; format?: string; signal?: AbortSignal },
  ): Promise<StagedVector[]> | undefined {
    if (!this.#formats.size) return;
    let registration = options.format ? this.#formats.get(options.format.toLowerCase()) : undefined;
    if (!options.format)
      for (const file of files) {
        const ext = file.name?.split('.').at(-1)?.toLowerCase();
        const matched = ext ? this.#formats.get(ext) : undefined;
        if (!matched) continue;
        if (registration && registration !== matched) invalid('Files use different vector codecs');
        registration = matched;
      }
    if (!registration) return;
    const { format } = registration;
    return invoke(registration, options.signal, async (signal) => {
      await format.validate(files, signal);
      signal.throwIfAborted();
      const input = await format.read(files, signal);
      signal.throwIfAborted();
      const { layers, arcs, info } = captureVector(input);
      for (const layer of layers) {
        layer.sourceId = options.sourceId;
        layer.id = crypto.randomUUID();
      }
      return [{ layers, arcs, crs: info.crs, metadata: info.metadata }];
    });
  }

  write(
    dataset: VectorDataset,
    options: { format: string; signal?: AbortSignal },
  ): Promise<VectorFile[]> | undefined {
    const registration = this.#formats.get(options.format.toLowerCase());
    if (!registration) return;
    const { format } = registration;
    if (!format.write)
      throw new EmapError('CAPABILITY_UNAVAILABLE', 'This vector format supports reading only');
    const write = format.write.bind(format);
    return invoke(registration, options.signal, async (signal) => {
      const output = await write(dataset, signal);
      signal.throwIfAborted();
      if (!output.length) invalid('No encoded files returned');
      const names = new Set<string>();
      return output.map(({ name, content }) => {
        if (
          !name?.trim() ||
          name === '.' ||
          name === '..' ||
          /[\\/\x00-\x1f]/.test(name) ||
          names.has(name.toLowerCase())
        )
          invalid('Expected a unique export filename');
        if (!(content instanceof Uint8Array)) invalid('Expected encoded bytes');
        names.add(name.toLowerCase());
        return { name, content: Uint8Array.from(content) };
      });
    });
  }
}
