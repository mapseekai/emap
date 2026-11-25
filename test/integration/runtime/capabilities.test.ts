import { describe, expect, it } from 'vitest';
import { Emap, TopologySource } from '../../../src/index';
import { describeAgentTools, invokeAgentTool } from '../../../src/runtime/ai';

async function addPointSource(map: Emap): Promise<TopologySource> {
  const source = await TopologySource.fromBytes(
    's',
    new TextEncoder().encode(
      JSON.stringify({
        type: 'Feature',
        properties: {},
        geometry: { type: 'Point', coordinates: [1, 2] },
      }),
    ),
    { filename: 'points.geojson' },
  );
  await map.addSource('s', source);
  return source;
}

describe('built-in capability metadata', () => {
  it('publishes only read operations to the default agent as read-only', async () => {
    const map = await Emap.create({ preset: 'headless' });
    try {
      const readOnly = describeAgentTools(map.capabilities)
        .filter((tool) => tool.annotations.readOnlyHint)
        .map((tool) => tool.name)
        .sort();
      expect(readOnly).toEqual([
        'history.canRedo',
        'history.canUndo',
        'layers.getFilter',
        'layers.getLayer',
        'layers.getLayers',
        'layers.getRenderedLayers',
        'mapshaper.checkGeometry',
        'mapshaper.projectLayer',
        'query.queryFeatures',
        'selection.getSelection',
        'selection.isSelected',
        'source.getSource',
        'view.getCRS',
        'view.getCenter',
        'view.getExtent',
        'view.getTransform',
        'view.getZoom',
        'view.project',
        'view.unproject',
      ]);
      for (const id of readOnly) {
        expect(map.capabilities.get(id)).toMatchObject({ effects: ['read'], undoable: false });
      }
      const [x, y] = [24, 56];
      const [px, py] = map.project(x, y);
      await expect(
        invokeAgentTool(map.capabilities, 'view.project', { x, y }),
      ).resolves.toMatchObject({
        value: [px, py],
      });
      await expect(
        invokeAgentTool(map.capabilities, 'view.unproject', { px, py }),
      ).resolves.toMatchObject({
        value: [x, y],
      });
      for (const [id, input] of [
        ['view.setZoom', { zoom: 2 }],
        ['projection.reproject', { targetCrs: 'EPSG:3857' }],
        ['selection.clearSelection', {}],
        ['history.clearHistory', {}],
      ] as const) {
        await expect(invokeAgentTool(map.capabilities, id, input)).rejects.toThrow('authorization');
      }
    } finally {
      await map.dispose();
    }
  });

  it('describes the document and view effects of a reversible reprojection', async () => {
    const map = await Emap.create({ preset: 'headless' });
    try {
      const source = await addPointSource(map);
      const initialCrs = map.getCRS();
      const initialDataset = source.getDataset();
      expect(map.capabilities.get('projection.reproject')).toMatchObject({
        effects: ['document', 'view'],
        undoable: true,
      });
      await map.capabilities.execute('projection.reproject', { targetCrs: 'EPSG:3857' });
      expect(map.getCRS()).not.toBe(initialCrs);
      expect(source.getDataset()).not.toBe(initialDataset);
      expect(map.undo()).toBe(true);
      expect(map.getCRS()).toBe(initialCrs);
      expect(source.getDataset()).toBe(initialDataset);
    } finally {
      await map.dispose();
    }
  });

  it('reports when a data operation can also change the selection', async () => {
    const map = await Emap.create({ preset: 'headless' });
    try {
      const source = await addPointSource(map);
      const selection = [{ source: 's', layer: 'points', id: 0 }];
      map.select(selection);
      expect(map.capabilities.get('mapshaper.renameLayer')).toMatchObject({
        effects: ['document', 'selection'],
        undoable: true,
      });
      await map.capabilities.execute('mapshaper.renameLayer', {
        source: 's',
        target: 'points',
        name: 'renamed',
      });
      expect(source.getLayers()[0].name).toBe('renamed');
      expect(map.getSelection()).toEqual([]);
      expect(map.undo()).toBe(true);
      expect(source.getLayers()[0].name).toBe('points');
      expect(map.getSelection()).toEqual(selection);

      expect(map.capabilities.get('source.removeSource')).toMatchObject({
        effects: ['document', 'selection'],
        undoable: false,
      });
      await map.capabilities.execute('source.removeSource', { id: 's' });
      expect(map.getSource('s')).toBeUndefined();
      expect(map.getSelection()).toEqual([]);
      expect(map.undo()).toBe(false);
    } finally {
      await map.dispose();
    }
  });

  it('distinguishes history operations by whether ordinary undo can reverse them', async () => {
    const map = await Emap.create({ preset: 'headless' });
    try {
      let value = 1;
      map.pushCommand({
        label: 'Set value',
        do() {
          value = 1;
        },
        undo() {
          value = 0;
        },
      });
      expect(map.capabilities.get('history.undo')).toMatchObject({ undoable: false });
      expect(map.capabilities.get('history.redo')).toMatchObject({ undoable: true });
      expect(map.capabilities.get('history.clearHistory')).toMatchObject({
        effects: ['document'],
        undoable: false,
      });
      await expect(map.capabilities.execute('history.undo')).resolves.toBe(true);
      expect(value).toBe(0);
      expect(map.canUndo()).toBe(false);
      expect(map.canRedo()).toBe(true);
      await expect(map.capabilities.execute('history.redo')).resolves.toBe(true);
      expect(value).toBe(1);
      expect(map.undo()).toBe(true);
      expect(value).toBe(0);
      await map.capabilities.execute('history.clearHistory');
      expect(map.canRedo()).toBe(false);
      expect(map.canUndo()).toBe(false);
    } finally {
      await map.dispose();
    }
  });
});

describe('built-in capability plugins', () => {
  it('supports independent exclusion and replacement by capability plugin name', async () => {
    const map = await Emap.create({
      preset: 'headless',
      excludePlugins: ['capability.view.project'],
      plugins: [
        {
          name: 'capability.view.unproject',
          inject: ['capabilities'],
          apply(ctx) {
            ctx.effect(() =>
              ctx.capabilities.register({
                id: 'view.unproject',
                title: 'Fixed coordinates',
                description: 'Return the coordinates provided by the host.',
                category: 'view',
                inputSchema: { type: 'object', additionalProperties: false },
                effects: ['read'],
                undoable: false,
                cost: 'low',
                crs: 'any',
                execute: () => [90, 45],
              }),
            );
          },
        },
      ],
    });
    try {
      expect(map.capabilities.get('view.project')).toBeUndefined();
      expect(map.capabilities.get('view.getZoom')).toBeDefined();
      await expect(invokeAgentTool(map.capabilities, 'view.unproject', {})).resolves.toMatchObject({
        value: [90, 45],
      });
    } finally {
      await map.dispose();
    }
  });
});
