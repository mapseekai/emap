import type { DataLayer, VectorDataset } from '../../../domain/data/dataset';
import type { SourceLayerRef } from '../../../domain/data/references';
import { registerFieldOperations } from './columns';
import { createDataTable } from '../../../domain/data/table';
import type { Change } from '../../../domain/edit/changes';
import type { SplitResult } from '../../../domain/operations/attributes';
import type { Execution, OutputPolicy } from '../../../domain/operations/contract';
import { requireEditable } from '../../editing/mutation';
import { planFieldRename } from '../../editing/attributes';
import { copyRows } from '../../editing/advanced/features';
import type { LocatedLayer } from '../../workspace/layers';
import { isolateLayer } from '../geoprocessing/layers';
import type { OperationRegistry } from '../registry';
import { publishAnalysis } from './output';
import {
  type AnalysisContext,
  invalid,
  resolve,
  revision,
  resources,
  withLease,
  text,
  object,
  owners,
} from './scope';

type Key = string | number | boolean | bigint | null;
interface FieldSelection {
  item: LocatedLayer;
  field: string;
}

const layerSchema = {
  type: 'object',
  required: ['sourceId', 'dataLayerId'],
  properties: { sourceId: { type: 'string' }, dataLayerId: { type: 'string' } },
};

function schema(properties: Record<string, unknown>, required: string) {
  return {
    type: 'object',
    required: ['layer', required],
    additionalProperties: false,
    properties: { layer: layerSchema, ...properties },
  };
}

function ref(layer: DataLayer): SourceLayerRef {
  return { sourceId: layer.sourceId, dataLayerId: layer.id };
}

function resolveField(ctx: AnalysisContext, input: Record<string, unknown>): FieldSelection {
  const item = resolve(ctx, input.layer);
  const field = text(input.field);
  if (!item.layer.fields?.some((entry) => entry.name === field)) invalid('Field does not exist');
  return { item, field };
}

function keyAt(layer: DataLayer, row: number, field: string): Key {
  const record = layer.data?.getRecordAt(row);
  if (!record || !Object.hasOwn(record, field)) return null;
  const value = record[field];
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'bigint')
    return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  invalid('Expected a scalar grouping or sorting value');
}

function compare(a: Key, b: Key, descending: boolean) {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const lower = typeof a === typeof b ? a < b : typeof a < typeof b;
  return lower !== descending ? -1 : 1;
}

function editPlan(
  ctx: AnalysisContext,
  item: LocatedLayer,
  output: OutputPolicy,
  rebuild = false,
  read?: LocatedLayer,
) {
  if (output.mode !== 'return') invalid('This operation edits only its explicit layer');
  const plan = resources(ctx, read ? [item, read] : [item], output);
  const writeSourceIds = rebuild ? owners(item.dataset) : [item.layer.sourceId];
  requireEditable(ctx.catalog.state, ctx.caller, writeSourceIds);
  return {
    ...plan,
    sourceIds: [...new Set([...(plan.sourceIds ?? []), ...writeSourceIds])],
    writeSourceIds,
    writes: [item.dataset.id],
    backend: 'native',
    topology: rebuild ? ('rebuild' as const) : ('preserve' as const),
  };
}

function apply(ctx: AnalysisContext, execution: Execution, signal: AbortSignal, changes: Change[]) {
  signal.throwIfAborted();
  if (!changes.length) return Promise.resolve({ changed: false as const });
  return execution.commit(() =>
    ctx.mutation.apply(
      ctx.caller,
      { base: execution.plan.snapshots ?? [], changes },
      { runId: execution.runId, signal },
    ),
  );
}

function fieldChanges(layer: DataLayer, mapping: unknown): Change[] {
  const fields = planFieldRename(layer.fields ?? [], mapping);
  return fields.size
    ? [{ type: 'field.rename', target: ref(layer), fields: Object.fromEntries(fields) }]
    : [];
}

function partition(dataset: VectorDataset, sourceId: string, field: string, signal: AbortSignal) {
  const layer = dataset.layers[0];
  const groups = new Map<Key, number[]>();
  for (let row = 0; row < layer.featureIds.length; row++) {
    signal.throwIfAborted();
    const key = keyAt(layer, row, field);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  if (!groups.size) invalid('No rows to split');
  const labels = new Set<string>();
  const output: DataLayer[] = [];
  for (const [value, rows] of groups) {
    signal.throwIfAborted();
    const name = String(value).trim() || 'empty';
    let label = name;
    for (let i = 2; labels.has(label); i++) label = name + ' (' + i + ')';
    labels.add(label);
    const ids = rows.map((row) => layer.featureIds[row]);
    const records = new Map(rows.map((row, index) => [ids[index], { original: row }]));
    const base: DataLayer = {
      ...layer,
      name: label,
      id: crypto.randomUUID(),
      sourceId,
      featureIds: ids,
    };
    if (layer.data) {
      const table = layer.data;
      base.data = createDataTable(rows.map((row) => table.getRecordAt(row)));
    }
    output.push(copyRows(layer, ids, records, base));
  }
  return output;
}

async function split(
  ctx: AnalysisContext,
  input: FieldSelection,
  signal: AbortSignal,
  execution: Execution,
): Promise<SplitResult | VectorDataset> {
  const {
    field,
    item: { layer, dataset },
  } = input;
  return withLease(ctx, execution.plan, async (base) => {
    const isolated = await isolateLayer(dataset, layer.id, undefined, signal, ctx.adapters);
    const sourceId = crypto.randomUUID();
    const { plan, runId } = execution;
    const name =
      plan.output.mode === 'create' && plan.output.name
        ? plan.output.name
        : layer.name + ' by ' + field;
    const result = {
      ...isolated,
      id: crypto.randomUUID(),
      name,
      layers: partition(isolated, sourceId, field, signal),
    };
    if (plan.output.mode !== 'create') return result;
    const snapshot = revision(base, dataset.id);
    const source = {
      generation: crypto.randomUUID(),
      snapshot: {
        id: sourceId,
        name,
        type: layer.geometry_type === 'table' ? ('table' as const) : ('vector' as const),
        config: { crs: result.info.crs },
        lineage: [
          {
            operation: plan.id,
            version: String(plan.version),
            parameters: { field },
            inputs: [{ ...ref(layer), snapshot }],
          },
        ],
      },
    };
    const receipt = await publishAnalysis(ctx, execution, signal, {
      base,
      runId,
      origin: 'local',
      reads: plan.reads,
      sourceIds: [sourceId],
      sources: new Map([[sourceId, source]]),
      datasets: new Map([
        [
          result.id,
          {
            dataset: result,
            changed: ['rows', 'schema', 'geometry', 'attributes', 'topology'],
          },
        ],
      ]),
    });
    return { kind: 'published', sourceId, layers: result.layers.map(ref), receipt };
  });
}

export function attributeDefinitions(registry: OperationRegistry<AnalysisContext>) {
  const renameLayer = registry.register({
    id: 'layers.rename',
    version: 1,
    effects: ['read', 'edit'],
    title: 'Rename a data layer',
    schema: schema({ name: { type: 'string' } }, 'name'),
    validate(value, ctx) {
      const input = object(value, ['layer', 'name']);
      return { item: resolve(ctx, input.layer), name: text(input.name) };
    },
    plan: ({ item }, ctx, output) => editPlan(ctx, item, output),
    run: (ctx, { item, name }, signal, execution) =>
      withLease(ctx, execution.plan, () =>
        apply(ctx, execution, signal, [{ type: 'layer.rename', target: ref(item.layer), name }]),
      ),
  });
  const renameFields = registry.register({
    id: 'fields.rename',
    version: 1,
    effects: ['read', 'edit'],
    title: 'Rename fields',
    schema: schema(
      { fields: { type: 'object', minProperties: 1, additionalProperties: { type: 'string' } } },
      'fields',
    ),
    validate(value, ctx) {
      const input = object(value, ['layer', 'fields']);
      const item = resolve(ctx, input.layer);
      return { item, changes: fieldChanges(item.layer, input.fields) };
    },
    plan: ({ item }, ctx, output) => editPlan(ctx, item, output),
    run: (ctx, { changes }, signal, execution) =>
      withLease(ctx, execution.plan, () => apply(ctx, execution, signal, changes)),
  });
  const sort = registry.register({
    id: 'features.sort',
    version: 1,
    effects: ['read', 'edit'],
    title: 'Sort rows by field',
    schema: schema({ field: { type: 'string' }, descending: { type: 'boolean' } }, 'field'),
    validate(value, ctx) {
      const input = object(value, ['layer', 'field', 'descending']);
      if (input.descending !== undefined && typeof input.descending !== 'boolean')
        invalid('Expected a sort direction flag');
      return { ...resolveField(ctx, input), descending: input.descending === true };
    },
    plan: ({ item }, ctx, output) => editPlan(ctx, item, output),
    run: (ctx, { item: { layer }, field, descending }, signal, execution) =>
      withLease(ctx, execution.plan, () => {
        const rows = Array.from(layer.featureIds, (id, row) => ({
          id,
          key: keyAt(layer, row, field),
        }));
        rows.sort((a, b) => compare(a.key, b.key, descending));
        return apply(ctx, execution, signal, [
          { type: 'feature.reorder', target: ref(layer), ids: rows.map((row) => row.id) },
        ]);
      }),
  });
  const unique = registry.register({
    id: 'features.unique',
    version: 1,
    effects: ['read', 'edit'],
    title: 'Keep the first feature per key',
    schema: schema({ field: { type: 'string' } }, 'field'),
    validate: (value, ctx) => resolveField(ctx, object(value, ['layer', 'field'])),
    plan: ({ item }, ctx, output) =>
      editPlan(
        ctx,
        item,
        output,
        item.layer.geometry_type === 'polygon' || item.layer.geometry_type === 'polyline',
      ),
    run: (ctx, { item: { layer }, field }, signal, execution) =>
      withLease(ctx, execution.plan, () => {
        const seen = new Set<Key>();
        const changes: Change[] = [];
        const target = ref(layer);
        for (let row = 0; row < layer.featureIds.length; row++) {
          signal.throwIfAborted();
          const key = keyAt(layer, row, field);
          if (seen.has(key))
            changes.push({
              type: 'feature.delete',
              target: { ...target, featureId: layer.featureIds[row] },
            });
          else seen.add(key);
        }
        return apply(ctx, execution, signal, changes);
      }),
  });
  const splitLayers = registry.register({
    id: 'layers.split',
    version: 1,
    title: 'Split a layer by field',
    defaultOutput: 'create',
    schema: schema({ field: { type: 'string' } }, 'field'),
    validate: (value, ctx) => resolveField(ctx, object(value, ['layer', 'field'])),
    plan: ({ item }, ctx, output) => {
      if (output.mode !== 'create' && output.mode !== 'preview' && output.mode !== 'return')
        invalid('Expected a single new source for all groups');
      return {
        ...resources(ctx, [item], output),
        backend: 'native',
        topology: 'preserve' as const,
      };
    },
    run: split,
  });
  return [
    renameLayer,
    renameFields,
    sort,
    unique,
    splitLayers,
    ...registerFieldOperations(registry, editPlan, apply),
  ];
}
