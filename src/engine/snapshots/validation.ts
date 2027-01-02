import { parseCRS, equalsCRS } from '../../domain/geo/crs/crs';
import type {
  SourceSnapshot,
  WorkspaceSnapshot,
  RasterSnapshotMetadata,
} from '../../domain/snapshots/workspace';
import type { ResourceLocator } from '../../domain/source/config';
import { EmapError } from '../../shared/emap-error';

export function invalid(reason: string): never {
  throw new EmapError('INVALID_INPUT', reason);
}

/** Check before serializing: JSON.stringify silently drops functions and converts NaN to null. */
export function portable(
  value: unknown,
  ancestors = new Set<object>(),
  lineageRefs?: ReadonlySet<object>,
): asserts value is import('../../domain/snapshots/workspace').JsonData {
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (typeof value === 'string') {
    if (/^[a-z]+:\/\//i.test(value)) {
      const url = new URL(value);
      if (url.username || url.password || url.search || url.hash)
        invalid('External URL needs a stable reference');
    }
    if (/^(blob:|data:)/i.test(value)) invalid('Temporary asset URL');
    return;
  }
  if (!value || typeof value !== 'object' || ancestors.has(value)) invalid('Non-portable value');
  if (
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) !== Object.prototype &&
    Object.getPrototypeOf(value) !== null
  ) {
    invalid('Non-portable object');
  }
  ancestors.add(value);
  for (const [key, item] of Object.entries(value)) {
    if (key === 'datasetId' && lineageRefs?.has(value)) continue;
    if (
      /^(password|secret|token|authorization|accessToken|apiKey|cookie|session|signedUrl|credentials|authorized|instanceId|worker|history|selection|layerIds|datasetId)$/i.test(
        key,
      )
    ) {
      invalid(`Runtime or credential field ${key} is not portable`);
    }
    portable(item, ancestors, lineageRefs);
  }
  ancestors.delete(value);
}

function unique<T extends { readonly id: string }>(values: readonly T[]) {
  const index = new Map<string, T>();
  for (const value of values) {
    if (!value.id?.trim() || index.has(value.id)) invalid(`Invalid or repeated ID ${value.id}`);
    index.set(value.id, value);
  }
  return index;
}

function validateLocators(locators: readonly ResourceLocator[]) {
  if (
    !Array.isArray(locators) ||
    !locators.every(
      (locator: ResourceLocator) =>
        locator &&
        typeof locator.connectionId === 'string' &&
        locator.connectionId.trim() &&
        typeof locator.resourceId === 'string' &&
        locator.resourceId.trim() &&
        (locator.mode === 'linked' || locator.mode === 'cached') &&
        (locator.externalRevision === undefined || typeof locator.externalRevision === 'string'),
    )
  )
    invalid('Invalid resource locator');
}

function sourceConfig(source: SourceSnapshot) {
  if (
    !source.name?.trim() ||
    !['vector', 'table', 'raster', 'image', 'vector-tile', 'raster-tile'].includes(source.type)
  ) {
    invalid(`Invalid source ${source.id}`);
  }
  const { config, origin } = source;
  if (origin !== undefined) {
    if (
      !origin ||
      typeof origin.format !== 'string' ||
      !origin.format.trim() ||
      typeof origin.time !== 'string' ||
      !Number.isFinite(Date.parse(origin.time)) ||
      (origin.files !== undefined &&
        (!Array.isArray(origin.files) ||
          origin.files.some((name) => typeof name !== 'string' || !name || /[\\/]/.test(name))))
    )
      invalid('Invalid source origin');
    validateLocators(origin.resources);
  }
  if ('data' in config || 'input' in config || 'layers' in config)
    invalid('Source contains runtime data');
  if (config.crs) parseCRS(config.crs);
  if (config.resources) {
    if (!config.resources.length) invalid('Empty resource selection');
    if (source.type === 'raster' && config.resources.length !== 1)
      invalid('Expected one raster resource');
    validateLocators(config.resources);
  }
  if (source.type === 'vector-tile' || source.type === 'raster-tile') {
    if (!config.tiles?.length && !config.resources?.length) invalid('Missing tile locator');
  }
}

function checkRaster(metadata: RasterSnapshotMetadata) {
  parseCRS(metadata.crs);
  if (
    !Number.isSafeInteger(metadata.width) ||
    !Number.isSafeInteger(metadata.height) ||
    metadata.width <= 0 ||
    metadata.height <= 0 ||
    !metadata.bands.length
  )
    invalid('Invalid raster grid');
  for (const band of metadata.bands) {
    const marker = band.noData;
    if (!marker || !['unset', 'finite', 'nan'].includes(marker.kind))
      invalid('Invalid band NoData tag');
    if (marker.kind === 'finite' && !Number.isFinite(marker.value))
      invalid('Non-finite band NoData');
    if (
      band.mask !== undefined &&
      (!Number.isInteger(band.mask) || band.mask < 0 || band.mask >= metadata.bands.length)
    ) {
      invalid('Invalid mask reference');
    }
    const stats = band.statistics;
    if (
      stats !== undefined &&
      (!stats ||
        ![stats.min, stats.p02, stats.p98, stats.max].every(Number.isFinite) ||
        stats.min > stats.max ||
        stats.p02 > stats.p98 ||
        !Number.isSafeInteger(stats.count) ||
        stats.count < 0 ||
        typeof stats.approximate !== 'boolean')
    )
      invalid('Invalid band statistics');
  }
}

export function validateWorkspaceSnapshot(snapshot: WorkspaceSnapshot) {
  if (snapshot.version !== 2)
    throw new EmapError('UNSUPPORTED_VERSION', 'Unsupported workspace manifest');
  if ('layers' in snapshot || 'maps' in snapshot || 'camera' in snapshot)
    invalid('Workspace contains presentation state');
  if (snapshot.extensions !== undefined) portable(snapshot.extensions);
  const references = new Set<object>();
  for (const source of snapshot.sources) {
    for (const step of source.lineage ?? []) {
      for (const input of step.inputs) {
        const ref = input.snapshot;
        if (
          typeof ref?.datasetId !== 'string' ||
          !ref.datasetId.trim() ||
          typeof ref.generation !== 'string' ||
          !ref.generation.trim() ||
          !Number.isSafeInteger(ref.revision) ||
          ref.revision < 0
        )
          invalid('Invalid lineage snapshot');
        references.add(ref);
      }
    }
  }
  portable(snapshot, new Set(), references);
  if (snapshot.crs) parseCRS(snapshot.crs);
  const sources = unique(snapshot.sources);
  const datasets = unique(snapshot.datasets);
  unique(snapshot.connections ?? []);
  const owners = new Map<string, string>();
  const layerIds = new Set<string>();
  for (const source of sources.values()) sourceConfig(source);
  for (const dataset of datasets.values()) {
    if (dataset.kind === 'raster') {
      const source = sources.get(dataset.sourceId);
      if (
        !source ||
        dataset.id === source.id ||
        !['raster', 'image'].includes(source.type) ||
        owners.has(source.id)
      )
        invalid('Invalid raster ownership');
      owners.set(source.id, dataset.id);
      const { asset } = dataset;
      if (!asset || asset.format !== 'raster.v1') invalid('Invalid raster asset format');
      if (asset.kind === 'resource') {
        const { locator } = asset;
        const resources = source.config.resources;
        if (
          !locator ||
          locator.mode !== 'linked' ||
          resources?.length !== 1 ||
          resources[0].mode !== locator.mode ||
          resources[0].connectionId !== locator.connectionId ||
          resources[0].resourceId !== locator.resourceId ||
          resources[0].externalRevision !== locator.externalRevision ||
          !locator.externalRevision?.trim()
        )
          invalid('Raster asset does not identify the linked source revision');
      } else if (asset.kind !== 'asset') invalid('Invalid raster asset kind');
      checkRaster(dataset.metadata);
      continue;
    }
    if (dataset.kind !== 'vector' || !dataset.name.trim()) invalid('Invalid vector dataset');
    if (dataset.info.crs) parseCRS(dataset.info.crs);
    for (const layer of dataset.layers) {
      if (layerIds.has(layer.id)) invalid(`Duplicate native layer ${layer.id}`);
      layerIds.add(layer.id);
      const source = sources.get(layer.sourceId);
      if (
        !source ||
        (source.type !== 'vector' && !(source.type === 'table' && layer.geometry_type === 'table'))
      ) {
        invalid(`Missing or incompatible source ${layer.sourceId}`);
      }
      const prior = owners.get(source.id);
      if (prior && prior !== dataset.id) invalid(`Source ${source.id} spans multiple datasets`);
      owners.set(source.id, dataset.id);
      if (
        layer.idHighWaterMark !== undefined &&
        (!Number.isSafeInteger(layer.idHighWaterMark) || layer.idHighWaterMark < 0)
      ) {
        invalid('Invalid ID high water mark');
      }
    }
  }
  for (const source of sources.values()) {
    if (['vector', 'table', 'image', 'raster'].includes(source.type) && !owners.has(source.id)) {
      invalid('Missing dataset for ' + source.id);
    }
  }
  const seen: import('../../domain/geo/crs/crs').CRS[] = [];
  for (const [key, id] of Object.entries(snapshot.defaultDatasets)) {
    const dataset = datasets.get(id);
    if (
      !key.trim() ||
      dataset?.kind !== 'vector' ||
      !dataset.info.crs ||
      dataset.info.crs.type === 'unknown'
    ) {
      invalid(`Invalid default dataset ${id}`);
    }
    const crs = dataset.info.crs;
    const expected =
      typeof crs.coordinateSystem === 'string'
        ? crs.coordinateSystem
        : JSON.stringify(crs.coordinateSystem);
    if (key !== expected) invalid('Default CRS key does not identify its target');
    if (seen.some((earlier) => equalsCRS(earlier, crs))) invalid('Duplicate default CRS target');
    seen.push(crs);
  }
}
