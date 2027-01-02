import { expect, it } from 'vitest';
import * as sdk from '../../../src';
import { createRuntime } from '../../../src/runtime/sdk/runtime';
import { createWorkspace } from '../../../src/runtime/presets/headless';
import { createViewer } from '../../../src/runtime/presets/viewer';
import { createEditor } from '../../../src/runtime/presets/editor';
import { readVector } from '../../../src/runtime/plugins/data/io';
import { NavigationControl, LayerControl, BasemapControl } from '../../../src/ui/map-controls';

it('shares factory identity across assembly presets and the main SDK', () => {
  expect(sdk.createRuntime).toBe(createRuntime);
  expect(sdk.createWorkspace).toBe(createWorkspace);
  expect(sdk.createViewer).toBe(createViewer);
  expect(sdk.createEditor).toBe(createEditor);
  expect(sdk.Emap.prototype).toBeInstanceOf(sdk.MapInstance);
});
it('keeps the optional controls and raw vector decoder available on their own entry points', async () => {
  expect(new NavigationControl().onAdd).toBeTypeOf('function');
  expect(new LayerControl().onRemove).toBeTypeOf('function');
  expect(new BasemapControl().onAdd).toBeTypeOf('function');
  const layer = await readVector(
    { type: 'Point', coordinates: [1, 2] },
    { id: 'places', name: 'Places', crs: 'EPSG:4326' },
  );
  expect(layer.layers[0].id).toBe('places');
  expect(layer.layers[0].shapes).toEqual({
    featureOffsets: Uint32Array.of(0, 1),
    xx: Float64Array.of(1),
    yy: Float64Array.of(2),
  });
});
it('publishes empty and decoded native data with a distinct generation for each source', async () => {
  const workspace = await createWorkspace();
  try {
    await workspace.addSource('empty', {
      type: 'vector',
      crs: sdk.CRSDefinitions.WebMercator,
      data: { type: 'FeatureCollection', features: [] },
    });
    await workspace.addSource('loaded', {
      type: 'vector',
      crs: sdk.CRSDefinitions.WebMercator,
      data: { type: 'Point', coordinates: [1, 2] },
    });
    const initial = workspace.getSource('empty');
    const imported = workspace.getSource('loaded');
    expect(initial?.getLayers()[0].featureCount).toBe(0);
    expect(imported?.getLayers()[0].featureCount).toBe(1);
    expect(imported?.getBounds()).toEqual([1, 2, 1, 2]);
    expect(workspace.sources.getVersion('loaded').generation).not.toBe(
      workspace.sources.getVersion('empty').generation,
    );
  } finally {
    await workspace.dispose();
  }
});
