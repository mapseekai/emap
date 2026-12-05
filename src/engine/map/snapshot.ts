import { suspendSourcePreviews } from '../../domain/edit/edit-previews';
import {
  getDefaultMapshaperAdapter,
  snapshotDatasetForExport,
} from '../../integrations/mapshaper/adapter';
import type { MutableTopologySource } from '../../domain/source/source';
import type { MapshaperDataset } from '../../shared/types/mapshaper-types';

/** Options for `Emap.exportSnapshot`. */
export interface ExportSnapshotOptions {
  /**
   * Bake simplification thresholds and gzip-compress arc buffers
   * (mapshaper's `compact` flag). Default `true` — matches mapshaper CLI's
   * on-disk snapshot.
   */
  compact?: boolean;
}

/** Options for `Emap.loadSnapshot`. */
export interface LoadSnapshotOptions {
  /**
   * Prepended to every restored source ID — useful when loading a snapshot
   * alongside existing sources to namespace them apart. Applies to both
   * IDs read from the snapshot's `emap` metadata and fallback IDs.
   */
  idPrefix?: string;
  /**
   * When a restored ID collides with an already-registered source:
   * - `true` (default) — the existing source is replaced once every dataset is ready.
   * - `false` — the promise rejects without registering anything new.
   *
   * Failed preparation preserves the current sources, selection, and edit history.
   * A successful restore clears selection and edit history once for the entire snapshot.
   */
  replace?: boolean;
  /**
   * Used when the snapshot has no `emap` metadata (e.g. a vanilla mapshaper
   * `.msx` file). One ID per restored dataset, in order. If the array is
   * shorter than the dataset count, the tail falls back to `snapshot-<i>`.
   */
  defaultIds?: string[];
}

export interface UnpackedSnapshot {
  datasets: MapshaperDataset[];
  resolvedIds: string[];
}

interface SnapshotSourceMetadata {
  id: string;
  layerIds?: (string | null)[];
}

export async function exportSnapshotFromSources(
  sources: ReadonlyMap<string, MutableTopologySource>,
  opts: ExportSnapshotOptions = {},
): Promise<Blob> {
  const compact = opts.compact !== false;
  const adapter = getDefaultMapshaperAdapter();
  const sourceMetadata: SnapshotSourceMetadata[] = [];
  const datasets: MapshaperDataset[] = [];
  const resume = suspendSourcePreviews(sources.values());
  try {
    for (const [id, source] of sources) {
      if (source.type !== 'topology') continue;
      const dataset = source.getDataset();
      if (!dataset) continue;
      const snapshot = snapshotDatasetForExport(dataset, adapter, false, 'msx');
      const interval = dataset.arcs?.getRetainedInterval?.();
      if (interval !== undefined) snapshot.arcs?.setRetainedInterval?.(interval);
      const layerIds = snapshot.layers.map((layer) =>
        typeof layer.id === 'string' ? layer.id : null,
      );
      sourceMetadata.push(layerIds.some((id) => id !== null) ? { id, layerIds } : { id });
      datasets.push(snapshot);
    }
  } finally {
    resume();
  }

  const obj = await adapter.exportDatasetsToPack(datasets, { compact });
  obj.emap = {
    version: 1,
    sources: sourceMetadata,
  };
  const bytes = adapter.pack(obj);
  return new Blob([bytes as BlobPart], { type: 'application/octet-stream' });
}

export async function unpackSnapshot(
  input: Blob | Uint8Array | ArrayBuffer,
  opts: LoadSnapshotOptions = {},
): Promise<UnpackedSnapshot> {
  const bytes = await toSnapshotBytes(input);
  if (!looksLikeMsxBytes(bytes)) {
    throw new Error(
      'loadSnapshot: input does not look like a mapshaper .msx snapshot ' +
        '(expected msgpack map marker as the first byte)',
    );
  }

  const obj = await getDefaultMapshaperAdapter().unpackSessionData(bytes);
  const datasets = (obj.datasets ?? []) as MapshaperDataset[];
  const meta = obj.emap as
    | { version?: number; sources?: Array<{ id?: string; layerIds?: unknown }> }
    | undefined;
  if (meta?.version === 1) {
    const sources = meta.sources;
    if (
      !Array.isArray(sources) ||
      sources.length !== datasets.length ||
      datasets.some((_, i) => typeof sources[i]?.id !== 'string')
    ) {
      throw new Error('loadSnapshot: version 1 metadata must declare one source ID per dataset');
    }
    const layerIds = datasets.map(({ layers }, i) => {
      const ids = sources[i].layerIds;
      if (ids !== undefined && !isSnapshotLayerIds(ids, layers.length)) {
        throw new Error('loadSnapshot: layer IDs must declare one string or null per layer');
      }
      return ids;
    });
    datasets.forEach(({ layers }, i) => {
      layerIds[i]?.forEach((id, j) => {
        if (id !== null) layers[j].id = id;
      });
    });
  }
  const prefix = opts.idPrefix ?? '';
  const defaults = opts.defaultIds ?? [];
  const resolvedIds = datasets.map((_, i) => {
    const stored = meta?.sources?.[i]?.id;
    const fallback = defaults[i] ?? `snapshot-${i}`;
    return prefix + (typeof stored === 'string' ? stored : fallback);
  });

  return { datasets, resolvedIds };
}

function isSnapshotLayerIds(value: unknown, layerCount: number): value is (string | null)[] {
  if (!Array.isArray(value) || value.length !== layerCount) return false;
  for (const id of value) {
    if (id !== null && typeof id !== 'string') return false;
  }
  return true;
}

async function toSnapshotBytes(input: Blob | Uint8Array | ArrayBuffer): Promise<Uint8Array> {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (typeof Blob !== 'undefined' && input instanceof Blob) {
    return new Uint8Array(await input.arrayBuffer());
  }
  throw new Error('loadSnapshot: input must be Blob, Uint8Array, or ArrayBuffer');
}

function looksLikeMsxBytes(bytes: Uint8Array): boolean {
  if (!bytes || bytes.length === 0) return false;
  const b = bytes[0];
  return (
    (b >= 0x80 && b <= 0x8f) || // fixmap
    b === 0xde || // map16
    b === 0xdf // map32
  );
}
