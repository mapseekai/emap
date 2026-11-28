// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { Bounds } from '../../../src/domain/geo/bounds';
import { TopologySource } from '../../../src/domain/source/topology-source';
import type { Handler, NormalizedPointerEvent } from '../../../src/engine/core/handler';
import { settleContext } from '../../../src/runtime/context/settle';
import { drawFeaturePlugin } from '../../../src/runtime/plugins/interactions/draw-feature-plugin';
import { createTestMap } from '../../utils/plugin-test-map';

function pointer(handler: Handler, kind: NormalizedPointerEvent['kind'], [x, y]: [number, number]) {
  return handler.handlePointer({
    kind,
    point: { x, y },
    button: 0,
    modifiers: { shift: false, alt: false, ctrl: false, meta: false },
    originalEvent: new MouseEvent(kind),
  });
}

it.each([
  { type: 'point', sourceLayer: undefined },
  { type: 'point', sourceLayer: 'polygons' },
  { type: 'polyline', sourceLayer: 'polygons' },
] as const)('rejects $type for target $sourceLayer and starts the next line cleanly', async ({
  type,
  sourceLayer,
}) => {
  const map = await createTestMap();
  try {
    map.ctx.plugin(drawFeaturePlugin);
    await settleContext(map.ctx);
    const source = await TopologySource.create('editable', {
      name: 'polygons',
      geometryType: 'polygon',
      crs: 'EPSG:4326',
      fields: [{ name: 'label', type: 'string', defaultValue: 'new' }],
    });
    const lines = await TopologySource.create('lines', {
      name: 'lines',
      geometryType: 'polyline',
      crs: 'EPSG:4326',
    });
    await map.addSource('editable', source);
    await map.addSource('lines', lines);
    map.ctx.view._viewport.updateSize(400, 300);
    map.setExtent(new Bounds(-5, -5, 5, 5));

    const draw = map.drawFeature;
    draw.setOptions({ source: 'editable', sourceLayer, type });
    draw.enable();
    pointer(draw, 'click', map.project(0, 0));
    if (type === 'polyline') {
      pointer(draw, 'click', map.project(2, 2));
      pointer(draw, 'dblclick', map.project(2, 2));
    }

    const layer = source.getLayers()[0];
    expect.soft(layer.shapes).toEqual([]);
    expect.soft(layer.data?.getRecords?.()).toEqual([]);
    expect.soft(source.getArcs()?.size()).toBe(0);
    expect(map.canUndo()).toBe(false);

    draw.setOptions({ source: 'lines', sourceLayer: 'lines', type: 'polyline' });
    pointer(draw, 'click', map.project(3, 3));
    pointer(draw, 'click', map.project(4, 4));
    pointer(draw, 'dblclick', map.project(4, 4));
    expect(lines.getLayers()[0].shapes).toHaveLength(1);
    expect(lines.getArcs()?.getPointCount?.()).toBe(2);
    expect(map.undo()).toBe(true);
    expect(lines.getLayers()[0].shapes).toEqual([]);
  } finally {
    await map.dispose();
  }
});
