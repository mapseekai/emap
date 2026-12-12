import type { FormatRegistryContract } from '../../domain/source/format-registry';
import { EventDispatcher } from '../../shared/events';
import { createLayerDataset, type CreateLayerOptions } from '../../domain/source/create-layer';
import { bindLayerFields } from '../../domain/source/layer-fields';
import { ensureLayerIds } from '../../domain/source/layer-utils';
import type { TopologySource as ITopologySource } from '../../domain/source/source';
import { Bounds } from '../../domain/geo/bounds';
import { suspendSourcePreviews } from '../../domain/edit/edit-previews';
import { strFromU8, zipSync } from 'fflate';
import { fetchSourceFile } from './source-file';
import {
  extractShapefileArchive,
  type ZipExtractionLimits,
} from '../../domain/source/shapefile-archive';
import { DisplayArcs } from '../../domain/source/display-arcs';
import { bumpEditVersion } from '../../shared/types/mapshaper-types';
import type {
  DataTableRow,
  MapshaperDataset,
  ReadonlyArcCollection,
  ReadonlyMapshaperDataset,
  ReadonlyMapshaperLayer,
} from '../../shared/types/mapshaper-types';
import type {
  DatasetNormalizer,
  ExportFormat,
  ExportOptions,
  NormalizedDatasetCommit,
} from '../../domain/source/source';
import {
  getDefaultMapshaperAdapter,
  normalizeProjectCrsMetadata,
  parseMapshaperCrs,
  prepareDisplayLod,
  resolveDatasetCRS,
  resolveDatasetCRSMetadata,
  resolveProjectCrs,
  resolveProjectCrsDefinition,
  resolveShapefilePrj,
  snapshotDatasetForExport,
  type MapshaperAdapter,
} from '../../integrations/mapshaper/adapter';
import {
  transferExportSnapshotCache,
  type DatasetWithExportSnapshotCache,
} from '../../shared/export-snapshot-cache';
import { setDatasetCrsMetadata } from '../../domain/geo/crs-resolver';
import {
  FormatRegistry,
  getFileExtension,
  isKnownPluginExtension,
} from '../../domain/source/format-registry';
import {
  assertImportInputBytes,
  resolveImportResourceLimits,
  type ImportResourceLimits,
} from '../../shared/import-resource-limits';

export type { ZipExtractionLimits } from '../../domain/source/shapefile-archive';

export type TopologySourceData = string | { filename: string; content: Uint8Array };

const DEFAULT_WGS84_FORMAT_RE = /\.(geojson|topojson|json|kml)$/i;
const displayLod = { getAdapter: getDefaultMapshaperAdapter, prepare: prepareDisplayLod };

/**
 * Input shapes accepted by {@link TopologySource.setData}:
 * - URL string,
 * - single `{filename, content}` object,
 * - or an array of `{filename, content}` for multi-file imports (each file
 *   becomes its own layer in a single dataset; matches mapshaper's
 *   `-i FILE1 FILE2 ...` CLI behaviour).
 */
export type TopologySourceInput =
  | TopologySourceData
  | Array<{ filename: string; content: Uint8Array }>;

const EXPORT_MIME: Record<ExportFormat, string> = {
  geojson: 'application/geo+json',
  topojson: 'application/json',
  shapefile: 'application/zip',
  msx: 'application/octet-stream',
  geoparquet: 'application/vnd.apache.parquet',
  geoarrow: 'application/vnd.apache.arrow.file',
  flatgeobuf: 'application/x-flatgeobuf',
};

function toUint8Array(content: string | Uint8Array | ArrayBuffer): Uint8Array {
  if (typeof content === 'string') return new TextEncoder().encode(content);
  if (content instanceof Uint8Array) return content;
  return new Uint8Array(content);
}

/**
 * Mapshaper exports non-shared buffers, but Uint8Array's default buffer type
 * also permits SharedArrayBuffer, which BlobPart excludes.
 */
function toBlobPart(content: string | Uint8Array | ArrayBuffer): BlobPart {
  return content as BlobPart;
}

function isNormalizedDatasetCommit(
  value: MapshaperDataset | NormalizedDatasetCommit,
): value is NormalizedDatasetCommit {
  return typeof (value as NormalizedDatasetCommit).assertCommittable === 'function';
}

export interface TopologySourceOptions {
  /** Format registry supplied by the workspace or standalone caller. */
  formats?: FormatRegistryContract;
  data?: TopologySourceInput;
  /** Raw input byte ceiling shared by URL, in-memory and plugin-backed imports. */
  resourceLimits?: Partial<ImportResourceLimits>;
  zipLimits?: ZipExtractionLimits;
  /** Adapter used for every mapshaper import, transform, bounds and export operation. */
  adapter?: MapshaperAdapter;
}

export interface TopologySourceFromBytesOptions extends Omit<TopologySourceOptions, 'data'> {
  /**
   * Filename handed to mapshaper's importer. The extension is significant:
   * use `.geojson`, `.topojson`, `.json`, `.zip`, `.shp`, `.kml`, or `.msx`
   * so mapshaper can choose the right parser.
   */
  filename?: string;
}

interface ImportCompletion {
  resolve(source: TopologySource): void;
  reject(error: unknown): void;
}

interface DatasetWrite {
  readonly controller: AbortController;
  readonly completion: ImportCompletion | undefined;
}

export class TopologySource extends EventDispatcher implements ITopologySource {
  /** Create a detached empty layer with a name, CRS and optional field defaults. */
  static async create(id: string, options: CreateLayerOptions): Promise<TopologySource> {
    if (!id.trim()) throw new Error('Source id is required');
    const dataset = await createLayerDataset(options, {
      getAdapter: getDefaultMapshaperAdapter,
      normalizeProjectCrsMetadata,
      resolveProjectCrsDefinition,
    });
    const source = new TopologySource(id);
    source.setDataset(dataset, false);
    return source;
  }

  public id: string;
  public type: 'topology' = 'topology';
  private _dataset: MapshaperDataset | undefined;
  private _displayArcs: DisplayArcs | null = null;
  private _displayArcsRevision: number | undefined = -1;
  private _options: TopologySourceOptions;
  private _writeVersion = 0;
  private _pendingWrite: DatasetWrite | null = null;
  /**
   * Sticky simplification floor. mapshaper's `-simplify` writes a
   * `retainedInterval` into the resulting `ArcCollection`; we cache that
   * value here so the render loop's per-frame zoom-LOD doesn't stomp it.
   * Preserved per arc snapshot across `setDataset` / `setData` and history replay.
   */
  private _simplifyFloor: number = 0;
  private _simplifyFloorByArcs = new WeakMap<ReadonlyArcCollection, number>();
  private _adapter: MapshaperAdapter;
  private _formats: FormatRegistryContract;
  private _formatOwner: object | null = null;
  private _datasetNormalizer: DatasetNormalizer | null = null;
  private _managedCrs: (() => string) | null = null;

  /** @internal A mutable source has exactly one workspace owner. */
  bindFormatRegistry(formats: FormatRegistryContract): () => void {
    if (this._formatOwner)
      throw new Error(`TopologySource "${this.id}" already belongs to a workspace`);
    const previous = this._formats;
    const owner = {};
    this._formats = formats;
    this._formatOwner = owner;
    return () => {
      if (this._formatOwner !== owner) return;
      this._formats = previous;
      this._formatOwner = null;
    };
  }

  /** @internal Install the map-owned pre-commit dataset normalization hook. */
  setDatasetNormalizer(normalizer: DatasetNormalizer | null): void {
    const detached = this._datasetNormalizer !== null && normalizer === null;
    this._datasetNormalizer = normalizer;
    if (detached) {
      this._supersedeDatasetWrite(
        null,
        new Error(`TopologySource "${this.id}" was detached during data import`),
      );
    }
  }

  private _beginDatasetWrite(completion?: ImportCompletion): DatasetWrite {
    const write = { controller: new AbortController(), completion };
    this._supersedeDatasetWrite(write);
    return write;
  }

  private _supersedeDatasetWrite(write: DatasetWrite | null, error?: Error): void {
    this._writeVersion++;
    const pending = this._pendingWrite;
    this._pendingWrite = write;
    if (pending) {
      if (error) pending.completion?.reject(error);
      else pending.completion?.resolve(this);
      pending.controller.abort(error);
    }
  }

  private _captureRevision(candidate?: MapshaperDataset): () => boolean {
    const current = this._dataset;
    const writeVersion = this._writeVersion;
    const editVersion = current?.editVersion ?? 0;
    const attributeVersion = current?.attributeVersion ?? 0;
    const candidateEditVersion = candidate?.editVersion;
    const candidateAttributeVersion = candidate?.attributeVersion;
    return () =>
      this._dataset === current &&
      this._writeVersion === writeVersion &&
      (current?.editVersion ?? 0) === editVersion &&
      (current?.attributeVersion ?? 0) === attributeVersion &&
      candidate?.editVersion === candidateEditVersion &&
      candidate?.attributeVersion === candidateAttributeVersion;
  }

  /**
   * Replace external input, invalidating history tied to the previous dataset.
   * Rejects if a newer import or replacement supersedes this write.
   */
  async replaceDataset(dataset: MapshaperDataset<DataTableRow>): Promise<void>;
  async replaceDataset(dataset: MapshaperDataset): Promise<void>;
  async replaceDataset(input: MapshaperDataset<DataTableRow>): Promise<void> {
    // The existing engine and adapter contracts use Mapshaper's legacy row view.
    const dataset = input as MapshaperDataset;
    const write = this._beginDatasetWrite();
    let resume: (() => void) | undefined;
    try {
      resume = suspendSourcePreviews([this], write.controller.signal);
      const isCurrent = this._captureRevision(dataset);
      const normalizer = this._datasetNormalizer;
      const normalized = normalizer ? await normalizer(dataset) : dataset;

      if (this._pendingWrite !== write || !isCurrent() || this._datasetNormalizer !== normalizer) {
        throw new Error(`TopologySource "${this.id}" changed during dataset replacement`);
      }

      if (isNormalizedDatasetCommit(normalized)) {
        normalized.assertCommittable();
        this.setDataset(normalized.dataset, false);
      } else {
        this.setDataset(normalized, false);
      }
      this._pendingWrite = null;
      this.fire('data', { reason: 'replace', origin: 'external' });
    } finally {
      if (this._pendingWrite === write) this._pendingWrite = null;
      resume?.();
    }
  }

  /** @internal Set or clear the owning map's authoritative CRS provider. */
  setManagedCRS(getCrs: (() => string) | null): void {
    this._managedCrs = getCrs;
  }

  /** @internal Max-detail threshold the user (or last `-simplify` run) asked for. */
  getSimplifyFloor(): number {
    return this._simplifyFloor;
  }

  private _captureSimplifyFloor(): void {
    const arcs = this._dataset?.arcs;
    this._simplifyFloor = arcs
      ? (this._simplifyFloorByArcs.get(arcs) ?? arcs.getRetainedInterval?.() ?? 0)
      : 0;
    if (arcs) this._simplifyFloorByArcs.set(arcs, this._simplifyFloor);
  }

  constructor(id: string, options?: TopologySourceOptions) {
    super();
    this.id = id;
    const { data, adapter, formats, ...sourceOptions } = options ?? {};
    this._options = sourceOptions;
    this._adapter = adapter ?? getDefaultMapshaperAdapter();
    this._formats = formats ?? new FormatRegistry();

    if (data) void this.setData(data);
  }

  /**
   * Convenience loader for URL-backed sources.
   *
   * Resolves after the first successful `data` event and rejects on the first
   * load `error`, so callers can safely add the returned source to a map.
   */
  static async fromUrl(
    id: string,
    url: string,
    options?: Omit<TopologySourceOptions, 'data'>,
  ): Promise<TopologySource> {
    const source = new TopologySource(id, options);
    await source.setData(url);
    return source;
  }

  /**
   * Convenience loader for in-memory bytes, e.g. files selected through an
   * `<input type="file">`. Resolves after the import succeeds and rejects on
   * the first load error.
   *
   * @param id Required source id string; must be a valid unique source id for
   * the target map. It cannot be omitted because the returned source is
   * constructed with this id.
   * @param bytes Required raw file bytes; must be a `Uint8Array` or
   * `ArrayBuffer` containing GeoJSON, TopoJSON, Shapefile ZIP, or another
   * supported format. Omitted bytes are invalid because mapshaper needs
   * content to import.
   * @param options Optional source settings. When omitted, `filename` defaults
   * to `${id}.geojson`; when supplied, `filename` must use a supported import
   * extension such as `.geojson`, `.topojson`, `.json`, `.zip`, `.shp`, `.kml`,
   * or `.msx`.
   *
   * @example
   * const response = await fetch('/data/points.geojson');
   * const source = await TopologySource.fromBytes('points', await response.arrayBuffer(), {
   *   filename: 'points.geojson',
   * });
   */
  static async fromBytes(
    id: string,
    bytes: Uint8Array | ArrayBuffer,
    options?: TopologySourceFromBytesOptions,
  ): Promise<TopologySource> {
    const { filename = `${id}.geojson`, ...sourceOptions } = options ?? {};
    const content = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const source = new TopologySource(id, sourceOptions);
    await source.setData({ filename, content });
    return source;
  }

  /**
   * Replace the source's data and trigger a re-import.
   *
   * Accepts a URL, a single `{filename, content}` object, or an array of
   * `{filename, content}` for multi-file imports (each file becomes its own
   * layer in one dataset — same behaviour as mapshaper's
   * `-i FILE1 FILE2 ...` CLI invocation).
   *
   * Returns a promise that resolves with the source once the import
   * completes and rejects if it fails — `await source.setData(...)` is the
   * canonical way to wait for the dataset. The `data` / `error` events still
   * fire for event-driven consumers.
   *
   * A new import or replacement supersedes this call, aborts its URL fetch,
   * and resolves its promise early without a `data` or `error` event.
   * A pending import rejects if its workspace detaches the source.
   */
  setData(data: TopologySourceInput): Promise<TopologySource> {
    const promise = new Promise<TopologySource>((resolve, reject) => {
      const write = this._beginDatasetWrite({ resolve, reject });
      if (this._pendingWrite === write) void this._updateData(data, write);
    });
    promise.catch(() => {});
    return promise;
  }

  private async _updateData(data: TopologySourceInput, write: DatasetWrite): Promise<void> {
    const {
      controller: { signal },
      completion,
    } = write;
    this.fire('dataloading');

    let resume: (() => void) | undefined;
    try {
      if (signal.aborted) return;
      const inputFiles: Record<string, Uint8Array | string> = {};
      const primaryFiles: string[] = [];
      const resourceLimits = resolveImportResourceLimits(this._options.resourceLimits);

      const entries =
        typeof data === 'string'
          ? [
              await fetchSourceFile(
                data,
                signal,
                resourceLimits.maxInputBytes,
                this._options.zipLimits,
                (name) => this._hasSupportedExtension(name),
              ),
            ]
          : Array.isArray(data)
            ? data
            : [data];
      if (entries.length === 0)
        throw new Error('setData received an empty array; nothing to import');
      let inputBytes = 0;
      for (const entry of entries) {
        inputBytes += entry.content.byteLength;
        assertImportInputBytes(inputBytes, resourceLimits.maxInputBytes);
      }
      const origins = new Map<string, string>();
      const add = (name: string, content: Uint8Array | string, origin: string) => {
        const basename = name.split('/').pop() || name;
        const key = basename.toLowerCase();
        const previous = origins.get(key);
        if (previous !== undefined)
          throw new Error(
            `Import contains duplicate basename "${basename}" in "${previous}" and "${origin}"`,
          );
        origins.set(key, origin);
        inputFiles[name] = content;
      };
      for (const entry of entries) {
        if (/\.zip$/i.test(entry.filename)) {
          const files = await this._extractZip(entry.content);
          const primary = Object.keys(files).filter((name) => /\.shp$/i.test(name));
          if (!primary.length) {
            const suffix = Array.isArray(data) ? `: ${entry.filename}` : '';
            throw new Error(`No Shapefile (.shp) found in zip archive${suffix}`);
          }
          for (const [name, bytes] of Object.entries(files))
            add(name, bytes, `${entry.filename}/${name}`);
          primaryFiles.push(...primary);
        } else {
          const content = /\.kml$/i.test(entry.filename) ? strFromU8(entry.content) : entry.content;
          add(entry.filename, content, entry.filename);
          primaryFiles.push(entry.filename);
        }
      }

      // Plugin formats (GeoParquet / GeoArrow) bypass mapshaper's CLI —
      // mapshaper has no parser for them. The plugin builds the dataset
      // directly (including cleanPathsAfterImport + buildTopology).
      const pluginImport = this._resolvePluginImport(primaryFiles, inputFiles);

      // Match mapshaper GUI's import path: bare `-i FILE [FILE2 ...]`.
      // mapshaper's importContent runs cleanPathsAfterImport (deduplication
      // + defective-path removal) and buildTopology (coincident-endpoint
      // sharing required by topology-aware vertex editing), both cheap.
      // We deliberately do NOT run `-clean` or `-simplify 100%` here — both
      // are O(N²) / O(N log N) and make interactive imports of moderate-
      // sized files unusable. Callers run `Emap.ops.cleanLayer()` /
      // `source.simplifyArcs()` explicitly when they need those passes.
      const cmd = `-i ${primaryFiles.map((f) => `"${f.replace(/"/g, '\\"')}"`).join(' ')}`;
      let dataset: MapshaperDataset = pluginImport
        ? await pluginImport
        : await this._adapter.runImport(cmd, inputFiles);
      if (signal.aborted) return;
      for (const layer of dataset.layers) bindLayerFields(layer);

      const inputFormats = dataset.info?.input_formats ?? [];
      const isShapefileOnly =
        primaryFiles.length > 0 && primaryFiles.every((filename) => /\.shp$/i.test(filename));
      const isTopoJsonOnly =
        inputFormats.length > 0 && inputFormats.every((format) => format === 'topojson');
      const isGeoParquetOnly =
        primaryFiles.length === 1 && /\.(?:parquet|geoparquet)$/i.test(primaryFiles[0]!);
      if (isShapefileOnly || isTopoJsonOnly || isGeoParquetOnly) {
        // Shapefile, TopoJSON and GeoParquet may carry a hole tangent to its
        // shell as one pinched ring; restore simple rings before CRS
        // normalization or editing sees the dataset. Mixed mapshaper imports
        // are not normalized as one unit: layer provenance is unavailable
        // after datasets are combined, so a dataset-wide rewrite would mutate
        // unrelated data. Plugin imports are single-file by contract.
        this._adapter.splitSelfIntersectingPolygonRings(dataset);
      }

      if (
        resolveDatasetCRSMetadata(dataset) === undefined &&
        primaryFiles.every((f) => DEFAULT_WGS84_FORMAT_RE.test(f))
      ) {
        dataset.info ??= {};
        dataset.info.crs_string = 'EPSG:4326';
      }

      resume = suspendSourcePreviews([this], signal);
      if (signal.aborted) return;
      let normalized: MapshaperDataset | NormalizedDatasetCommit | undefined;
      if (this._datasetNormalizer) {
        normalized = await this._datasetNormalizer(dataset);
      }

      if (this._pendingWrite !== write) return;

      if (normalized !== undefined) {
        if (isNormalizedDatasetCommit(normalized)) {
          normalized.assertCommittable();
          dataset = normalized.dataset;
        } else {
          dataset = normalized;
        }
      }

      this.setDataset(dataset, false);
      this._pendingWrite = null;
      this.fire('data', { reason: 'load' });
      completion?.resolve(this);
    } catch (error: unknown) {
      if (this._pendingWrite !== write) return;
      this._pendingWrite = null;
      this.fire('error', { error });
      completion?.reject(error);
    } finally {
      resume?.();
    }
  }

  private _resolvePluginImport(
    primaryFiles: string[],
    inputFiles: Record<string, Uint8Array | string>,
  ): Promise<MapshaperDataset> | null {
    const pluginFile = primaryFiles.find(
      (f) =>
        this._formats.getFormatForExtension(getFileExtension(f)) ||
        isKnownPluginExtension(getFileExtension(f)),
    );
    if (!pluginFile) return null;
    const ext = getFileExtension(pluginFile);
    const plugin = this._formats.getFormatForExtension(ext);
    if (!plugin) {
      throw new Error(
        `'.${ext}' import requires a registered format plugin — ` +
          `register the codec on the source formats (arrowFormatsPlugin from '@mapseekai/emap/arrow') before setData`,
      );
    }
    if (primaryFiles.length > 1) {
      throw new Error(`'.${ext}' files cannot be combined with other files in one import`);
    }
    const content = inputFiles[pluginFile];
    if (typeof content === 'string') {
      throw new Error(`'.${ext}' import expects binary content, received a string`);
    }
    return plugin.importBinary(content, pluginFile);
  }

  private _hasSupportedExtension(filename: string): boolean {
    return (
      !!this._formats.getFormatForExtension(getFileExtension(filename)) ||
      /\.(json|geojson|topojson|zip|shp|kml|msx|parquet|geoparquet|arrow|arrows|feather|fgb)$/i.test(
        filename,
      )
    );
  }

  public getDataset(): ReadonlyMapshaperDataset | undefined {
    return this._dataset;
  }

  /** @internal */
  public async prepareReprojectDataset(
    dataset: MapshaperDataset,
    targetCrs: string,
    targetCrsMetadata?: string,
  ): Promise<MapshaperDataset> {
    if (
      dataset.info &&
      'crs_unknown' in dataset.info &&
      dataset.info.crs_unknown === true &&
      !dataset.info.crs_string
    ) {
      throw new Error(
        `TopologySource "${this.id}" requires an explicit source CRS before reprojection`,
      );
    }
    const isCurrent = this._captureRevision(dataset);
    const owner = this._managedCrs;
    const assertCurrent = () => {
      if (!isCurrent() || this._managedCrs !== owner) {
        throw new Error(`TopologySource "${this.id}" changed during reprojection`);
      }
    };
    const resolvedTargetCrs = await resolveProjectCrs(targetCrs);
    if (!resolvedTargetCrs) {
      throw new Error(`TopologySource "${this.id}" requires a target CRS for reprojection`);
    }
    const metadataCrs = targetCrsMetadata ?? normalizeProjectCrsMetadata(targetCrs);
    // GeoParquet carries a serializable CRS label in `crs_string`, while
    // Mapshaper's `-proj` reads the source CRS from this runtime object.
    // Imported Shapefiles already have `info.crs` or `info.prj`; only fill
    // the missing operational representation here.
    let input = dataset;
    if (!dataset.info?.crs && dataset.info?.crs_string) {
      input = {
        ...dataset,
        info: {
          ...dataset.info,
          crs: parseMapshaperCrs(await resolveProjectCrs(dataset.info.crs_string)),
        },
      };
    }
    assertCurrent();
    let result = await this._adapter.prepareReprojectDataset?.(
      input,
      resolvedTargetCrs,
      assertCurrent,
    );
    if (!result) {
      const working = this._adapter.copyDataset(input);
      working.info = { ...working.info };
      working.arcs?.setRetainedInterval?.(0);
      result = await this._adapter.runOnDatasetParsed(
        [{ name: 'proj', options: { crs: resolvedTargetCrs } }],
        working,
      );
    }
    assertCurrent();
    if (result.info) {
      delete result.info.crs_string;
      delete result.info.prj;
      delete result.info.wkt1;
    }
    setDatasetCrsMetadata(result, metadataCrs);
    return result;
  }

  /** @internal */
  public async prepareReproject(
    targetCrs: string,
    targetCrsMetadata?: string,
  ): Promise<MapshaperDataset> {
    if (!this._dataset) {
      throw new Error(`TopologySource "${this.id}" has no dataset to reproject`);
    }
    return this.prepareReprojectDataset(this._dataset, targetCrs, targetCrsMetadata);
  }

  /**
   * Canonical CRS identifier for the loaded dataset (`EPSG:NNNN` or a
   * passthrough label). Heuristics live in {@link resolveDatasetCRS} so the
   * resolution can be unit-tested independently of TopologySource.
   */
  public getCRS(): string {
    return resolveDatasetCRS(this._dataset);
  }

  /**
   * Reproject a detached source in place.
   *
   * A map-managed source can only be reprojected to the map's current CRS.
   * Use `map.reproject()` to change the CRS of a registered source.
   */
  public async reproject(targetCrs: string, targetCrsMetadata?: string): Promise<void> {
    const resume = suspendSourcePreviews([this]);
    try {
      const managedCrsProvider = this._managedCrs;
      const managedCrs = managedCrsProvider?.();
      const isCurrent = this._captureRevision();
      let resolvedManaged: string | undefined;
      if (managedCrs) {
        const [resolvedTarget, managed] = await Promise.all([
          resolveProjectCrs(targetCrs),
          resolveProjectCrs(managedCrs),
        ]);
        if (resolvedTarget !== managed) {
          throw new Error(
            `TopologySource "${this.id}" is managed by a map; use map.reproject() to change its CRS`,
          );
        }
        resolvedManaged = managed;
        targetCrs = managedCrs;
        targetCrsMetadata = normalizeProjectCrsMetadata(managedCrs) ?? managedCrs;
      }
      const prepared = await this.prepareReproject(targetCrs, targetCrsMetadata);
      if (managedCrs) {
        const currentManaged = this._managedCrs?.();
        if (!currentManaged || (await resolveProjectCrs(currentManaged)) !== resolvedManaged) {
          throw new Error(`Map CRS changed during reprojection of source "${this.id}"`);
        }
      }
      if (!isCurrent() || this._managedCrs !== managedCrsProvider) {
        throw new Error(`TopologySource "${this.id}" changed during reprojection`);
      }
      await this.replaceDataset(prepared);
    } finally {
      resume();
    }
  }

  getExtent(): Bounds {
    if (!this._dataset) return new Bounds();
    const info = this._adapter.getDatasetBounds(this._dataset);
    return new Bounds(info.xmin, info.ymin, info.xmax, info.ymax);
  }

  getArcs(): ReadonlyArcCollection | undefined {
    return this._dataset?.arcs;
  }

  /**
   * Returns the DisplayArcs wrapper for LOD support.
   * Pass a positive pixel tolerance to getScaledArcs() to request display LOD.
   * @internal
   */
  getDisplayArcs(): DisplayArcs | null {
    return this._displayArcs;
  }

  /**
   * Mark the cached LOD copy stale; the next `getScaledArcs()` call inside
   * the renderer will rebuild it lazily. Cheap (O(1)) so per-frame edit
   * sessions can call this on every step without paying the rebuild cost
   * until the user actually zooms out far enough to need the filtered copy.
   * @internal
   */
  markDisplayArcsDirty(): void {
    this._displayArcs?.markDirty();
  }

  /**
   * Replace DisplayArcs so the next LOD request uses the current dataset.
   * Original arcs remain usable until preparation publishes a display event.
   * Per-frame in-place edits should prefer {@link markDisplayArcsDirty}.
   * @internal
   */
  refreshDisplayArcs(): void {
    this._displayArcs?.dispose();
    this._displayArcs = null;
    if (this._dataset?.arcs) {
      const display = new DisplayArcs(
        this._dataset.arcs,
        displayLod,
        () => {
          if (this._displayArcs === display) this.fire('display');
        },
        (error) => {
          if (this._displayArcs === display) this.fire('error', { error });
        },
      );
      this._displayArcs = display;
    }
    this._displayArcsRevision = this._dataset?.editVersion;
  }

  /**
   * Swap the active dataset. Used by dataset-replace commands (clip / erase /
   * dissolve / …) and by reproject. Rebuilds the LOD copy and notifies
   * listeners with the `data` event.
   * @internal
   */
  public setDataset(dataset: MapshaperDataset, notify = true): void {
    const resume = suspendSourcePreviews([this]);
    try {
      if (dataset === this._dataset) bumpEditVersion(dataset);
      ensureLayerIds(dataset.layers);
      for (const layer of dataset.layers) bindLayerFields(layer);
      const keepDisplay =
        !notify &&
        dataset !== this._dataset &&
        dataset.layers === this._dataset?.layers &&
        dataset.arcs !== undefined &&
        this._displayArcs?.getArcs() === dataset.arcs &&
        this._displayArcsRevision === dataset.editVersion;
      this._dataset = dataset;
      if (!keepDisplay) this.refreshDisplayArcs();
      this._displayArcsRevision = dataset.editVersion;
      this._captureSimplifyFloor();
      if (notify) {
        this.fire('data', { reason: 'replace' });
      }
    } finally {
      resume();
    }
  }

  /**
   * Serialize the current dataset to one browser `Blob`.
   *
   * Mapshaper handles `geojson`, `topojson`, `shapefile`, and `msx`.
   * To export `geoparquet` or `geoarrow`, use `@mapseekai/emap/arrow`.
   * For a standalone source, call `registerArrowFormats(formats)` and pass
   * that registry to the constructor as `{ formats }`. An attached source uses
   * `map.formats`. Mount `arrowFormatsPlugin` on that map or call
   * `registerArrowFormats(map.formats)`.
   * See the {@link https://github.com/mapseekai/emap#arrow-and-geoparquet | Arrow setup example}.
   *
   * Register a FlatGeobuf plugin before exporting `flatgeobuf`.
   * Multi-file shapefile output is packed into one ZIP Blob using fflate.
   * TopoJSON preserves coordinates by default; `quantization: true` opts
   * into a smaller but lossy automatic coordinate grid.
   *
   * The bundled Mapshaper saves custom projection frames in MSX, including
   * frames added at runtime. For a mixed CRS from an older distribution,
   * native geometry exports keep the existing coordinates and MSX keeps the
   * producer's CRS label. To preserve its custom frames through MSX or expose
   * them to a format plugin, supply the adapter's `cloneProjectionForExport`
   * hook and rebuild the frames with the bundled Mapshaper.
   */
  public async export(options: ExportOptions): Promise<Blob> {
    const source = this._dataset;
    if (!source) {
      throw new Error('TopologySource has no dataset to export');
    }

    const { format } = options;
    const pluginHandler = this._formats.getExportHandler(format);
    if (!pluginHandler && (format === 'geoparquet' || format === 'geoarrow')) {
      throw new Error(
        `'${format}' export requires the emap Arrow module — ` +
          `mount arrowFormatsPlugin from '@mapseekai/emap/arrow' or register the codec on the source formats before export`,
      );
    }
    if (!pluginHandler && format === 'flatgeobuf') {
      throw new Error(
        "'flatgeobuf' export requires a registered FlatGeobuf format plugin — " +
          'register the codec on the source formats before export',
      );
    }

    const adapter = this._adapter;
    const resume = suspendSourcePreviews([this]);
    let snapshot: MapshaperDataset;
    try {
      snapshot = snapshotDatasetForExport(
        source,
        adapter,
        !pluginHandler && (format === 'shapefile' || format === 'dbf'),
        pluginHandler ? undefined : format,
      );
    } finally {
      resume();
    }
    if (pluginHandler) {
      (source as DatasetWithExportSnapshotCache)[transferExportSnapshotCache]?.(snapshot);
      const files = await pluginHandler(snapshot, options);
      return this._filesToBlob(files, format);
    }
    if (format === 'msx') {
      // Compact orphan arcs in the snapshot so history retains its live arc IDs.
      adapter.cleanArcReferences(snapshot);
      const files = await adapter.exportPackedDatasets([snapshot], { compact: true });
      return this._filesToBlob(files, format);
    }
    const files = adapter.exportFileContent(snapshot, {
      format,
      ...(format === 'topojson' ? { no_quantization: options.quantization !== true } : {}),
    });
    return this._filesToBlob(files, format);
  }

  private _filesToBlob(
    files: Array<{ filename: string; content: string | Uint8Array | ArrayBuffer }>,
    format: ExportFormat,
  ): Blob {
    if (files.length === 0) {
      throw new Error(`mapshaper produced no output for format=${format}`);
    }

    if (format === 'shapefile') {
      const zipInput: Record<string, Uint8Array> = {};
      for (const f of files) {
        zipInput[f.filename] = toUint8Array(f.content);
      }
      const zipped = zipSync(zipInput);
      return new Blob([toBlobPart(zipped)], { type: EXPORT_MIME.shapefile });
    }

    return new Blob([toBlobPart(files[0].content)], {
      type: this._formats.getMimeType(format) ?? EXPORT_MIME[format] ?? 'application/octet-stream',
    });
  }

  /**
   * The dataset's layers, or `[]` before the first successful import.
   * Each layer has a stable UUID in `id` and an optional display `name`.
   */
  getLayers(): readonly ReadonlyMapshaperLayer[] {
    return this._dataset?.layers || [];
  }

  private _extractZip(data: Uint8Array): Promise<Record<string, Uint8Array | string>> {
    return extractShapefileArchive(data, resolveShapefilePrj, this._options.zipLimits);
  }
}
