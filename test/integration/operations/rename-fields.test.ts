import {
  Emap,
  getDefaultMapshaperAdapter,
  type LayerFieldDefinition,
  type MapshaperLayer,
  type RenameFieldsOptions,
  TopologySource,
} from '@mapseekai/emap';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const target = { source: 'features', target: 'points' };

function points(
  records: Record<string, unknown>[],
  identity: Pick<MapshaperLayer, 'name' | 'id'> = { name: target.target },
): MapshaperLayer {
  return {
    ...identity,
    geometry_type: 'point',
    shapes: records.map((_, index) => [[index, 0]]),
    data: getDefaultMapshaperAdapter().createDataTable(records),
  };
}

async function addLayers(map: Emap, ...layers: MapshaperLayer[]) {
  const source = new TopologySource(target.source);
  await source.replaceDataset({ layers, info: { crs_string: 'EPSG:4326' } });
  await map.addSource(source.id, source);
  return (index = 0) => source.getLayers()[index].data?.getRecords?.();
}

describe('map.ops.renameFields', () => {
  let map: Emap;

  beforeEach(async () => {
    map = await Emap.create({ preset: 'headless' });
  });

  afterEach(async () => {
    await map.dispose();
  });

  it.each<{ label: string; mapping: RenameFieldsOptions['mapping'] }>([
    { label: 'documented', mapping: { ' old name ': ' new name ' } },
    { label: 'historical', mapping: { 'new name': 'old name' } },
  ])('accepts the $label mapping when only its source fields exist', async ({ mapping }) => {
    const read = await addLayers(map, points([{ 'old name': 7, keep: 8 }]));

    expect(await map.ops.renameFields({ ...target, mapping })).toMatchObject({ ok: true });
    expect(read()).toEqual([{ 'new name': 7, keep: 8 }]);
  });

  it('uses the last legacy destination for a repeated source', async () => {
    const read = await addLayers(map, points([{ A: 7, keep: 8 }]));

    expect(
      await map.ops.renameFields({ ...target, mapping: { OUT1: 'A', OUT2: 'A' } }),
    ).toMatchObject({ ok: true });
    expect(read()).toEqual([{ OUT2: 7, keep: 8 }]);
  });

  it('accepts legacy quoting and preserves literal quotes in an explicit mapping', async () => {
    const read = await addLayers(
      map,
      points([{ OLD: 7 }]),
      points([{ '"OLD"': 8, OLD: 9, constructor: 'kept' }], { name: 'quoted' }),
    );

    expect(await map.ops.renameFields({ ...target, mapping: { '"NEW"': '"OLD"' } })).toMatchObject({
      ok: true,
    });
    expect(read()).toEqual([{ NEW: 7 }]);
    expect(
      await map.ops.renameFields({
        ...target,
        target: 'quoted',
        mapping: { '"OLD"': '"NEW"' },
        direction: 'old-to-new',
      }),
    ).toMatchObject({ ok: true });
    expect(read(1)).toEqual([{ '"NEW"': 8, OLD: 9, constructor: 'kept' }]);
  });

  it('moves a chain simultaneously with one undo entry', async () => {
    const original = { A: 1, B: 2, keep: 3 };
    const renamed = { B: 1, C: 2, keep: 3 };
    const read = await addLayers(map, points([{ ...original }]));
    const history = vi.fn();
    map.on('historychange', history);

    expect(await map.ops.renameFields({ ...target, mapping: { A: 'B', B: 'C' } })).toMatchObject({
      ok: true,
    });
    expect(read()).toEqual([renamed]);
    expect(history).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ label: 'Rename fields points' }),
    );
    expect(map.undo()).toBe(true);
    expect(read()).toEqual([original]);
    expect(map.canUndo()).toBe(false);
    expect(map.redo()).toBe(true);
    expect(read()).toEqual([renamed]);
  });

  it('uses historical quote parsing when both the quoted and unquoted field exist', async () => {
    const read = await addLayers(map, points([{ OLD: 7, '"OLD"': 8 }]));
    expect(await map.ops.renameFields({ ...target, mapping: { NEW: '"OLD"' } })).toMatchObject({
      ok: true,
    });
    expect(read()).toEqual([{ NEW: 7, '"OLD"': 8 }]);
  });

  it('uses the sole lossless direction when a legacy quote alias would overwrite a column', async () => {
    const read = await addLayers(map, points([{ A: 1, B: 2 }]));
    expect(await map.ops.renameFields({ ...target, mapping: { A: '"B"' } })).toMatchObject({
      ok: true,
    });
    expect(read()).toEqual([{ '"B"': 1, B: 2 }]);
  });

  it('keeps the historical column order when old field names are integers', async () => {
    const read = await addLayers(map, points([{ '1': 11, '2': 22, keep: 33 }]));
    expect(await map.ops.renameFields({ ...target, mapping: { A: '2', Z: '1' } })).toMatchObject({
      ok: true,
    });
    expect(Object.entries(read()![0])).toEqual([
      ['Z', 11],
      ['A', 22],
      ['keep', 33],
    ]);
    expect(map.getSource(target.source)!.getLayers()[0].data!.getFields!()).toEqual([
      'Z',
      'A',
      'keep',
    ]);
  });

  it('keeps earlier feature edits replayable across a successful rename', async () => {
    const read = await addLayers(map, points([{ A: 1 }]));
    const feature = { source: target.source, layer: target.target, id: 0 };
    expect(map.attributes.setFeatureProperty(feature, 'A', 2).ok).toBe(true);
    expect(await map.ops.renameFields({ ...target, mapping: { A: 'B' } })).toMatchObject({
      ok: true,
    });
    expect(map.undo()).toBe(true);
    expect(read()).toEqual([{ A: 2 }]);
    expect(map.undo()).toBe(true);
    expect(read()).toEqual([{ A: 1 }]);
    expect(map.redo()).toBe(true);
    expect(read()).toEqual([{ A: 2 }]);
    expect(map.redo()).toBe(true);
    expect(read()).toEqual([{ B: 2 }]);
  });

  it.each([
    { label: 'omitted direction', options: {}, renamed: { A: 2, B: 3, C: 1 } },
    { label: 'old-to-new', options: { direction: 'old-to-new' }, renamed: { A: 3, B: 1, C: 2 } },
    { label: 'new-to-old', options: { direction: 'new-to-old' }, renamed: { A: 2, B: 3, C: 1 } },
  ] as const)('rotates three fields with $label in one reversible edit', async ({
    options,
    renamed,
  }) => {
    const original = { A: 1, B: 2, C: 3 };
    const read = await addLayers(map, points([{ ...original }]));

    expect(
      await map.ops.renameFields({
        ...target,
        mapping: { A: 'B', B: 'C', C: 'A' },
        ...options,
      }),
    ).toMatchObject({ ok: true });
    expect(read()).toEqual([renamed]);
    expect(map.undo()).toBe(true);
    expect(read()).toEqual([original]);
    expect(map.canUndo()).toBe(false);
    expect(map.redo()).toBe(true);
    expect(read()).toEqual([renamed]);
  });

  it('rejects an occupied destination and preserves undo and redo history', async () => {
    const read = await addLayers(map, points([{ A: 1, B: 2 }]));
    const feature = { source: target.source, layer: target.target, id: 0 };
    expect(map.attributes.setFeatureProperty(feature, 'A', 3).ok).toBe(true);
    expect(map.attributes.setFeatureProperty(feature, 'B', 4).ok).toBe(true);
    expect(map.undo()).toBe(true);

    const result = await map.ops.renameFields({ ...target, mapping: { A: 'B' } });
    expect(result).toMatchObject({ ok: false, error: { kind: 'validation' } });
    expect(read()).toEqual([{ A: 3, B: 2 }]);
    expect(map.canUndo()).toBe(true);
    expect(map.redo()).toBe(true);
    expect(read()).toEqual([{ A: 3, B: 4 }]);
    expect(map.undo()).toBe(true);
    expect(map.undo()).toBe(true);
    expect(read()).toEqual([{ A: 1, B: 2 }]);
    expect(map.canUndo()).toBe(false);
  });

  it('preserves and protects fields that first appear in later rows', async () => {
    const read = await addLayers(map, points([{ A: 1 }, { A: 2, B: 3 }]));

    expect(await map.ops.renameFields({ ...target, mapping: { C: 'A' } })).toMatchObject({
      ok: true,
    });
    const renamed = [{ C: 1 }, { C: 2, B: 3 }];
    expect(read()).toEqual(renamed);

    expect(
      await map.ops.renameFields({ ...target, mapping: { C: 'B' }, direction: 'old-to-new' }),
    ).toMatchObject({ ok: false, error: { kind: 'validation' } });
    expect(read()).toEqual(renamed);
  });

  it('resolves each queued rename against the preceding edit', async () => {
    const read = await addLayers(map, points([{ A: 7 }]));

    const results = await Promise.all([
      map.ops.renameFields({ ...target, mapping: { A: 'B' } }),
      map.ops.renameFields({ ...target, mapping: { B: 'C' } }),
    ]);
    expect(results.map(({ ok }) => ok)).toEqual([true, true]);
    expect(read()).toEqual([{ C: 7 }]);
    expect(map.undo()).toBe(true);
    expect(read()).toEqual([{ B: 7 }]);
    expect(map.undo()).toBe(true);
    expect(read()).toEqual([{ A: 7 }]);
  });

  it('rolls a batch rename back with its transaction and retains the selection', async () => {
    const read = await addLayers(map, points([{ A: 1, B: 2 }]));
    const layer = map.layers.resolve(target.source, target.target);
    const selected = [{ source: target.source, layer: layer!.id!, id: 0 }];
    map.select(selected);
    const transaction = map.beginTransaction();

    expect(await map.ops.renameFields({ ...target, mapping: { A: 'B', B: 'C' } })).toMatchObject({
      ok: true,
    });
    expect(read()).toEqual([{ B: 1, C: 2 }]);
    expect(map.getSelection()).toEqual(selected);
    await transaction.rollback();
    expect(read()).toEqual([{ A: 1, B: 2 }]);
    expect(map.getSelection()).toEqual(selected);
    expect(map.canUndo()).toBe(false);
  });

  it.each(['name', 'UUID'])('targets the exact layer by %s', async (selector) => {
    const read = await addLayers(
      map,
      points([{ A: 1 }], { name: 'places' }),
      points([{ A: 2 }], { name: 'roads' }),
      points([{ A: 3 }], { name: 'places,roads', id: 'selected-layer' }),
    );

    const layer = map.layers.resolve(target.source, 2);
    expect(
      await map.ops.renameFields({
        ...target,
        target: selector === 'name' ? layer!.name! : layer!.id!,
        mapping: { B: 'A' },
      }),
    ).toMatchObject({ ok: true });
    expect(read(0)).toEqual([{ A: 1 }]);
    expect(read(1)).toEqual([{ A: 2 }]);
    expect(read(2)).toEqual([{ B: 3 }]);
  });

  it('renames a typed field with no records and preserves its schema on undo and redo', async () => {
    const original: LayerFieldDefinition[] = [
      { name: 'A', type: 'number', defaultValue: 7 },
      { name: 'keep', type: 'boolean', defaultValue: false },
    ];
    const renamed = [{ ...original[0], name: 'B' }, original[1]];
    const source = await map.createLayer(target.source, {
      name: target.target,
      geometryType: 'point',
      crs: 'EPSG:4326',
      fields: original,
    });
    const layer = () => source.getLayers()[0];

    expect(await map.ops.renameFields({ ...target, mapping: { A: 'B' } })).toMatchObject({
      ok: true,
    });
    expect(layer().fields).toEqual(renamed);
    expect(layer().data?.getFields?.()).toEqual(['B', 'keep']);
    expect(layer().data?.getRecords?.()).toEqual([]);
    expect(map.undo()).toBe(true);
    expect(layer().fields).toEqual(original);
    expect(map.redo()).toBe(true);
    expect(layer().fields).toEqual(renamed);
  });

  it('rejects mixed directions and duplicate destinations without changing records', async () => {
    const read = await addLayers(map, points([{ A: 1, B: 2 }]));

    const mixed = await map.ops.renameFields({ ...target, mapping: { A: 'C', D: 'B' } });
    expect(mixed.ok).toBe(false);
    const duplicate = await map.ops.renameFields({ ...target, mapping: { A: 'C', B: 'C' } });
    expect(duplicate).toMatchObject({ ok: false, error: { kind: 'validation' } });
    expect(read()).toEqual([{ A: 1, B: 2 }]);
    expect(map.canUndo()).toBe(false);
  });

  it.each([
    'record fields',
    'empty declared fields',
  ])('tracks subsequent single-field edits on %s after a batch rename', async (kind) => {
    if (kind === 'record fields') await addLayers(map, points([{ A: 7 }]));
    else
      await map.createLayer(target.source, {
        name: target.target,
        geometryType: 'point',
        crs: 'EPSG:4326',
        fields: [{ name: 'A', type: 'number', defaultValue: 7 }],
      });
    const fields = () => map.getSource(target.source)!.getLayers()[0].data!.getFields!();
    expect(await map.ops.renameFields({ ...target, mapping: { A: 'B' } })).toMatchObject({
      ok: true,
    });
    expect(map.attributes.renameField({ ...target, from: 'B', to: 'C' }).ok).toBe(true);
    expect(fields()).toEqual(['C']);
    expect(map.attributes.removeField({ ...target, field: 'C' }).ok).toBe(true);
    expect(fields()).toEqual([]);
    expect(await map.ops.renameFields({ ...target, mapping: { R: 'C' } })).toMatchObject({
      ok: false,
    });
    expect(map.undo()).toBe(true);
    expect(fields()).toEqual(['C']);
    expect(map.undo()).toBe(true);
    expect(fields()).toEqual(['B']);
  });

  it('returns validation errors for invalid mapping syntax', async () => {
    await addLayers(map, points([{ A: 1 }]));
    const invalid: Record<string, string>[] = [
      {},
      { '': 'B' },
      { A: '' },
      { 'A,B': 'C' },
      { 'A=B': 'C' },
      { A: 'B,C' },
      { A: 'B=C' },
    ];

    for (const mapping of invalid) {
      expect(await map.ops.renameFields({ ...target, mapping })).toMatchObject({
        ok: false,
        error: { kind: 'validation', field: 'mapping' },
      });
    }
    expect(map.canUndo()).toBe(false);
  });

  it('returns a validation error for a non-string field name from JavaScript', async () => {
    await addLayers(map, points([{ A: 1 }]));

    await expect(
      Reflect.apply(map.ops.renameFields, map.ops, [{ ...target, mapping: { A: 7 } }]),
    ).resolves.toMatchObject({ ok: false, error: { kind: 'validation', field: 'mapping' } });
    expect(map.canUndo()).toBe(false);
  });
});
