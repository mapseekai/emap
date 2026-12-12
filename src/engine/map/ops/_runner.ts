import { workerDataByteBound } from '../../../integrations/mapshaper/binary';
import {
  installFieldRename,
  readFieldRenameRows,
  renameFieldsInRows,
} from '../../../domain/source/field-rename';
import {
  getFieldRenamePlan,
  packFieldRenameRows,
  unpackFieldRenameRows,
} from '../../../shared/types/mapshaper-commands';

import { applyEditCommands, AtomicCompositeCommand } from '../../../domain/edit/commands/composite';
import {
  DatasetReplaceCommand,
  DatasetSwapCommand,
} from '../../../domain/edit/commands/dataset-replace';
import { DatasetReplaceSelectionCommand } from '../../../domain/edit/commands/dataset-replace-selection';
import type { MapshaperDataset, MapshaperLayer } from '../../../shared/types/mapshaper-types';
import type { EmapHostInternal } from '../emap-host';
import { operationSignals } from '../operation-scope';
import { sourceRegistration } from '../source-loading';
import { createAbortScope } from '../../../shared/abort-scope';
import type { MutableTopologySource } from '../../../domain/source/source';
import type { TransactionInternal } from '../../../domain/edit/transaction';
import { suspendSourcePreviews } from '../../../domain/edit/edit-previews';
import { Err, okValue, type OpResult } from '../../../shared/op-result';
import {
  attachWorkerLayerIds,
  createTableFromRows,
  getDefaultMapshaperAdapter,
  resolveMapshaperCrsSignature,
  resolveProjectCrs,
  type PackedSession,
  type ParsedCommand,
} from '../../../integrations/mapshaper/adapter';
import { shouldUseWorkerForHeads } from '../worker-routing';
import type {
  DatasetEditScope,
  OpContext,
  PlanDirectEdit,
  PrepareDatasetCommand,
  PreparedDatasetMutationResult,
  PreparedDirectEdit,
  PreparedEditSearch,
} from './_context';
import type { FeatureRef } from '../types';
import { mapshaperLayerTarget, resolveOperationLayer } from './_targets';
import { isLayerUuid } from '../../../domain/source/layer-utils';

export type OpEffect =
  | 'shape-count'
  | 'topology-only'
  | 'attribute-only'
  | 'crs-only'
  | 'feature-order'
  | 'layer-identity'
  | 'unknown';

const COMMAND_EFFECTS: Readonly<Record<string, OpEffect>> = {
  clip: 'shape-count',
  erase: 'shape-count',
  dissolve: 'shape-count',
  dissolve2: 'shape-count',
  explode: 'shape-count',
  filter: 'shape-count',
  'filter-geom': 'shape-count',
  'filter-islands': 'shape-count',
  'filter-slivers': 'shape-count',
  'merge-layers': 'shape-count',
  mosaic: 'shape-count',
  union: 'shape-count',
  divide: 'shape-count',
  points: 'shape-count',
  lines: 'shape-count',
  polygons: 'shape-count',
  innerlines: 'shape-count',
  split: 'shape-count',
  uniq: 'shape-count',
  buffer: 'shape-count',
  drop: 'shape-count',
  'intersection-points': 'shape-count',
  'split-selected': 'shape-count',
  'fill-ring': 'shape-count',
  'auto-complete-polygon': 'shape-count',
  clean: 'topology-only',
  snap: 'topology-only',
  simplify: 'topology-only',
  'rebuild-topology': 'topology-only',
  each: 'attribute-only',
  join: 'attribute-only',
  'rename-fields': 'attribute-only',
  'rename-layers': 'layer-identity',
  'filter-fields': 'attribute-only',
  'data-fill': 'attribute-only',
  classify: 'attribute-only',
  sort: 'feature-order',
  proj: 'crs-only',
  project: 'crs-only',
  affine: 'crs-only',
};

export function inferEffectForHeads(heads: string[]): OpEffect {
  let strongest: OpEffect = 'attribute-only';
  let sawAny = false;
  for (const head of heads) {
    if (head === 'target') continue;
    const effect = COMMAND_EFFECTS[head];
    if (effect === undefined) {
      return 'unknown';
    }
    sawAny = true;
    strongest = strongerEffect(strongest, effect);
  }
  return sawAny ? strongest : 'unknown';
}

const EFFECT_RANK: Readonly<Record<OpEffect, number>> = {
  'attribute-only': 0,
  'crs-only': 1,
  'topology-only': 2,
  'feature-order': 3,
  'layer-identity': 3,
  'shape-count': 3,
  unknown: 3,
};
function strongerEffect(a: OpEffect, b: OpEffect): OpEffect {
  return EFFECT_RANK[a] >= EFFECT_RANK[b] ? a : b;
}

function effectInvalidatesSelection(effect: OpEffect): boolean {
  return effect !== 'attribute-only' && effect !== 'crs-only';
}

interface DatasetCommandRequest {
  cmd: string;
  heads: string[];
  commands: ParsedCommand[];
}

const operationQueues = new WeakMap<EmapHostInternal['_sources'], Map<string, Promise<void>>>();

function uniqueSourceIds(sourceIds: readonly string[]): string[] {
  return [...new Set(sourceIds)];
}

export function enqueueMultiSourceOperation<T>(
  host: EmapHostInternal,
  sourceIds: readonly string[],
  run: () => Promise<T>,
): Promise<T> {
  const ids = uniqueSourceIds(sourceIds);
  if (ids.length === 0) return Promise.resolve().then(run);

  const sources = host._sources;
  let queues = operationQueues.get(sources);
  if (!queues) {
    queues = new Map();
    operationQueues.set(sources, queues);
  }
  const sourceQueues = queues;
  const predecessors = ids.map((sourceId) => sourceQueues.get(sourceId) ?? Promise.resolve());
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  for (const sourceId of ids) sourceQueues.set(sourceId, gate);

  return Promise.all(predecessors)
    .then(run)
    .finally(() => {
      release();
      for (const sourceId of ids) {
        if (sourceQueues.get(sourceId) === gate) sourceQueues.delete(sourceId);
      }
    });
}

interface LockedSource {
  readonly source: MutableTopologySource;
  readonly dataset: MapshaperDataset;
  readonly editVersion: number;
  readonly attributeVersion: number;
}

function runLockedSources<T>(
  host: EmapHostInternal,
  sourceIds: readonly string[],
  label: string,
  run: (
    targets: ReadonlyMap<string, LockedSource>,
    transaction: TransactionInternal | null,
    checkFresh: () => OpResult<never> | undefined,
  ) => Promise<OpResult<T>>,
  skipUnloaded = false,
): Promise<OpResult<T>> {
  const transaction = host._activeTransaction ?? null;
  if (transaction && !transaction.isOpen) {
    return Promise.resolve(Err.validation('transaction', 'commit is in progress'));
  }
  const ids = uniqueSourceIds(sourceIds);
  const registrations = new Map<string, { source: MutableTopologySource; registration?: symbol }>();
  for (const id of ids) {
    const source = host._sources.get(id);
    if (!source)
      return Promise.resolve(host._removed ? Err.hostRemoved() : Err.notFound('source', id));
    registrations.set(id, { source, registration: sourceRegistration(source) });
  }
  const checkOwnership = () => {
    if (host._removed) return Err.hostRemoved();
    if ((host._activeTransaction ?? null) !== transaction) {
      return Err.staleOperation(ids[0] ?? '', label);
    }
    for (const [id, { source, registration }] of registrations) {
      if (host._sources.get(id) !== source || sourceRegistration(source) !== registration) {
        return Err.staleOperation(id, label);
      }
    }
    return undefined;
  };

  const operation = enqueueMultiSourceOperation(host, ids, async () => {
    const stale = checkOwnership();
    if (stale) return stale;

    let resume: () => void;
    try {
      resume = suspendSourcePreviews(Array.from(registrations.values(), ({ source }) => source));
    } catch (error) {
      return reportEditError(host, label, error);
    }
    try {
      const stale = checkOwnership();
      if (stale) return stale;
      const targets = new Map<string, LockedSource>();
      for (const [sourceId, { source }] of registrations) {
        const dataset = source.getDataset();
        if (!dataset) {
          if (skipUnloaded) continue;
          return Err.notFound('source', sourceId);
        }
        targets.set(sourceId, {
          source,
          dataset,
          editVersion: dataset.editVersion ?? 0,
          attributeVersion: dataset.attributeVersion ?? 0,
        });
      }
      return await run(targets, transaction, () => {
        const stale = checkOwnership();
        if (stale) return stale;
        for (const [sourceId, { source, dataset, editVersion, attributeVersion }] of targets) {
          if (
            source.getDataset() !== dataset ||
            (dataset.editVersion ?? 0) !== editVersion ||
            (dataset.attributeVersion ?? 0) !== attributeVersion
          ) {
            return Err.staleOperation(sourceId, label);
          }
        }
        return undefined;
      });
    } finally {
      resume();
    }
  });
  transaction?.trackOperation(operation);
  return operation;
}

function reportEditError(host: EmapHostInternal, label: string, error: unknown): OpResult<never> {
  if (host._removed) return Err.hostRemoved();
  host.fire('error', { error });
  return Err.mapshaper(error, { operation: label });
}

export function _runDatasetCommandParsed(
  host: EmapHostInternal,
  sourceId: string,
  commands: ParsedCommand[],
  label: string,
  inputFiles?: Record<string, Uint8Array | string>,
  targetLayers?: readonly string[],
): Promise<OpResult> {
  const heads = commands.map((command) => command.name);
  const steps = [...commands];
  const targetCommand = steps[0];
  const selector = targetCommand?.options.target;
  const selectors = targetLayers ? [...targetLayers] : undefined;
  const preserveIdentity = !selectors && steps[1]?.name !== 'split' && steps[1]?.name !== 'drop';
  const prepare: PrepareDatasetCommand | undefined =
    targetCommand?.name === 'target' && typeof selector === 'string'
      ? (_working, dataset) => {
          const targets: string[] = [];
          let preserveLayerId: string | undefined;
          for (const target of selectors ?? [selector]) {
            const layer = resolveOperationLayer(dataset, target);
            if (!layer.ok) return layer;
            targets.push(mapshaperLayerTarget(dataset, layer.value, target));
            if (preserveIdentity && isLayerUuid(layer.value.id)) preserveLayerId = layer.value.id;
          }
          steps[0] = {
            ...targetCommand,
            options: { ...targetCommand.options, target: targets.join(',') },
          };
          const command = steps[1];
          const source = command?.options.source;
          if (typeof source === 'string' && !(inputFiles && Object.hasOwn(inputFiles, source))) {
            const layer = resolveOperationLayer(
              dataset,
              source,
              command.name === 'divide' ? 'divider' : command.name === 'join' ? 'layer' : 'mask',
            );
            const unmatchedJoinName =
              !layer.ok &&
              command.name === 'join' &&
              layer.error.kind === 'not-found' &&
              !isLayerUuid(source);
            if (!layer.ok && !unmatchedJoinName) {
              return layer;
            }
            if (layer.ok) {
              steps[1] = {
                ...command,
                options: {
                  ...command.options,
                  source: mapshaperLayerTarget(dataset, layer.value, source),
                },
              };
            }
          }
          if (preserveLayerId) return { preserveLayerId };
        }
      : undefined;
  return runDatasetCommand(
    host,
    sourceId,
    { commands: steps, heads, cmd: heads.map((head) => `-${head}`).join(' ') },
    label,
    inputFiles,
    prepare,
  );
}

export function _runPreparedDatasetCommandParsed(
  host: EmapHostInternal,
  sourceId: string,
  commands: ParsedCommand[],
  label: string,
  prepare: PrepareDatasetCommand,
  inputFiles?: Record<string, Uint8Array | string>,
  scope?: DatasetEditScope,
): Promise<OpResult> {
  const heads = commands.map((command) => command.name);
  return runDatasetCommand(
    host,
    sourceId,
    { commands, heads, cmd: heads.map((head) => `-${head}`).join(' ') },
    label,
    inputFiles,
    prepare,
    scope,
  );
}

export function _runPreparedDatasetMutation<T>(
  host: EmapHostInternal,
  sourceId: string,
  label: string | ((value: T) => string),
  mutate: (
    working: MapshaperDataset,
    original: MapshaperDataset,
  ) =>
    | PreparedDatasetMutationResult<T>
    | OpResult<T>
    | Promise<PreparedDatasetMutationResult<T> | OpResult<T>>,
): Promise<OpResult<T>> {
  const operationLabel = typeof label === 'string' ? label : 'prepared dataset mutation';
  return runDatasetCopyAndCommit(host, sourceId, operationLabel, async (working, original) => {
    const result = await mutate(working, original);
    if ('ok' in result) return result;
    return {
      after: working,
      label: typeof label === 'function' ? label(result.value) : label,
      value: result.value,
      selection: result.selection,
    };
  });
}

export async function _runPreparedEditCommand<T>(
  host: EmapHostInternal,
  sourceId: string,
  label: string,
  plan: (
    dataset: MapshaperDataset,
    source: MutableTopologySource,
  ) => PreparedDirectEdit<T> | OpResult<T>,
): Promise<OpResult<T>> {
  const result = await _runPreparedEditCommandMany(
    host,
    [sourceId],
    label,
    (_id, dataset, source) => plan(dataset, source),
  );
  return result.ok ? okValue(result.value[0]!) : result;
}

export async function runFirstPreparedEditCommand<T>(
  ctx: OpContext,
  label: string,
  plan: PlanDirectEdit<T>,
  noMatch: PreparedEditSearch['noMatch'],
): Promise<OpResult<T>> {
  const ids = [...ctx.host._sources.keys()];
  const result = await ctx.runPreparedEditCommandMany(ids, label, plan, {
    firstMatch: true,
    noMatch,
  });
  return result.ok ? okValue(result.value[0]!) : result;
}

export function _runPreparedEditCommandMany<T>(
  host: EmapHostInternal,
  sourceIds: readonly string[],
  label: string | ((values: readonly T[]) => string),
  plan: PlanDirectEdit<T>,
  search?: PreparedEditSearch,
): Promise<OpResult<T[]>> {
  const operationLabel = typeof label === 'string' ? label : 'prepared multi-source edit';
  return runLockedSources(
    host,
    sourceIds,
    operationLabel,
    async (targets, transaction, checkFresh) => {
      const edits: PreparedDirectEdit<T>[] = [];
      let firstValidation: OpResult<T> | null = null;
      try {
        for (const [sourceId, { dataset, source }] of targets) {
          const outcome = plan(sourceId, dataset, source);
          if (outcome === null) continue;
          if ('ok' in outcome) {
            if (outcome.ok) return okValue([outcome.value]);
            if (outcome.error.kind !== 'validation') return outcome;
            firstValidation ??= outcome;
            continue;
          }
          edits.push(outcome);
          if (search?.firstMatch) break;
        }
      } catch (error) {
        return reportEditError(host, operationLabel, error);
      }

      if (edits.length === 0) {
        return (
          firstValidation ??
          search?.noMatch() ??
          Err.validation('operation', 'did not prepare any edit')
        );
      }

      const affectedSourceIds = uniqueSourceIds(edits.flatMap((edit) => edit.affectedSourceIds));
      if (affectedSourceIds.some((sourceId) => !targets.has(sourceId))) {
        return Err.validation('source', 'command affects a source that was not locked');
      }
      const stale = checkFresh();
      if (stale) return stale;

      const values = edits.map(({ value }) => value);
      const children = edits.map(({ command }) => command);
      const command =
        children.length === 1 && typeof label === 'string'
          ? children[0]!
          : new AtomicCompositeCommand(children, typeof label === 'string' ? label : label(values));
      for (const sourceId of affectedSourceIds) {
        transaction?.captureFirstTouch(sourceId, targets.get(sourceId)!.dataset);
      }
      try {
        applyEditCommands([command]);
      } catch (error) {
        return reportEditError(host, operationLabel, error);
      }

      host._history.push(command);
      command.publish?.();
      if (!host._history.isCapturing()) host._fireHistoryChange();
      return okValue(values);
    },
    search?.firstMatch,
  );
}

function runDatasetCommand(
  host: EmapHostInternal,
  sourceId: string,
  request: DatasetCommandRequest,
  label: string,
  inputFiles?: Record<string, Uint8Array | string>,
  prepare?: PrepareDatasetCommand,
  scope?: DatasetEditScope,
): Promise<OpResult> {
  const rollbackSignal = host._activeTransaction?.rollbackSignal;
  return runDatasetMutation(
    host,
    sourceId,
    label,
    () => inferEffectForHeads(request.heads),
    async (working, original) => {
      const prepared = prepare?.(working, original);
      if (prepared && 'ok' in prepared) return prepared;
      const adapter = getDefaultMapshaperAdapter();
      const vertexCount = working.arcs?.getPointCount?.() ?? 0;
      const recordCount = working.layers.reduce(
        (n, l) => n + (l.data?.getRecords?.()?.length ?? 0),
        0,
      );
      const defaultDecision = shouldUseWorkerForHeads(
        request.heads,
        vertexCount,
        host._workerMode,
        host._workerThreshold,
        recordCount,
      );
      const useWorker =
        !!host._workerPool &&
        (host._workerRouting
          ? host._workerRouting({
              cmd: request.cmd,
              heads: request.heads,
              vertexCount,
              recordCount,
              mode: host._workerMode,
              threshold: host._workerThreshold,
              defaultDecision,
            })
          : defaultDecision);

      const rename = getFieldRenamePlan(request.commands);
      let after: MapshaperDataset;
      if (useWorker) {
        after = await _runViaWorker(host, working, request, label, inputFiles, rollbackSignal);
      } else if (rename) {
        const rows = renameFieldsInRows(readFieldRenameRows(working, rename), rename);
        after = installFieldRename(working, rename, createTableFromRows(adapter, rows));
      } else {
        after = await adapter.runOnDatasetParsed(request.commands, working, inputFiles);
      }
      if (prepared) preserveEditedLayerId(original, after, prepared.preserveLayerId);
      return after;
    },
    scope,
  );
}

function preserveEditedLayerId(
  before: MapshaperDataset,
  after: MapshaperDataset,
  id: string,
): void {
  if (before.layers.length !== after.layers.length) return;
  const siblingIds = new Set(before.layers.map((layer) => layer.id));
  if (!siblingIds.delete(id)) return;

  let replacement: MapshaperLayer | undefined;
  for (const layer of after.layers) {
    if (layer.id) {
      if (!siblingIds.delete(layer.id)) return;
    } else {
      if (replacement) return;
      replacement = layer;
    }
  }
  if (replacement && siblingIds.size === 0) replacement.id = id;
}

function runDatasetMutation(
  host: EmapHostInternal,
  sourceId: string,
  label: string,
  effect: OpEffect | (() => OpEffect),
  run: (
    working: MapshaperDataset,
    original: MapshaperDataset,
  ) => MapshaperDataset | OpResult | void | Promise<MapshaperDataset | OpResult | void>,
  scope?: DatasetEditScope,
): Promise<OpResult> {
  const prepare = async (working: MapshaperDataset, original: MapshaperDataset) => {
    const result = await run(working, original);
    if (result && 'ok' in result) return result;
    return {
      after: result ?? working,
      label,
      value: undefined,
      effect: typeof effect === 'function' ? effect() : effect,
    };
  };
  return runDatasetCopyAndCommit(host, sourceId, label, prepare, scope);
}

type DatasetEdit<T> = {
  after: MapshaperDataset;
  label: string;
  value: T;
} & ({ effect: OpEffect } | { selection: FeatureRef[] });

function runDatasetCopyAndCommit<T>(
  host: EmapHostInternal,
  sourceId: string,
  label: string,
  prepare: (
    working: MapshaperDataset,
    original: MapshaperDataset,
  ) => Promise<DatasetEdit<T> | OpResult<T>>,
  scope: DatasetEditScope = 'dataset',
): Promise<OpResult<T>> {
  return runLockedSources(host, [sourceId], label, async (targets, transaction, checkFresh) => {
    const { source, dataset: before } = targets.get(sourceId)!;
    let edit: DatasetEdit<T> | OpResult<T>;
    try {
      const working =
        scope === 'layer-table'
          ? { ...before, layers: before.layers.map((layer) => ({ ...layer })) }
          : getDefaultMapshaperAdapter().copyDataset(before);
      edit = await prepare(working, before);
    } catch (error) {
      if (!host._removed && transaction?.rollbackSignal?.aborted) {
        return Err.staleOperation(sourceId, label);
      }
      return reportEditError(host, label, error);
    }
    if ('ok' in edit) return edit;
    const stale = checkFresh();
    if (stale) return stale;

    const { after, value } = edit;
    let afterSelection: FeatureRef[] | undefined;
    if ('selection' in edit) {
      afterSelection = edit.selection;
    } else {
      reuseUnchangedDatasetState(before, after, edit.effect);
      if (effectInvalidatesSelection(edit.effect)) afterSelection = [];
    }

    transaction?.captureFirstTouch(sourceId, before);
    if (before.editVersion !== undefined) after.editVersion = before.editVersion;
    if (before.attributeVersion !== undefined) after.attributeVersion = before.attributeVersion;
    const options = { source, before, after, label: edit.label };
    const Swap = scope === 'layer-table' ? DatasetSwapCommand : DatasetReplaceCommand;
    const command =
      afterSelection === undefined
        ? new Swap(options)
        : new DatasetReplaceSelectionCommand({
            ...options,
            selection: host._selection,
            beforeSelection: host._selection.snapshot(),
            afterSelection,
            publishSelection: (diff) => host._fireSelectionChange(diff),
          });
    try {
      applyEditCommands([command]);
    } catch (error) {
      return reportEditError(host, label, error);
    }
    host._history.push(command);
    host._invalidateShapeCachesForSources([sourceId]);
    host._scheduleRender();
    command.publish();
    if (!host._history.isCapturing()) host._fireHistoryChange();
    return okValue(value);
  });
}

export function _runDatasetTransform(
  host: EmapHostInternal,
  sourceId: string,
  label: string,
  effect: OpEffect,
  transform: (
    working: MapshaperDataset,
    original: MapshaperDataset,
  ) => OpResult | void | Promise<OpResult | void>,
): Promise<OpResult> {
  return runDatasetMutation(host, sourceId, label, effect, transform);
}

// mapshaper treats a packed dataset's `info.crs_string` as a parsable CRS
// definition (importInfo → parseCrsString) and expands bare `EPSG:NNNN`
// labels to `+init=epsg:NNNN`, which is a fatal init-file lookup in the
// browser bundle (mproj's disk fallback is patched out). emap stamps such
// canonical EPSG labels as metadata (crs-resolver), so the worker
// round-trip swaps them for an equivalent parseable Proj.4 defn on the
// wire; `_runViaWorker` re-stamps the original label on the result.
const MAPSHAPER_INIT_STRING_RE = /^(esri|epsg|nad83|nad27):\d+$/i;

async function sanitizePackedSessionCrs(packed: PackedSession): Promise<string | undefined> {
  const info = (packed.datasets?.[0] as { info?: { crs_string?: unknown } } | undefined)?.info;
  const label = typeof info?.crs_string === 'string' ? info.crs_string : undefined;
  if (!info || !label || !MAPSHAPER_INIT_STRING_RE.test(label)) return undefined;
  try {
    info.crs_string = resolveMapshaperCrsSignature(await resolveProjectCrs(label));
  } catch {
    return undefined;
  }
  return label;
}

async function _runViaWorker(
  host: EmapHostInternal,
  dataset: MapshaperDataset,
  request: DatasetCommandRequest,
  label: string,
  inputFiles?: Record<string, Uint8Array | string>,
  rollbackSignal?: AbortSignal,
): Promise<MapshaperDataset> {
  if (!host._workerPool) {
    throw new Error('_runViaWorker: worker pool not available');
  }
  const id = host._workerPool.reserveId();
  const datasetVertexCount = dataset.arcs?.getPointCount?.() ?? 0;
  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  host.fire('workerjobstart', { id, cmd: request.cmd, label, datasetVertexCount });

  const cancellation = createAbortScope([...operationSignals(host), rollbackSignal]);
  try {
    cancellation.signal.throwIfAborted();
    const adapter = getDefaultMapshaperAdapter();
    const rename = getFieldRenamePlan(request.commands);
    const renameInput = rename && packFieldRenameRows(readFieldRenameRows(dataset, rename));
    const inputByteLimit = workerDataByteBound({
      commands: request.commands,
      inputFiles,
      data: renameInput ?? {
        info: { ...dataset.info, crs: undefined },
        arcs: dataset.arcs?.getVertexData?.(),
        layers: dataset.layers.map((layer) => ({
          id: layer.id,
          name: layer.name,
          geometry_type: layer.geometry_type,
          shapes: layer.shapes,
          records: layer.data?.getRecords?.(),
          fields: layer.fields,
        })),
      },
    });
    let crsLabel: string | undefined;
    const resultPacked = await host._workerPool.dispatchPreparedWithId(
      id,
      request.commands,
      async () => {
        if (renameInput) return renameInput;
        const packed = await adapter.exportDatasetsToPack([dataset], { compact: false });
        cancellation.signal.throwIfAborted();
        attachWorkerLayerIds(packed, dataset.layers);
        crsLabel = await sanitizePackedSessionCrs(packed);
        cancellation.signal.throwIfAborted();
        return packed;
      },
      inputFiles,
      inputByteLimit,
      cancellation.signal,
    );
    cancellation.signal.throwIfAborted();
    let result: MapshaperDataset;
    if (rename) {
      const rows = unpackFieldRenameRows(resultPacked);
      result = installFieldRename(dataset, rename, createTableFromRows(adapter, rows));
    } else {
      const restored = await adapter.restoreSessionData(resultPacked);
      if (!restored.datasets || restored.datasets.length === 0) {
        throw new Error('worker: no dataset in response');
      }
      result = restored.datasets[0];
      const changesCrs = request.heads.some((head) => head === 'proj' || head === 'project');
      if (
        crsLabel !== undefined &&
        !changesCrs &&
        inferEffectForHeads(request.heads) !== 'unknown'
      ) {
        const info = (result.info ??= {});
        info.crs_string = crsLabel;
      }
    }
    const durationMs =
      (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt;
    host.fire('workerjobend', { id, ok: true, durationMs });
    return result;
  } catch (err: unknown) {
    const durationMs =
      (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt;
    host.fire('workerjobend', {
      id,
      ok: false,
      durationMs,
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    throw err;
  } finally {
    cancellation.dispose();
  }
}

function reuseUnchangedDatasetState(
  before: MapshaperDataset,
  after: MapshaperDataset,
  effect: OpEffect,
): void {
  const layerCount = Math.min(before.layers.length, after.layers.length);
  if (effect === 'attribute-only') {
    after.arcs = before.arcs;
    for (let i = 0; i < layerCount; i++) {
      const beforeLayer = before.layers[i];
      const afterLayer = after.layers[i];
      if (beforeLayer.shapes?.length === afterLayer.shapes?.length) {
        afterLayer.shapes = beforeLayer.shapes;
      }
    }
    return;
  }
  if (effect !== 'topology-only' && effect !== 'crs-only') return;
  for (let i = 0; i < layerCount; i++) {
    const beforeLayer = before.layers[i];
    const afterLayer = after.layers[i];
    if (beforeLayer.name !== afterLayer.name || beforeLayer.id !== afterLayer.id) continue;
    const beforeRecords = beforeLayer.data?.getRecords?.();
    const afterRecords = afterLayer.data?.getRecords?.();
    if (beforeRecords?.length === afterRecords?.length) {
      afterLayer.data = beforeLayer.data;
    }
  }
}
