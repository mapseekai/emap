import { handleGeometry } from './geometry-host';
import { handleSnapshot } from '../../engine/worker/resident';
import { collectTransferables } from '../../engine/worker/transferables';
import {
  encodeWorkerPacket,
  workerPacketTransfers,
  decodeWorkerSession,
} from '../../integrations/mapshaper/binary';
import { isWorkerRecord, ownWorkerField } from '../../integrations/mapshaper/worker-data';
import {
  attachInputFiles,
  attachWorkerLayerIds,
  exportDatasetSession,
  restoreDatasetSession,
  runDatasetCommands,
} from '../../integrations/mapshaper/command-pipeline';
import mapshaper from '../../integrations/mapshaper/vendor-esm';
import { serve, browserHost, output } from '@mapseekai/tasklane/host';
import {
  getFieldRenamePlan,
  packFieldRenameRows,
  unpackFieldRenameRows,
  type PackedSession,
  type ParsedCommand,
  type RunnerInputFiles,
} from '../../shared/types/mapshaper-commands';
import { renameFieldsInRows } from '../../domain/source/field-rename';

function isParsedCommand(value: unknown): value is ParsedCommand {
  if (
    !isWorkerRecord(value) ||
    typeof ownWorkerField(value, 'name') !== 'string' ||
    !isWorkerRecord(ownWorkerField(value, 'options'))
  )
    return false;

  const plan = ownWorkerField(value, 'fieldRename');
  if (plan === undefined) return true;
  if (!isWorkerRecord(plan) || !Number.isSafeInteger(ownWorkerField(plan, 'layerIndex')))
    return false;
  const columns = ownWorkerField(plan, 'columns');
  if (!Array.isArray(columns)) return false;
  for (const column of columns) {
    if (
      !isWorkerRecord(column) ||
      typeof ownWorkerField(column, 'from') !== 'string' ||
      typeof ownWorkerField(column, 'to') !== 'string'
    )
      return false;
  }
  return true;
}

function isParsedCommands(value: unknown): value is ParsedCommand[] {
  if (!Array.isArray(value)) return false;
  for (const command of value) {
    if (!isParsedCommand(command)) return false;
  }
  return true;
}

function isInputFiles(value: unknown): value is RunnerInputFiles {
  return (
    isWorkerRecord(value) &&
    Object.values(value).every((file) => typeof file === 'string' || file instanceof Uint8Array)
  );
}

async function handleRun(request: unknown) {
  if (!isWorkerRecord(request)) throw new TypeError('Invalid Mapshaper Worker request');
  const cmd = ownWorkerField(request, 'cmd');
  const parsed = ownWorkerField(request, 'commands');
  const inputFiles = ownWorkerField(request, 'inputFiles');
  if (parsed !== undefined && !isParsedCommands(parsed))
    throw new TypeError('Invalid Mapshaper Worker commands');
  if (inputFiles !== undefined && !isInputFiles(inputFiles))
    throw new TypeError('Invalid Mapshaper Worker input files');
  const packed = await decodeWorkerSession(ownWorkerField(request, 'bytes'));
  const runtime = mapshaper.internal;
  let commands: ParsedCommand[];
  if (parsed?.length) commands = parsed;
  else if (typeof cmd === 'string') commands = runtime.parseCommands(cmd);
  else throw new Error('worker: request missing both cmd and commands');

  const rename = getFieldRenamePlan(commands);
  if (rename) {
    const rows = renameFieldsInRows(unpackFieldRenameRows(packed), rename);
    return encodeResult(packFieldRenameRows(rows), true);
  }

  attachInputFiles(commands, inputFiles);
  const { datasets } = await restoreDatasetSession(runtime, packed);
  if (!datasets?.length) throw new Error('worker: packed payload contained no datasets');

  const result = await runDatasetCommands(runtime, datasets[0], commands);
  const packedResult = await exportDatasetSession(runtime, [result], { compact: false });
  attachWorkerLayerIds(packedResult, result.layers);
  return encodeResult(packedResult);
}

function encodeResult(packed: PackedSession, preserveSparseValues = false) {
  const bytes = encodeWorkerPacket(packed, collectTransferables(packed), preserveSparseValues);
  return output(bytes, workerPacketTransfers(bytes));
}

serve(browserHost(self as unknown as Parameters<typeof browserHost>[0]), {
  mapshaper: handleRun,
  geometryOperation: handleGeometry,
  datasetSnapshot: handleSnapshot,
});
