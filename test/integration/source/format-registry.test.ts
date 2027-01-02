import { expect, it } from 'vitest';
import { createWorkspace, editorPreset } from '../../../src';
import {
  readVector,
  vectorFormatPlugin,
  type VectorFile,
} from '../../../src/runtime/plugins/data/io';

const seed = {
  type: 'Feature',
  id: 4,
  properties: { name: 'data' },
  geometry: {
    type: 'LineString',
    coordinates: [
      [0, 0],
      [2, 2],
    ],
  },
};

it('revokes the encoder on unload, keeps public and mutable private records isolated, and releases all leases', async () => {
  const w = await createWorkspace({ preset: editorPreset });
  try {
    const entered = Promise.withResolvers<AbortSignal>();
    const pending = Promise.withResolvers<VectorFile[]>();
    const codec = w.use(
      vectorFormatPlugin({
        name: 'sketch',
        extensions: ['sketch0', 'sketch1'],
        validate() {},
        read: async () => readVector(seed, { id: 'seed' }),
        write: async (data, signal) => {
          data.arcs!.xx[0] = 500;
          data.layers[0].data!.getRecords()[0].name = 'private';
          entered.resolve(signal);
          return pending.promise;
        },
      }),
    );
    await codec.ready;
    await w.addSource('data', { type: 'vector', data: new File(['0'], 'road.sketch0') });
    await w.history.clear();
    const request = w.sources.exportSource('data', { format: 'sketch' });
    const outcome = expect(request).rejects.toMatchObject({ code: 'CANCELLED' });
    const signal = await entered.promise;
    expect(signal.aborted).toBe(false);
    const ref = {
      sourceId: 'data',
      dataLayerId: w.getSource('data')!.getLayers()[0].id,
      featureId: 4,
    };
    expect(w.getProperties(ref).name).toBe('data');
    expect(w.features.bounds(ref)).toEqual([0, 0, 2, 2]);
    await codec.dispose();
    expect(signal.aborted).toBe(true);
    await outcome;
    pending.resolve([{ name: 'ignored.bin', content: Uint8Array.of(99) }]);
    expect(w.features.bounds(ref)).toEqual([0, 0, 2, 2]);
    expect(w.getProperties(ref).name).toBe('data');
    await w.removeSource('data');
    expect(w.hasSource('data')).toBe(false);
  } finally {
    await w.dispose();
  }
});

it('installs custom readers and writers together, preserves extension ownership on conflicts and rejects ambiguous SDK byte exports', async () => {
  const w = await createWorkspace();
  try {
    const bytes = Uint8Array.of(4, 12, 23, 34, 45, 200);
    const definition = {
      name: 'survey',
      extensions: ['survey1', 'survey2'],
      validate() {},
      read: async () => readVector(seed, { id: 'seed' }),
      write: async () => [
        { name: 'a.survey', content: bytes.subarray(1, 3) },
        { name: 'b.survey', content: bytes.subarray(3, 5) },
      ],
    };
    const handle = w.use(vectorFormatPlugin(definition));
    await handle.ready;
    for (const duplicate of ['survey1', 'survey2', 'arrows', 'arrow', 'zip']) {
      const failed = w.use(
        vectorFormatPlugin({ ...definition, name: 'secondary', extensions: ['other', duplicate] }),
      );
      await expect(failed.ready).rejects.toThrow();
      await expect(
        w.addSource('missing', { type: 'vector', data: new File(['input'], 'data.other') }),
      ).rejects.toThrow();
    }
    for (const ext of definition.extensions) {
      await w.addSource(ext, { type: 'vector', data: new File(['input'], 'data.' + ext) });
      await expect(w.sources.exportSource(ext, { format: 'survey' })).rejects.toMatchObject({
        code: 'AMBIGUOUS_LAYER',
      });
      expect(w.getSource(ext)!.getBounds()).toEqual([0, 0, 2, 2]);
    }
    await handle.dispose();
    await expect(w.sources.exportSource('survey1', { format: 'survey' })).rejects.toThrow();
    const replacement = w.use(vectorFormatPlugin({ ...definition, name: 'next' }));
    await replacement.ready;
    await handle.dispose();
    await w.addSource('replacement', { type: 'vector', data: new File(['input'], 'data.survey1') });
    expect(w.getSource('replacement')?.getBounds()).toEqual([0, 0, 2, 2]);
  } finally {
    await w.dispose();
  }
});

it.each(['reader', 'writer'] as const)(
  'remains scoped to its owner through disposal from the running %s and immediate re-registration',
  async (part) => {
    const w = await createWorkspace();
    try {
      const ready = await readVector(seed, { id: 'registered' });
      const signals: AbortSignal[] = [];
      const entry = { type: 'vector' as const, data: new File(['example'], 'file.rowstore') };

      const registration = w.use(
        vectorFormatPlugin({
          name: 'rowstore',
          extensions: ['rowstore0'],
          validate() {},
          async read(_files, signal) {
            if (part === 'reader') {
              signals.push(signal);
              await registration.dispose();
              throw new Error('late read');
            }
            return ready;
          },
          async write(_data, signal) {
            signals.push(signal);
            await registration.dispose();
            return [{ name: 'file.rows', content: Uint8Array.of(12) }];
          },
        }),
      );

      await registration.ready;
      if (part === 'writer') await w.addSource('active', entry);
      await expect(
        part === 'reader'
          ? w.addSource('active', entry)
          : w.sources.exportSource('active', { format: 'rowstore' }),
      ).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(signals[0].aborted).toBe(true);
      expect(w.hasSource('active')).toBe(part === 'writer');
      const fresh = w.use(
        vectorFormatPlugin({
          name: 'rowstore',
          extensions: ['rowstore0'],
          validate() {},
          read: async () => ready,
          write: async () => [{ name: 'row.data', content: Uint8Array.of(8, 9) }],
        }),
      );
      await fresh.ready;
      await registration.dispose();
      await w.addSource('retry', entry);
      expect(await w.sources.exportSource('retry', { format: 'rowstore' })).toEqual(
        Uint8Array.of(8, 9),
      );
    } finally {
      await w.dispose();
    }
  },
);
