import { collectTransferables } from './transferables';
import {
  encodeWorkerPacket,
  workerPacketTransfers,
  decodeWorkerData,
  type WorkerDataPacket,
} from '../../integrations/mapshaper/binary';
import {
  attachInputFiles,
  exportDatasetSession,
  restoreDatasetSession,
  runDatasetCommands,
} from '../../integrations/mapshaper/command-pipeline';
import '../../integrations/mapshaper/browser-shim';
import mapshaper from 'mapshaper';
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

interface RunRequest {
  cmd?: string;
  commands?: ParsedCommand[];
  bytes: Uint8Array | WorkerDataPacket;
  inputFiles?: RunnerInputFiles;
}

async function handleRun(req: RunRequest) {
  const { cmd, commands: parsed, bytes, inputFiles } = req;
  const packed = await decodeWorkerData<PackedSession>(bytes);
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
  return encodeResult(await exportDatasetSession(runtime, [result], { compact: false }));
}

function encodeResult(packed: PackedSession, preserveSparseValues = false) {
  const bytes = encodeWorkerPacket(packed, collectTransferables(packed), preserveSparseValues);
  return output(bytes, workerPacketTransfers(bytes));
}

serve(browserHost(self as unknown as Parameters<typeof browserHost>[0]), {
  mapshaper: (payload) => handleRun(payload as RunRequest),
});
