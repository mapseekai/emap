import { connectionPlugin } from '@mapseekai/emap/presets/headless';
import { createWorkspace, type Workspace, EmapError } from '@mapseekai/emap';
import {
  readVector,
  vectorFormatPlugin,
  type VectorDataset,
  type VectorFormat,
} from '@mapseekai/emap/data';
import { expect, it, onTestFinished, vi } from 'vitest';

async function session() {
  const workspace = await createWorkspace({ plugins: [connectionPlugin] });
  onTestFinished(() => workspace.dispose());
  return workspace;
}

function line(start: number) {
  return {
    type: 'Feature',
    id: 32,
    properties: { start },
    geometry: {
      type: 'LineString',
      coordinates: [
        [start, 0],
        [start + 1, 1],
      ],
    },
  };
}

function format(options: Partial<VectorFormat> = {}): VectorFormat {
  return {
    name: 'survey',
    extensions: ['sxy'],
    validate(files) {
      if (files.length !== 2 || !files[1].name?.endsWith('.prn'))
        throw new EmapError('INVALID_INPUT', 'Survey expects a pair');
    },
    async read(files, signal) {
      const start = new Uint8Array(await files[0].arrayBuffer())[0];
      return readVector(line(start), { id: 'survey-input', signal });
    },
    ...options,
  };
}
const input = {
  type: 'vector',
  data: [new File([Uint8Array.of(3)], 'west.SXY'), new File(['units'], 'west.prn')],
} as const;
async function install(workspace: Workspace, codec: VectorFormat) {
  const registration = workspace.use(vectorFormatPlugin(codec));
  await registration.ready;
  return registration;
}

it('validates companions before decoding and keeps registration local to one workspace', async () => {
  const a = await session(),
    b = await session();
  const read = vi.fn(format().read);
  const registration = await install(a, format({ read }));
  await expect(
    a.sources.preflightSource({ entry: { id: 'missing', ...input, data: input.data[0] } }),
  ).resolves.toEqual({ status: 'rejected', code: 'INVALID_INPUT' });
  expect(read).not.toHaveBeenCalled();
  await expect(b.addSource('west', input)).rejects.toThrow();
  await a.addSource('west', input);
  expect(a.getSource('west')?.getBounds()).toEqual([3, 0, 4, 1]);
  expect(read).toHaveBeenCalledTimes(1);
  await registration.dispose();
  await expect(a.addSource('east', input)).rejects.toThrow();
  expect(a.getSource('west')?.getBounds()).toEqual([3, 0, 4, 1]);
  await install(a, format());
  await a.addSource('east', { ...input, format: 'survey' });
  expect(a.getSource('east')?.getLayers()[0].id).not.toBe(a.getSource('west')?.getLayers()[0].id);
});

it('rejects ambiguous registrations without losing the active handler or replacing built-in codecs', async () => {
  const workspace = await session();
  await install(workspace, format());
  for (const replacement of [
    format({ name: 'second' }),
    format({ extensions: ['sxy2'] }),
    format({ name: 'zipped', extensions: ['zip'] }),
  ]) {
    await expect(install(workspace, replacement)).rejects.toThrow();
  }
  await workspace.addSource('valid', input);
  expect(workspace.getSource('valid')?.getBounds()).toEqual([3, 0, 4, 1]);
});

it('interrupts an in-flight reader even if its provider completes late', async () => {
  const workspace = await session();
  const reading = Promise.withResolvers<AbortSignal>();
  const result = Promise.withResolvers<VectorDataset>();
  const registration = await install(
    workspace,
    format({
      read(_files, signal) {
        reading.resolve(signal);
        return result.promise;
      },
    }),
  );
  const pending = expect(workspace.addSource('file', input)).rejects.toMatchObject({
    code: 'CANCELLED',
  });
  const signal = await reading.promise;
  await registration.dispose();
  expect(signal.aborted).toBe(true);
  await pending;
  result.resolve(await readVector(line(7), { id: 'old' }));
  await install(workspace, format());
  await workspace.addSource('file', input);
  expect(workspace.getSource('file')?.getBounds()).toEqual([3, 0, 4, 1]);
});

it('isolates encoder access to an owned copy, including shared arc arrays and feature records', async () => {
  const workspace = await session();
  const output = Uint8Array.of(3);
  const seen: number[][] = [];
  await install(
    workspace,
    format({
      async write(dataset) {
        seen.push(Array.from(dataset.arcs!.xx));
        dataset.arcs!.xx.fill(100);
        dataset.layers[0].data!.getRecordAt(0).start = 100;
        return [{ name: 'west.sxy', content: output }];
      },
    }),
  );
  await workspace.addSource('west', input);
  await workspace.addSource('east', { type: 'vector', data: line(10) });
  const file = await workspace.sources.exportSource('west', { format: 'survey' });
  output[0] = 100;
  expect(file).toEqual(Uint8Array.of(3));
  expect(seen).toHaveLength(1);
  expect(seen[0].sort((a, b) => a - b)).toEqual([3, 4]);
  const visible = await workspace.sources.exportSource('west');
  expect(JSON.parse(new TextDecoder().decode(visible))).toMatchObject({ features: [line(3)] });
});

it('rejects paths decoded for a table without publishing any part of the batch', async () => {
  const workspace = await session();
  await install(workspace, format());
  await expect(
    workspace.addSources([
      { ...input, id: 'a' },
      { ...input, id: 'b', type: 'table' },
    ]),
  ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  expect(workspace.getSources()).toHaveLength(0);
});
it('validates one primary file and its companion acquired from two connected resources', async () => {
  const workspace = await session();
  const invoke = vi.fn(format().read);
  await install(workspace, format({ read: invoke }));
  workspace.connections.register(
    { type: 'file', id: 'files', name: 'Survey files', assetId: 'west' },
    async () => ({
      async list() {
        return input.data.map((file) => ({
          id: file.name,
          name: file.name,
          type: 'vector' as const,
        }));
      },
      async read(id) {
        return {
          value: input.data.find((file) => file.name === id),
          complete: true,
          externalRevision: 'v1',
        };
      },
      async close() {},
    }),
  );
  await workspace.addSource('unit', {
    type: 'vector',
    format: 'survey',
    resources: input.data.map((file) => ({
      resourceId: file.name,
      connectionId: 'files',
      mode: 'linked',
    })),
  });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(workspace.getSource('unit')?.getBounds()).toEqual([3, 0, 4, 1]);
});

it('never publishes a provider-owned mutable buffer or a stale encoder response', async () => {
  const workspace = await session();
  const dataset = await readVector(line(14), { id: 'decoded' });
  const writing = Promise.withResolvers<AbortSignal>();
  const registration = await install(
    workspace,
    format({
      async read() {
        return dataset;
      },
      write(_data, signal) {
        writing.resolve(signal);
        return new Promise(() => {});
      },
    }),
  );
  await workspace.addSource('west', input);
  dataset.arcs!.xx.fill(20);
  dataset.layers[0].data!.getRecordAt(0).start = 20;
  expect(
    JSON.parse(new TextDecoder().decode(await workspace.sources.exportSource('west'))),
  ).toMatchObject({ features: [line(14)] });
  const saving = expect(
    workspace.sources.exportSource('west', { format: 'survey' }),
  ).rejects.toMatchObject({ code: 'CANCELLED' });
  const signal = await writing.promise;
  await registration.dispose();
  await saving;
  expect(signal.aborted).toBe(true);
  await workspace.removeSource('west');
  expect(workspace.getSources()).toHaveLength(0);
});
