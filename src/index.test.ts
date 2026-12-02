import { describe, it, expect } from 'vitest';
import * as emap from './index';
import { DragPanHandler as NewDragPan } from './engine/core/handlers/drag-pan';
import { SplitSharedArcsCommand } from './engine/map/edit-commands/split-shared-arcs';
import { SplitSharedNodeCommand } from './engine/map/edit-commands/split-shared-node';
import { TopologySource } from './engine/map/topology-source';

describe('public export surface (DX P1 additions)', () => {
  it('exports HandlerManager and the new handler classes', () => {
    expect(typeof emap.HandlerManager).toBe('function');
    expect(typeof emap.DragPanHandler).toBe('function');
    expect(typeof emap.ScrollZoomHandler).toBe('function');
    expect(typeof emap.isHandler).toBe('function');
  });

  it('public DragPanHandler is the new handler, not the old primitive', () => {
    expect(emap.DragPanHandler).toBe(NewDragPan);
  });

  it('exports the engine split commands with their shared inheritance', () => {
    expect(emap.SplitSharedArcsCommand).toBe(SplitSharedArcsCommand);
    expect(emap.SplitSharedNodeCommand).toBe(SplitSharedNodeCommand);
    expect(emap.SplitSharedNodeCommand.prototype).toBeInstanceOf(emap.SplitSharedArcsCommand);
  });

  it('creates standalone sources with the same topology source class as the engine', async () => {
    expect(emap.TopologySource).toBe(TopologySource);
    const empty = await emap.TopologySource.create('empty', {
      name: 'places',
      geometryType: 'point',
      crs: 'EPSG:4326',
    });
    const input = new TextEncoder().encode('{"type":"Point","coordinates":[1,2]}');
    const loaded = await emap.TopologySource.fromBytes('loaded', input, {
      filename: 'places.geojson',
    });
    expect(empty).toBeInstanceOf(TopologySource);
    expect(loaded).toBeInstanceOf(TopologySource);
    expect(loaded.getLayers()[0].shapes).toEqual([[[1, 2]]]);
  });

  it('exports the format-plugin registry hook (arrow-free core surface)', () => {
    expect(typeof emap.registerFormat).toBe('function');
  });

  it('keeps BasemapControl as a runtime export', () => {
    expect(typeof emap.BasemapControl).toBe('function');
  });

  it('keeps LayerControl as a runtime export', () => {
    expect(typeof (emap as Record<string, unknown>).LayerControl).toBe('function');
  });
});
