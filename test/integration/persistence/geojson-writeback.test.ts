import { connectionPlugin } from '@mapseekai/emap/presets/headless';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createWorkspace, type CRS, CRSDefinitions, editorPreset } from '../../../src';
import type { SaveReceipt, WriteBundle } from '../../../src/domain/connections/persistence';
import { persistencePlugin } from '../../../src/runtime/plugins/persistence';
import { vectorFormatPlugin } from '../../../src/runtime/plugins/data/format';

const { WGS84, WebMercator } = CRSDefinitions;
const original = { connectionId: 'files', resourceId: 'in', mode: 'cached' } as const;
const copy = { connectionId: 'files', resourceId: 'out', format: 'geojson' };

async function project(crs: CRS = WGS84, properties: Record<string, unknown> = {}) {
  const workspace = await createWorkspace({
    crs,
    preset: editorPreset,
    plugins: [connectionPlugin, persistencePlugin],
  });
  onTestFinished(() => workspace.dispose());
  const content = new Map<string, unknown>();
  const revisions = new Map([['in', 'r1']]);
  const receipts = new Map<string, SaveReceipt>();
  const prepare = vi.fn(async ({ requestId, target, files }: WriteBundle) => ({
    rollback: async () => {},
    commit: async () => {
      const { resourceId } = target;
      const externalRevision = crypto.randomUUID();
      const receipt = { resourceId, externalRevision, requestId };
      receipts.set(requestId, receipt);
      content.set(resourceId, files[0].content.slice());
      revisions.set(resourceId, externalRevision);
      return receipt;
    },
  }));
  workspace.connections.register(
    { id: 'files', name: 'points', type: 'file', assetId: 'points' },
    async () => ({
      list: async () => [],
      read: async (id) => ({
        value: content.get(id),
        complete: true,
        externalRevision: revisions.get(id),
      }),
      prepare,
      inspect: async (id) => receipts.get(id),
      close: async () => {},
    }),
  );
  async function load(
    coordinates: number[],
    definition?: { crs?: CRS; sourceCrs?: CRS; options?: { idField: string } },
    defaultCrs?: CRS,
  ) {
    content.set('in', {
      type: 'Feature',
      id: 'a',
      properties,
      geometry: { type: 'Point', coordinates },
    });
    await workspace.addSources(
      [
        {
          id: 'places',
          type: 'vector',
          resources: [original],
          format: 'geojson',
          ...definition,
        },
      ],
      { sourceCrs: defaultCrs },
    );
  }
  return {
    content,
    workspace,
    load,
    prepare,
    api: workspace.persistence,
    bounds: () => workspace.getSource('places')?.getBounds(),
    written: (id: string) => JSON.parse(new TextDecoder().decode(content.get(id) as Uint8Array)),
  };
}

it('keeps edits pending and the previous file intact when the requested encoder loses geometry', async () => {
  const { workspace, load, api, prepare } = await project(WGS84, { name: 'A' });
  await load([116.39, 39.9]);
  const layer = {
    sourceId: 'places',
    dataLayerId: workspace.getSource('places')!.getLayers()[0].id,
  };
  await workspace.attributes.update({ ...layer, featureId: 'a' }, { name: 'B' });
  const before = api.status('places');
  expect(before.pending).toBe(true);
  await expect(api.save('places', { format: 'csv' })).rejects.toMatchObject({
    code: 'LOSSY_CONVERSION',
  });
  await expect(api.saveAs('places', { ...copy, format: 'csv' })).rejects.toMatchObject({
    code: 'LOSSY_CONVERSION',
  });
  expect(prepare).not.toHaveBeenCalled();
  expect(api.status('places')).toEqual(before);
  const [file] = await api.exportCopy('places', { format: 'csv' });
  expect(new TextDecoder().decode(file.content)).toContain('B');
  expect(api.status('places')).toEqual(before);
});

it('reports a failed close of the old lease without reversing a verified saveAs', async () => {
  const { workspace, api } = await project();
  const errors: unknown[] = [];
  workspace.on('error', ({ error }) => {
    errors.push(error);
  });
  workspace.connections.register(
    { id: 'old', name: 'previous', type: 'file', assetId: 'old' },
    async () => ({
      list: async () => [],
      read: async () => ({
        value: { type: 'Point', coordinates: [1, 2] },
        complete: true,
        externalRevision: 'v1',
      }),
      close: async () => {
        throw new Error('prior session close failed');
      },
    }),
  );
  await workspace.addSource('linked', {
    type: 'vector',
    format: 'geojson',
    resources: [{ ...original, connectionId: 'old' }],
  });
  const receipt = await api.saveAs('linked', copy);
  expect(errors).toHaveLength(1);
  expect(api.status('linked')).toMatchObject({
    target: { ...copy, externalRevision: receipt.externalRevision },
    pending: false,
  });
  await api.refresh('linked');
});

it('retains the inferred format of an external CSV even when a save requests GeoJSON', async () => {
  const { workspace, content, api, prepare } = await project();
  content.set('in', new File(['name\nA\n'], 'places.csv'));
  await workspace.addSource('places', {
    type: 'table',
    resources: [original],
  });
  expect(api.status('places').target?.format).toBe('csv');
  const { origin } = api.status('places');
  expect(origin).toMatchObject({
    format: 'csv',
    files: ['places.csv'],
    resources: [{ ...original, externalRevision: 'r1' }],
  });
  expect(Date.parse(origin!.time)).toBeGreaterThan(0);
  await expect(
    api.saveAs('places', { ...original, format: 'geojson', externalRevision: 'r1' }),
  ).rejects.toMatchObject({ code: 'LOSSY_CONVERSION' });
  await expect(api.save('places', { format: 'geojson' })).rejects.toMatchObject({
    code: 'LOSSY_CONVERSION',
  });
  expect(prepare).not.toHaveBeenCalled();
  await api.saveAs('places', copy);
  await api.refresh('places');
  expect(api.status('places').target?.resourceId).toBe('out');
  expect(api.status('places').origin).toEqual(origin);
});

it('records only file names at import and keeps them independent of the new save target', async () => {
  const { workspace, api } = await project();
  await workspace.addSource('places', {
    type: 'vector',
    data: new File(
      [JSON.stringify({ type: 'Point', coordinates: [12, 15] })],
      'survey/站点.geojson',
    ),
  });
  const { origin } = api.status('places');
  expect(origin).toMatchObject({ files: ['站点.geojson'], resources: [], format: 'geojson' });
  await api.saveAs('places', copy);
  expect(api.status('places').origin).toEqual(origin);
  expect(api.status('places').target).toMatchObject(copy);
});

it('rejects silent rebinding when a new target declares a conflicting encoder', async () => {
  const { api, prepare, load } = await project();
  await load([1, 2]);
  await expect(
    api.saveAs('places', { ...copy, format: 'csv' }, { format: 'geojson' }),
  ).rejects.toMatchObject({ code: 'LOSSY_CONVERSION' });
  expect(prepare).not.toHaveBeenCalled();
});

it('does not treat a custom writer as proof of a reversible binding', async () => {
  const { workspace, load, api, prepare } = await project();
  await load([1, 2]);
  const write = vi.fn(async () => [{ name: 'points.lossy', content: Uint8Array.of(1) }]);
  await workspace.use(
    vectorFormatPlugin({
      name: 'lossy',
      extensions: ['presentation'],
      validate() {},
      async read() {
        throw new Error('Not reversible');
      },
      write,
    }),
  ).ready;
  await expect(api.saveAs('places', { ...copy, format: 'presentation' })).rejects.toMatchObject({
    code: 'LOSSY_CONVERSION',
  });
  expect(write).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
  await expect(api.exportCopy('places', { format: 'presentation' })).resolves.toMatchObject([
    { name: 'points.lossy' },
  ]);
  expect(write).toHaveBeenCalledOnce();
});

it.each(['empty', 'null'])(
  'rejects an %s spatial GeoJSON layer before it can reload as a table',
  async (kind) => {
    const { workspace, load, api, prepare } = await project();
    await load([1, 2]);
    const target = {
      sourceId: 'places',
      dataLayerId: workspace.getSource('places')!.getLayers()[0].id,
      featureId: 'a',
    };
    await workspace.mutation.transaction(async (tx) => {
      await tx.stage(
        kind === 'empty'
          ? { type: 'feature.delete', target }
          : { type: 'feature.replace', target, geometry: null },
      );
    });
    const before = api.status('places');
    expect(before.pending).toBe(true);
    await expect(api.save('places')).rejects.toMatchObject({ code: 'LOSSY_CONVERSION' });
    await expect(api.saveAs('places', copy)).rejects.toMatchObject({ code: 'LOSSY_CONVERSION' });
    expect(api.status('places')).toEqual(before);
    expect(prepare).not.toHaveBeenCalled();
  },
);

it('retains a renamed single layer and its stable references across a GeoJSON refresh', async () => {
  const { workspace, load, api } = await project();
  await load([1, 2]);
  const target = {
    sourceId: 'places',
    dataLayerId: workspace.getSource('places')!.getLayers()[0].id,
  };
  await workspace.mutation.transaction(async (tx) => {
    await tx.stage({ type: 'layer.rename', target, name: 'Capitals' });
  });
  await api.saveAs('places', copy);
  await workspace.history.clear();
  await api.refresh('places');
  expect(workspace.getSource('places')?.getLayers()[0]).toMatchObject({
    id: target.dataLayerId,
    name: 'Capitals',
  });
  expect(workspace.features.page(target).items[0].feature.featureId).toBe('a');
});

it('round trips a reversed shared arc, distinct string and numeric IDs and nullable rows', async () => {
  const { workspace, api, content, written } = await project();
  const path = [
    [1, 2],
    [3, 4],
    [5, 2],
  ];
  const features = [
    {
      type: 'Feature',
      id: 0,
      properties: { city: 'A' },
      geometry: { type: 'LineString', coordinates: path },
    },
    {
      type: 'Feature',
      id: '0',
      properties: { city: 'B' },
      geometry: { type: 'LineString', coordinates: [...path].reverse() },
    },
    { type: 'Feature', id: 'c', properties: { city: null }, geometry: null },
  ];
  content.set('in', { type: 'FeatureCollection', features });
  await workspace.addSource('places', { type: 'vector', resources: [original], format: 'json' });
  await api.saveAs('places', { ...copy, format: 'json' });
  expect(written('out').features).toEqual(features);
  await api.refresh('places');
  await api.save('places');
  expect(written('out').features).toEqual(features);
});

it('prevents a changed business key from silently redirecting a feature after save', async () => {
  const { workspace, load, api, prepare, written } = await project(WGS84, { code: 'p-100' });
  await load([1, 2], { options: { idField: 'code' } });
  const layer = {
    sourceId: 'places',
    dataLayerId: workspace.getSource('places')!.getLayers()[0].id,
  };
  const ref = workspace.features.page(layer).items[0].feature;
  expect(ref.featureId).toBe('p-100');
  await api.save('places');
  expect(written('in').features[0].id).toBe('p-100');
  await workspace.attributes.update(ref, { code: 'p-101' });
  await expect(api.save('places')).rejects.toMatchObject({ code: 'LOSSY_CONVERSION' });
  expect(prepare).toHaveBeenCalledTimes(1);
  await api.saveAs('places', copy);
  expect(written('out').features[0]).toMatchObject({ id: 'p-100', properties: { code: 'p-101' } });
  await workspace.history.clear();
  await api.refresh('places');
  expect(workspace.getProperties(ref)).toEqual({ code: 'p-101' });
});

it('writes the bound geographic coordinates and refreshes back into the projected workspace', async () => {
  const { load, api, bounds, written } = await project(WebMercator);
  await load([116.39, 39.9]);
  const before = bounds();
  expect(before?.[0]).toBeCloseTo(12956475.53, 1);
  await api.save('places');
  const file = written('in');
  expect(file.crs).toBeUndefined();
  expect(file.features[0].geometry.coordinates).toEqual([
    expect.closeTo(116.39, 8),
    expect.closeTo(39.9, 8),
  ]);
  expect(bounds()).toEqual(before);
  await api.refresh('places');
  expect(bounds()).toEqual(before?.map((n) => expect.closeTo(n, 6)));
});

it('keeps a projected binding on save and uses the new file CRS on saveAs', async () => {
  const { load, api, bounds, written } = await project();
  await load([12956475.53, 4851421.18], { crs: WebMercator });
  const before = bounds();
  expect(before?.[0]).toBeCloseTo(116.39, 4);
  await api.save('places');
  expect(written('in').crs.properties.name).toBe('EPSG:3857');
  await api.refresh('places');
  await api.saveAs('places', copy);
  expect(written('out').crs).toBeUndefined();
  await api.refresh('places');
  expect(bounds()).toEqual(before?.map((n) => expect.closeTo(n, 8)));
});

it.each([
  { entry: undefined, batch: WebMercator },
  { entry: WebMercator, batch: WGS84 },
])(
  'retains sourceCrs for undeclared inputs with batch and entry overrides %o',
  async ({ entry, batch }) => {
    const { load, api, written } = await project();
    await load([12956475.53, 4851421.18], { sourceCrs: entry }, batch);
    await api.refresh('places');
    await api.save('places');
    const stored = written('in');
    expect(stored.crs.properties.name).toBe('EPSG:3857');
    expect(stored.features[0].geometry.coordinates[0]).toBeCloseTo(12956475.53, 5);
  },
);

it('preserves origin and every lineage entry after a read from committed bytes', async () => {
  const { load, api } = await project(WGS84, { date: '1970-01-01', values: [0, null, false] });
  await load([116.39, 39.9]);
  await api.saveAs('places', copy);
  await api.save('places');
  const { origin, lineage } = api.status('places');
  expect(origin?.resources[0].resourceId).toBe('in');
  expect(lineage).toHaveLength(2);
  await api.refresh('places');
  expect(api.status('places')).toMatchObject({ origin, lineage, pending: false });
});

it('keeps schema changes pending when a default would be lost on reload', async () => {
  const { load, api, prepare, workspace } = await project();
  await load([1, 2]);
  const target = {
    sourceId: 'places',
    dataLayerId: workspace.getSource('places')!.getLayers()[0].id,
  };
  await workspace.mutation.transaction(async (tx) => {
    await tx.stage({
      type: 'field.add',
      target,
      field: { name: 'label', type: 'string', defaultValue: 'city' },
    });
  });
  expect(api.status('places').pending).toBe(true);
  await expect(api.save('places')).rejects.toMatchObject({ code: 'LOSSY_CONVERSION' });
  expect(api.status('places').pending).toBe(true);
  expect(prepare).not.toHaveBeenCalled();
});

it('allows a presentation copy without binding converted attributes to a file', async () => {
  const { load, api, prepare } = await project(WGS84, { date: new Date(0), missing: undefined });
  await load([1, 2]);
  const before = api.status('places');
  const [file] = await api.exportCopy('places');
  const output = JSON.parse(new TextDecoder().decode(file.content));
  expect(output.features[0].properties).toEqual({ date: '1970-01-01T00:00:00.000Z' });
  expect(prepare).not.toHaveBeenCalled();
  expect(api.status('places')).toEqual(before);
});

it.each([
  { date: new Date(0) },
  { missing: undefined },
  { value: -0 },
  { nested: { list: Array(2) } },
  { nested: [new Date(0)] },
  { bytes: new Uint8Array([1]) },
  { big: 2n },
  { nested: [Number.NaN] },
])('rejects lossy GeoJSON attributes before staging %o', async (properties) => {
  const { load, api, prepare } = await project(WGS84, properties);
  await load([1, 2]);
  const before = api.status('places');
  await expect(api.save('places')).rejects.toMatchObject({ code: 'LOSSY_CONVERSION' });
  await expect(api.saveAs('places', copy)).rejects.toMatchObject({ code: 'LOSSY_CONVERSION' });
  expect(prepare).not.toHaveBeenCalled();
  expect(api.status('places')).toEqual(before);
});
