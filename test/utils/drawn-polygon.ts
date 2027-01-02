import { createWorkspace, editorPreset, CRSDefinitions, type XY } from '@mapseekai/emap';
import { onTestFinished } from 'vitest';
import {
  archivePlugin,
  snapshotPlugin,
  MemoryAssetStore,
} from '../../src/runtime/plugins/persistence';
import { decodeArcs, decodePaths } from '../../src/engine/snapshots/codec';
import { toMapshaperDataset } from '../../src/integrations/mapshaper/topology/native';
import { createDataTable } from '../../src/domain/data/table';
import { mount } from '../integration/sdk/display-host';
import { canvasInput } from '../integration/interaction/canvas-input';

/** Draw through the mounted editor. Read signed native paths from the committed snapshot so no import step can silently fix winding. */
export async function createPolygonDrawing() {
  const assets = new MemoryAssetStore();
  const crs = CRSDefinitions.WGS84;
  const workspace = await createWorkspace({
    preset: editorPreset,
    plugins: [archivePlugin, snapshotPlugin],
    assets,
    crs,
  });
  onTestFinished(() => workspace.dispose());
  const map = await mount({ workspace, crs }, true);
  const sourceId = 'draft';
  await map.addSource(sourceId, {
    type: 'vector',
    crs,
    data: { type: 'FeatureCollection', features: [] },
    options: { geometryType: 'polygon' },
  });
  const layer = map.getSource(sourceId)?.getLayers()[0];
  if (!layer) throw new Error('Expected a drawing layer');
  const target = { sourceId, dataLayerId: layer.id };
  await map.mutation.apply({
    base: [map.features.snapshot(target)],
    changes: [{ type: 'field.add', target, field: { name: 'label', type: 'string' } }],
  });
  map.addLayer({ type: 'fill', id: 'parcels', source: sourceId });
  map.editing.setTarget(target, { label: 'drawn' });
  map.tools.activate('draw');
  await map.history.clear();
  const { click, send, key } = canvasInput(map);

  async function draw(points: XY[], finish: 'click' | 'Enter' | 'dblclick' = 'dblclick') {
    const done = Promise.withResolvers<void>();
    const offError = map.once('error', ({ error }) => {
      done.reject(error);
    });
    const offCommit = map.once('commit', () => {
      done.resolve();
    });
    try {
      for (const point of points) click(point);
      if (finish === 'click') click(points[0]);
      else if (finish === 'Enter') key('Enter');
      else send('dblclick', points.at(-1)!);
      await done.promise;
    } finally {
      offError();
      offCommit();
    }
  }
  async function dataset() {
    const saved = await workspace.snapshot.capture();
    const native = saved.datasets[0];
    if (native?.kind !== 'vector' || native.arcs?.kind !== 'asset')
      throw new Error('Missing saved vector geometry');
    const layer = native.layers[0];
    if (layer.geometry_type !== 'polygon' || layer.shapes?.kind !== 'asset')
      throw new Error('Missing saved paths');
    const rows = map.features.page(target).items;
    const result = toMapshaperDataset({
      kind: 'vector',
      id: native.id,
      name: native.name,
      info: native.info,
      arcs: decodeArcs(await assets.read(native.arcs.path)),
      layers: [
        {
          id: layer.id,
          sourceId,
          name: layer.name,
          layout: layer.layout,
          geometry_type: 'polygon',
          shapes: decodePaths(await assets.read(layer.shapes.path)),
          featureIds: rows.map((item) => item.feature.featureId),
          data: createDataTable(rows.map((item) => ({ ...item.properties }))),
        },
      ],
    });
    result.info = { crs_string: crs.coordinateSystem };
    return result;
  }
  return { map, target, draw, dataset, click, send, key };
}
