import type { TaskOutput } from '@mapseekai/tasklane/host';
import mapshaper from 'mapshaper';
import { afterAll, expect, it, vi } from 'vitest';
import {
  getDefaultMapshaperAdapter,
  type ParsedCommand,
} from '../../integrations/mapshaper/adapter';
import {
  decodeWorkerSession,
  encodeWorkerPacket,
  type WorkerDataPacket,
} from '../../integrations/mapshaper/binary';
import { attachWorkerLayerIds } from '../../integrations/mapshaper/command-pipeline';
import type { MapshaperLayer } from '../../shared/types/mapshaper-types';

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

it.each(['string', 'parsed'] as const)(
  'preserves ordered layer field edits across the worker boundary (%s commands)',
  async (mode) => {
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
    const { datasets } = await adapter.restoreSessionData(await decodeWorkerSession(out.value));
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
  },
);

const explicitTargetFixture = () => {
  const adapter = getDefaultMapshaperAdapter();
  const layer = (name: string, x: boolean): MapshaperLayer => ({
    name,
    geometry_type: 'point',
    shapes: [[[1, 2]]],
    data: adapter.createDataTable([{ x, keep: !x }]),
    fields: [
      { name: 'x', type: 'boolean' },
      { name: 'keep', type: 'boolean' },
    ],
  });
  return { layers: [layer('first', true), layer('second', false)] };
};

it('keeps the surviving layer ID through worker transport after dropping and renaming layers', async () => {
  await import('./mapshaper-worker');
  const adapter = getDefaultMapshaperAdapter();
  const dataset = explicitTargetFixture();
  const [first, second] = dataset.layers;
  first.id = 'bfe5fa08-e44c-4665-9d24-d138051c52f8';
  second.id = 'c050ae77-a9bd-4141-8483-d51514ef554b';
  const packed = await adapter.exportDatasetsToPack([dataset], { compact: false });
  attachWorkerLayerIds(packed, dataset.layers);

  const output = await handlers.run!({
    cmd: '-drop target=first -rename-layers renamed target=second',
    bytes: encodeWorkerPacket(packed),
  });
  const { datasets } = await adapter.restoreSessionData(await decodeWorkerSession(output.value));
  expect(datasets[0].layers.map(({ id, name }) => ({ id, name }))).toEqual([
    { id: second.id, name: 'renamed' },
  ]);
});

const fieldState = (layers: MapshaperLayer[]) =>
  layers.map((layer) => ({
    name: layer.name,
    fields: layer.fields?.map((field) => field.name),
    records: layer.data?.getRecords?.(),
  }));

it.each([
  ['rename-fields moved=x', { fields: ['moved', 'keep'], records: [{ moved: false, keep: true }] }],
  ['filter-fields keep', { fields: ['keep'], records: [{ keep: true }] }],
] as const)(
  'applies %s to the explicit target in the adapter and worker',
  async (command, second) => {
    await import('./mapshaper-worker');
    const adapter = getDefaultMapshaperAdapter();
    const dataset = explicitTargetFixture();
    const packed = await adapter.exportDatasetsToPack([dataset], { compact: false });
    const cmd = `-target first -${command} target=second`;
    const out = await handlers.run!({ cmd, bytes: encodeWorkerPacket(packed) });
    const { datasets } = await adapter.restoreSessionData(await decodeWorkerSession(out.value));
    const local = await adapter.runOnDataset(cmd, dataset);
    const expected = [
      { name: 'first', fields: ['x', 'keep'], records: [{ x: true, keep: false }] },
      { name: 'second', ...second },
    ];
    expect(fieldState(local.layers)).toEqual(expected);
    expect(fieldState(datasets[0].layers)).toEqual(expected);
  },
);

it.each([
  '-if false -rename-fields moved=x target=missing -endif',
  '-if false -rename-fields moved=x target=second -endif',
  '-stop -rename-fields moved=x target=second',
])('leaves field metadata alone when Mapshaper skips %s', async (commands) => {
  const adapter = getDefaultMapshaperAdapter();
  const result = await adapter.runOnDataset(`-target first ${commands}`, explicitTargetFixture());
  expect(fieldState(result.layers)).toEqual(fieldState(explicitTargetFixture().layers));
});

it.each([
  ['-rename-fields moved=x target=missing', '[rename-fields] Missing layer: missing'],
  [
    '-i third.geojson -filter-fields absent target=*',
    '[filter-fields] This command does not support targetting layers from different datasets',
  ],
] as const)('reports the native target error for %s', async (commands, error) => {
  const adapter = getDefaultMapshaperAdapter();
  const dataset = explicitTargetFixture();
  const inputFiles = {
    'third.geojson': JSON.stringify({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [3, 4] },
      properties: { x: true },
    }),
  };
  await expect(adapter.runOnDataset(commands, dataset, inputFiles)).rejects.toThrow(error);
  expect(fieldState(dataset.layers)).toEqual(fieldState(explicitTargetFixture().layers));
});

it('leaves the input layers unchanged when field validation fails on an explicit target', async () => {
  const adapter = getDefaultMapshaperAdapter();
  const dataset = explicitTargetFixture();
  const layerKeys = dataset.layers.map((layer) => Object.keys(layer));
  const originalFields = fieldState(explicitTargetFixture().layers);
  await expect(
    adapter.runOnDataset('-filter-fields absent target=second', dataset),
  ).rejects.toThrow('[filter-fields] Table is missing one or more fields');
  expect(fieldState(dataset.layers)).toEqual(originalFields);
  expect(dataset.layers.map((layer) => Object.keys(layer))).toEqual(layerKeys);
});
