// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import type { EditCommand } from '../../../src/domain/edit/edit-command';
import { EditHistory } from '../../../src/domain/edit/edit-history';
import { Bounds } from '../../../src/domain/geo/bounds';
import { Viewport } from '../../../src/domain/geo/viewport';
import { asMutableTopologySource } from '../../../src/domain/source/source';
import { VertexEditHandler } from '../../../src/engine/core/handlers/vertex-edit';
import type { LayerSpecification } from '../../../src/engine/map/layer';
import { renderLayers } from '../../../src/engine/map/layer-renderer';
import { TopologySource } from '../../../src/engine/map/topology-source';
import { buildGeometryPacket } from '../../../src/engine/rendering/luma/geometry-packet';
import { GpuRenderer } from '../../../src/integrations/luma/gpu-renderer';
import { LumaPainter } from '../../../src/integrations/luma/painter';
import type { GeometryBuffer } from '../../../src/integrations/luma/types';
import { getDefaultMapshaperAdapter } from '../../../src/integrations/mapshaper/adapter';
import { bumpEditVersion, type MapshaperDataset } from '../../../src/shared/types/mapshaper-types';
import { createEditHandlerFixture } from '../../utils/edit-handler-host';

vi.mock('../../../src/integrations/luma/colors', () => ({
  GpuColors: class {
    reset() {}
    resolve() {
      return [1, 0, 0, 1];
    }
    dispose() {}
  },
}));

it.each([
  'single',
  'batch',
  'batch return to origin',
  'batch return to off-center press',
  'batch stationary off-center',
  'batch stationary off-center move packet',
  'batch release without preview',
] as const)('keeps the complete polygon frame through vertex release and replay (%s)', async (kind) => {
  const stacked = kind === 'batch';
  const retainedPreview = kind === 'single' || stacked;
  const repeatedPress = kind === 'batch stationary off-center move packet';
  const stationary = repeatedPress || kind === 'batch stationary off-center';
  const returnToPress = kind === 'batch return to off-center press';
  const reset = stationary || returnToPress || kind === 'batch return to origin';
  const hasPreview = !stationary && kind !== 'batch release without preview';
  const originalVertices = [
    [2, 0],
    [2, 2],
  ];
  const meshByteSize = GpuRenderer.prototype.meshByteSize.bind({ meshPagesEnabled: false });
  const gpu = {
    meshByteSize,
    pathMode: 'auto',
    pathRendering: { samples: 4 },
    strokeBatchingEnabled: true,
    resize: vi.fn(),
    begin: vi.fn(() => true),
    end: vi.fn(),
    createMesh: vi.fn((geometry: GeometryBuffer) => ({
      kind: geometry.kind,
      count: geometry.count,
      bytes: meshByteSize(geometry),
    })),
    destroyMesh: vi.fn(),
    dispose: vi.fn(),
    drawMesh: vi.fn<(...args: unknown[]) => void>(() => {
      gpu.stats.drawCalls++;
    }),
    stats: { drawCalls: 0 },
    probeCompletion: () => ({ poll: () => 'complete', dispose() {} }),
  };
  const create = vi.spyOn(GpuRenderer, 'create').mockResolvedValue(gpu as unknown as GpuRenderer);
  const painter = await LumaPainter.create(document.createElement('canvas'), 'webgl2', {
    invalidate: vi.fn(),
    report: vi.fn(),
  }).finally(() => {
    create.mockRestore();
  });
  const view = new Viewport();
  view.updateSize(800, 600);
  view.setExtent(new Bounds(0, 0, 100, 100));
  painter.resize(800, 600);
  painter.setTransform(view.transform);
  const adapter = getDefaultMapshaperAdapter();
  const arcs = adapter.createArcCollection([
    { xx: Float64Array.of(0, 2, 2, 0, 0), yy: Float64Array.of(0, 0, 2, 2, 0) },
    { xx: Float64Array.of(10, 12, 12, 10, 10), yy: Float64Array.of(0, 0, 2, 2, 0) },
  ]);
  arcs.getPointCount = () => 100_000;
  const nativeLayer = { geometry_type: 'polygon' as const, shapes: [[[0]], [[1]]] };
  const dataset: MapshaperDataset = { arcs, layers: [nativeLayer], editVersion: 0 };
  const sourceFixture = {
    getArcs: () => arcs,
    getDataset: () => dataset,
    getLayers: () => dataset.layers,
    getDisplayArcs: () => null,
    refreshDisplayArcs: () => {},
    getExtent: () => {
      const { xmin, ymin, xmax, ymax } = adapter.getDatasetBounds(dataset);
      return new Bounds(xmin, ymin, xmax, ymax);
    },
  };
  const history = new EditHistory();
  if (reset) {
    history.push({ do() {}, undo() {} });
    history.undo();
  }
  const movedVertices = () => [arcs.getVertex2?.(1), arcs.getVertex2?.(2)];
  let publishedVertices: ReturnType<typeof movedVertices> | undefined;
  const pushCommand = vi.fn((command: EditCommand) => {
    publishedVertices = movedVertices();
    history.push(command);
  });
  const host = createEditHandlerFixture({
    getSource: () => sourceFixture,
    layers: { resolve: () => nativeLayer },
    queryFeatures: () => [{ id: 0, source: 's', layer: 'polygon', geometryType: 'polygon' }],
    render: () => render(),
    _previewVertexDrag: retainedPreview
      ? () => {
          render();
          return true;
        }
      : undefined,
    canRedo: () => history.canRedo(),
    pushCommand,
  });
  const source = host.getSource('s');
  if (!source) throw new Error('Expected the polygon source');
  const sources = new Map([['s', source]]);
  const layers: LayerSpecification[] = [
    { id: 'polygon', source: 's', type: 'fill', paint: { 'fill-color': 'red', 'line-width': 1 } },
  ];
  const belowLayer = { geometry_type: 'polygon' as const, shapes: [[[0]]] };
  if (stacked) {
    const below = new TopologySource('below');
    below.setDataset(
      {
        arcs: adapter.createArcCollection([
          { xx: Float64Array.of(1, 3, 3, 1, 1), yy: Float64Array.of(0, 0, 2, 2, 0) },
        ]),
        layers: [belowLayer],
      },
      false,
    );
    sources.set('below', asMutableTopologySource(below));
    layers.unshift({ id: 'below', source: 'below', type: 'fill', paint: { 'fill-color': 'blue' } });
  }
  const render = () => {
    painter.clear();
    renderLayers(
      {
        layers,
        sources,
        viewport: view,
        painter,
        resolveSourceLayer: (id) => (id === 'below' ? belowLayer : nativeLayer),
        getLayerArcIds: () => null,
      },
      1,
      1,
    );
    painter.setLayerContext(null);
    painter.finishFrame();
  };
  const handler = new VertexEditHandler(host, { snapToVertex: false, snapToEdge: false });
  const pointer = (kind: 'move' | 'down' | 'up', x: number, y = 0) =>
    handler.handlePointer({
      kind,
      point: { x, y },
      button: 0,
      modifiers: { shift: false, ctrl: false, alt: false, meta: false },
      originalEvent: new Event(`pointer${kind}`),
    });
  host.on('rendercacheclear', ({ sourceId }) => {
    if (typeof sourceId === 'string') painter.clearGeometryCache({ sourceId });
  });
  const chunks = Reflect.get(painter, 'chunks');
  const build = vi.fn(async (packet: Parameters<typeof buildGeometryPacket>[0]) =>
    buildGeometryPacket(packet),
  );
  Reflect.set(chunks, 'worker', { build, dispose() {}, stats: {} });
  const settled = async () => {
    await vi.waitFor(() => {
      render();
      expect(painter.frameComplete).toBe(true);
    });
  };
  const replay = (action: 'undo' | 'redo', positions: number[][]) => {
    gpu.begin.mockClear();
    gpu.drawMesh.mockClear();
    expect(history[action]()).toBeDefined();
    expect(movedVertices()).toEqual(positions);
    render();
    expect(painter.frameComplete).toBe(false);
    expect(painter.frameRetained).toBe(true);
    expect(gpu.begin).not.toHaveBeenCalled();
  };
  try {
    await settled();
    const belowMesh = stacked ? gpu.drawMesh.mock.calls[0]?.[0] : undefined;
    if (stacked) expect(belowMesh).toBeDefined();
    handler.enable();
    if (kind !== 'single') {
      pointer('down', 1, -1);
      pointer('up', 4, 3);
    }
    const pressX = hasPreview && !returnToPress ? 2 : 3;
    pointer('move', pressX);
    expect(pointer('down', pressX)).toBe('exclusive');
    gpu.begin.mockClear();
    gpu.destroyMesh.mockClear();
    gpu.drawMesh.mockClear();
    for (const x of hasPreview ? [4, 5] : []) {
      pointer('move', x);
      expect(painter.frameComplete).toBe(false);
      expect(painter.frameRetained).toBe(true);
    }
    if (repeatedPress) {
      pointer('move', pressX);
      expect(movedVertices()).toEqual(originalVertices);
      expect(painter.frameComplete).toBe(true);
    }
    pointer('up', reset ? pressX : 15);
    if (reset) {
      expect(movedVertices()).toEqual(originalVertices);
      expect(dataset.editVersion).toBe(0);
      expect(history.canUndo()).toBe(false);
      expect(history.canRedo()).toBe(true);
      expect(painter.frameRetained).toBe(!stationary);
      expect(gpu.begin).not.toHaveBeenCalled();
      await settled();
      return;
    }
    const committedVertices = [
      [15, 0],
      [kind === 'single' ? 2 : 15, 2],
    ];
    expect(movedVertices()).toEqual(committedVertices);
    expect(publishedVertices).toEqual(committedVertices);
    expect(pushCommand).toHaveBeenCalledWith(
      expect.objectContaining({ label: kind === 'single' ? 'Move vertex' : 'Move 2 vertices' }),
    );
    expect(dataset.editVersion).toBe(1);
    expect(source.getExtent().xmax).toBe(15);
    expect(painter.frameComplete).toBe(false);
    expect(painter.frameRetained).toBe(true);
    if (retainedPreview) expect(gpu.destroyMesh).not.toHaveBeenCalled();
    else if (hasPreview) expect(gpu.destroyMesh).toHaveBeenCalled();
    expect(gpu.begin).not.toHaveBeenCalled();
    if (retainedPreview) {
      replay('undo', originalVertices);
      replay('redo', committedVertices);
    }
    await settled();
    expect(painter.frameRetained).toBe(false);
    expect(painter.framePresented).toBe(true);
    expect(gpu.drawMesh).toHaveBeenCalled();
    if (stacked) expect(gpu.drawMesh.mock.calls.some(([mesh]) => mesh === belowMesh)).toBe(true);
    expect(build.mock.calls.some(([packet]) => packet.coordinates.includes(15))).toBe(true);
    replay('undo', originalVertices);
    expect(history.canUndo()).toBe(false);
    await settled();
    replay('redo', committedVertices);
    await settled();

    gpu.begin.mockClear();
    painter.clearGeometryCache({ sourceId: 's' });
    bumpEditVersion(dataset);
    render();
    expect(painter.frameComplete).toBe(false);
    expect(painter.frameRetained).toBe(false);
    expect(gpu.begin).toHaveBeenCalledOnce();

    await settled();
    gpu.begin.mockClear();
    painter.clearGeometryCache();
    render();
    expect(painter.frameComplete).toBe(false);
    expect(painter.frameRetained).toBe(false);
    expect(gpu.begin).toHaveBeenCalledOnce();
  } finally {
    handler.disable();
    painter.dispose();
  }
});
