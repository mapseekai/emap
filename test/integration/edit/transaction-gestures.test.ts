// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { TopologySource } from '../../../src/domain/source/topology-source';
import { Bounds } from '../../../src/domain/geo/bounds';
import type { Handler, NormalizedPointerEvent } from '../../../src/engine/core/handler';
import { drawFeaturePlugin } from '../../../src/runtime/plugins/interactions/draw-feature-plugin';
import { vertexEditPlugin } from '../../../src/runtime/plugins/interactions/vertex-edit-plugin';
import { settleContext } from '../../../src/runtime/context/settle';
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

it('restores a vertex preview at commit and rejects late draw and vertex input', async () => {
  const map = await createTestMap();
  try {
    map.ctx.plugin(drawFeaturePlugin);
    map.ctx.plugin(vertexEditPlugin);
    await settleContext(map.ctx);
    for (const id of ['queued', 'edited']) {
      const source = await TopologySource.fromBytes(
        id,
        new TextEncoder().encode(
          JSON.stringify({
            type: 'LineString',
            coordinates: [
              [0, 0],
              [10, 10],
              [20, 0],
            ],
          }),
        ),
        { filename: 'lines.geojson' },
      );
      await map.addSource(id, source);
    }
    map.addLayer({ id: 'lines', source: 'edited', type: 'line' });
    map.ctx.view._viewport.updateSize(400, 300);
    map.setExtent(new Bounds(-5, -5, 25, 15));
    const point = (x: number, y: number) => map.project(x, y);
    const arcs = map.getSource('edited')!.getDataset()!.arcs!;
    const centre = () => Array.from(arcs.getVertex2!(1)!);
    const layer = map.layers.resolve('edited', 'lines')!;
    const tx = map.beginTransaction();
    map.vertexEdit.setOptions({ layers: ['lines'], snapToEdge: false, snapToVertex: false });
    map.vertexEdit.enable();
    pointer(map.vertexEdit, 'move', point(10, 10));
    expect(pointer(map.vertexEdit, 'down', point(10, 10))).toBe('exclusive');
    pointer(map.vertexEdit, 'move', point(11, 13));
    expect(centre()[1]).toBeCloseTo(13);
    const queued = map.ops.renameLayer({ source: 'queued', target: 'lines', name: 'renamed' });
    const finished = tx.commit('Rename only');
    expect(centre()).toEqual([10, 10]);
    pointer(map.vertexEdit, 'move', point(10, 10));
    pointer(map.vertexEdit, 'down', point(10, 10));
    pointer(map.vertexEdit, 'move', point(15, 15));
    pointer(map.vertexEdit, 'up', point(15, 15));
    expect(centre()).toEqual([10, 10]);
    map.drawFeature.setOptions({
      source: 'edited',
      type: 'polyline',
      snapToVertex: false,
      snapToEdge: false,
    });
    map.drawFeature.enable();
    const drawLine = () => {
      pointer(map.drawFeature, 'click', point(0, 0));
      pointer(map.drawFeature, 'click', point(2, 2));
      pointer(map.drawFeature, 'dblclick', point(2, 2));
    };
    drawLine();
    expect(layer.shapes).toHaveLength(1);
    expect((await queued).ok).toBe(true);
    expect((await finished).ok).toBe(true);
    drawLine();
    expect(layer.shapes).toHaveLength(2);
    expect(map.undo()).toBe(true);
    expect(layer.shapes).toHaveLength(1);
  } finally {
    await map.dispose();
  }
});

async function startVertexPreview(map: Awaited<ReturnType<typeof createTestMap>>) {
  map.ctx.plugin(vertexEditPlugin);
  await settleContext(map.ctx);
  const source = await TopologySource.fromBytes(
    'edited',
    new TextEncoder().encode(
      JSON.stringify({
        type: 'LineString',
        coordinates: [
          [0, 0],
          [10, 10],
          [20, 0],
        ],
      }),
    ),
    { filename: 'lines.geojson' },
  );
  await map.addSource('edited', source);
  map.addLayer({ id: 'lines', source: 'edited', type: 'line' });
  map.ctx.view._viewport.updateSize(400, 300);
  map.setExtent(new Bounds(-5, -5, 25, 15));
  map.vertexEdit.setOptions({ layers: ['lines'], snapToEdge: false, snapToVertex: false });
  map.vertexEdit.enable();

  const centre = () => Array.from(source.getDataset()?.arcs?.getVertex2?.(1) ?? []);
  const vertex = map.project(10, 10);
  const moved = map.project(11, 13);
  pointer(map.vertexEdit, 'move', vertex);
  expect(pointer(map.vertexEdit, 'down', vertex)).toBe('exclusive');
  pointer(map.vertexEdit, 'move', moved);
  expect(centre()[1]).toBeCloseTo(13);
  return { source, centre, moved };
}

it('restores a vertex preview before an operation copies its source', async () => {
  const map = await createTestMap();
  try {
    const { centre, moved } = await startVertexPreview(map);

    await expect(
      map.ops.renameLayer({ source: 'edited', target: 'lines', name: 'renamed' }),
    ).resolves.toMatchObject({ ok: true });
    expect(centre()).toEqual([10, 10]);
    pointer(map.vertexEdit, 'up', moved);
    expect(centre()).toEqual([10, 10]);
    expect(map.undo()).toBe(true);
    expect(map.layers.resolve('edited', 'lines')).toBeTruthy();
    expect(centre()).toEqual([10, 10]);
    expect(map.canUndo()).toBe(false);
  } finally {
    await map.dispose();
  }
});

it.each([
  'workspace snapshot',
  'source GeoJSON',
] as const)('saves committed coordinates during a preview through %s', async (format) => {
  const map = await createTestMap();
  const restored = await createTestMap();
  try {
    const { source, centre, moved } = await startVertexPreview(map);
    if (format === 'workspace snapshot') {
      await restored.loadSnapshot(await map.exportSnapshot());
    } else {
      const blob = await source.export({ format: 'geojson' });
      await restored.addSource(
        'edited',
        await TopologySource.fromBytes('edited', new Uint8Array(await blob.arrayBuffer()), {
          filename: 'lines.geojson',
        }),
      );
    }

    const restoredArcs = restored.getSource('edited')?.getDataset()?.arcs;
    expect(restoredArcs?.getVertex2?.(1)).toEqual([10, 10]);
    expect(centre()).toEqual([10, 10]);
    pointer(map.vertexEdit, 'up', moved);
    expect(map.canUndo()).toBe(false);
  } finally {
    await Promise.all([map.dispose(), restored.dispose()]);
  }
});
