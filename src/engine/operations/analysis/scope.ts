import type { ComputeService } from '../../../domain/compute/contract';
import type { DataAdapters } from '../../../domain/data/adapters';
import type { VectorDataset } from '../../../domain/data/dataset';
import type { SnapshotRef, SourceLayerRef } from '../../../domain/data/references';
import type {
  OperationPlan,
  OperationResources,
  OutputPolicy,
} from '../../../domain/operations/contract';
import { EmapError } from '../../../shared/emap-error';
import { type MutationCoordinator, requireEditable } from '../../editing/mutation';
import type { AccessPolicy, Caller } from '../../workspace/access';
import { type Catalog, type CatalogState, conflict, snapshotRef } from '../../workspace/catalog';
import type { SourceReaders } from '../../workspace/import/decode';
import type { LocatedLayer } from '../../workspace/layers';

export interface AnalysisHost {
  readonly readers: SourceReaders;
  readonly worker: boolean;
  readonly catalog: Catalog;
  readonly access: AccessPolicy;
  readonly adapters: DataAdapters;
  readonly mutation: MutationCoordinator;
  readonly compute: ComputeService;
}

interface OutputReference {
  readonly layer: SourceLayerRef;
  readonly snapshot: SnapshotRef;
}

export interface AnalysisContext extends AnalysisHost {
  readonly caller: Caller;
  readonly results: Map<string, OutputReference>;
}

export function invalid(message: string): never {
  throw new EmapError('INVALID_INPUT', message);
}

export function object(value: unknown, keys?: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    invalid('Expected an options object');
  if (keys && Object.keys(value).some((key) => !keys.includes(key)))
    invalid('Unexpected operation parameter');
  return value as Record<string, unknown>;
}

export function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) invalid('Expected a nonempty identifier');
  return value;
}

export function reference(value: unknown): SourceLayerRef {
  const ref = object(value);
  return { sourceId: text(ref.sourceId), dataLayerId: text(ref.dataLayerId) };
}

export function resolve(context: AnalysisContext, value: unknown): LocatedLayer {
  const ref = reference(value);
  context.caller.assertRead(ref.sourceId);
  const state = context.catalog.state;
  const record = state.sources.get(ref.sourceId);
  if (!record) throw new EmapError('NOT_FOUND', 'Source is unavailable');
  if (record.snapshot.type !== 'vector' && record.snapshot.type !== 'table')
    throw new EmapError('READ_ONLY_DATASET', 'Expected a vector or table source');
  if (record.resources && (!record.resources.complete || !record.resources.available))
    throw new EmapError('RESOURCE_UNAVAILABLE', 'Materialize this source before analysis');
  return state.layers.exact(ref.sourceId, ref.dataLayerId);
}

export function current(state: CatalogState, ref: SnapshotRef) {
  const value = state.datasets.get(ref.datasetId);
  return value?.generation === ref.generation && value.revision === ref.revision;
}

export function revision(state: CatalogState, id: string): SnapshotRef {
  const slot = state.datasets.get(id);
  if (!slot) conflict();
  return snapshotRef(slot);
}

export function owners(dataset: VectorDataset): string[] {
  return [...new Set(dataset.layers.map((layer) => layer.sourceId))];
}

function valueBytes(value: unknown): number {
  if (typeof value === 'string') return value.length * 3 + 8;
  if (!value || typeof value !== 'object') return typeof value === 'bigint' ? 160 : 16;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value.byteLength;
  if (value instanceof Date) return 128;
  let bytes = 24;
  for (const [name, child] of Object.entries(value))
    bytes += name.length * 3 + 12 + valueBytes(child);
  return bytes;
}

function estimate(dataset: VectorDataset) {
  let size = 0;
  const include = (value: object | undefined | null) => {
    if (value)
      for (const member of Object.values(value))
        if (ArrayBuffer.isView(member)) size += member.byteLength;
  };
  include(dataset.arcs);
  for (const layer of dataset.layers) {
    include(layer.shapes);
    size += valueBytes(layer.fields) + valueBytes(layer.metadata);
    for (let row = 0; row < layer.featureIds.length; row++) {
      size += valueBytes(layer.featureIds[row]);
      if (layer.data) size += valueBytes(layer.data.getRecordAt(row));
    }
  }
  return size;
}

export function exportTarget(ctx: AnalysisContext, resource: string) {
  const split = text(resource).indexOf('/');
  if (split < 1) invalid('Expected connectionId/resourceId');
  const connectionId = text(resource.slice(0, split));
  const resourceId = text(resource.slice(split + 1));
  const pool = ctx.readers.connections;
  if (!pool)
    throw new EmapError('CAPABILITY_UNAVAILABLE', 'A registered write connection is required');
  return { pool, connectionId, resourceId };
}

export function resources(
  context: AnalysisContext,
  inputs: readonly LocatedLayer[],
  output: OutputPolicy,
  temporary?: VectorDataset,
  updateLayer?: LocatedLayer,
): OperationResources {
  const state = context.catalog.state;
  const readIds = new Set(inputs.map(({ layer }) => layer.sourceId));
  const datasets = new Set(inputs.map(({ dataset }) => dataset));
  const reads = [...datasets].map((dataset) => dataset.id);
  let targetResource: string | undefined;
  let connectionGeneration: string | undefined;
  let writeSourceIds: string[] = [];
  const writes: string[] = [];
  switch (output.mode) {
    case 'create':
      if (output.name !== undefined) text(output.name);
      writes.push('workspace:directory');
      break;
    case 'append':
    case 'replace':
    case 'update': {
      const { dataset, layer } = resolve(context, output.target);
      if (output.mode === 'update' && updateLayer?.layer !== layer)
        throw new EmapError(
          'CAPABILITY_UNAVAILABLE',
          'Update requires an identity-preserving transform of the target selection',
        );
      targetResource = dataset.id;
      writeSourceIds = owners(dataset);
      requireEditable(state, context.caller, writeSourceIds);
      datasets.add(dataset);
      break;
    }
    case 'return':
    case 'preview':
      break;
    case 'export': {
      if (!inputs.length || temporary)
        throw new EmapError('CAPABILITY_UNAVAILABLE', 'Export requires a workspace input');
      const destination = exportTarget(context, output.resource);
      targetResource =
        'external:' + JSON.stringify([destination.connectionId, destination.resourceId]);
      connectionGeneration = destination.pool.writeGeneration(destination.connectionId);
      break;
    }
    default:
      invalid('Unknown output mode');
  }
  for (const id of writeSourceIds) readIds.add(id);
  const snapshots = [...datasets].map((dataset) => revision(state, dataset.id));
  const bytes = [...datasets].reduce(
    (sum, dataset) => sum + estimate(dataset),
    temporary ? estimate(temporary) : 0,
  );
  return {
    sourceIds: [...readIds],
    writeSourceIds,
    reads,
    writes,
    snapshots,
    targetResource,
    connectionGeneration,
    bytes: bytes * 2,
    precision: 'float64',
    targetKind: 'vector',
    topology: 'rebuild',
    location: 'main',
  };
}

export async function authorize(
  context: AnalysisContext,
  plan: OperationPlan,
  signal: AbortSignal,
) {
  const { caller, catalog } = context;
  for (const effect of plan.effects) {
    const ids = effect === 'edit' ? plan.writeSourceIds : plan.sourceIds;
    if (effect === 'edit') requireEditable(catalog.state, caller, ids ?? []);
    if (!(await caller.allows(effect, ids, plan.id))) return false;
    signal.throwIfAborted();
  }
  return true;
}

export function fresh(ctx: AnalysisContext, plan: OperationPlan) {
  const state = ctx.catalog.state;
  if (plan.output.mode === 'export' && plan.connectionGeneration !== undefined) {
    const { pool, connectionId } = exportTarget(ctx, plan.output.resource);
    if (pool.writeGeneration(connectionId) !== plan.connectionGeneration) return false;
  }
  return (
    (plan.snapshots ?? []).every((ref) => current(state, ref)) &&
    (plan.sourceIds ?? []).every((id) => {
      const source = state.sources.get(id);
      return (
        !!source && (!source.resources || (source.resources.available && source.resources.complete))
      );
    })
  );
}

export async function withLease<T>(
  ctx: AnalysisContext,
  plan: OperationPlan,
  work: (base: CatalogState) => Promise<T>,
) {
  const lease = ctx.catalog.pin(plan.sourceIds ?? [], plan.id, 'task');
  try {
    if (!fresh(ctx, plan)) conflict();
    return await work(lease.value);
  } finally {
    lease.release();
  }
}
