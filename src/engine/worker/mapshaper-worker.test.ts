import type { TaskOutput } from '@mapseekai/tasklane/host';
import mapshaper from 'mapshaper';
import { afterAll, expect, it, vi } from 'vitest';
import {
  getDefaultMapshaperAdapter,
  type PackedSession,
  type ParsedCommand,
} from '../../integrations/mapshaper/adapter';
import {
  decodeWorkerData,
  encodeWorkerPacket,
  type WorkerDataPacket,
} from '../../integrations/mapshaper/binary';

interface Request {
  cmd?: string;
  commands?: ParsedCommand[];
  bytes: WorkerDataPacket;
  inputFiles?: Record<string, Uint8Array | string>;
}

type Run = (payload: Request) => Promise<TaskOutput<WorkerDataPacket>>;
const handlers = vi.hoisted(() => ({ run: undefined as Run | undefined }));
vi.mock('@mapseekai/tasklane/host', async (load) => ({
  ...(await load<typeof import('@mapseekai/tasklane/host')>()),
  browserHost: () => ({}),
  serve: (_port: unknown, value: { mapshaper: Run }) => {
    handlers.run = value.mapshaper;
  },
}));

vi.stubGlobal('self', {});
afterAll(() => vi.unstubAllGlobals());

it('reports an error when a command produces no default target', async () => {
  await import('./mapshaper-worker');
  const adapter = getDefaultMapshaperAdapter();
  const dataset = { layers: [{ name: 'empty', shapes: [] }], info: {} };
  const packed = await adapter.exportDatasetsToPack([dataset], { compact: false });
  const commands = vi
    .spyOn(mapshaper.internal, 'runParsedCommands')
    .mockImplementationOnce((_steps, job, callback) =>
      callback(null, { ...job, catalog: { ...job.catalog, getDefaultTargets: () => [] } }),
    );
  try {
    await expect(
      handlers.run!({ cmd: '-target missing', bytes: encodeWorkerPacket(packed) }),
    ).rejects.toThrow('mapshaper command completed but produced no default target');
  } finally {
    commands.mockRestore();
  }
});

it.each([
  'string',
  'parsed',
] as const)('preserves ordered layer field edits across the worker boundary (%s commands)', async (mode) => {
  await import('./mapshaper-worker');
  const adapter = getDefaultMapshaperAdapter();
  const input = await adapter.runImport('-i places.geojson', {
    'places.geojson': JSON.stringify({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [1, 2] },
          properties: { active: true, visible: false },
        },
      ],
    }),
  });
  input.layers[0].fields = [
    { name: 'active', type: 'boolean' },
    { name: 'visible', type: 'boolean' },
  ];
  const packed = await adapter.exportDatasetsToPack([input], { compact: false });
  const cmd = '-rename-fields selected=active -filter-fields selected';
  const steps = (): ParsedCommand[] => [
    { name: 'rename-fields', options: { fields: ['selected=active'] } },
    { name: 'filter-fields', options: { fields: ['selected'] } },
  ];
  const request = mode === 'string' ? { cmd } : { commands: steps() };
  const out = await handlers.run!({ ...request, bytes: encodeWorkerPacket(packed) });
  const { datasets } = await adapter.restoreSessionData(
    await decodeWorkerData<PackedSession>(out.value),
  );
  const localInput = (await adapter.restoreSessionData(packed)).datasets[0];
  const local =
    mode === 'string'
      ? await adapter.runOnDataset(cmd, localInput)
      : await adapter.runOnDatasetParsed(steps(), localInput);
  const shape = (layer: (typeof local.layers)[number]) => ({
    records: layer.data?.getRecords?.(),
    fields: layer.fields,
    shapes: layer.shapes,
  });
  expect(shape(datasets[0].layers[0])).toEqual(shape(local.layers[0]));
  expect(shape(datasets[0].layers[0])).toEqual({
    records: [{ selected: true }],
    fields: [{ name: 'selected', type: 'boolean' }],
    shapes: [[[1, 2]]],
  });
});
