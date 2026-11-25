import {
  packLayerFields,
  restoreLayerFields,
  runWithLayerFields,
} from '../../domain/source/layer-fields';
import type {
  MapshaperCommandJob,
  MapshaperCommandRuntime,
  PackedSession,
  ParsedCommand,
  RunnerInputFiles,
} from '../../shared/types/mapshaper-commands';
import type { MapshaperDataset } from '../../shared/types/mapshaper-types';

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
  return runWithLayerFields(
    dataset,
    commands,
    (steps) => execute(steps, job),
    createTable,
    () => job.catalog.getDefaultTargets().flatMap((target) => target.layers),
    (working, steps) => {
      const schemaJob = new runtime.Job();
      schemaJob.catalog.addDataset(working);
      return execute(steps, schemaJob);
    },
  );
}

export async function exportDatasetSession(
  runtime: MapshaperCommandRuntime,
  datasets: MapshaperDataset[],
  options: { compact?: boolean } = {},
): Promise<PackedSession> {
  const packed = await runtime.exportDatasetsToPack(datasets, options);
  packLayerFields(packed, datasets);
  return packed;
}

export async function restoreDatasetSession(
  runtime: MapshaperCommandRuntime,
  packed: PackedSession,
) {
  const restored = await runtime.restoreSessionData(packed);
  if (restored.datasets?.length) restoreLayerFields(packed, restored.datasets);
  return restored;
}
