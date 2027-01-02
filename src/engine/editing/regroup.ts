import type { DataAdapters } from '../../domain/data/adapters';
import type { VectorDataset, DataLayer } from '../../domain/data/dataset';
import type { SourceLayerRef } from '../../domain/data/references';
import { combineLayers, extractVectorLayers } from '../../domain/data/regroup';
import { validateVectorDataset } from '../../domain/data/validate';
import { equalsCRS, parseCRS, type CRS } from '../../domain/geo/crs/crs';
import { EmapError } from '../../shared/emap-error';
import { buildVectorDataset, type StagedVector } from '../data/vector';
import type { CatalogState, DatasetWrite } from '../workspace/catalog';

export interface RegroupOptions {
  readonly sources: readonly string[];
  readonly target: 'new' | { readonly source: string };
  readonly crs?: CRS;
}

export interface MergeOptions {
  readonly layers: readonly SourceLayerRef[];
  readonly id: string;
  readonly name?: string;
}

export interface RegroupPlan {
  readonly datasets: ReadonlyMap<string, DatasetWrite | undefined>;
  readonly sourceIds: readonly string[];
}

function sourceOwner(state: CatalogState, id: string): VectorDataset {
  const owner = state.sources.get(id);
  const entry = state.layers.list(id);
  if (!owner || !entry.length)
    throw new EmapError('NOT_FOUND', 'Expected an existing native source');
  if (owner.resources && (!owner.resources.available || !owner.resources.complete))
    throw new EmapError('RESOURCE_UNAVAILABLE', 'Regroup requires a complete source');
  return entry[0].dataset;
}

function checkOwners(state: CatalogState, owners: Set<string>, layers: readonly DataLayer[]): void {
  for (const layer of layers) {
    if (owners.has(layer.sourceId)) continue;
    sourceOwner(state, layer.sourceId);
    owners.add(layer.sourceId);
  }
}

function requireSameCRS(a: CRS | undefined, b: CRS | undefined) {
  if (!a || !b || a.type === 'unknown' || b.type === 'unknown')
    throw new EmapError('CRS_REQUIRED', 'Regroup requires known spatial definitions');
  if (!equalsCRS(a, b))
    throw new EmapError(
      'CRS_CONFLICT',
      'Regroup requires a common CRS. Reproject affected sources in an authorized operation first',
    );
}

function spatial(layers: readonly DataLayer[]): boolean {
  return layers.some((layer) => layer.geometry_type !== 'table');
}

function paths(layers: readonly DataLayer[]): boolean {
  return layers.some(
    (layer) =>
      (layer.geometry_type === 'polyline' || layer.geometry_type === 'polygon') &&
      layer.shapes.arcIds.length > 0,
  );
}

export async function prepareRegroup(
  base: CatalogState,
  input: RegroupOptions,
  signal?: AbortSignal,
  adapters?: DataAdapters,
): Promise<RegroupPlan> {
  signal?.throwIfAborted();
  const moving = new Set(input.sources);
  if (!moving.size || moving.size !== input.sources.length)
    throw new EmapError('INVALID_INPUT', 'Expected distinct complete source identifiers');
  const target = input.target === 'new' ? undefined : sourceOwner(base, input.target.source);
  const inputs = new Set<VectorDataset>();
  for (const id of moving) inputs.add(sourceOwner(base, id));
  const first = inputs.values().next().value;
  if (!first) throw new EmapError('INVALID_INPUT', 'Missing regroup inputs');
  const crs = input.crs
    ? parseCRS(input.crs)
    : (target?.info.crs ?? [...inputs].find((item) => spatial(item.layers))?.info.crs);
  if (target && input.crs) requireSameCRS(target.info.crs, crs);
  const affected = new Set(moving);
  const datasets = new Map<string, DatasetWrite | undefined>();
  const staged: StagedVector[] = [];
  for (const original of inputs) {
    signal?.throwIfAborted();
    if (target === original) continue;
    const incoming = original.layers.filter((layer) => moving.has(layer.sourceId));
    const remaining = original.layers.filter((layer) => !moving.has(layer.sourceId));
    if (spatial(incoming)) requireSameCRS(original.info.crs, crs);
    if (!remaining.length) datasets.set(original.id, undefined);
    else if (paths(incoming)) {
      checkOwners(base, affected, remaining);
      const compact = extractVectorLayers(original, remaining);
      validateVectorDataset(compact);
      datasets.set(original.id, { dataset: compact, changed: ['topology', 'geometry'] });
    } else
      datasets.set(original.id, {
        dataset: { ...original, layers: remaining },
        changed: ['metadata'],
      });
    const moved = extractVectorLayers(original, incoming);
    staged.push({ layers: moved.layers, arcs: moved.arcs, crs });
  }
  if (target && !staged.length) {
    if (!paths(target.layers)) return { datasets, sourceIds: [] };
    checkOwners(base, affected, target.layers);
    staged.push({ layers: target.layers, arcs: target.arcs, crs });
  }
  const topology = staged.some((item) => paths(item.layers));
  if (target && topology) checkOwners(base, affected, target.layers);
  const candidate = await buildVectorDataset({
    adapters,
    id: target?.id ?? crypto.randomUUID(),
    name: target?.name ?? staged[0].layers[0].name,
    info: target?.info ?? { crs },
    previous: target && staged[0].layers !== target.layers ? target : undefined,
    staged,
    signal,
  });
  signal?.throwIfAborted();
  datasets.set(candidate.id, {
    dataset: candidate,
    isDefault: target ? base.datasets.get(target.id)?.isDefault : false,
    changed: topology ? ['topology', 'geometry'] : ['metadata'],
  });
  return { datasets, sourceIds: [...affected] };
}

export async function prepareMerge(
  base: CatalogState,
  input: MergeOptions,
  signal?: AbortSignal,
  adapters?: DataAdapters,
): Promise<VectorDataset> {
  signal?.throwIfAborted();
  if (!input.id?.trim() || base.sources.has(input.id) || input.layers.length < 2)
    throw new EmapError('INVALID_INPUT', 'Expected new output identity and at least two layers');
  const ids = new Set<string>();
  const selected: DataLayer[] = [];
  const batches = new Map<VectorDataset, DataLayer[]>();
  let crs: CRS | undefined;
  for (const ref of input.layers) {
    signal?.throwIfAborted();
    const dataset = sourceOwner(base, ref.sourceId);
    const { layer } = base.layers.exact(ref.sourceId, ref.dataLayerId);
    if (ids.has(layer.id)) throw new EmapError('INVALID_INPUT', 'Repeated merge input layer');
    if (
      layer.layout !== 'XY' ||
      (selected.length && selected[0].geometry_type !== layer.geometry_type)
    )
      throw new EmapError('INVALID_INPUT', 'Merge geometry categories or layouts differ');
    ids.add(layer.id);
    selected.push(layer);
    if (layer.geometry_type !== 'table') {
      crs ??= dataset.info.crs;
      requireSameCRS(crs, dataset.info.crs);
    }
    const group = batches.get(dataset);
    if (group) group.push(layer);
    else batches.set(dataset, [layer]);
  }
  const staged: StagedVector[] = [];
  for (const [dataset, layers] of batches) {
    const extracted = extractVectorLayers(dataset, layers);
    staged.push({ layers: extracted.layers, arcs: extracted.arcs, crs });
  }
  const name = input.name ?? input.id;
  const combined = await buildVectorDataset({
    adapters,
    id: crypto.randomUUID(),
    name,
    info: { crs },
    staged,
    signal,
  });
  const lookup = new Map(combined.layers.map((layer) => [layer.id, layer]));
  const ordered: DataLayer[] = [];
  for (const item of selected) {
    const layer = lookup.get(item.id);
    if (!layer) throw new RangeError('Missing merge input');
    ordered.push(layer);
  }
  const merged = combineLayers(
    { ...combined, layers: ordered },
    { sourceId: input.id, layerId: crypto.randomUUID(), name },
  );
  const result = { ...combined, layers: [merged] };
  validateVectorDataset(result);
  signal?.throwIfAborted();
  return result;
}
