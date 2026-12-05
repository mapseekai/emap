import {
  applyLayerFieldEntries,
  bindLayerFields,
  getLayerFieldEntries,
  hasLayerFieldSchema,
  type LayerFieldEntry,
} from '../../domain/source/layer-fields';
import type {
  MapshaperCommandJob,
  MapshaperCommandRuntime,
  PackedSession,
  ParsedCommand,
  RunnerInputFiles,
} from '../../shared/types/mapshaper-commands';
import type {
  LayerFieldDefinition,
  MapshaperDataset,
  MapshaperLayer,
} from '../../shared/types/mapshaper-types';

export function attachInputFiles(commands: ParsedCommand[], inputFiles?: RunnerInputFiles): void {
  if (!inputFiles) return;
  for (const command of commands) {
    if (command.options) command.options.input = inputFiles;
  }
}

export function runParsedCommands(
  runtime: MapshaperCommandRuntime,
  commands: ParsedCommand[],
  job: MapshaperCommandJob,
  emptyTargetMessage = 'mapshaper command completed but produced no default target',
): Promise<MapshaperDataset> {
  return new Promise((resolve, reject) => {
    runtime.runParsedCommands(commands, job, (error, finished) => {
      if (error) {
        reject(error);
        return;
      }
      const target = finished.catalog.getDefaultTargets()[0];
      if (target) resolve(target.dataset);
      else reject(new Error(emptyTargetMessage));
    });
  });
}

export function runDatasetCommands(
  runtime: MapshaperCommandRuntime,
  dataset: MapshaperDataset,
  commands: ParsedCommand[],
  inputFiles?: RunnerInputFiles,
  createTable = (records: Record<string, unknown>[]) => new runtime.DataTable(records),
): Promise<MapshaperDataset> {
  const job = new runtime.Job();
  job.catalog.addDataset(dataset);
  const execute = (steps: ParsedCommand[], target: MapshaperCommandJob) => {
    attachInputFiles(steps, inputFiles);
    return runParsedCommands(runtime, steps, target);
  };

  async function runCommands(): Promise<MapshaperDataset> {
    for (const layer of dataset.layers) bindLayerFields(layer);
    if (
      !dataset.layers.some(hasLayerFieldSchema) ||
      !commands.some(
        (command) => command.name === 'rename-fields' || command.name === 'filter-fields',
      )
    )
      return execute(commands, job);

    let result = dataset;
    for (const command of commands) {
      const updates: Array<{ layer: MapshaperLayer; entries: LayerFieldEntry[] }> = [];
      if (
        (command.name === 'rename-fields' || command.name === 'filter-fields') &&
        job.stopped !== true &&
        !job.control?.stack.some((block) => !block.active)
      ) {
        let targets;
        try {
          const target = command.options.target;
          // Catalog target lookup assigns target_id before field validation.
          targets = target
            ? runtime.groupLayersByDataset(
                runtime.findMatchingLayers(job.catalog.getLayers(), target, true),
              )
            : job.catalog.getDefaultTargets();
        } catch (error) {
          // Let Mapshaper report missing layers under the command's own name.
          if (error instanceof Error && error.name === 'UserError') await execute([command], job);
          throw error;
        }
        const layers = targets.length === 1 ? targets[0].layers : [];
        for (const layer of layers) {
          if (!hasLayerFieldSchema(layer)) continue;
          bindLayerFields(layer);
          const record = Object.fromEntries(getLayerFieldEntries(layer));
          const { target: _target, ...options } = command.options;
          const schemaDataset = {
            layers: [{ name: layer.name, shapes: [null], data: createTable([record]) }],
          };
          const schemaCommands = [{ name: command.name, options }];
          const schemaJob = new runtime.Job();
          schemaJob.catalog.addDataset(schemaDataset);
          const schema = await execute(schemaCommands, schemaJob);
          // The schema commands rename or remove keys while retaining the values we inserted.
          const fields = (schema.layers[0].data?.getRecords?.()[0] ?? {}) as Record<
            string,
            LayerFieldDefinition | null
          >;
          updates.push({ layer, entries: Object.entries(fields) });
        }
      }
      result = await execute([command], job);
      for (const { layer, entries } of updates) applyLayerFieldEntries(layer, entries);
    }
    return result;
  }

  return runCommands();
}

export async function exportDatasetSession(
  runtime: MapshaperCommandRuntime,
  datasets: MapshaperDataset[],
  options: { compact?: boolean } = {},
): Promise<PackedSession> {
  const packed = await runtime.exportDatasetsToPack(datasets, options);
  if (datasets.some((dataset) => dataset.layers.some((layer) => layer.fields))) {
    packed.emapLayerFields = datasets.map((dataset) => dataset.layers.map((layer) => layer.fields));
  }
  return packed;
}

/** Carries layer IDs that Mapshaper omits when packing a Worker dataset. */
export function attachWorkerLayerIds(
  packed: PackedSession,
  layers: readonly MapshaperLayer[],
): void {
  const packedDataset = packed.datasets?.[0];
  if (!packedDataset || typeof packedDataset !== 'object' || !('layers' in packedDataset)) return;
  const packedLayers = packedDataset.layers;
  if (!Array.isArray(packedLayers) || packedLayers.length !== layers.length) return;

  for (const [i, { id }] of layers.entries()) {
    const layer: unknown = packedLayers[i];
    if (typeof id === 'string' && layer && typeof layer === 'object') {
      Object.assign(layer, { id });
    }
  }
}

export async function restoreDatasetSession(
  runtime: MapshaperCommandRuntime,
  packed: PackedSession,
) {
  const restored = await runtime.restoreSessionData(packed);
  if (!restored.datasets?.length) return restored;
  const { datasets } = restored;
  const schemas = packed.emapLayerFields as (LayerFieldDefinition[] | undefined)[][] | undefined;
  if (!Array.isArray(schemas)) return restored;
  datasets.forEach((dataset, i) =>
    dataset.layers.forEach((layer, j) => {
      const fields = schemas[i]?.[j];
      if (!Array.isArray(fields)) return;
      layer.fields = fields.map((field) => ({ ...field }));
      bindLayerFields(layer);
    }),
  );
  return restored;
}
