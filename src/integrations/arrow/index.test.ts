import { Field, RecordBatch, Schema, Table, tableFromIPC, tableToIPC } from 'apache-arrow';
import { describe, it, expect } from 'vitest';
import { createWorkspace } from '../../runtime/presets/headless';
import { mutationPlugin, historyPlugin } from '../../runtime/plugins/editing/mutation';
import { readVector, writeVector } from '../../runtime/plugins/data/io';
import { fromArrowTable, toArrowTable, importGeoArrow, exportGeoArrow } from './index';

async function annotated() {
  const dataset = await readVector(
    {
      type: 'Feature',
      id: 'road',
      geometry: { type: 'Point', coordinates: [100, 40] },
      properties: { label: 'Road' },
    },
    { id: 'seed' },
  );
  const table = await toArrowTable(dataset);
  const fields = table.schema.fields.map((field) =>
    field.name === 'label'
      ? new Field(field.name, field.type, field.nullable, new Map([['custom', 'annotation']]))
      : field,
  );
  const schema = new Schema(fields, table.schema.metadata);
  return new Table(
    schema,
    table.batches.map((batch) => new RecordBatch(schema, batch.data)),
  );
}
const metadata = (table: Table, name = 'label') =>
  table.schema.fields.find((field) => field.name === name)?.metadata;
describe('native Arrow bridge', () => {
  it('round trips table annotations independently from mutable Arrow buffers', async () => {
    const seed = await annotated();
    const vector = await fromArrowTable(seed);
    metadata(seed)?.set('custom', 'changed');
    const ipc = await exportGeoArrow(vector);
    const table = tableFromIPC(ipc);
    expect(metadata(table)).toEqual(new Map([['custom', 'annotation']]));
    expect(table.getChild('label')?.get(0)).toBe('Road');
    expect((await importGeoArrow(ipc)).layers[0].featureIds[0]).toBe('road');
  });
  it('keeps metadata attached to the renamed field across edits, export and undo, and discards it on removal', async () => {
    const w = await createWorkspace({ plugins: [mutationPlugin, historyPlugin] });
    try {
      const data = await readVector(tableToIPC(await annotated(), 'file'), { id: 'input' });
      await w.addSource('a', { type: 'vector', format: 'native', data });
      const target = { sourceId: 'a', dataLayerId: w.getSource('a')!.getLayers()[0].id };
      const output = async () =>
        tableFromIPC(await w.sources.exportSource('a', { format: 'geoarrow' }));
      expect(metadata(await output())).toEqual(new Map([['custom', 'annotation']]));
      await w.mutation.apply({
        base: [w.mutation.snapshot(target)],
        changes: [
          { type: 'field.rename', target, fields: { label: 'category' } },
          {
            type: 'attribute.update',
            target: { ...target, featureId: 'road' },
            set: { category: 'edited' },
          },
        ],
      });
      const after = await output();
      expect(metadata(after, 'category')).toEqual(new Map([['custom', 'annotation']]));
      expect(after.getChild('category')?.get(0)).toBe('edited');
      expect(after.getChild('label')).toBeNull();
      await w.history.undoAsync();
      expect((await output()).getChild('label')?.get(0)).toBe('Road');
      await w.history.redoAsync();
      await w.mutation.apply({
        base: [w.mutation.snapshot(target)],
        changes: [
          { type: 'field.remove', target, name: 'category' },
          {
            type: 'field.add',
            target,
            field: { name: 'category', type: 'string', defaultValue: 'new' },
          },
        ],
      });
      const replaced = await output();
      expect(metadata(replaced, 'category')?.has('custom')).toBe(false);
      expect(replaced.getChild('category')?.get(0)).toBe('new');
    } finally {
      await w.dispose();
    }
  });
  it.each(['arrow', 'feather', 'arrows'])(
    'accepts %s and exports both GeoArrow and GeoParquet via the file path',
    async (ext) => {
      const seed = await annotated();
      const data = await readVector(
        new File(
          [new Uint8Array(tableToIPC(seed, ext === 'arrows' ? 'stream' : 'file'))],
          'roads.' + ext,
        ),
        { id: 'src' },
      );
      expect(data.layers[0].geometry_type).toBe('point');
      for (const format of ['geoarrow', 'geoparquet']) {
        const [file] = await writeVector(data, { format });
        expect(file.content.byteLength).toBeGreaterThan(0);
        const copy = await readVector(file.content, { id: 'copy' });
        expect(copy.layers[0].data?.getRecordAt(0)).toEqual({ label: 'Road' });
      }
    },
  );
});

it('refuses non-string attribute annotations before constructing a table', async () => {
  const vector = await fromArrowTable(await annotated());
  const field = vector.layers[0].fields![0];
  Reflect.set(field, 'metadata', { custom: 234 });
  await expect(toArrowTable(vector)).rejects.toThrow(/annotation/);
});
